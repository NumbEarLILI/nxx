import json

import pytest
import yaml
from fastapi.testclient import TestClient

from conductor.server import create_app

from conftest import make_runner, server_config

ADMIN = {"Authorization": "Bearer admin-secret"}


@pytest.fixture
def setup(tmp_path):
    cfg = server_config(tmp_path)
    path = tmp_path / "server.yaml"
    path.write_text("# 注释会原样保留\n" + yaml.safe_dump(cfg.model_dump(mode="json"), allow_unicode=True), encoding="utf-8")
    return TestClient(create_app(cfg, config_path=path)), path


def load(client):
    src = client.get("/api/config/source", headers=ADMIN).json()
    return src, yaml.safe_load(src["text"])


def save(client, src, data, ack=False, text=None):
    body = {"text": text or yaml.safe_dump(data, allow_unicode=True), "base_sha256": src["sha256"], "acknowledge_warnings": ack}
    return client.put("/api/config/source", headers=ADMIN, json=body)


def test_edit_is_checked_saved_applied_and_audited(setup, tmp_path):
    client, path = setup
    src, data = load(client)
    assert src["editable"] and src["in_sync"]
    data["agents"][1]["max_concurrency"] = 5

    check = client.post("/api/config/check", headers=ADMIN, json={"text": yaml.safe_dump(data)}).json()
    assert check["ok"] and check["changes"] == ["修改 agents.claude-code.max_concurrency：2 → 5"] and check["warnings"] == []

    assert client.put("/api/config/source", headers=ADMIN, json={"text": yaml.safe_dump(data), "base_sha256": "stale"}).status_code == 409
    text = "# 我的注释\n" + yaml.safe_dump(data)
    resp = save(client, src, data, text=text)
    assert resp.status_code == 200, resp.text
    assert path.read_text(encoding="utf-8") == text
    assert {a["id"]: a["max_concurrency"] for a in client.get("/api/overview", headers=ADMIN).json()["agents"]}["claude-code"] == 5
    [backup] = (tmp_path / "server" / "config-history").iterdir()
    assert backup.read_text(encoding="utf-8").startswith("# 注释会原样保留")
    [entry] = [a for a in client.get("/api/audit", headers=ADMIN).json() if a["action"] == "config.update"]
    assert entry["actor"] == "admin" and entry["detail"]["changes"] == check["changes"]
    assert client.get("/api/config/source", headers=ADMIN).json()["in_sync"]


def test_weakening_changes_need_acknowledgement(setup):
    client, _ = setup
    src, data = load(client)
    data["zones"]["trusted"]["sealed"] = False
    data["classification"]["paths"] = []
    data["coordinator"]["auto_approve_max_level"] = "L1"
    warnings = client.post("/api/config/check", headers=ADMIN, json={"text": yaml.safe_dump(data)}).json()["warnings"]
    assert any("trusted 不再是只进不出" in w for w in warnings)
    assert any("删除了路径规则 secrets/**" in w for w in warnings)
    assert any("自动执行" in w for w in warnings)
    assert save(client, src, data).status_code == 409
    assert save(client, src, data, ack=True).status_code == 200
    assert client.get("/api/overview", headers=ADMIN).json()["zones"][0]["sealed"] is False


@pytest.mark.parametrize(
    "mutate, problem",
    [
        (lambda d: d.update(data_dir="/elsewhere"), "data_dir"),
        (lambda d: d["zones"]["general"].update(token_env="ADMIN_TOKEN"), "token_env"),
        (lambda d: d.update(coordinator=None), "coordinator"),
        (lambda d: d["classification"]["content"].append({"name": "bad", "pattern": "(", "level": "L3"}), "正则无效"),
        (lambda d: d["zones"].update(lab={"clearance": "L1", "token_env": "PATH"}), "_TOKEN"),
        (lambda d: d["zones"].update(lab={"clearance": "L1", "token_env": "SHORT_TOKEN"}), "太短"),
        (lambda d: d["zones"].update(lab={"clearance": "L1", "token_env": "DUP_TOKEN"}), "相同"),
        (lambda d: d["agents"].append({"id": "x", "zone": "nowhere"}), "unknown zone"),
    ],
)
def test_unsafe_or_invalid_edits_are_rejected(setup, monkeypatch, mutate, problem):
    monkeypatch.setenv("SHORT_TOKEN", "short")
    monkeypatch.setenv("DUP_TOKEN", "general-secret")
    client, path = setup
    before = path.read_text(encoding="utf-8")
    src, data = load(client)
    mutate(data)
    resp = save(client, src, data, ack=True)
    assert resp.status_code == 422 and problem in json.dumps(resp.json(), ensure_ascii=False)
    assert path.read_text(encoding="utf-8") == before


def test_new_zone_and_trigger_work_without_restart(setup, monkeypatch, tmp_path):
    monkeypatch.setenv("LAB_ZONE_TOKEN", "lab-token-0123456789")
    monkeypatch.setenv("CI_HOOK_SECRET", "ci-hook-0123456789ab")
    client, _ = setup
    src, data = load(client)
    data["zones"]["lab"] = {"clearance": "L0", "token_env": "LAB_ZONE_TOKEN"}
    data["agents"].append({"id": "lab-bot", "zone": "lab", "capabilities": ["code"]})
    data["triggers"].append({"name": "ci", "secret_env": "CI_HOOK_SECRET", "workflow": {"name": "ci", "tasks": [{"id": "a", "title": "a"}]}})
    assert save(client, src, data).status_code == 409
    assert save(client, src, data, ack=True).status_code == 200

    lab = {"Authorization": "Bearer lab-token-0123456789"}
    assert client.post("/api/runner/claim", headers=lab, json={"agents": [{"agent_id": "lab-bot"}]}).status_code == 200
    hook = client.post("/api/hooks/ci", headers={"X-Conductor-Token": "ci-hook-0123456789ab"}, json={})
    assert hook.status_code == 201, hook.text


def test_agent_with_running_task_cannot_be_removed(setup, tmp_path):
    client, _ = setup
    client.post("/api/workflows", headers=ADMIN, content=json.dumps({"name": "w", "tasks": [{"id": "a", "title": "a", "requires": ["docs"]}]}))
    runner = make_runner(client, tmp_path, "general", "claude-code")
    assert runner.claim()
    src, data = load(client)
    data["agents"] = [a for a in data["agents"] if a["id"] != "claude-code"]
    resp = save(client, src, data, ack=True)
    assert resp.status_code == 422 and "claude-code" in resp.text


def test_editing_disabled_without_config_file(client):
    assert client.get("/api/config/source", headers=ADMIN).json() == {"editable": False, "path": None}
    assert client.put("/api/config/source", headers=ADMIN, json={"text": "x"}).status_code == 409


def test_yaml_errors_are_reported_in_chinese_with_line(setup):
    client, _ = setup
    r = client.post("/api/config/check", headers=ADMIN, json={"text": "data_dir: x\nmax_attempts 2\nzones: {}\n"}).json()
    assert not r["ok"] and r["problems"] == ["YAML 格式错误，第 2 行第 1 列附近：缺少冒号“:”"]
