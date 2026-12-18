"""Checks for editing the server config from the web console.

Edits are applied without a restart, so anything the running server captured at
startup (data directory, existing tokens) is immutable here, and changes that
weaken isolation are reported as warnings the editor must acknowledge.
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass, field
from typing import Any

from .levels import rank
from .models import ServerConfig

MIN_NEW_TOKEN_CHARS = 16


@dataclass
class Review:
    changes: list[str] = field(default_factory=list)
    problems: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def review_change(old: ServerConfig, new: ServerConfig, busy_zones: set[str], busy_agents: set[str]) -> Review:
    r = Review(changes=describe_changes(old, new))

    if new.data_dir != old.data_dir:
        r.problems.append("data_dir 不能在线修改（需要迁移数据并重启服务）")
    if new.admin_token_env != old.admin_token_env:
        r.problems.append("admin_token_env 不能在线修改，请改文件后重启服务")
    for name, z in new.zones.items():
        if name in old.zones and z.token_env != old.zones[name].token_env:
            r.problems.append(f"区域 {name} 的 token_env 不能在线修改，请改文件后重启服务")
    if (old.coordinator is None) != (new.coordinator is None):
        r.problems.append("不能在线添加或删除 coordinator 段，请改文件后重启服务")
    elif old.coordinator and new.coordinator and old.coordinator.token_env != new.coordinator.token_env:
        r.problems.append("coordinator.token_env 不能在线修改，请改文件后重启服务")

    for name in sorted(set(old.zones) - set(new.zones)):
        if name in busy_zones:
            r.problems.append(f"区域 {name} 还有正在运行的任务，不能删除")
    new_agents = {a.id: a for a in new.agents}
    for a in old.agents:
        if a.id in busy_agents and (a.id not in new_agents or new_agents[a.id].zone != a.zone):
            r.problems.append(f"agent {a.id} 还有正在运行的任务，不能删除或换区域")

    existing = _token_values(old)
    seen = dict(existing)
    for label, env in [(f"新区域 {n}", z.token_env) for n, z in new.zones.items() if n not in old.zones] + [
        (f"触发器 {t.name}", t.secret_env) for t in new.triggers if t.secret_env not in {x.secret_env for x in old.triggers}
    ]:
        problem = _check_new_token(env, seen)
        if problem:
            r.problems.append(f"{label}：{problem}")
        else:
            seen[env] = os.environ[env]

    for rule in new.classification.content:
        try:
            re.compile(rule.pattern)
        except re.error as exc:
            r.problems.append(f"内容规则 {rule.name} 的正则无效：{exc}")

    r.warnings.extend(_weakenings(old, new))
    return r


def _token_values(cfg: ServerConfig) -> dict[str, str]:
    envs = [cfg.admin_token_env, *(z.token_env for z in cfg.zones.values()), *(t.secret_env for t in cfg.triggers)]
    if cfg.coordinator:
        envs.append(cfg.coordinator.token_env)
    return {e: os.environ.get(e, "") for e in envs}


def _check_new_token(env: str, seen: dict[str, str]) -> str | None:
    if not re.fullmatch(r"[A-Z][A-Z0-9_]*_(TOKEN|SECRET)", env):
        return f"环境变量名 {env} 必须是大写并以 _TOKEN 或 _SECRET 结尾"
    value = os.environ.get(env, "")
    if not value:
        return f"编排服务进程中没有设置环境变量 {env}（设置后需重启服务才能读到）"
    if any(v == value for e, v in seen.items() if e != env):
        return f"环境变量 {env} 的值与其他令牌相同"
    if len(value) < MIN_NEW_TOKEN_CHARS:
        return f"环境变量 {env} 的值太短，至少 {MIN_NEW_TOKEN_CHARS} 个字符"
    return None


def _weakenings(old: ServerConfig, new: ServerConfig) -> list[str]:
    out = []
    for name, z in new.zones.items():
        before = old.zones.get(name)
        if before and before.sealed and not z.sealed:
            out.append(f"区域 {name} 不再是只进不出：之后在该区执行的任务，产物、日志和摘要都会上传到编排服务")
        if before and rank(z.clearance) > rank(before.clearance):
            out.append(f"区域 {name} 的最高可处理级别从 {before.clearance} 提高到 {z.clearance}")
        if not before and not z.sealed:
            out.append(f"新增的普通区域 {name} 最高可处理 {z.clearance}")
    old_agents = {a.id: a for a in old.agents}
    for a in new.agents:
        if a.id in old_agents and old_agents[a.id].zone != a.zone:
            out.append(f"agent {a.id} 从区域 {old_agents[a.id].zone} 移到 {a.zone}")

    if old.classification.builtin_detectors and not new.classification.builtin_detectors:
        out.append("关闭了内置敏感内容检测（私钥、密钥、身份证号、手机号）")
    for kind, key, before_rules, after_rules in [
        ("路径规则", "glob", old.classification.paths, new.classification.paths),
        ("内容规则", "name", old.classification.content, new.classification.content),
    ]:
        after = {getattr(x, key): x for x in after_rules}
        for rule in before_rules:
            k = getattr(rule, key)
            if k not in after:
                out.append(f"删除了{kind} {k}（{rule.level}）")
            elif rank(after[k].level) < rank(rule.level):
                out.append(f"{kind} {k} 从 {rule.level} 降为 {after[k].level}")

    before_auto = old.coordinator.auto_approve_max_level if old.coordinator else None
    after_auto = new.coordinator.auto_approve_max_level if new.coordinator else None
    if after_auto and (before_auto is None or rank(after_auto) > rank(before_auto)):
        out.append(f"主 agent 的计划在所有任务 ≤ {after_auto} 时将自动执行，不再经过人工批准")
    for t in new.triggers:
        if t.name not in {x.name for x in old.triggers}:
            out.append(f"新增 webhook 触发器 {t.name}：外部请求可以据此启动工作流")
    return out


def describe_changes(old: ServerConfig, new: ServerConfig) -> list[str]:
    return _diff(_keyed(old.model_dump(mode="json")), _keyed(new.model_dump(mode="json")), "")


def _keyed(value: Any) -> Any:
    """Turn lists of named objects into dicts so that diffs name the item instead of an index."""
    if isinstance(value, dict):
        return {k: _keyed(v) for k, v in value.items()}
    if isinstance(value, list) and value and all(isinstance(x, dict) for x in value):
        for key in ("id", "name", "glob"):
            if all(key in x for x in value):
                return {str(x[key]): _keyed(x) for x in value}
    return value


def _diff(a: Any, b: Any, path: str) -> list[str]:
    if isinstance(a, dict) and isinstance(b, dict):
        out = []
        for k in list(a) + [k for k in b if k not in a]:
            p = f"{path}.{k}" if path else str(k)
            if k not in b:
                out.append(f"删除 {p}")
            elif k not in a:
                out.append(f"新增 {p}：{_short(b[k])}")
            else:
                out.extend(_diff(a[k], b[k], p))
        return out
    return [] if a == b else [f"修改 {path}：{_short(a)} → {_short(b)}"]


def _short(value: Any) -> str:
    text = json.dumps(value, ensure_ascii=False)
    return text if len(text) <= 120 else text[:117] + "…"
