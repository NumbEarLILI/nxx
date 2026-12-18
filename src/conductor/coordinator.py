"""Main agent: talks with the user and dispatches work to other agents.

Runs as its own process (normally in the trusted zone, next to the private
model service). It pulls conversation turns from the orchestrator, runs a
tool-calling loop against an OpenAI-compatible chat completions endpoint and
acts only through the orchestrator's coordinator API.
"""

from __future__ import annotations

import json
import logging
import os
import signal
import threading
import time
from typing import Any, Callable

import httpx
from pydantic import BaseModel, Field

from .policy import redact_text

log = logging.getLogger("conductor.coordinator")

REPORT_INTERVAL = 60.0

LLM = Callable[[list[dict[str, Any]], list[dict[str, Any]]], dict[str, Any]]


class ModelConfig(BaseModel):
    base_url: str
    model: str
    api_key_env: str | None = None
    temperature: float = 0.2
    timeout: float = 300
    extra_body: dict[str, Any] = Field(default_factory=dict)


class CoordinatorConfig(BaseModel):
    server: str
    token_env: str
    model: ModelConfig
    poll_interval: float = 2.0
    max_steps: int = 16
    artifact_chars: int = 20000
    instructions: str = ""


TASK_SCHEMA = {
    "type": "object",
    "properties": {
        "id": {"type": "string", "description": "任务标识，字母数字和 - _ .，工作流内唯一"},
        "title": {"type": "string", "description": "一句话说明要做什么"},
        "description": {"type": "string", "description": "执行该任务的 agent 能看到的全部要求，必须自包含"},
        "requires": {"type": "array", "items": {"type": "string"}, "description": "需要的能力"},
        "depends_on": {"type": "array", "items": {"type": "string"}, "description": "上游任务 id；默认把上游产物传给本任务"},
        "inputs": {"type": "array", "items": {"type": "string"}, "description": "可选；只排序不传产物时设为 []"},
        "level": {"type": "string", "enum": ["L0", "L1", "L2", "L3"], "description": "敏感级别，系统只会上调"},
        "paths": {"type": "array", "items": {"type": "string"}, "description": "会涉及的文件路径，用于敏感判定"},
        "workspace": {
            "type": "object",
            "properties": {
                "type": {"type": "string", "enum": ["none", "git", "dir"]},
                "source": {"type": "string"},
                "ref": {"type": "string"},
            },
            "required": ["type"],
        },
        "acceptance": {"type": "array", "items": {"type": "string"}, "description": "完成后在工作区执行的验收命令"},
    },
    "required": ["id", "title"],
}

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "list_agents",
            "description": "列出可调度的 agent、所在区域、能力、当前负载和执行器是否在线。",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "propose_workflow",
            "description": "提交一个工作流计划。计划需要用户在界面上批准后才会执行，返回每个任务被判定的敏感级别。",
            "parameters": {
                "type": "object",
                "properties": {
                    "name": {"type": "string", "description": "工作流名称"},
                    "explanation": {"type": "string", "description": "给用户看的计划说明：为什么这样拆分"},
                    "tasks": {"type": "array", "items": TASK_SCHEMA},
                },
                "required": ["name", "tasks"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_workflow",
            "description": "查看本对话中某个工作流的状态、每个任务的执行者、产物列表、错误和输出摘要。",
            "parameters": {"type": "object", "properties": {"workflow_id": {"type": "string"}}, "required": ["workflow_id"]},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_artifact",
            "description": "读取普通任务的一个产物文件（文本）。只进不出区域的任务没有可读产物。",
            "parameters": {
                "type": "object",
                "properties": {"workflow_id": {"type": "string"}, "task_id": {"type": "string"}, "name": {"type": "string"}},
                "required": ["workflow_id", "task_id", "name"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "cancel_workflow",
            "description": "取消本对话中一个正在运行的工作流。",
            "parameters": {"type": "object", "properties": {"workflow_id": {"type": "string"}}, "required": ["workflow_id"]},
        },
    },
]

SYSTEM_PROMPT = """你是 conductor 的主 agent，负责和用户对话，并把工作拆分给其他 agent 完成。你自己不直接写代码或文档，而是通过工具调度其他 agent。

## 可用的区域和 agent
{catalog}

## 工作方式
1. 先弄清用户的目标；关键信息不足时先提问，不要猜。
2. 需要动手时，调用 propose_workflow 提交工作流计划：拆成若干任务，每个任务的 title 和 description 是执行它的 agent 能看到的全部信息，必须自包含；用 requires 指定能力；用 depends_on 表达先后顺序和产物传递。能并行的任务不要串起来。
3. 计划要用户在界面上批准后才执行（除非返回结果显示已自动批准）。提交后用一两句话说明计划要点，请用户审阅，然后结束本轮，不要等待。
4. 工作流结束时你会收到以“[系统通知]”开头的消息。用 get_workflow、read_artifact 查看普通任务的结果，向用户汇报要点；需要的话再提出下一步计划。
5. 计划被拒绝时，按用户的理由修改后重新提交。
6. 以“[系统通知]”或“[系统]”开头的消息来自系统而不是用户；你的回复里不要写这些前缀，也不要替用户作答。

## 安全规则（必须遵守）
- 敏感级别：L0 公开 < L1 内部 < L2 机密 < L3 绝密。涉及密钥、密码、生产环境、客户数据、签名算法等内容的任务，设置 level: L3，或在 paths 中列出相关路径。系统还会自动判定，只会上调。
- 交给普通区 agent 的任务里，绝不能写入用户在对话中提到的敏感信息（密钥、密码、内部地址、客户数据等）。需要这类信息的工作，整体交给可信区任务。
- 只有标注了“只进不出区域，结果不可读取”的任务，你才看不到内容；不要安排其他任务去转述它们的结果，用户想看时告诉他该任务的结果保存在可信区执行器本地。其他任务的产物都可以用 read_artifact 读取，汇报前先读。
- workspace.source 只能使用用户明确给出的路径。

用中文回答，简洁直接。
{instructions}"""


PLAN_NOT_SUBMITTED = (
    "[系统] 你最近一次调用 propose_workflow 失败了，计划没有提交，用户界面上看不到任何计划。"
    "请根据错误信息修正后再次调用 propose_workflow；确实无法修正时，如实告诉用户计划提交失败及原因。"
)
EVENT_HINTS = {
    "plan_rejected": "\n请按理由修改后重新调用 propose_workflow 提交新计划；理由不清楚时先向用户提问。",
    "workflow_finished": "\n请用 get_workflow / read_artifact 查看普通任务的结果，再向用户汇报。",
}
DANGLING_REPLY = "[系统] 你说要执行下一步，但没有实际调用工具。需要的话现在就调用；否则直接给用户完整的回复。"
EMPTY_REPLY = "[系统] 你的上一条回复是空的（工具调用格式可能有误）。请重新回复用户，或用正确的格式调用工具。"


class Coordinator:
    def __init__(self, cfg: CoordinatorConfig, client: httpx.Client | None = None, llm: LLM | None = None):
        self.cfg = cfg
        token = os.environ.get(cfg.token_env, "")
        if not token:
            raise RuntimeError(f"environment variable {cfg.token_env} is not set")
        self.http = client or httpx.Client(base_url=cfg.server, timeout=60)
        self.http.headers["Authorization"] = f"Bearer {token}"
        self.llm = llm or OpenAICompatible(cfg.model)
        self._stop = threading.Event()
        self._reported_at = float("-inf")

    def report(self) -> dict[str, Any]:
        m = self.cfg.model
        return {
            "base_url": redact_text(m.base_url),
            "model": m.model,
            "api_key_env": m.api_key_env,
            "temperature": m.temperature,
            "timeout": m.timeout,
            "max_steps": self.cfg.max_steps,
            "poll_interval": self.cfg.poll_interval,
            "artifact_chars": self.cfg.artifact_chars,
            "instructions": self.cfg.instructions,
        }

    # ------------------------------------------------------------ loop

    def run_forever(self) -> None:
        signal.signal(signal.SIGTERM, lambda *_: self._stop.set())
        while not self._stop.is_set():
            try:
                if self.run_once():
                    continue
            except httpx.HTTPError as exc:
                log.warning("coordinator loop error: %s", exc)
            self._stop.wait(self.cfg.poll_interval)

    def run_once(self) -> bool:
        due = time.monotonic() - self._reported_at > REPORT_INTERVAL
        resp = self.http.post("/api/coordinator/claim", json={"report": self.report()} if due else {})
        resp.raise_for_status()
        if due:
            self._reported_at = time.monotonic()
        turn = resp.json()["turn"]
        if not turn:
            return False
        self.handle_turn(turn)
        return True

    def handle_turn(self, turn: dict[str, Any]) -> None:
        sid, turn_id = turn["session_id"], turn["turn_id"]
        log.info("turn %s for session %s", turn_id, sid)
        try:
            messages = [{"role": "system", "content": self._system_prompt()}, *to_chat_messages(turn["messages"])]
            plan_failed, nudges = False, 0
            for _ in range(self.cfg.max_steps):
                reply = self.llm(messages, TOOLS)
                calls = reply.get("tool_calls") or []
                text = (reply.get("content") or "").strip()
                dangling = text.endswith((":", "："))
                if not calls and (plan_failed or not text or dangling) and nudges < 2:
                    # Weaker models often announce a fix or a tool call ("提交计划：") without making it,
                    # or emit a malformed tool call that the endpoint drops, leaving an empty reply.
                    nudges += 1
                    nudge = PLAN_NOT_SUBMITTED if plan_failed else DANGLING_REPLY if dangling else EMPTY_REPLY
                    if text:
                        messages.append(assistant_message(text, []))
                    messages.append({"role": "user", "content": nudge})
                    continue
                if not calls:
                    self._post(sid, turn_id, [{"role": "assistant", "content": {"text": text or "（没有回复内容）"}}])
                    break
                stored_calls = [
                    {"id": c["id"], "name": c["function"]["name"], "arguments": c["function"].get("arguments") or "{}"} for c in calls
                ]
                self._post(sid, turn_id, [{"role": "assistant", "content": {"text": text, "tool_calls": stored_calls}}])
                messages.append(assistant_message(text, stored_calls))
                for call in stored_calls:
                    result = self._run_tool(sid, turn_id, call["name"], call["arguments"])
                    if call["name"] == "propose_workflow":
                        plan_failed = _is_error(result)
                    self._post(sid, turn_id, [{"role": "tool", "content": {"tool_call_id": call["id"], "name": call["name"], "content": result}}])
                    messages.append({"role": "tool", "tool_call_id": call["id"], "content": result})
            else:
                self._post(sid, turn_id, [{"role": "assistant", "content": {"text": "本轮工具调用次数已达上限，请告诉我是否继续。"}}])
        except Exception as exc:
            log.exception("turn %s failed", turn_id)
            try:
                self._post(sid, turn_id, [{"role": "assistant", "content": {"text": f"主 agent 出错了：{type(exc).__name__}: {exc}", "error": True}}])
            except httpx.HTTPError:
                pass
        finally:
            try:
                self.http.post(f"/api/coordinator/sessions/{sid}/done", json={"turn_id": turn_id}).raise_for_status()
            except httpx.HTTPError as exc:
                log.warning("could not close turn %s: %s", turn_id, exc)

    # ------------------------------------------------------------ tools

    def _run_tool(self, sid: str, turn_id: str, name: str, raw_args: str) -> str:
        try:
            args = json.loads(raw_args or "{}")
            if not isinstance(args, dict):
                raise ValueError("arguments must be a JSON object")
        except ValueError as exc:
            return _json({"error": f"参数不是合法的 JSON 对象：{exc}"})
        base = f"/api/coordinator/sessions/{sid}"
        try:
            if name == "list_agents":
                return _json(self._catalog())
            if name == "propose_workflow":
                body = {
                    "turn_id": turn_id,
                    "workflow": {"name": args.get("name", ""), "tasks": args.get("tasks", [])},
                    "explanation": args.get("explanation", ""),
                }
                resp = self.http.post(f"{base}/plans", json=body)
                if resp.status_code == 422:
                    return _json(
                        {"error": "工作流不合法，计划没有提交，用户看不到它。请按 details 修正后重新调用 propose_workflow", "details": resp.json().get("detail")}
                    )
                resp.raise_for_status()
                result = resp.json()
                result["next"] = (
                    "已自动批准并开始执行。" if result["status"] == "approved" else "等待用户在界面上批准。请简要说明计划并结束本轮。"
                )
                return _json(result)
            if name == "get_workflow":
                resp = self.http.get(f"{base}/workflows/{args['workflow_id']}", params={"turn_id": turn_id})
                resp.raise_for_status()
                return _json(compact_workflow(resp.json()))
            if name == "read_artifact":
                path = f"{base}/workflows/{args['workflow_id']}/tasks/{args['task_id']}/artifacts/{args['name']}"
                resp = self.http.get(path, params={"turn_id": turn_id})
                resp.raise_for_status()
                try:
                    text = resp.content.decode("utf-8")
                except UnicodeDecodeError:
                    return _json({"error": "二进制文件，无法以文本读取", "size": len(resp.content)})
                if len(text) > self.cfg.artifact_chars:
                    text = text[: self.cfg.artifact_chars] + f"\n…（已截断，共 {len(text)} 字符）"
                return text
            if name == "cancel_workflow":
                resp = self.http.post(f"{base}/workflows/{args['workflow_id']}/cancel", json={"turn_id": turn_id})
                resp.raise_for_status()
                return _json({"status": resp.json()["status"]})
            return _json({"error": f"未知工具 {name}"})
        except KeyError as exc:
            return _json({"error": f"缺少参数 {exc}"})
        except httpx.HTTPStatusError as exc:
            detail = exc.response.text[:500]
            return _json({"error": f"请求被拒绝（{exc.response.status_code}）：{detail}"})

    def _catalog(self) -> dict[str, Any]:
        resp = self.http.get("/api/coordinator/catalog")
        resp.raise_for_status()
        return resp.json()

    def _system_prompt(self) -> str:
        cat = self._catalog()
        zones = {z["name"]: z for z in cat["zones"]}
        lines = []
        for z in cat["zones"]:
            sealed = "，只进不出（结果不出区）" if z["sealed"] else ""
            lines.append(f"- {z['name']} 区：最高处理 {z['clearance']}，最低接收 {z['min_level']}{sealed}")
        for a in cat["agents"]:
            z = zones[a["zone"]]
            lines.append(f"- agent {a['id']}（{a['zone']} 区，最高 {z['clearance']}；能力：{', '.join(a['capabilities']) or '无'}）")
        return SYSTEM_PROMPT.format(catalog="\n".join(lines), instructions=self.cfg.instructions)

    def _post(self, sid: str, turn_id: str, messages: list[dict[str, Any]]) -> None:
        self.http.post(f"/api/coordinator/sessions/{sid}/messages", json={"turn_id": turn_id, "messages": messages}).raise_for_status()


# ---------------------------------------------------------------- message conversion


def assistant_message(text: str, calls: list[dict[str, Any]]) -> dict[str, Any]:
    msg: dict[str, Any] = {"role": "assistant", "content": text or None}
    if calls:
        msg["tool_calls"] = [
            {"id": c["id"], "type": "function", "function": {"name": c["name"], "arguments": c["arguments"]}} for c in calls
        ]
    return msg


def to_chat_messages(history: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Convert stored conversation rows to chat-completions messages.

    Tool calls whose results were never stored (e.g. the process died mid-turn)
    are dropped, because most endpoints reject unanswered tool calls.
    """
    answered = {m["content"].get("tool_call_id") for m in history if m["role"] == "tool"}
    out: list[dict[str, Any]] = []
    known_calls: set[str] = set()
    for m in history:
        c = m["content"]
        if m["role"] == "user":
            out.append({"role": "user", "content": c["text"]})
        elif m["role"] == "event":
            out.append({"role": "user", "content": f"[系统通知] {c['text']}{EVENT_HINTS.get(c.get('kind'), '')}"})
        elif m["role"] == "assistant":
            calls = [tc for tc in c.get("tool_calls") or [] if tc["id"] in answered]
            if not calls and not c.get("text"):
                continue
            known_calls.update(tc["id"] for tc in calls)
            out.append(assistant_message(c.get("text", ""), calls))
        elif m["role"] == "tool" and c.get("tool_call_id") in known_calls:
            out.append({"role": "tool", "tool_call_id": c["tool_call_id"], "content": c["content"]})
    return out


def compact_workflow(wf: dict[str, Any]) -> dict[str, Any]:
    tasks = []
    for t in wf["tasks"]:
        item = {
            "id": t["id"],
            "title": t["title"],
            "status": t["status"],
            "level": t["level"],
            "agent": f"{t['agent_id']}@{t['zone']}" if t["agent_id"] else None,
        }
        if t["sealed"]:
            item["note"] = t.get("note", "只进不出区域，结果不可读取")
        else:
            item["artifacts"] = t["artifacts"]
            if t.get("summary"):
                item["summary"] = t["summary"][-2000:]
        if t.get("error"):
            item["error"] = t["error"][:1000]
        tasks.append(item)
    return {"id": wf["id"], "name": wf["name"], "status": wf["status"], "tasks": tasks}


def _json(data: Any) -> str:
    return json.dumps(data, ensure_ascii=False)


def _is_error(result: str) -> bool:
    try:
        data = json.loads(result)
    except ValueError:
        return False
    return isinstance(data, dict) and "error" in data


# ---------------------------------------------------------------- model client


class OpenAICompatible:
    def __init__(self, cfg: ModelConfig):
        self.cfg = cfg
        headers = {}
        if cfg.api_key_env:
            key = os.environ.get(cfg.api_key_env, "")
            if not key:
                raise RuntimeError(f"environment variable {cfg.api_key_env} is not set")
            headers["Authorization"] = f"Bearer {key}"
        self.http = httpx.Client(base_url=cfg.base_url.rstrip("/"), headers=headers, timeout=cfg.timeout)

    def __call__(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]]) -> dict[str, Any]:
        body = {
            "model": self.cfg.model,
            "messages": messages,
            "tools": tools,
            "tool_choice": "auto",
            "temperature": self.cfg.temperature,
            **self.cfg.extra_body,
        }
        resp = self.http.post("/chat/completions", json=body)
        if resp.status_code >= 400:
            raise RuntimeError(f"model service returned {resp.status_code}: {resp.text[:500]}")
        return resp.json()["choices"][0]["message"]
