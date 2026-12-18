import json
import sqlite3

import pytest
from conftest import make_runner, server_config
from fastapi.testclient import TestClient

from conductor.coordinator import DANGLING_REPLY, EMPTY_REPLY, PLAN_NOT_SUBMITTED, Coordinator, CoordinatorConfig, to_chat_messages
from conductor.server import create_app
from conductor.store import Store

COORD = {"Authorization": "Bearer coord-secret"}


class Script:
    """Scripted stand-in for the model: returns queued replies and records what it was sent."""

    def __init__(self, *replies):
        self.replies = list(replies)
        self.seen = []

    def __call__(self, messages, tools):
        self.seen.append(list(messages))
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply


def call(_tool, _n=1, **args):
    fn = {"name": _tool, "arguments": json.dumps(args, ensure_ascii=False)}
    return {"content": "", "tool_calls": [{"id": f"call_{_tool}_{_n}", "type": "function", "function": fn}]}


def say(text):
    return {"content": text}


def coordinator(client, script):
    cfg = CoordinatorConfig.model_validate(
        {"server": "http://testserver", "token_env": "COORD_TOKEN", "model": {"base_url": "http://model", "model": "m"}}
    )
    return Coordinator(cfg, client=TestClient(client.app), llm=script)


def new_session(client, admin, text):
    sid = client.post("/api/sessions", headers=admin, json={}).json()["id"]
    client.post(f"/api/sessions/{sid}/messages", headers=admin, json={"text": text})
    return sid


PLAN = {
    "name": "发布说明与密钥轮换",
    "explanation": "文档交给普通区，密钥轮换交给可信区",
    "tasks": [
        {"id": "notes", "title": "起草发布说明", "requires": ["docs"]},
        {"id": "review", "title": "校对发布说明", "requires": ["docs"], "depends_on": ["notes"]},
        {"id": "rotate", "title": "轮换生产密钥", "requires": ["security"], "paths": ["secrets/prod.env"]},
    ],
}


def test_full_conversation_loop(client, admin, tmp_path):
    sid = new_session(client, admin, "帮我写发布说明，顺便轮换生产密钥")
    session = client.get(f"/api/sessions/{sid}", headers=admin).json()
    assert session["title"] == "帮我写发布说明，顺便轮换生产密钥" and session["thinking"] is True

    script = Script(call("list_agents"), call("propose_workflow", **PLAN), say("我拆成了三个任务，请审阅后批准。"))
    assert coordinator(client, script).run_once()

    system = script.seen[0][0]["content"]
    assert "opencode-private" in system and "只进不出" in system
    assert script.seen[0][-1] == {"role": "user", "content": "帮我写发布说明，顺便轮换生产密钥"}
    agents = json.loads(script.seen[1][-1]["content"])
    assert {a["id"] for a in agents["agents"]} == {"opencode-private", "claude-code"}
    proposal = json.loads(script.seen[2][-1]["content"])
    assert proposal["status"] == "pending" and proposal["levels"]["rotate"]["level"] == "L3"
    assert proposal["levels"]["rotate"]["zones"] == ["trusted"] and proposal["levels"]["notes"]["zones"] == ["general"]

    session = client.get(f"/api/sessions/{sid}", headers=admin).json()
    assert [m["role"] for m in session["messages"]] == ["user", "assistant", "tool", "assistant", "plan", "tool", "assistant"]
    assert session["thinking"] is False and session["workflows"] == {}
    [plan] = session["plans"].values()
    assert plan["status"] == "pending" and plan["explanation"] == PLAN["explanation"]

    assert client.post(f"/api/plans/{plan['id']}/approve", headers=COORD).status_code == 401
    session = client.post(f"/api/plans/{plan['id']}/approve", headers=admin).json()
    wf_id = session["plans"][plan["id"]]["workflow_id"]
    assert session["workflows"][wf_id]["status"] == "running"
    assert session["messages"][-1]["content"]["kind"] == "plan_approved"
    assert client.post("/api/coordinator/claim", headers=COORD).json()["turn"] is None

    general = make_runner(client, tmp_path, "general", "claude-code")
    trusted = make_runner(client, tmp_path, "trusted", "opencode-private")
    while general.run_once() or trusted.run_once():
        pass

    session = client.get(f"/api/sessions/{sid}", headers=admin).json()
    event = session["messages"][-1]
    assert event["role"] == "event" and event["content"]["kind"] == "workflow_finished"
    assert "rotate「轮换生产密钥」：succeeded" in event["content"]["text"] and "结果不可读取" in event["content"]["text"]
    assert session["thinking"] is True

    script = Script(
        call("get_workflow", workflow_id=wf_id),
        call("read_artifact", workflow_id=wf_id, task_id="review", name="report.md"),
        say("发布说明已完成；密钥轮换成功，结果保存在可信区。"),
    )
    assert coordinator(client, script).run_once()
    assert script.seen[0][-1]["content"].startswith("[系统通知] 工作流「发布说明与密钥轮换」")
    wf = json.loads(script.seen[1][-1]["content"])
    rotate = next(t for t in wf["tasks"] if t["id"] == "rotate")
    assert "artifacts" not in rotate and "只进不出" in rotate["note"]
    report = script.seen[2][-1]["content"]
    assert "task=review" in report and "upstream<<" in report
    assert client.get(f"/api/sessions/{sid}", headers=admin).json()["messages"][-1]["content"]["text"].startswith("发布说明已完成")


