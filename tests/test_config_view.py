import json

import httpx
import pytest
from fastapi.testclient import TestClient

from conductor.coordinator import Coordinator, CoordinatorConfig
from conductor.policy import redact_command

from conftest import make_runner


@pytest.mark.parametrize(
    "args, expected",
    [
        (["opencode", "run", "{prompt}"], ["opencode", "run", "{prompt}"]),
        (["tool", "--api-key", "sk-live-123", "x"], ["tool", "--api-key", "***", "x"]),
        (["tool", "--token=abc123456"], ["tool", "--token=***"]),
        (["tool", "password=hunter2hunter2"], ["tool", "***"]),
        (["tool", "--url", "https://user:pw@llm.corp/v1"], ["tool", "--url", "https://***@llm.corp/v1"]),
        (["tool", "--permission-mode", "acceptEdits"], ["tool", "--permission-mode", "acceptEdits"]),
    ],
)
def test_redact_command(args, expected):
    assert redact_command(args) == expected


def test_config_view_shows_every_process_without_secret_values(client, admin, tmp_path):
    runner = make_runner(client, tmp_path, "general", "claude-code", agent_env={"ANTHROPIC_API_KEY": "sk-ant-very-secret"})
    runner.cfg.agents["claude-code"].command += ["--api-key", "sk-inline-secret"]
    runner.cfg.agents["gemini"] = runner.cfg.agents["claude-code"].model_copy()
    runner._active["gemini"] = 0
    # The server refuses claims for undeclared agents, but the report still arrives so the page can explain why.
    with pytest.raises(httpx.HTTPStatusError):
        runner.run_once()

    cfg = CoordinatorConfig.model_validate(
        {"server": "http://testserver", "token_env": "COORD_TOKEN", "model": {"base_url": "https://u:p@llm.corp/v1", "model": "qwen-72b"}}
    )
    Coordinator(cfg, client=TestClient(client.app), llm=lambda *_: {"content": "hi"}).run_once()

    assert client.get("/api/config", headers={"Authorization": "Bearer general-secret"}).status_code == 401
    resp = client.get("/api/config", headers=admin)
    view = resp.json()
    assert "sk-ant-very-secret" not in resp.text and "sk-inline-secret" not in resp.text and "u:p@" not in resp.text

    [r] = view["runners"]
    assert r["zone"] == "general" and r["host"]
    agent = r["agents"]["claude-code"]
    assert agent["env_keys"] == ["ANTHROPIC_API_KEY"] and agent["command"][-2:] == ["--api-key", "***"]
    assert view["unprovided_agents"] == ["opencode-private@trusted"]
    assert view["undeclared_agents"] == ["gemini@general"]

    assert view["coordinator"]["model"] == "qwen-72b" and view["coordinator"]["base_url"] == "https://***@llm.corp/v1"
    assert view["server"]["zones"]["trusted"]["token_env"] == "TRUSTED_TOKEN"
    assert view["min_levels"] == {"trusted": "L2", "general": "L0"}
    assert {d["name"] for d in view["builtin_detectors"]} >= {"private-key", "cn-mobile"}
    assert "admin-secret" not in json.dumps(view)


def test_reports_are_sent_once_per_interval(client, admin, tmp_path):
    runner = make_runner(client, tmp_path, "general", "claude-code")
    sent = []
    post = runner.http.post
    runner.http.post = lambda url, json=None, **kw: (sent.append(json), post(url, json=json, **kw))[1]
    runner.claim()
    runner.claim()
    assert "report" in sent[0] and "report" not in sent[1]
