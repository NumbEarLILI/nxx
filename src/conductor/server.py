from __future__ import annotations

import hmac
import time
import json
from pathlib import Path
from typing import Any

import yaml
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError

from . import triggers
from .engine import Conflict, Engine, Invalid, NotFound, PolicyError
from .models import CoordinatorReport, RunnerReport, ServerConfig, WorkflowSpec

UI_DIR = Path(__file__).with_name("ui")


class Offer(BaseModel):
    agent_id: str
    slots: int = 1


class ClaimRequest(BaseModel):
    agents: list[Offer]
    report: RunnerReport | None = None


class CoordinatorClaim(BaseModel):
    report: CoordinatorReport | None = None


class Event(BaseModel):
    kind: str = "log"
    text: str
    ts: float | None = None


class HeartbeatRequest(BaseModel):
    events: list[Event] = Field(default_factory=list)


class CompleteRequest(BaseModel):
    status: str
    exit_code: int | None = None
    summary: str | None = None
    error: str | None = None


class NewSession(BaseModel):
    title: str | None = None


class UserMessage(BaseModel):
    text: str


class RejectPlan(BaseModel):
    reason: str = ""


class Turn(BaseModel):
    turn_id: str


class CoordinatorMessages(Turn):
    messages: list[dict[str, Any]]


class Proposal(Turn):
    workflow: dict[str, Any]
    explanation: str = ""


def _register_chat_routes(app: FastAPI, engine: Engine, admin: Any, coordinator: Any, parse_workflow: Any) -> None:
    # ---------------------------------------------------------------- user (admin token)

    @app.get("/api/sessions")
    def list_sessions(_: str = Depends(admin)) -> list[dict[str, Any]]:
        return engine.sessions()

    @app.post("/api/sessions")
    def create_session(req: NewSession, actor: str = Depends(admin)) -> dict[str, Any]:
        return engine.create_session(actor, req.title)

    @app.get("/api/sessions/{sid}")
    def get_session(sid: str, _: str = Depends(admin)) -> dict[str, Any]:
        return engine.session(sid)

    @app.post("/api/sessions/{sid}/messages")
    def post_message(sid: str, req: UserMessage, actor: str = Depends(admin)) -> dict[str, Any]:
        return engine.post_user_message(sid, req.text, actor)

    @app.post("/api/plans/{plan_id}/approve")
    def approve(plan_id: str, actor: str = Depends(admin)) -> dict[str, Any]:
        return engine.approve_plan(plan_id, actor)

    @app.post("/api/plans/{plan_id}/reject")
    def reject(plan_id: str, req: RejectPlan, actor: str = Depends(admin)) -> dict[str, Any]:
        return engine.reject_plan(plan_id, actor, req.reason)

    # ---------------------------------------------------------------- coordinator token

    @app.post("/api/coordinator/claim")
    def claim_turn(req: CoordinatorClaim | None = None, _: str = Depends(coordinator)) -> dict[str, Any]:
        if req and req.report:
            engine.record_coordinator_report(req.report)
        return {"turn": engine.coordinator_claim()}

    @app.get("/api/coordinator/catalog")
    def catalog(_: str = Depends(coordinator)) -> dict[str, Any]:
        ov = engine.overview()
        return {"zones": ov["zones"], "agents": ov["agents"]}

    @app.post("/api/coordinator/sessions/{sid}/messages")
    def coordinator_messages(sid: str, req: CoordinatorMessages, _: str = Depends(coordinator)) -> dict[str, bool]:
        engine.coordinator_post(sid, req.turn_id, req.messages)
        return {"ok": True}

    @app.post("/api/coordinator/sessions/{sid}/plans")
    def propose(sid: str, req: Proposal, _: str = Depends(coordinator)) -> dict[str, Any]:
        return engine.coordinator_propose(sid, req.turn_id, parse_workflow(req.workflow), req.explanation)

    @app.get("/api/coordinator/sessions/{sid}/workflows/{wf_id}")
    def coordinator_workflow(sid: str, wf_id: str, turn_id: str, _: str = Depends(coordinator)) -> dict[str, Any]:
        return engine.coordinator_workflow(sid, turn_id, wf_id)

    @app.get("/api/coordinator/sessions/{sid}/workflows/{wf_id}/tasks/{task_id}/artifacts/{name}")
    def coordinator_artifact(sid: str, wf_id: str, task_id: str, name: str, turn_id: str, _: str = Depends(coordinator)) -> FileResponse:
        return FileResponse(engine.coordinator_artifact(sid, turn_id, wf_id, task_id, name))

    @app.post("/api/coordinator/sessions/{sid}/workflows/{wf_id}/cancel")
    def coordinator_cancel(sid: str, wf_id: str, req: Turn, _: str = Depends(coordinator)) -> dict[str, Any]:
        return engine.coordinator_cancel(sid, req.turn_id, wf_id)

    @app.post("/api/coordinator/sessions/{sid}/done")
    def coordinator_done(sid: str, req: Turn, _: str = Depends(coordinator)) -> dict[str, bool]:
        engine.coordinator_done(sid, req.turn_id)
        return {"ok": True}