def test_coordinator_boundaries(client, admin):
    other = client.post("/api/workflows", headers=admin, content=json.dumps({"name": "x", "tasks": [{"id": "a", "title": "a"}]})).json()["id"]
    sid = new_session(client, admin, "hi")
    turn = client.post("/api/coordinator/claim", headers=COORD).json()["turn"]
    tid = turn["turn_id"]
    base = f"/api/coordinator/sessions/{sid}"

    assert client.get(f"{base}/workflows/{other}", headers=COORD, params={"turn_id": tid}).status_code == 403
    assert client.post(f"{base}/workflows/{other}/cancel", headers=COORD, json={"turn_id": tid}).status_code == 403
    assert client.post(f"{base}/messages", headers=COORD, json={"turn_id": tid, "messages": [{"role": "user", "content": {"text": "x"}}]}).status_code == 409
    assert client.post(f"{base}/messages", headers=COORD, json={"turn_id": "turn-stale", "messages": []}).status_code == 409
    assert client.get("/api/sessions", headers=COORD).status_code == 401
    assert client.post("/api/coordinator/claim", headers=admin).status_code == 401

    assert client.post(f"{base}/done", headers=COORD, json={"turn_id": tid}).status_code == 200
    assert client.post(f"{base}/messages", headers=COORD, json={"turn_id": tid, "messages": []}).status_code == 409
    assert client.post("/api/coordinator/claim", headers=COORD).json()["turn"] is None


def test_rejection_gives_coordinator_a_new_turn(client, admin):
    sid = new_session(client, admin, "写文档")
    coordinator(client, Script(call("propose_workflow", **PLAN), say("请审阅"))).run_once()
    [plan] = client.get(f"/api/sessions/{sid}", headers=admin).json()["plans"].values()

    session = client.post(f"/api/plans/{plan['id']}/reject", headers=admin, json={"reason": "先不要动密钥"}).json()
    assert session["plans"][plan["id"]]["status"] == "rejected"
    assert client.post(f"/api/plans/{plan['id']}/approve", headers=admin).status_code == 409

    script = Script(say("好的，去掉密钥任务。"))
    coordinator(client, script).run_once()
    notice = script.seen[0][-1]["content"]
    assert notice.startswith("[系统通知] 用户拒绝了计划「发布说明与密钥轮换」。理由：先不要动密钥\n") and "propose_workflow" in notice
    shown = client.get(f"/api/sessions/{sid}", headers=admin).json()["messages"]
    assert not any("propose_workflow" in m["content"].get("text", "") for m in shown if m["role"] == "event")


def test_infeasible_plan_is_rejected_with_reasons(client, admin):
    sid = new_session(client, admin, "x")
    bad = {"name": "bad", "tasks": [{"id": "a", "title": "a", "requires": ["L0"]}, {"id": "b", "title": "b", "requires": ["docs"]}]}
    script = Script(call("propose_workflow", **bad), say("我无法完成"), say("我无法完成"), say("计划提交失败"))
    coordinator(client, script).run_once()
    result = json.loads(script.seen[1][-1]["content"])
    [problem] = result["details"]
    assert "任务 a" in problem["msg"] and "docs" in problem["msg"]
    assert client.get(f"/api/sessions/{sid}", headers=admin).json()["plans"] == {}


def test_session_reports_coordinator_working_and_truncates_title(client, admin):
    sid = new_session(client, admin, "很长的标题" * 20)
    session = client.get(f"/api/sessions/{sid}", headers=admin).json()
    assert len(session["title"]) == 40 and session["title"].endswith("…")
    assert session["coordinator"]["working"] is False
    client.post("/api/coordinator/claim", headers=COORD)
    session = client.get(f"/api/sessions/{sid}", headers=admin).json()
    assert session["coordinator"]["working"] is True and session["coordinator"]["last_seen"]


def test_auto_approve_only_within_limit(tmp_path, admin):
    cfg = server_config(tmp_path, coordinator={"token_env": "COORD_TOKEN", "auto_approve_max_level": "L1"})
    client = TestClient(create_app(cfg))
    sid = new_session(client, admin, "x")
    low = {"name": "low", "tasks": [{"id": "a", "title": "a", "requires": ["docs"]}]}
    with_cmd = {"name": "cmd", "tasks": [{"id": "a", "title": "a", "requires": ["docs"], "acceptance": ["make test"]}]}
    script = Script(
        call("propose_workflow", 1, **low), call("propose_workflow", 2, **PLAN), call("propose_workflow", 3, **with_cmd), say("ok")
    )
    coordinator(client, script).run_once()
    first, second, third = (json.loads(script.seen[i][-1]["content"]) for i in (1, 2, 3))
    assert first["status"] == "approved" and first["workflow_id"]
    assert second["status"] == "pending" and second["workflow_id"] is None
    assert third["status"] == "pending", "plans with acceptance commands always need a human"
    session = client.get(f"/api/sessions/{sid}", headers=admin).json()
    assert any(m["content"].get("text", "").startswith("已自动批准") for m in session["messages"] if m["role"] == "event")


