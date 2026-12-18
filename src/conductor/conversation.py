"""Conversations between the user and the main agent (coordinator).

The orchestrator stays model-free: it only stores the conversation, hands
"turns" to the coordinator process, and enforces that the coordinator can
propose work but never start it on its own (unless auto-approval is enabled
for low levels) and can only see workflows of the session it is serving.
"""

from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from .errors import Conflict, Invalid, NotFound, PolicyError
from .levels import rank
from .models import WorkflowSpec, topo_order
from .policy import can_execute, classify_workflow
from .store import new_id

if TYPE_CHECKING:
    from .models import ServerConfig
    from .store import Store

DEFAULT_TITLE = "新对话"
HISTORY_LIMIT = 300
COORDINATOR_ROLES = {"assistant", "tool"}


class ConversationMixin:
    cfg: "ServerConfig"
    store: "Store"
    artifact_dir: Path
    coordinator_seen: float | None

    # ------------------------------------------------------------ user side

    def create_session(self, actor: str, title: str | None = None) -> dict[str, Any]:
        sid = new_id("chat")
        now = time.time()
        with self.store.tx() as db:
            db.execute(
                "INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
                (sid, (title or DEFAULT_TITLE)[:60], now, now),
            )
            self.store.audit(db, actor, "session.create", session_id=sid)
        return self.session(sid)

    def sessions(self, limit: int = 100) -> list[dict[str, Any]]:
        rows = self.store.query(
            "SELECT s.id, s.title, s.updated_at, s.created_at,"
            " (SELECT COUNT(*) FROM plans p WHERE p.session_id = s.id AND p.status = 'pending') AS pending_plans"
            " FROM sessions s ORDER BY s.updated_at DESC LIMIT ?",
            (limit,),
        )
        now = time.time()
        for r in rows:
            r["thinking"] = self._thinking(r["id"], now)
        return rows

    def session(self, sid: str) -> dict[str, Any]:
        sess = self.store.one("SELECT id, title, pending_turn, turn_lease_expires, created_at, updated_at FROM sessions WHERE id = ?", (sid,))
        if not sess:
            raise NotFound(sid)
        now = time.time()
        messages = self._messages(sid)
        plans = {p["id"]: p for p in self._plans(sid)}
        workflows = {
            w["id"]: w
            for w in self.store.query("SELECT id, name, status FROM workflows WHERE session_id = ?", (sid,))
        }
        return {
            "id": sess["id"],
            "title": sess["title"],
            "created_at": sess["created_at"],
            "updated_at": sess["updated_at"],
            "thinking": self._thinking(sid, now),
            "messages": messages,
            "plans": plans,
            "workflows": workflows,
            "coordinator": {
                "configured": self.cfg.coordinator is not None,
                "last_seen": self.coordinator_seen,
                "working": bool(sess["turn_lease_expires"] and sess["turn_lease_expires"] > now),
                "auto_approve_max_level": self.cfg.coordinator.auto_approve_max_level if self.cfg.coordinator else None,
            },
            "now": now,
        }

    def post_user_message(self, sid: str, text: str, actor: str) -> dict[str, Any]:
        text = text.strip()
        if not text:
            raise Conflict("message is empty")
        now = time.time()
        with self.store.tx() as db:
            sess = db.execute("SELECT title FROM sessions WHERE id = ?", (sid,)).fetchone()
            if not sess:
                raise NotFound(sid)
            self._add_message(db, sid, "user", {"text": text}, now)
            if sess["title"] == DEFAULT_TITLE:
                first = text.splitlines()[0]
                db.execute("UPDATE sessions SET title = ? WHERE id = ?", (first if len(first) <= 40 else first[:39] + "…", sid))
            db.execute("UPDATE sessions SET pending_turn = 1 WHERE id = ?", (sid,))
            self.store.audit(db, actor, "session.message", session_id=sid)
        return self.session(sid)

    def approve_plan(self, plan_id: str, actor: str) -> dict[str, Any]:
        with self.store.tx() as db:
            plan = self._pending_plan(db, plan_id)
            self._start_plan(db, plan, actor)
        return self.session(plan["session_id"])

    def reject_plan(self, plan_id: str, actor: str, reason: str) -> dict[str, Any]:
        now = time.time()
        with self.store.tx() as db:
            plan = self._pending_plan(db, plan_id)
            reason = reason.strip()
            db.execute(
                "UPDATE plans SET status = 'rejected', decided_by = ?, reason = ?, updated_at = ? WHERE id = ?",
                (actor, reason, now, plan_id),
            )
            text = f"用户拒绝了计划「{json.loads(plan['spec'])['name']}」。" + (f"理由：{reason}" if reason else "未填写理由。")
            self._add_message(db, plan["session_id"], "event", {"kind": "plan_rejected", "plan_id": plan_id, "text": text}, now)
            db.execute("UPDATE sessions SET pending_turn = 1 WHERE id = ?", (plan["session_id"],))
            self.store.audit(db, actor, "plan.reject", plan_id=plan_id, session_id=plan["session_id"], reason=reason)
        return self.session(plan["session_id"])

    # ------------------------------------------------------------ coordinator side

    def coordinator_claim(self) -> dict[str, Any] | None:
        assert self.cfg.coordinator is not None
        now = time.time()
        self.coordinator_seen = now
        with self.store.tx() as db:
            row = db.execute(
                "SELECT id FROM sessions WHERE (pending_turn = 1 AND (turn_lease_expires IS NULL OR turn_lease_expires < ?))"
                " OR (turn_lease_expires IS NOT NULL AND turn_lease_expires < ?) ORDER BY updated_at LIMIT 1",
                (now, now),
            ).fetchone()
            if not row:
                return None
            turn_id = new_id("turn")
            db.execute(
                "UPDATE sessions SET pending_turn = 0, turn_id = ?, turn_lease_expires = ? WHERE id = ?",
                (turn_id, now + self.cfg.coordinator.turn_lease_seconds, row["id"]),
            )
        return {"session_id": row["id"], "turn_id": turn_id, "messages": self._messages(row["id"], for_agent=True)}

    def coordinator_post(self, sid: str, turn_id: str, messages: list[dict[str, Any]]) -> None:
        now = time.time()
        with self.store.tx() as db:
            self._turn(db, sid, turn_id, now)
            for m in messages:
                if m.get("role") not in COORDINATOR_ROLES or not isinstance(m.get("content"), dict):
                    raise Conflict(f"coordinator may only post {sorted(COORDINATOR_ROLES)} messages with object content")
                self._add_message(db, sid, m["role"], m["content"], now)

    def coordinator_propose(self, sid: str, turn_id: str, spec: WorkflowSpec, explanation: str) -> dict[str, Any]:
        assert self.cfg.coordinator is not None
        levels = classify_workflow(spec.tasks, self.cfg.classification)
        routes = self._routes(spec, {tid: c.level for tid, c in levels.items()})
        problems = []
        for task in spec.tasks:
            if not routes[task.id]:
                caps = sorted({c for a in self.cfg.agents for c in a.capabilities})
                problems.append(
                    f"任务 {task.id} 没有能执行它的 agent（级别 {levels[task.id].level}，需要能力 {task.requires}）。"
                    f"requires 只能从这些能力中选：{caps}；也检查级别是否超出所有区域的上限。"
                )
        if problems:
            raise Invalid(*problems)
        level_view = {tid: {"level": c.level, "reasons": c.reasons, "zones": routes[tid]} for tid, c in levels.items()}
        now = time.time()
        plan_id = new_id("plan")
        with self.store.tx() as db:
            self._turn(db, sid, turn_id, now)
            db.execute(
                "INSERT INTO plans (id, session_id, spec, levels, explanation, status, created_at, updated_at)"
                " VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
                (plan_id, sid, spec.model_dump_json(), json.dumps(level_view, ensure_ascii=False), explanation, now, now),
            )
            self._add_message(db, sid, "plan", {"plan_id": plan_id}, now)
            self.store.audit(db, "coordinator", "plan.propose", plan_id=plan_id, session_id=sid, levels={k: v["level"] for k, v in level_view.items()})
            limit = self.cfg.coordinator.auto_approve_max_level
            workflow_id = None
            # Acceptance commands are model-written shell commands run on runner machines: always ask a human.
            has_commands = any(t.acceptance for t in spec.tasks)
            if limit is not None and not has_commands and all(rank(v["level"]) <= rank(limit) for v in level_view.values()):
                plan = db.execute("SELECT * FROM plans WHERE id = ?", (plan_id,)).fetchone()
                workflow_id = self._start_plan(db, plan, "auto-approve")
        return {
            "plan_id": plan_id,
            "status": "approved" if workflow_id else "pending",
            "workflow_id": workflow_id,
            "levels": level_view,
        }

    def coordinator_workflow(self, sid: str, turn_id: str, wf_id: str) -> dict[str, Any]:
        with self.store.tx() as db:
            self._turn(db, sid, turn_id, time.time())
            self._session_workflow(db, sid, wf_id)
        wf = self.workflow(wf_id)  # type: ignore[attr-defined]
        for t in wf["tasks"]:
            if t["sealed"]:
                t["note"] = "该任务在只进不出区域执行，结果不会离开该区域，无法读取。"
        return wf

    def coordinator_artifact(self, sid: str, turn_id: str, wf_id: str, task_id: str, name: str) -> Path:
        with self.store.tx() as db:
            self._turn(db, sid, turn_id, time.time())
            self._session_workflow(db, sid, wf_id)
            if not db.execute(
                "SELECT 1 FROM artifacts WHERE workflow_id = ? AND task_id = ? AND name = ?", (wf_id, task_id, name)
            ).fetchone():
                raise NotFound(name)
            self.store.audit(db, "coordinator", "artifact.download", workflow_id=wf_id, task_id=task_id, name=name, session_id=sid)
        return self.artifact_dir / wf_id / task_id / name

    def coordinator_cancel(self, sid: str, turn_id: str, wf_id: str) -> dict[str, Any]:
        with self.store.tx() as db:
            self._turn(db, sid, turn_id, time.time())
            self._session_workflow(db, sid, wf_id)
        return self.cancel(wf_id, "coordinator")  # type: ignore[attr-defined]

    def coordinator_done(self, sid: str, turn_id: str) -> None:
        with self.store.tx() as db:
            self._turn(db, sid, turn_id, time.time())
            db.execute("UPDATE sessions SET turn_id = NULL, turn_lease_expires = NULL WHERE id = ?", (sid,))

    # ------------------------------------------------------------ internals

    def _add_message(self, db: sqlite3.Connection, sid: str, role: str, content: dict[str, Any], now: float) -> None:
        db.execute(
            "INSERT INTO messages (session_id, role, content, ts) VALUES (?, ?, ?, ?)",
            (sid, role, json.dumps(content, ensure_ascii=False), now),
        )
        db.execute("UPDATE sessions SET updated_at = ? WHERE id = ?", (now, sid))

    def _messages(self, sid: str, for_agent: bool = False) -> list[dict[str, Any]]:
        rows = self.store.query(
            "SELECT * FROM (SELECT seq, role, content, ts FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq",
            (sid, HISTORY_LIMIT),
        )
        plans = {p["id"]: p for p in self._plans(sid)} if for_agent else {}
        for r in rows:
            r["content"] = json.loads(r["content"])
            if for_agent and r["role"] == "plan":
                p = plans.get(r["content"]["plan_id"])
                if p:
                    r["content"].update(status=p["status"], workflow_id=p["workflow_id"], name=p["spec"]["name"])
        return rows

    def _plans(self, sid: str) -> list[dict[str, Any]]:
        rows = self.store.query("SELECT * FROM plans WHERE session_id = ? ORDER BY created_at", (sid,))
        for r in rows:
            r["spec"] = json.loads(r["spec"])
            r["levels"] = json.loads(r["levels"])
        return rows

    def _thinking(self, sid: str, now: float) -> bool:
        row = self.store.one("SELECT pending_turn, turn_lease_expires FROM sessions WHERE id = ?", (sid,))
        return bool(row and (row["pending_turn"] or (row["turn_lease_expires"] and row["turn_lease_expires"] > now)))

    def _turn(self, db: sqlite3.Connection, sid: str, turn_id: str, now: float) -> None:
        row = db.execute("SELECT turn_id, turn_lease_expires FROM sessions WHERE id = ?", (sid,)).fetchone()
        if not row:
            raise NotFound(sid)
        if row["turn_id"] != turn_id or not row["turn_lease_expires"] or row["turn_lease_expires"] < now:
            raise Conflict("turn is no longer active")
        assert self.cfg.coordinator is not None
        db.execute("UPDATE sessions SET turn_lease_expires = ? WHERE id = ?", (now + self.cfg.coordinator.turn_lease_seconds, sid))

    def _routes(self, spec: WorkflowSpec, levels: dict[str, str]) -> dict[str, list[str]]:
        """Zones each task could be dispatched to, mirroring the claim-time rules."""
        routes: dict[str, list[str]] = {}
        for task in topo_order(spec.tasks):
            sealed_src = {
                routes[s][0] for s in task.input_tasks if len(routes[s]) == 1 and self.cfg.zones[routes[s][0]].sealed
            }
            if len(sealed_src) > 1:
                routes[task.id] = []
                continue
            pinned = sealed_src.pop() if sealed_src else None
            routes[task.id] = sorted(
                {
                    a.zone
                    for a in self.cfg.agents
                    if can_execute(task, levels[task.id], a, a.zone, self.cfg.zones[a.zone], self.cfg.min_level(a.zone), pinned)
                }
            )
        return routes

    @staticmethod
    def _session_workflow(db: sqlite3.Connection, sid: str, wf_id: str) -> None:
        row = db.execute("SELECT session_id FROM workflows WHERE id = ?", (wf_id,)).fetchone()
        if not row:
            raise NotFound(wf_id)
        if row["session_id"] != sid:
            raise PolicyError("the coordinator may only access workflows started from this conversation")

    @staticmethod
    def _pending_plan(db: sqlite3.Connection, plan_id: str) -> sqlite3.Row:
        plan = db.execute("SELECT * FROM plans WHERE id = ?", (plan_id,)).fetchone()
        if not plan:
            raise NotFound(plan_id)
        if plan["status"] != "pending":
            raise Conflict(f"plan is already {plan['status']}")
        return plan

    def _start_plan(self, db: sqlite3.Connection, plan: sqlite3.Row, actor: str) -> str:
        spec = WorkflowSpec.model_validate_json(plan["spec"])
        sid = plan["session_id"]
        wf_id = self._insert_workflow(db, spec, actor, f"chat:{sid}", sid)  # type: ignore[attr-defined]
        now = time.time()
        db.execute(
            "UPDATE plans SET status = 'approved', decided_by = ?, workflow_id = ?, updated_at = ? WHERE id = ?",
            (actor, wf_id, now, plan["id"]),
        )
        who = "已自动批准（所有任务级别都在自动批准范围内）" if actor == "auto-approve" else "用户已批准"
        self._add_message(
            db, sid, "event",
            {"kind": "plan_approved", "plan_id": plan["id"], "workflow_id": wf_id, "text": f"{who}计划「{spec.name}」，工作流 {wf_id} 开始执行。"},
            now,
        )
        self.store.audit(db, actor, "plan.approve", plan_id=plan["id"], session_id=sid, workflow_id=wf_id)
        return wf_id

    def _notify_workflow_finished(self, db: sqlite3.Connection, sid: str, wf_id: str, final: str) -> None:
        name = db.execute("SELECT name FROM workflows WHERE id = ?", (wf_id,)).fetchone()["name"]
        label = {"succeeded": "全部成功", "failed": "失败", "cancelled": "已取消"}.get(final, final)
        lines = [f"工作流「{name}」（{wf_id}）已结束：{label}。"]
        for t in db.execute("SELECT id, spec, status, agent_id, zone, sealed, error FROM tasks WHERE workflow_id = ? ORDER BY rowid", (wf_id,)):
            title = json.loads(t["spec"])["title"]
            where = f"，{t['agent_id']}@{t['zone']}" if t["agent_id"] else ""
            line = f"- {t['id']}「{title}」：{t['status']}{where}"
            if t["sealed"]:
                line += "（只进不出区域，结果不可读取）"
            else:
                names = [r[0] for r in db.execute("SELECT name FROM artifacts WHERE workflow_id = ? AND task_id = ? ORDER BY name", (wf_id, t["id"]))]
                if names:
                    line += f"，产物：{', '.join(names)}"
                if t["error"]:
                    line += f"，错误：{t['error'][:300]}"
            lines.append(line)
        now = time.time()
        self._add_message(db, sid, "event", {"kind": "workflow_finished", "workflow_id": wf_id, "status": final, "text": "\n".join(lines)}, now)
        db.execute("UPDATE sessions SET pending_turn = 1 WHERE id = ?", (sid,))