def _bearer(request: Request) -> str:
    auth = request.headers.get("authorization", "")
    if not auth.lower().startswith("bearer "):
        raise HTTPException(401, "missing bearer token")
    return auth[7:].strip()


def create_app(cfg: ServerConfig) -> FastAPI:
    engine = Engine(cfg)
    admin_token = cfg.secret(cfg.admin_token_env)
    zone_tokens = {name: cfg.secret(z.token_env) for name, z in cfg.zones.items()}
    coordinator_token = cfg.secret(cfg.coordinator.token_env) if cfg.coordinator else None
    all_tokens = [admin_token, *zone_tokens.values(), *([coordinator_token] if coordinator_token else [])]
    if len(set(all_tokens)) != len(all_tokens):
        raise RuntimeError("admin, zone and coordinator tokens must all be different")

    app = FastAPI(title="conductor")
    app.state.engine = engine

    @app.exception_handler(PolicyError)
    async def _policy(_: Request, exc: PolicyError) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, status_code=403)

    @app.exception_handler(NotFound)
    async def _not_found(_: Request, exc: NotFound) -> JSONResponse:
        return JSONResponse({"detail": f"not found: {exc}"}, status_code=404)

    @app.exception_handler(Conflict)
    async def _conflict(_: Request, exc: Conflict) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, status_code=409)

    @app.exception_handler(Invalid)
    async def _invalid(_: Request, exc: Invalid) -> JSONResponse:
        return JSONResponse({"detail": [{"msg": m} for m in exc.args]}, status_code=422)

    def admin(request: Request) -> str:
        if not hmac.compare_digest(_bearer(request), admin_token):
            raise HTTPException(401, "invalid admin token")
        return "admin"

    def zone(request: Request) -> str:
        token = _bearer(request)
        for name, expected in zone_tokens.items():
            if hmac.compare_digest(token, expected):
                return name
        raise HTTPException(401, "invalid zone token")

    def coordinator(request: Request) -> str:
        if coordinator_token is None:
            raise HTTPException(404, "coordinator is not configured")
        if not hmac.compare_digest(_bearer(request), coordinator_token):
            raise HTTPException(401, "invalid coordinator token")
        engine.coordinator_seen = time.time()
        return "coordinator"

    def parse_workflow(data: Any) -> WorkflowSpec:
        try:
            return WorkflowSpec.model_validate(data)
        except ValidationError as exc:
            raise HTTPException(422, json.loads(exc.json(include_url=False, include_input=False))) from None

    _register_chat_routes(app, engine, admin, coordinator, parse_workflow)

    # ------------------------------------------------------------ admin API

    @app.get("/healthz")
    def healthz() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/", include_in_schema=False)
    def root() -> RedirectResponse:
        return RedirectResponse("/ui/")

    app.mount("/ui", StaticFiles(directory=UI_DIR, html=True), name="ui")

    @app.get("/api/overview")
    def overview(_: str = Depends(admin)) -> dict[str, Any]:
        return engine.overview()

    @app.get("/api/config")
    def config(_: str = Depends(admin)) -> dict[str, Any]:
        return engine.config_view()

    @app.post("/api/workflows")
    async def submit(request: Request, actor: str = Depends(admin)) -> dict[str, Any]:
        body = await request.body()
        try:
            data = yaml.safe_load(body)
        except yaml.YAMLError as exc:
            raise HTTPException(400, f"invalid YAML/JSON: {exc}") from None
        return engine.submit(parse_workflow(data), actor)

    @app.get("/api/workflows")
    def list_workflows(limit: int = 50, _: str = Depends(admin)) -> list[dict[str, Any]]:
        return engine.workflows(limit)

    @app.get("/api/workflows/{wf_id}")
    def get_workflow(wf_id: str, _: str = Depends(admin)) -> dict[str, Any]:
        return engine.workflow(wf_id)

    @app.post("/api/workflows/{wf_id}/cancel")
    def cancel(wf_id: str, actor: str = Depends(admin)) -> dict[str, Any]:
        return engine.cancel(wf_id, actor)

    @app.get("/api/workflows/{wf_id}/tasks/{task_id}/events")
    def task_events(wf_id: str, task_id: str, _: str = Depends(admin)) -> list[dict[str, Any]]:
        return engine.events(wf_id, task_id)

    @app.get("/api/workflows/{wf_id}/tasks/{task_id}/artifacts/{name}")
    def task_artifact(wf_id: str, task_id: str, name: str, actor: str = Depends(admin)) -> FileResponse:
        return FileResponse(engine.artifact_path(wf_id, task_id, name, actor))

    @app.get("/api/audit")
    def audit(limit: int = 200, _: str = Depends(admin)) -> list[dict[str, Any]]:
        return engine.audit_log(limit)

    # ------------------------------------------------------------ webhooks

    @app.post("/api/hooks/{name}")
    async def hook(name: str, request: Request) -> JSONResponse:
        trigger = next((t for t in cfg.triggers if t.name == name), None)
        if trigger is None:
            raise HTTPException(404, "unknown trigger")
        body = await request.body()
        if not triggers.verify(cfg.secret(trigger.secret_env), body, request.headers):
            raise HTTPException(401, "invalid signature")
        try:
            payload = json.loads(body or b"null")
        except json.JSONDecodeError:
            raise HTTPException(400, "payload must be JSON") from None
        if not triggers.matches(trigger, payload):
            return JSONResponse({"triggered": False}, status_code=202)
        spec = parse_workflow(triggers.render(trigger.workflow, payload))
        wf = engine.submit(spec, actor=f"trigger:{name}", source=f"hook:{name}")
        return JSONResponse({"triggered": True, "workflow_id": wf["id"]}, status_code=201)

    # ------------------------------------------------------------ runner API

    @app.post("/api/runner/claim")
    def claim(req: ClaimRequest, zone_name: str = Depends(zone)) -> dict[str, Any]:
        if req.report:
            engine.record_runner_report(zone_name, req.report)
        return {"run": engine.claim(zone_name, [o.model_dump() for o in req.agents])}

    @app.post("/api/runner/runs/{run_id}/heartbeat")
    def heartbeat(run_id: str, req: HeartbeatRequest, zone_name: str = Depends(zone)) -> dict[str, bool]:
        engine.heartbeat(zone_name, run_id, [e.model_dump() for e in req.events])
        return {"ok": True}

    @app.put("/api/runner/runs/{run_id}/artifacts/{name}")
    async def put_artifact(run_id: str, name: str, request: Request, zone_name: str = Depends(zone)) -> dict[str, Any]:
        return engine.put_artifact(zone_name, run_id, name, await request.body())

    @app.post("/api/runner/runs/{run_id}/complete")
    def complete(run_id: str, req: CompleteRequest, zone_name: str = Depends(zone)) -> dict[str, Any]:
        return engine.complete(zone_name, run_id, req.status, req.exit_code, req.summary, req.error)

    @app.get("/api/runner/runs/{run_id}/inputs")
    def inputs(run_id: str, zone_name: str = Depends(zone)) -> list[dict[str, Any]]:
        return engine.run_inputs(zone_name, run_id)

    @app.get("/api/runner/runs/{run_id}/inputs/{task_id}/{name}")
    def read_input(run_id: str, task_id: str, name: str, zone_name: str = Depends(zone)) -> FileResponse:
        return FileResponse(engine.read_input(zone_name, run_id, task_id, name))

    return app