def test_invalid_plan_is_reported_back_to_model(client, admin):
    sid = new_session(client, admin, "x")
    bad = {"name": "bad", "tasks": [{"id": "a", "title": "a", "depends_on": ["missing"]}]}
    good = {"name": "good", "tasks": [{"id": "a", "title": "a", "requires": ["docs"]}]}
    script = Script(
        call("propose_workflow", **bad), say("已修正，请批准"), call("propose_workflow", 2, **good), say("请审阅计划")
    )
    coordinator(client, script).run_once()
    result = json.loads(script.seen[1][-1]["content"])
    assert "工作流不合法" in result["error"] and "missing" in json.dumps(result["details"])
    # Ending the turn after a failed proposal is pushed back to the model instead of reaching the user.
    assert script.seen[2][-1] == {"role": "user", "content": PLAN_NOT_SUBMITTED}
    session = client.get(f"/api/sessions/{sid}", headers=admin).json()
    texts = [m["content"].get("text") for m in session["messages"] if m["role"] == "assistant"]
    assert "已修正，请批准" not in texts and texts[-1] == "请审阅计划"
    assert [p["spec"]["name"] for p in session["plans"].values()] == ["good"]


def test_empty_reply_is_retried(client, admin):
    sid = new_session(client, admin, "你好")
    script = Script(say(""), say("你好，需要做什么？"))
    coordinator(client, script).run_once()
    assert script.seen[1][-1] == {"role": "user", "content": EMPTY_REPLY}
    assert client.get(f"/api/sessions/{sid}", headers=admin).json()["messages"][-1]["content"]["text"] == "你好，需要做什么？"


def test_announced_but_missing_tool_call_is_retried(client, admin):
    sid = new_session(client, admin, "写文档")
    plan = {"name": "doc", "tasks": [{"id": "a", "title": "a", "requires": ["docs"]}]}
    script = Script(say("好的，现在提交工作流计划："), call("propose_workflow", **plan), say("请审阅"))
    coordinator(client, script).run_once()
    assert script.seen[1][-2:] == [
        {"role": "assistant", "content": "好的，现在提交工作流计划："},
        {"role": "user", "content": DANGLING_REPLY},
    ]
    session = client.get(f"/api/sessions/{sid}", headers=admin).json()
    assert len(session["plans"]) == 1 and session["messages"][-1]["content"]["text"] == "请审阅"


def test_model_that_never_fixes_its_plan_is_eventually_shown(client, admin):
    sid = new_session(client, admin, "x")
    bad = {"name": "bad", "tasks": [{"id": "a", "title": "a", "depends_on": ["missing"]}]}
    script = Script(call("propose_workflow", **bad), say("一"), say("二"), say("提交失败：依赖不存在"))
    coordinator(client, script).run_once()
    session = client.get(f"/api/sessions/{sid}", headers=admin).json()
    assert session["messages"][-1]["content"]["text"] == "提交失败：依赖不存在"
    assert session["plans"] == {} and script.replies == []


def test_model_failure_is_reported_and_turn_released(client, admin):
    sid = new_session(client, admin, "x")
    coordinator(client, Script(RuntimeError("model service returned 502"))).run_once()
    session = client.get(f"/api/sessions/{sid}", headers=admin).json()
    last = session["messages"][-1]
    assert last["role"] == "assistant" and last["content"]["error"] and "502" in last["content"]["text"]
    assert session["thinking"] is False


def test_unanswered_tool_calls_are_dropped_from_history():
    history = [
        {"role": "user", "content": {"text": "hi"}},
        {"role": "assistant", "content": {"text": "", "tool_calls": [{"id": "c1", "name": "list_agents", "arguments": "{}"}]}},
        {"role": "tool", "content": {"tool_call_id": "c1", "name": "list_agents", "content": "{}"}},
        {"role": "assistant", "content": {"text": "", "tool_calls": [{"id": "c2", "name": "list_agents", "arguments": "{}"}]}},
        {"role": "plan", "content": {"plan_id": "p"}},
        {"role": "event", "content": {"text": "done"}},
    ]
    msgs = to_chat_messages(history)
    assert [m["role"] for m in msgs] == ["user", "assistant", "tool", "user"]
    assert msgs[-1]["content"] == "[系统通知] done"


def test_tokens_must_be_distinct(tmp_path, monkeypatch):
    monkeypatch.setenv("COORD_TOKEN", "admin-secret")
    with pytest.raises(RuntimeError, match="must all be different"):
        create_app(server_config(tmp_path))


def test_existing_database_is_migrated(tmp_path):
    db = tmp_path / "old.db"
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL)")
    con.commit()
    con.close()
    store = Store(db)
    cols = {r["name"] for r in store.query("PRAGMA table_info(workflows)")}
    assert "session_id" in cols
