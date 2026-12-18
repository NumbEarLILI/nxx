from __future__ import annotations

import re
from dataclasses import dataclass, field
from fnmatch import fnmatchcase

from .levels import allows, rank
from .models import AgentConfig, ClassificationConfig, ContentRule, TaskSpec, ZoneConfig, topo_order

BUILTIN_DETECTORS = [
    ContentRule(name="private-key", pattern=r"-----BEGIN [A-Z ]*PRIVATE KEY-----", level="L3"),
    ContentRule(name="aws-access-key", pattern=r"\bAKIA[0-9A-Z]{16}\b", level="L3"),
    ContentRule(
        name="secret-assignment",
        pattern=r"(?i)\b(password|passwd|secret|api[_-]?key|access[_-]?token)\b\s*[:=]\s*['\"]?[^\s'\"]{6,}",
        level="L3",
    ),
    ContentRule(name="cn-resident-id", pattern=r"(?<!\d)\d{17}[\dXx](?!\d)", level="L2"),
    ContentRule(name="cn-mobile", pattern=r"(?<!\d)1[3-9]\d{9}(?!\d)", level="L2"),
]


SECRET_FLAG = re.compile(r"(?i)^-{1,2}[\w-]*(key|token|secret|password|passwd)[\w-]*$")
URL_USERINFO = re.compile(r"(?<=//)[^/@\s]+@")


def redact_text(text: str) -> str:
    for rule in BUILTIN_DETECTORS:
        if rule.level == "L3":
            text = re.sub(rule.pattern, "***", text)
    return URL_USERINFO.sub("***@", text)


def redact_command(args: list[str]) -> list[str]:
    """Hide secrets in a command line before it is shown anywhere (`--api-key X`, `token=X`, URLs with userinfo)."""
    out: list[str] = []
    hide_next = False
    for arg in args:
        if hide_next:
            out.append("***")
            hide_next = False
            continue
        flag, eq, _ = arg.partition("=")
        if eq and SECRET_FLAG.match(flag):
            out.append(f"{flag}=***")
            continue
        hide_next = bool(SECRET_FLAG.match(arg))
        out.append(redact_text(arg))
    return out


PATH_TOKEN = re.compile(r"[\w.\-*/~]*/[\w.\-*/~]*|[\w\-]+\.[\w\-]+", re.ASCII)


def mentioned_paths(text: str) -> list[str]:
    """Path-like tokens in free text, plus every suffix after a '/', so that
    `/srv/app/secrets/prod.env` is matched by a `secrets/**` rule."""
    out: list[str] = []
    for token in PATH_TOKEN.findall(text):
        token = token.rstrip("./")
        while token.startswith(("./", "/")):
            token = token[1:] if token.startswith("/") else token[2:]
        parts = token.split("/")
        out.extend("/".join(parts[i:]) for i in range(len(parts)) if parts[i])
    return out


@dataclass
class Classified:
    level: str
    reasons: list[str] = field(default_factory=list)


def classify_task(task: TaskSpec, cfg: ClassificationConfig) -> Classified:
    """Raise (never lower) the declared level based on touched paths and content."""
    level = task.level
    reasons = [f"声明为 {task.level}"]

    text = "\n".join([task.title, task.description, *task.acceptance])
    mentioned = mentioned_paths(text)
    for rule in cfg.paths:
        if rank(rule.level) <= rank(level):
            continue
        hit = next((p for p in task.paths if fnmatchcase(p, rule.glob)), None)
        if hit:
            reasons.append(f"路径 {hit} 命中规则 {rule.glob} → {rule.level}")
        else:
            hit = next((p for p in mentioned if fnmatchcase(p, rule.glob)), None)
            if hit:
                reasons.append(f"描述中提到的路径 {hit} 命中规则 {rule.glob} → {rule.level}")
        if hit:
            level = rule.level

    rules = (BUILTIN_DETECTORS if cfg.builtin_detectors else []) + cfg.content
    for rule in rules:
        if rank(rule.level) > rank(level) and re.search(rule.pattern, text):
            level = rule.level
            reasons.append(f"内容命中检测器 {rule.name} → {rule.level}")

    return Classified(level, reasons)


def classify_workflow(tasks: list[TaskSpec], cfg: ClassificationConfig) -> dict[str, Classified]:
    """Classify every task, then propagate levels along data inputs (taint)."""
    result: dict[str, Classified] = {}
    for task in topo_order(tasks):
        c = classify_task(task, cfg)
        for src in task.input_tasks:
            src_level = result[src].level
            if rank(src_level) > rank(c.level):
                c.level = src_level
                c.reasons.append(f"读取了 {src} 的产物（{src_level}）")
        result[task.id] = c
    return result


def can_execute(
    task: TaskSpec,
    level: str,
    agent: AgentConfig,
    zone_name: str,
    zone: ZoneConfig,
    zone_min_level: str,
    pinned_zone: str | None,
) -> bool:
    if agent.zone != zone_name:
        return False
    if pinned_zone is not None and pinned_zone != zone_name:
        return False
    if pinned_zone is None and rank(level) < rank(zone_min_level):
        return False
    if not allows(zone.clearance, level):
        return False
    return set(task.requires) <= set(agent.capabilities)
