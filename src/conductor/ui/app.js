"use strict";

// All server data is rendered through h()/text nodes, never innerHTML: task titles and
// descriptions can come from webhooks (e.g. issue bodies) and must not execute as markup.

const STATUS = {
  pending: "等待中", running: "运行中", succeeded: "成功", failed: "失败", skipped: "已跳过", cancelled: "已取消",
};
const LEVEL_NAME = { L0: "公开", L1: "内部", L2: "机密", L3: "绝密" };
const ONLINE_WINDOW = 30;

const TEMPLATES = {
  simple: `name: 写一份周报
tasks:
  - id: draft
    title: 根据本周的会议纪要起草周报
    description: 输出 weekly.md，包含进展、风险和下周计划。
    requires: [docs]
`,
  mixed: `name: 新增支付方式
tasks:
  - id: contract
    title: 定义新支付方式的 HTTP 接口契约
    requires: [code]
    # workspace: { type: git, source: /srv/repos/app }

  - id: ui
    title: 结算页新增支付方式入口
    requires: [frontend]
    depends_on: [contract]

  - id: user-guide
    title: 编写面向用户的支付方式说明文档
    requires: [docs]
    depends_on: [contract]

  - id: signing
    title: 实现回调签名校验与密钥加载
    requires: [code, security]
    paths: [payment/signing/verify.ts]   # 命中敏感路径规则，自动升为 L3
    depends_on: [contract]

  - id: signing-review
    title: 评审签名实现的安全性
    requires: [review]
    depends_on: [signing]                # 读取 L3 产物，自动升为 L3 并固定在可信区
`,
};

// ------------------------------------------------------------------ DOM helpers

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  append(el, children);
  return el;
}

function s(tag, attrs, ...children) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  append(el, children);
  return el;
}

function fill(el, ...children) {
  el.replaceChildren();
  append(el, children);
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

const main = () => document.getElementById("main");

function toast(msg, isError) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.className = "show" + (isError ? " error" : "");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.className = ""), 3200);
}

function fmtTime(ts) {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString("zh-CN", { hour12: false });
}

function ago(ts, now) {
  if (!ts) return "从未连接";
  const d = Math.max(0, Math.round((now || Date.now() / 1000) - ts));
  if (d < 60) return `${d} 秒前`;
  if (d < 3600) return `${Math.round(d / 60)} 分钟前`;
  return `${Math.round(d / 3600)} 小时前`;
}

const statusBadge = (st) => h("span", { class: `badge s-${st}` }, STATUS[st] || st);
const levelBadge = (lv, solid) =>
  lv ? h("span", { class: `badge lv-${lv}${solid ? " solid" : ""}`, title: LEVEL_NAME[lv] }, lv) : null;
const sealedBadge = () => h("span", { class: "badge sealed", title: "结果只保存在可信区，不出区" }, lockIcon(), "只进不出");

function lockIcon(size = 11) {
  return s("svg", { viewBox: "0 0 16 16", width: size, height: size, fill: "currentColor", "aria-hidden": "true" },
    s("path", { d: "M4 7V5a4 4 0 1 1 8 0v2h.5A1.5 1.5 0 0 1 14 8.5v5A1.5 1.5 0 0 1 12.5 15h-9A1.5 1.5 0 0 1 2 13.5v-5A1.5 1.5 0 0 1 3.5 7H4Zm2 0h4V5a2 2 0 1 0-4 0v2Z" }));
}

// ------------------------------------------------------------------ API

const api = {
  token: sessionStorage.getItem("conductor.token") || "",

  async req(method, path, body, raw) {
    const opts = { method, headers: { Authorization: `Bearer ${this.token}` } };
    if (body !== undefined) {
      opts.body = typeof body === "string" ? body : JSON.stringify(body);
      opts.headers["Content-Type"] = typeof body === "string" ? "text/plain" : "application/json";
    }
    const resp = await fetch(path, opts);
    if (resp.status === 401) {
      logout();
      throw new Error("登录已失效，请重新输入令牌");
    }
    if (!resp.ok) {
      let detail = resp.statusText;
      try { detail = formatDetail((await resp.json()).detail); } catch (_) { /* keep statusText */ }
      throw new Error(detail);
    }
    return raw ? resp : resp.json();
  },
  get(path) { return this.req("GET", path); },
  post(path, body) { return this.req("POST", path, body); },
  put(path, body) { return this.req("PUT", path, body); },
};

const VALIDATION_MESSAGES = [
  [/^Input should be a valid dictionary or instance of WorkflowSpec$/, () => "内容应为一个工作流（包含 name 和 tasks）"],
  [/^Field required$/, () => "缺少必填字段"],
  [/^Input should be a valid list$/, () => "应为列表，例如 [a, b]"],
  [/^Input should be a valid string$/, () => "应为字符串"],
  [/^Input should be a valid dictionary.*$/, () => "应为键值结构"],
  [/^Input should be a valid integer.*$/, () => "应为整数"],
  [/^Input should be '(.+)'$/, (m) => `只能取值 ${m[1]}`],
  [/^Extra inputs are not permitted$/, () => "不支持的字段"],
  [/^Value error, unknown level '(.+)'.*$/, (m) => `未知级别 ${m[1]}，只能是 L0–L3`],
  [/^Value error, invalid id '(.+)'$/, (m) => `ID「${m[1]}」不合法，只能使用字母、数字和 - _ .`],
  [/^Value error, duplicate task ids$/, () => "任务 ID 重复"],
  [/^Value error, workflow has no tasks$/, () => "工作流至少需要一个任务"],
  [/^Value error, task (.+) depends on unknown task (.+)$/, (m) => `任务 ${m[1]} 依赖了不存在的任务 ${m[2]}`],
  [/^Value error, task (.+) input (.+) must also be in depends_on$/, (m) => `任务 ${m[1]} 的输入 ${m[2]} 也必须写在 depends_on 里`],
  [/^Value error, dependency cycle through task (.+)$/, (m) => `依赖关系存在环（经过任务 ${m[1]}）`],
  [/^Value error, workspace type (.+) requires source$/, (m) => `工作区类型 ${m[1]} 需要填写 source`],
];

function translate(msg) {
  for (const [re, fn] of VALIDATION_MESSAGES) {
    const m = re.exec(msg);
    if (m) return fn(m);
  }
  return msg.replace(/^Value error, /, "");
}

function formatDetail(detail) {
  if (Array.isArray(detail)) {
    return detail.map((d) => {
      const loc = (d.loc || []).filter((x) => x !== "body").join(".");
      return loc ? `${loc}：${translate(d.msg)}` : translate(d.msg);
    }).join("\n");
  }
  return typeof detail === "string" ? detail : JSON.stringify(detail);
}

async function download(wfId, taskId, name) {
  try {
    const resp = await api.req("GET", `/api/workflows/${enc(wfId)}/tasks/${enc(taskId)}/artifacts/${enc(name)}`, undefined, true);
    const url = URL.createObjectURL(await resp.blob());
    const a = h("a", { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) {
    toast(e.message, true);
  }
}

const enc = encodeURIComponent;

// ------------------------------------------------------------------ routing

let timer = null;
const state = { selectedTask: null, wfId: null, auditFilter: "", draft: null };

function schedule(fn, ms) {
  clearInterval(timer);
  timer = fn ? setInterval(fn, ms) : null;
}

async function route() {
  schedule(null);
  window.scrollTo(0, 0);
  if (!api.token) return renderLogin();
  document.body.classList.remove("logged-out");
  const [, view = "chat", arg] = (location.hash || "#/chat").split("/");
  for (const a of document.querySelectorAll("#nav a")) a.classList.toggle("active", a.dataset.route === view);
  main().classList.toggle("full", view === "chat");
  refreshRunnerStatus();
  try {
    if (view === "workflows" && arg) await viewWorkflow(decodeURIComponent(arg));
    else if (view === "workflows") await viewWorkflows();
    else if (view === "submit") viewSubmit();
    else if (view === "agents") await viewAgents();
    else if (view === "config" && arg === "edit") await viewConfigEdit();
    else if (view === "config") await viewConfig();
    else if (view === "audit") await viewAudit();
    else await viewChat(arg ? decodeURIComponent(arg) : null);
  } catch (e) {
    main().replaceChildren(h("div", { class: "card notice error" }, `加载失败：${e.message}`));
  }
}

function logout() {
  api.token = "";
  sessionStorage.removeItem("conductor.token");
  route();
}

async function refreshRunnerStatus() {
  try {
    const ov = await api.get("/api/overview");
    const box = document.getElementById("runner-status");
    box.replaceChildren(...ov.zones.map((z) => {
      const on = z.last_seen && ov.now - z.last_seen < ONLINE_WINDOW;
      return h("div", { class: "zone-dot", title: `执行器最后连接：${ago(z.last_seen, ov.now)}` },
        h("span", { class: `dot${on ? " on" : ""}` }), `${z.name} 区执行器${on ? "在线" : "离线"}`);
    }));
  } catch (_) { /* sidebar status is best-effort */ }
}

// ------------------------------------------------------------------ login

function renderLogin() {
  document.body.classList.add("logged-out");
  const input = h("input", { class: "text", type: "password", placeholder: "CONDUCTOR_ADMIN_TOKEN", autocomplete: "current-password" });
  const err = h("div");
  const submit = async (ev) => {
    ev.preventDefault();
    api.token = input.value.trim();
    try {
      await api.get("/api/overview");
      sessionStorage.setItem("conductor.token", api.token);
      route();
    } catch (e) {
      api.token = "";
      err.replaceChildren(h("div", { class: "notice error" }, "令牌无效"));
    }
  };
  main().replaceChildren(
    h("form", { class: "card login", onsubmit: submit },
      h("h1", {}, "conductor 控制台"),
      h("div", { class: "muted" }, "输入编排服务的管理令牌（环境变量 CONDUCTOR_ADMIN_TOKEN 的值）。令牌只保存在当前浏览器标签页中。"),
      input,
      err,
      h("button", { class: "btn primary", type: "submit" }, "登录")));
  input.focus();
}

// ------------------------------------------------------------------ workflows list

async function viewWorkflows() {
  const paint = async () => {
    const [list, ov] = await Promise.all([api.get("/api/workflows?limit=100"), api.get("/api/overview")]);
    const c = ov.task_counts;
    const online = ov.zones.filter((z) => z.last_seen && ov.now - z.last_seen < ONLINE_WINDOW).length;
    main().replaceChildren(
      h("div", { class: "page-head" },
        h("div", {}, h("h1", {}, "工作流"), h("div", { class: "sub" }, "每 3 秒自动刷新")),
        h("a", { class: "btn primary", href: "#/submit" }, "＋ 提交工作流")),
      h("div", { class: "stats" },
        stat(c.running || 0, "运行中的任务"),
        stat(c.pending || 0, "排队中的任务"),
        stat(c.succeeded || 0, "已成功的任务"),
        stat(`${online} / ${ov.zones.length}`, "在线的区域执行器")),
      h("div", { class: "card" }, list.length ? workflowTable(list) : emptyState()));
  };
  await paint();
  schedule(() => paint().catch(() => {}), 3000);
}

const stat = (n, label) => h("div", { class: "stat" }, h("div", { class: "n" }, n), h("div", { class: "l" }, label));

function emptyState() {
  return h("div", { class: "empty" }, h("p", {}, "还没有工作流。"), h("a", { class: "btn primary", href: "#/submit" }, "提交第一个工作流"));
}

function workflowTable(list) {
  return h("table", {},
    h("thead", {}, h("tr", {}, ["名称", "状态", "进度", "最高级别", "来源", "创建时间"].map((t) => h("th", {}, t)))),
    h("tbody", {}, list.map((wf) => h("tr", { class: "click", onclick: () => (location.hash = `#/workflows/${enc(wf.id)}`) },
      h("td", {}, h("div", {}, wf.name), h("div", { class: "muted", style: "font-size:12px" }, wf.id)),
      h("td", {}, statusBadge(wf.status)),
      h("td", {}, progress(wf), h("div", { class: "muted", style: "font-size:12px" }, `${wf.succeeded || 0} / ${wf.total} 完成`)),
      h("td", {}, h("div", { class: "row" }, levelBadge(wf.level), wf.sealed ? sealedBadge() : null)),
      h("td", { class: "muted" }, wf.source),
      h("td", { class: "muted" }, fmtTime(wf.created_at))))));
}

function progress(wf) {
  const pct = (n) => `${((n || 0) / Math.max(1, wf.total)) * 100}%`;
  return h("div", { class: "progress" },
    h("span", { style: `width:${pct(wf.succeeded)};background:var(--succeeded)` }),
    h("span", { style: `width:${pct(wf.running)};background:var(--running)` }),
    h("span", { style: `width:${pct(wf.failed)};background:var(--failed)` }));
}

// ------------------------------------------------------------------ workflow detail

async function viewWorkflow(wfId) {
  if (state.wfId !== wfId) {
    state.wfId = wfId;
    state.selectedTask = null;
  }
  const head = h("div", { class: "page-head" });
  const graph = h("div", { class: "dag-wrap" });
  const table = h("div");
  const side = h("div");
  main().replaceChildren(
    head,
    h("div", { class: "card" },
      h("h2", {}, "任务关系"),
      graph,
      h("div", { class: "legend" },
        h("span", {}, h("i"), "传递产物"),
        h("span", {}, h("i", { class: "order" }), "仅顺序依赖"),
        h("span", { style: "color:#7c3aed" }, lockIcon(), "只进不出区域执行"))),
    h("div", { class: "grid-2" }, h("div", { class: "card" }, h("h2", {}, "任务列表"), table), side));

  let wf = null;
  let lastSig = "";
  const fill = () => {
    const select = (id) => { state.selectedTask = id; fill(); };
    head.replaceChildren();
    append(head, workflowHead(wf, refresh));
    graph.replaceChildren(dag(wf.tasks, select));
    table.replaceChildren(taskTable(wf.tasks, select));
    const task = wf.tasks.find((t) => t.id === state.selectedTask);
    side.replaceChildren(task ? taskPanel(wf, task) : "");
    loadEvents(wf);
  };
  async function refresh(force) {
    wf = await api.get(`/api/workflows/${enc(wfId)}`);
    const sig = JSON.stringify(wf);
    if (!force && sig === lastSig) {
      loadEvents(wf);
      return wf;
    }
    lastSig = sig;
    if (!state.selectedTask || !wf.tasks.some((t) => t.id === state.selectedTask)) {
      const pick = wf.tasks.find((t) => t.status === "running") || wf.tasks.find((t) => t.status === "failed") || wf.tasks[0];
      state.selectedTask = pick && pick.id;
    }
    fill();
    return wf;
  }
  await refresh(true);
  if (wf.status === "running") {
    schedule(async () => {
      try {
        const latest = await refresh(false);
        if (latest.status !== "running") schedule(null);
      } catch (_) { /* retry on next tick */ }
    }, 3000);
  }
}

function workflowHead(wf, refresh) {
  const cancel = async () => {
    if (!confirm(`确定取消工作流「${wf.name}」？正在运行的任务会被标记为已取消。`)) return;
    try { await api.post(`/api/workflows/${enc(wf.id)}/cancel`); toast("已取消"); refresh(true); } catch (e) { toast(e.message, true); }
  };
  return [
    h("div", {},
      h("div", { class: "row" }, h("a", { href: "#/workflows", class: "muted" }, "← 工作流"), statusBadge(wf.status)),
      h("h1", {}, wf.name),
      h("div", { class: "sub" }, h("span", {}, wf.id), h("span", {}, `来源：${wf.source}`), h("span", {}, `创建于 ${fmtTime(wf.created_at)}`))),
    wf.status === "running" ? h("button", { class: "btn danger", onclick: cancel }, "取消工作流") : null,
  ];
}

function taskTable(tasks, select) {
  return h("table", {},
    h("thead", {}, h("tr", {}, ["任务", "状态", "级别", "执行者", "尝试"].map((t) => h("th", {}, t)))),
    h("tbody", {}, tasks.map((t) => h("tr", { class: `click${t.id === state.selectedTask ? " selected" : ""}`, onclick: () => select(t.id) },
      h("td", {}, h("div", {}, t.title), h("div", { class: "muted", style: "font-size:12px" }, t.id)),
      h("td", {}, statusBadge(t.status)),
      h("td", {}, h("div", { class: "row" }, levelBadge(t.level), t.sealed ? h("span", { class: "badge sealed" }, lockIcon()) : null)),
      h("td", { class: "muted" }, t.agent_id ? `${t.agent_id}@${t.zone}` : "—"),
      h("td", { class: "muted" }, `${t.attempts}/${t.max_attempts}`)))));
}

function taskPanel(wf, t) {
  const panel = h("div", { class: "card panel" },
    h("div", { class: "row" }, statusBadge(t.status), levelBadge(t.level, true), t.sealed ? sealedBadge() : null),
    h("h3", { style: "margin-top:10px" }, t.title),
    h("div", { class: "muted", style: "font-size:12px" }, t.id),
    h("div", { class: "kv" },
      h("div", { class: "k" }, "执行者"), h("div", {}, t.agent_id ? `${t.agent_id}（${t.zone} 区）` : "尚未分配"),
      h("div", { class: "k" }, "需要能力"), h("div", {}, t.requires.length ? t.requires.map((r) => h("span", { class: "chip" }, r)) : "—"),
      h("div", { class: "k" }, "依赖"), h("div", {}, t.depends_on.length ? t.depends_on.map((d) => h("span", { class: "chip" }, d)) : "—"),
      h("div", { class: "k" }, "工作区"), h("div", {}, { none: "无", git: "git 仓库", dir: "目录" }[t.workspace] || t.workspace),
      h("div", { class: "k" }, "尝试次数"), h("div", {}, `${t.attempts} / ${t.max_attempts}`),
      h("div", { class: "k" }, "退出码"), h("div", {}, t.exit_code ?? "—"),
      h("div", { class: "k" }, "更新时间"), h("div", {}, fmtTime(t.updated_at))),
    h("div", { class: "section-title" }, "级别判定"),
    h("ul", { class: "reasons" }, t.level_reasons.map((r) => h("li", {}, r))),
    t.description ? [h("div", { class: "section-title" }, "任务描述"), h("div", { class: "text-block" }, t.description)] : null,
    t.error ? [h("div", { class: "section-title" }, "错误"), h("div", { class: "notice error" }, t.error)] : null);

  if (t.sealed) {
    append(panel, [
      h("div", { class: "section-title" }, "结果"),
      h("div", { class: "notice sealed" },
        "该任务在只进不出的可信区执行。产物、日志和错误详情只保存在可信区执行器本地（data_dir/artifacts 与 data_dir/runs），编排服务只记录状态和退出码。")]);
    return panel;
  }

  append(panel, [
    h("div", { class: "section-title" }, "产物"),
    t.artifacts.length
      ? h("div", {}, t.artifacts.map((name) => h("div", { class: "artifact" }, name,
        h("button", { class: "btn small", onclick: () => download(wf.id, t.id, name) }, "下载"))))
      : h("div", { class: "muted" }, t.status === "succeeded" ? "该任务没有产出文件" : "完成后显示"),
    t.summary ? [h("div", { class: "section-title" }, "输出摘要"), h("pre", { class: "box" }, t.summary)] : null,
    h("div", { class: "section-title" }, "运行日志"),
    h("pre", { class: "box", id: "events" }, "加载中…")]);
  return panel;
}

async function loadEvents(wf) {
  const t = wf.tasks.find((x) => x.id === state.selectedTask);
  const box = document.getElementById("events");
  if (!t || !box) return;
  try {
    const events = await api.get(`/api/workflows/${enc(wf.id)}/tasks/${enc(t.id)}/events`);
    const text = events.length
      ? events.map((e) => `${new Date(e.ts * 1000).toLocaleTimeString("zh-CN", { hour12: false })}  ${e.text}`).join("\n")
      : "暂无日志";
    if (box.textContent === text) return;
    const atBottom = box.textContent === "加载中…" || box.scrollHeight - box.scrollTop - box.clientHeight < 24;
    box.textContent = text;
    if (atBottom) box.scrollTop = box.scrollHeight;
  } catch (e) {
    box.textContent = `日志加载失败：${e.message}`;
  }
}

// ------------------------------------------------------------------ DAG

const NODE_W = 210, NODE_H = 58, GAP_X = 64, GAP_Y = 18, PAD = 12;
const STATUS_COLOR = {
  pending: "#9ca3af", running: "#2563eb", succeeded: "#16a34a", failed: "#dc2626", skipped: "#a8a29e", cancelled: "#a8a29e",
};

function dag(tasks, select) {
  const byId = Object.fromEntries(tasks.map((t) => [t.id, t]));
  const depth = {};
  const depthOf = (id) => {
    if (depth[id] !== undefined) return depth[id];
    depth[id] = 0;
    const deps = byId[id].depends_on.filter((d) => byId[d]);
    depth[id] = deps.length ? Math.max(...deps.map(depthOf)) + 1 : 0;
    return depth[id];
  };
  const cols = [];
  for (const t of tasks) (cols[depthOf(t.id)] ||= []).push(t);
  const maxRows = Math.max(...cols.map((c) => c.length));
  const height = PAD * 2 + maxRows * NODE_H + (maxRows - 1) * GAP_Y;
  const width = PAD * 2 + cols.length * NODE_W + (cols.length - 1) * GAP_X;
  const pos = {};
  cols.forEach((col, d) => {
    const colH = col.length * NODE_H + (col.length - 1) * GAP_Y;
    col.forEach((t, i) => {
      pos[t.id] = { x: PAD + d * (NODE_W + GAP_X), y: (height - colH) / 2 + i * (NODE_H + GAP_Y) };
    });
  });

  const edges = [];
  for (const t of tasks) {
    for (const d of t.depends_on) {
      if (!pos[d]) continue;
      const a = pos[d], b = pos[t.id];
      const x1 = a.x + NODE_W, y1 = a.y + NODE_H / 2, x2 = b.x - 6, y2 = b.y + NODE_H / 2;
      const mid = (x1 + x2) / 2;
      edges.push(s("path", {
        class: `edge${t.inputs.includes(d) ? "" : " order"}`,
        d: `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`,
        "marker-end": "url(#arrow)",
      }));
    }
  }

  const nodes = tasks.map((t) => {
    const { x, y } = pos[t.id];
    const color = STATUS_COLOR[t.status] || "#9ca3af";
    const sub = [t.id, t.level, t.agent_id].filter(Boolean).join(" · ");
    return s("g", {
      class: `node ${t.status}${t.id === state.selectedTask ? " selected" : ""}`,
      transform: `translate(${x},${y})`,
      onclick: () => select(t.id),
    },
    s("title", {}, `${t.title}\n${STATUS[t.status] || t.status}`),
    s("rect", { class: "box", width: NODE_W, height: NODE_H, rx: 9, stroke: color }),
    s("rect", { x: 0, y: 0, width: 5, height: NODE_H, rx: 2, fill: color }),
    s("text", { x: 16, y: 24 }, fit(t.title, NODE_W - (t.sealed ? 46 : 28))),
    s("text", { class: "sub", x: 16, y: 44 }, fit(sub, NODE_W - 28, 6.6)),
    t.sealed ? s("g", { transform: `translate(${NODE_W - 24},11)`, color: "#7c3aed" }, lockIcon(13)) : null,
    s("circle", { cx: NODE_W - 14, cy: NODE_H - 13, r: 4, fill: color }));
  });

  return s("svg", { class: "dag", width, height, viewBox: `0 0 ${width} ${height}` },
    s("defs", {}, s("marker", { id: "arrow", viewBox: "0 0 10 10", refX: 8, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto" },
      s("path", { d: "M0,0 L10,5 L0,10 z", fill: "#c4c8d0" }))),
    edges, nodes);
}

function fit(text, maxPx, asciiPx = 7.4) {
  let w = 0, out = "";
  for (const ch of String(text)) {
    w += ch.charCodeAt(0) > 255 ? 13.2 : asciiPx;
    if (w > maxPx) return out + "…";
    out += ch;
  }
  return out;
}

// ------------------------------------------------------------------ submit

function viewSubmit() {
  const editor = h("textarea", { class: "code", spellcheck: "false" });
  editor.value = state.draft ?? TEMPLATES.mixed;
  editor.addEventListener("input", () => (state.draft = editor.value));
  editor.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      e.preventDefault();
      editor.setRangeText("  ", editor.selectionStart, editor.selectionEnd, "end");
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      submit();
    }
  });
  const result = h("div");
  const button = h("button", { class: "btn primary", onclick: () => submit() }, "提交（Ctrl+Enter）");
  const load = (key) => { editor.value = TEMPLATES[key]; state.draft = editor.value; };

  async function submit() {
    button.disabled = true;
    try {
      const wf = await api.post("/api/workflows", editor.value);
      state.draft = null;
      result.replaceChildren(h("div", { class: "card" },
        h("div", { class: "notice ok" }, `已提交：${wf.name}（${wf.id}）`),
        h("div", { class: "section-title" }, "敏感级别判定结果"),
        h("table", {},
          h("thead", {}, h("tr", {}, h("th", {}, "任务"), h("th", {}, "级别"), h("th", {}, "判定依据"))),
          h("tbody", {}, wf.tasks.map((t) => h("tr", {},
            h("td", {}, t.title, h("div", { class: "muted", style: "font-size:12px" }, t.id)),
            h("td", {}, levelBadge(t.level, true)),
            h("td", { class: "muted" }, t.level_reasons.join("；")))))),
        h("div", { style: "margin-top:14px" }, h("a", { class: "btn primary", href: `#/workflows/${enc(wf.id)}` }, "查看工作流 →"))));
    } catch (e) {
      result.replaceChildren(h("div", { class: "card notice error" }, `提交失败：\n${e.message}`));
    } finally {
      button.disabled = false;
    }
  }

  main().replaceChildren(
    h("div", { class: "page-head" },
      h("div", {}, h("h1", {}, "提交工作流"), h("div", { class: "sub" }, "用 YAML 描述任务和依赖关系；提交后系统会自动判定每个任务的敏感级别"))),
    h("div", { class: "grid-2" },
      h("div", {},
        h("div", { class: "card" },
          h("div", { class: "row", style: "margin-bottom:10px" },
            h("span", { class: "muted" }, "示例："),
            h("button", { class: "btn small", onclick: () => load("simple") }, "单个文档任务"),
            h("button", { class: "btn small", onclick: () => load("mixed") }, "混合敏感级别"),
            h("span", { class: "spacer" }),
            button),
          editor),
        result),
      h("div", { class: "card" },
        h("h2", {}, "字段说明"),
        h("div", { class: "kv", style: "grid-template-columns:96px 1fr" },
          ...fieldHelp.flatMap(([k, v]) => [h("code", { class: "k" }, k), h("div", {}, v)])))));
}

const fieldHelp = [
  ["id", "任务标识，工作流内唯一，只能用字母、数字、- _ ."],
  ["title", "任务标题，会作为提示词的第一行交给 agent"],
  ["description", "详细要求"],
  ["requires", "需要的能力，只派给具备全部能力的 agent"],
  ["depends_on", "上游任务；默认把上游产物传给本任务"],
  ["inputs", "只想排序不传产物时写 inputs: []"],
  ["level", "声明敏感级别 L0–L3；系统只会上调，不会下调"],
  ["paths", "会涉及的文件路径，用于按路径规则判定级别"],
  ["workspace", "{ type: git | dir | none, source: 路径 }"],
  ["acceptance", "完成后在工作区执行的验收命令列表"],
  ["max_attempts", "最多尝试次数，默认取服务配置"],
];

// ------------------------------------------------------------------ agents & zones

async function viewAgents() {
  const paint = async () => {
    const ov = await api.get("/api/overview");
    main().replaceChildren(
      h("div", { class: "page-head" },
        h("div", {}, h("h1", {}, "Agent 与区域"), h("div", { class: "sub" }, "区域是信任边界；配置来自编排服务的 server.yaml"))),
      h("div", { class: "zones" }, ov.zones.map((z) => zoneCard(z, ov))),
      h("div", { class: "card" },
        h("h2", {}, "Agent"),
        h("table", {},
          h("thead", {}, h("tr", {}, ["Agent", "区域", "能力", "并发"].map((t) => h("th", {}, t)))),
          h("tbody", {}, ov.agents.map((a) => {
            const z = ov.zones.find((x) => x.name === a.zone);
            return h("tr", {},
              h("td", {}, a.id),
              h("td", {}, h("div", { class: "row" }, a.zone, levelBadge(z.clearance), z.sealed ? h("span", { class: "badge sealed" }, lockIcon()) : null)),
              h("td", {}, a.capabilities.map((c) => h("span", { class: "chip" }, c))),
              h("td", {}, h("div", { class: "row" },
                h("div", { class: "progress", style: "width:80px" },
                  h("span", { style: `width:${(a.running / a.max_concurrency) * 100}%;background:var(--running)` })),
                h("span", { class: "muted" }, `${a.running} / ${a.max_concurrency}`))));
          })))));
  };
  await paint();
  schedule(() => paint().catch(() => {}), 5000);
}

function zoneCard(z, ov) {
  const on = z.last_seen && ov.now - z.last_seen < ONLINE_WINDOW;
  return h("div", { class: "card zone" },
    h("div", { class: "row" }, h("h3", {}, z.name), levelBadge(z.clearance, true), z.sealed ? sealedBadge() : null),
    h("div", { class: "kv" },
      h("div", { class: "k" }, "执行器"), h("div", { class: "row" }, h("span", { class: `dot${on ? " on" : ""}` }), on ? "在线" : "离线", h("span", { class: "muted" }, `（${ago(z.last_seen, ov.now)}）`)),
      h("div", { class: "k" }, "最高可处理"), h("div", {}, `${z.clearance}（${LEVEL_NAME[z.clearance]}）`),
      h("div", { class: "k" }, "最低接收"), h("div", {}, `${z.min_level}${z.sealed ? "（避免普通任务占用可信容量）" : ""}`),
      h("div", { class: "k" }, "模型服务"), h("div", {}, z.model_endpoints.length ? z.model_endpoints.map((e) => h("div", { class: "endpoint", title: e }, e)) : "—")),
    z.sealed ? h("div", { class: "notice sealed" }, "该区域的产物、日志和摘要不会上传到编排服务。") : null);
}

// ------------------------------------------------------------------ configuration (read-only)

async function viewConfig() {
  const c = await api.get("/api/config");
  const srv = c.server;
  const from = (file) => h("span", { class: "muted", style: "font-weight:400;font-size:12px;margin-left:8px" }, `来自 ${file}`);
  const chips = (list, empty = "—") => (list && list.length ? list.map((x) => h("span", { class: "chip" }, x)) : h("span", { class: "muted" }, empty));
  const kv = (pairs) => h("div", { class: "kv config-kv" }, pairs.map(([k, v]) => [h("div", { class: "k" }, k), h("div", {}, v === null || v === undefined || v === "" ? "—" : v)]));
  const cmd = (args) => h("code", { class: "cmd" }, args.map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(" "));

  const provided = {};
  for (const r of c.runners) for (const [id, a] of Object.entries(r.agents)) (provided[`${id}@${r.zone}`] ||= []).push({ runner: r, agent: a });
  const agentRows = srv.agents.map((a) => ({ ...a, declared: true }));
  for (const key of c.undeclared_agents) {
    const [id, zone] = key.split("@");
    agentRows.push({ id, zone, capabilities: [], max_concurrency: null, declared: false });
  }

  main().replaceChildren();
  append(main(), [
    h("div", { class: "page-head" },
      h("div", {}, h("h1", {}, "配置"),
        h("div", { class: "sub" }, "服务端配置可在线编辑；执行器和主 agent 的配置保存在各自机器的 YAML 文件中，修改后重启对应进程。环境变量只显示名称，不显示值。")),
      h("div", { class: "row" },
        h("button", { class: "btn", onclick: route }, "刷新"),
        h("a", { class: "btn primary", href: "#/config/edit" }, "编辑服务端配置"))),
    c.unprovided_agents.length
      ? h("div", { class: "card notice warn" }, `服务端声明了、但没有执行器提供的 agent：${c.unprovided_agents.join("、")}。派给它们的任务会一直排队；执行器启动后 1 分钟内会上报配置。`)
      : null,
    c.undeclared_agents.length
      ? h("div", { class: "card notice error" }, `执行器提供了、但服务端没有声明的 agent：${c.undeclared_agents.join("、")}。这些执行器的认领会被拒绝，请在 server.yaml 的 agents 中声明，或从执行器配置中删除。`)
      : null,

    h("div", { class: "card" },
      h("h2", {}, "Agent", from("server.yaml（区域、能力、并发）与执行器配置（命令）")),
      h("table", { class: "config-table" },
        h("thead", {}, h("tr", {}, ["Agent", "区域", "能力", "并发", "执行命令（执行器上报）"].map((t) => h("th", {}, t)))),
        h("tbody", {}, agentRows.map((a) => {
          const impls = provided[`${a.id}@${a.zone}`] || [];
          return h("tr", {},
            h("td", {}, h("strong", {}, a.id), a.declared ? null : h("div", { class: "badge s-failed", style: "margin-top:4px" }, "服务端未声明")),
            h("td", {}, a.zone),
            h("td", {}, chips(a.capabilities)),
            h("td", {}, a.max_concurrency ?? "—"),
            h("td", {}, impls.length
              ? impls.map(({ runner, agent }) => h("div", { class: "impl" },
                cmd(agent.command),
                h("div", { class: "muted", style: "font-size:12px;margin-top:4px" },
                  `主机 ${runner.host} · 槽位 ${agent.slots} · 超时 ${agent.timeout}s`,
                  agent.env_keys.length ? ` · 额外环境变量 ${agent.env_keys.join(", ")}` : "")))
              : h("span", { class: "muted" }, "没有执行器提供")));
        })))),

    h("div", { class: "card" },
      h("h2", {}, "区域", from("server.yaml")),
      h("table", { class: "config-table" },
        h("thead", {}, h("tr", {}, ["区域", "最高可处理", "最低接收", "只进不出", "执行器令牌", "模型服务（审计用）"].map((t) => h("th", {}, t)))),
        h("tbody", {}, Object.entries(srv.zones).map(([name, z]) => h("tr", {},
          h("td", {}, h("strong", {}, name)),
          h("td", {}, levelBadge(z.clearance, true)),
          h("td", {}, levelBadge(c.min_levels[name], true), z.min_level ? null : h("span", { class: "muted", style: "font-size:12px" }, " 自动")),
          h("td", {}, z.sealed ? sealedBadge() : "否"),
          h("td", {}, h("code", {}, z.token_env)),
          h("td", {}, chips(z.model_endpoints))))))),

    h("div", { class: "card" },
      h("h2", {}, "执行器", from("各执行器的 runner yaml")),
      c.runners.length
        ? h("div", { class: "runner-grid" }, c.runners.map((r) => h("div", { class: "runner-box" },
          h("div", { class: "row" }, h("strong", {}, `${r.zone} 区`), h("span", { class: "muted" }, `主机 ${r.host}`)),
          kv([
            ["数据目录", h("code", {}, r.data_dir)],
            ["最后上报", ago(r.reported_at, c.now)],
            ["允许的来源", chips(r.allowed_sources, "不限制")],
            ["工作区剔除", chips(r.workspace_exclude, "无")],
            ["透传环境变量", chips(r.inherit_env)],
          ]))))
        : h("div", { class: "muted" }, "还没有执行器上报配置。执行器启动后 1 分钟内会上报。")),

    h("div", { class: "card" },
      h("h2", {}, "主 agent", from("server.yaml 的 coordinator 与 coordinator.yaml")),
      srv.coordinator
        ? h("div", { class: "two-col" },
          h("div", {}, h("h3", {}, "编排服务侧"), kv([
            ["令牌环境变量", h("code", {}, srv.coordinator.token_env)],
            ["自动批准", srv.coordinator.auto_approve_max_level ? `所有任务 ≤ ${srv.coordinator.auto_approve_max_level} 且不含验收命令时` : "不自动批准，一律人工批准"],
            ["轮次租约", `${srv.coordinator.turn_lease_seconds} 秒`],
          ])),
          h("div", {}, h("h3", {}, "主 agent 进程（上报）"), c.coordinator
            ? kv([
              ["模型", h("strong", {}, c.coordinator.model)],
              ["模型服务地址", h("code", {}, c.coordinator.base_url)],
              ["密钥环境变量", c.coordinator.api_key_env ? h("code", {}, c.coordinator.api_key_env) : "不需要"],
              ["温度 / 超时", `${c.coordinator.temperature} / ${c.coordinator.timeout}s`],
              ["每轮最多步数", c.coordinator.max_steps],
              ["最后上报", ago(c.coordinator.reported_at, c.now)],
              ["团队约定", c.coordinator.instructions.trim() ? h("pre", { class: "box" }, c.coordinator.instructions.trim()) : null],
            ])
            : h("div", { class: "muted" }, "主 agent 进程还没有上报配置（未启动，或启动后不到 1 分钟）。")))
        : h("div", { class: "muted" }, "未配置主 agent：在 server.yaml 中添加 coordinator 段后，对话页才可用。")),

    h("div", { class: "card" },
      h("h2", {}, "敏感级别判定规则", from("server.yaml 的 classification")),
      h("div", { class: "muted", style: "margin-bottom:10px;font-size:13px" }, "规则只会上调任务级别。路径规则同时匹配 paths 字段和标题、描述、验收命令中出现的路径。"),
      h("table", { class: "config-table" },
        h("thead", {}, h("tr", {}, ["类型", "规则", "级别"].map((t) => h("th", {}, t)))),
        h("tbody", {},
          srv.classification.paths.map((r) => h("tr", {}, h("td", {}, "路径"), h("td", {}, h("code", {}, r.glob)), h("td", {}, levelBadge(r.level, true)))),
          srv.classification.content.map((r) => h("tr", {}, h("td", {}, `内容：${r.name}`), h("td", {}, h("code", {}, r.pattern)), h("td", {}, levelBadge(r.level, true)))),
          srv.classification.builtin_detectors
            ? c.builtin_detectors.map((r) => h("tr", {}, h("td", {}, "内置检测"), h("td", {}, r.name), h("td", {}, levelBadge(r.level, true))))
            : h("tr", {}, h("td", { colspan: 3, class: "muted" }, "内置检测已关闭"))))),

    h("div", { class: "card" },
      h("h2", {}, "Webhook 触发器", from("server.yaml 的 triggers")),
      srv.triggers.length
        ? srv.triggers.map((t) => h("div", { class: "runner-box", style: "margin-bottom:10px" },
          kv([
            ["名称 / 地址", h("code", {}, `${t.name}  →  POST /api/hooks/${t.name}`)],
            ["签名密钥环境变量", h("code", {}, t.secret_env)],
            ["触发条件", chips(Object.entries(t.when).map(([k, v]) => `${k} = ${v}`), "任何请求")],
            ["生成的工作流", h("pre", { class: "box" }, JSON.stringify(t.workflow, null, 2))],
          ])))
        : h("div", { class: "muted" }, "没有配置触发器。")),

    h("div", { class: "card" },
      h("h2", {}, "基本设置", from("server.yaml")),
      kv([
        ["数据目录", h("code", {}, srv.data_dir)],
        ["管理令牌环境变量", h("code", {}, srv.admin_token_env)],
        ["任务租约", `${srv.lease_seconds} 秒（执行器失联超过该时长，任务重新排队）`],
        ["最大尝试次数", srv.max_attempts],
      ]),
      h("details", { style: "margin-top:12px" }, h("summary", { class: "muted", style: "cursor:pointer" }, "完整服务端配置（JSON）"),
        h("pre", { class: "box" }, JSON.stringify(srv, null, 2))))]);
}

async function viewConfigEdit() {
  const src = await api.get("/api/config/source");
  const head = h("div", { class: "page-head" },
    h("div", {}, h("h1", {}, "编辑服务端配置"),
      h("div", { class: "sub" }, src.editable ? src.path : "")),
    h("a", { class: "btn", href: "#/config" }, "返回配置"));
  if (!src.editable) {
    fill(main(), head, h("div", { class: "card notice warn" }, "编排服务启动时没有指定配置文件，不能在线编辑。请用 conductor serve --config <文件> 启动。"));
    return;
  }

  let base = src.sha256;
  const editor = h("textarea", { class: "code config-editor", spellcheck: "false" });
  editor.value = state.configDraft && state.configDraft.base === base ? state.configDraft.text : src.text;
  const ack = h("input", { type: "checkbox" });
  const result = h("div");
  const checkBtn = h("button", { class: "btn", onclick: () => check() }, "检查修改");
  const saveBtn = h("button", { class: "btn primary", onclick: () => save() }, "保存并生效");
  let last = null;

  editor.addEventListener("input", () => {
    state.configDraft = { base, text: editor.value };
    last = null;
    fill(result, );
  });
  editor.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      e.preventDefault();
      editor.setRangeText("  ", editor.selectionStart, editor.selectionEnd, "end");
    }
  });

  const render = (r) => {
    ack.checked = false;
    fill(result, 
      r.problems.length
        ? h("div", { class: "card notice error" }, h("strong", {}, "不能保存："), h("ul", {}, r.problems.map((p) => h("li", {}, p))))
        : null,
      r.warnings.length
        ? h("div", { class: "card notice warn" },
          h("strong", {}, "这次修改会降低隔离强度："),
          h("ul", {}, r.warnings.map((w) => h("li", {}, w))),
          h("label", { class: "row", style: "margin-top:6px" }, ack, "我已了解以上影响，仍要保存"))
        : null,
      r.changes.length || !r.problems.length
        ? h("div", { class: "card" },
          h("h2", {}, "与正在运行的配置相比"),
          r.changes.length ? h("ul", { class: "change-list" }, r.changes.map((c) => h("li", {}, c))) : h("div", { class: "muted" }, "没有变化"))
        : null);
  };

  async function check() {
    checkBtn.disabled = true;
    try {
      last = await api.post("/api/config/check", { text: editor.value });
      render(last);
    } catch (e) {
      fill(result, h("div", { class: "card notice error" }, e.message));
    } finally {
      checkBtn.disabled = false;
    }
  }

  async function save() {
    if (!last) await check();
    if (!last || last.problems.length) return;
    if (last.warnings.length && !ack.checked) {
      toast("请先勾选“我已了解以上影响”", true);
      return;
    }
    saveBtn.disabled = true;
    try {
      const r = await api.put("/api/config/source", { text: editor.value, base_sha256: base, acknowledge_warnings: ack.checked });
      base = r.sha256;
      state.configDraft = null;
      last = null;
      toast(r.changes.length ? `已保存并生效（${r.changes.length} 处修改）` : "没有变化");
      location.hash = "#/config";
    } catch (e) {
      fill(result, h("div", { class: "card notice error" }, `保存失败：\n${e.message}`));
    } finally {
      saveBtn.disabled = false;
    }
  }

  fill(main(), head,
    src.in_sync ? null : h("div", { class: "card notice warn" }, "文件内容与正在运行的配置不一致（文件被直接修改过但服务没有重启）。下面的修改对比以正在运行的配置为准，保存后以文件内容为准。"),
    h("div", { class: "grid-2" },
      h("div", {},
        h("div", { class: "card" },
          h("div", { class: "row", style: "margin-bottom:10px" },
            h("button", { class: "btn small", onclick: () => { editor.value = src.text; state.configDraft = null; last = null; fill(result, ); } }, "撤销所有修改"),
            h("span", { class: "spacer" }), checkBtn, saveBtn),
          editor),
        result),
      h("div", { class: "card" },
        h("h2", {}, "说明"),
        h("ul", { class: "help-list" },
          h("li", {}, "保存后立即生效，不需要重启；保存前的版本会备份到数据目录的 config-history 下，每次保存都记入审计日志。"),
          h("li", {}, "可以在线修改：区域的级别和只进不出、agent 的声明、敏感级别判定规则、主 agent 的自动批准和轮次租约、webhook 触发器、租约和重试次数。"),
          h("li", {}, "不能在线修改（需要改文件并重启）：data_dir、管理令牌和已有区域的 token_env、coordinator 段的增删和它的 token_env。"),
          h("li", {}, "新增区域或触发器时，引用的令牌环境变量必须已在编排服务进程中设置、名称以 _TOKEN 或 _SECRET 结尾、值至少 16 个字符且不与其他令牌相同。"),
          h("li", {}, "有正在运行任务的区域和 agent 不能删除或换区域。"),
          h("li", {}, "执行器的命令和主 agent 的模型不在这里改，它们保存在各自机器的配置文件里。")))));
}

// ------------------------------------------------------------------ audit

const AUDIT_LABEL = {
  "workflow.submit": "提交工作流", "workflow.cancel": "取消工作流", "task.assign": "派发任务", "run.complete": "运行结束",
  "run.expired": "租约过期", "artifact.read": "读取产物", "artifact.denied": "拒绝访问", "artifact.download": "下载产物",
  "config.update": "修改配置", "session.create": "新建对话", "session.message": "发送消息", "plan.propose": "提出计划", "plan.approve": "批准计划", "plan.reject": "拒绝计划",
};

async function viewAudit() {
  const rows = await api.get("/api/audit?limit=500");
  const filter = h("input", { class: "text", placeholder: "按动作、执行者或内容筛选", value: state.auditFilter, style: "width:280px" });
  const deniedOnly = h("input", { type: "checkbox" });
  const body = h("tbody");
  const paint = () => {
    const q = filter.value.trim().toLowerCase();
    state.auditFilter = filter.value;
    const shown = rows.filter((r) => {
      if (deniedOnly.checked && r.action !== "artifact.denied") return false;
      return !q || `${r.actor} ${r.action} ${AUDIT_LABEL[r.action] || ""} ${JSON.stringify(r.detail)}`.toLowerCase().includes(q);
    });
    body.replaceChildren(...shown.map((r) => h("tr", { class: r.action === "artifact.denied" ? "denied" : "" },
      h("td", { class: "muted", style: "white-space:nowrap" }, fmtTime(r.ts)),
      h("td", {}, r.actor),
      h("td", {}, h("span", { class: `badge${r.action === "artifact.denied" ? " s-failed" : ""}` }, AUDIT_LABEL[r.action] || r.action)),
      h("td", { style: "font-size:12px" }, Object.entries(r.detail).filter(([, v]) => v !== null).map(([k, v]) =>
        h("span", { class: "chip" }, `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`))))));
    if (!shown.length) body.append(h("tr", {}, h("td", { colspan: 4, class: "empty" }, "没有匹配的记录")));
  };
  filter.addEventListener("input", paint);
  deniedOnly.addEventListener("change", paint);
  main().replaceChildren(
    h("div", { class: "page-head" },
      h("div", {}, h("h1", {}, "审计日志"), h("div", { class: "sub" }, `最近 ${rows.length} 条：提交、派发、产物读取与拒绝、运行结束`)),
      h("button", { class: "btn", onclick: route }, "刷新")),
    h("div", { class: "card" },
      h("div", { class: "row", style: "margin-bottom:12px" }, filter, h("label", { class: "row muted" }, deniedOnly, "只看拒绝访问")),
      h("table", { class: "fixed" },
        h("colgroup", {}, h("col", { style: "width:170px" }), h("col", { style: "width:170px" }), h("col", { style: "width:110px" }), h("col")),
        h("thead", {}, h("tr", {}, ["时间", "执行者", "动作", "详情"].map((t) => h("th", {}, t)))), body)));
  paint();
}

// ------------------------------------------------------------------ chat with the main agent

const TOOL_LABEL = {
  list_agents: () => "查看可用的 agent",
  propose_workflow: (a) => `提交计划「${a.name || ""}」`,
  get_workflow: (a) => `查看工作流 ${a.workflow_id || ""}`,
  read_artifact: (a) => `读取产物 ${a.task_id || ""}/${a.name || ""}`,
  cancel_workflow: (a) => `取消工作流 ${a.workflow_id || ""}`,
};
const PLAN_STATUS = { pending: "待批准", approved: "已批准", rejected: "已拒绝" };

async function viewChat(sid) {
  const [sessions, ov] = await Promise.all([api.get("/api/sessions"), api.get("/api/overview")]);
  if (!sid && sessions.length) {
    location.replace(`#/chat/${enc(sessions[0].id)}`);
    return;
  }
  const list = h("div", { class: "chat-list" });
  const header = h("div", { class: "chat-head" });
  const thread = h("div", { class: "chat-thread" });
  const banner = h("div");
  const input = h("textarea", { class: "chat-input", rows: 2, placeholder: "告诉主 agent 你想完成什么…（Enter 发送，Shift+Enter 换行）" });
  const send = h("button", { class: "btn primary", onclick: () => submit() }, "发送");
  input.value = state.chatDraft || "";
  input.addEventListener("input", () => (state.chatDraft = input.value));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });

  main().replaceChildren(h("div", { class: "chat" },
    h("div", { class: "chat-side" },
      h("button", { class: "btn primary", style: "width:100%;justify-content:center", onclick: () => newSession() }, "＋ 新对话"),
      list),
    h("div", { class: "chat-main" }, header, banner, thread,
      h("div", { class: "chat-composer" }, input, send))));

  let session = null;
  let sig = "";

  async function newSession() {
    try {
      const s = await api.post("/api/sessions", {});
      location.hash = `#/chat/${enc(s.id)}`;
    } catch (e) { toast(e.message, true); }
  }

  async function submit() {
    const text = input.value.trim();
    if (!text) return;
    send.disabled = true;
    try {
      let target = sid;
      if (!target) target = (await api.post("/api/sessions", {})).id;
      session = await api.post(`/api/sessions/${enc(target)}/messages`, { text });
      input.value = "";
      state.chatDraft = "";
      if (target !== sid) {
        location.hash = `#/chat/${enc(target)}`;
        return;
      }
      paint(true);
    } catch (e) {
      toast(e.message, true);
    } finally {
      send.disabled = false;
      input.focus();
    }
  }

  function paintList(items) {
    list.replaceChildren(...(items.length ? items.map((s) => h("a", { class: `chat-item${s.id === sid ? " active" : ""}`, href: `#/chat/${enc(s.id)}` },
      h("div", { class: "chat-item-title" }, s.title),
      h("div", { class: "row", style: "gap:6px" },
        h("span", { class: "muted", style: "font-size:12px" }, fmtTime(s.updated_at)),
        s.pending_plans ? h("span", { class: "badge s-running" }, `${s.pending_plans} 个计划待批准`) : null,
        s.thinking ? h("span", { class: "badge" }, "思考中") : null))) : [h("div", { class: "muted", style: "padding:12px 4px;font-size:13px" }, "还没有对话")]));
  }

  function paint(force) {
    if (!session) {
      header.replaceChildren(h("h1", {}, "和主 agent 对话"));
      thread.replaceChildren(h("div", { class: "empty" },
        h("p", {}, "主 agent 会理解你的目标，把工作拆成计划交给其他 agent 执行。"),
        h("p", {}, "每个计划都会先给你审阅，批准后才会派发。")));
      return;
    }
    const newSig = JSON.stringify([session.messages.length, session.plans, session.workflows, session.thinking, session.title, state.rejecting]);
    paintBanner();
    if (!force && newSig === sig) return;
    sig = newSig;
    header.replaceChildren(h("h1", {}, session.title), h("div", { class: "muted", style: "font-size:12px" }, session.id));
    const atBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
    thread.replaceChildren(...renderThread(session, ov, () => refresh(true)));
    if (atBottom || force) thread.scrollTop = thread.scrollHeight;
  }

  function paintBanner() {
    const c = session.coordinator;
    let msg = null;
    if (!c.configured) msg = "编排服务没有配置主 agent（server.yaml 里的 coordinator 段），消息不会被处理。";
    else if (!c.working && (!c.last_seen || session.now - c.last_seen > ONLINE_WINDOW)) msg = "主 agent 进程当前离线，消息会在它上线后处理。";
    banner.replaceChildren(msg ? h("div", { class: "notice error chat-banner" }, msg) : "");
  }

  async function refresh(force) {
    const [items, s] = await Promise.all([api.get("/api/sessions"), sid ? api.get(`/api/sessions/${enc(sid)}`) : null]);
    paintList(items);
    if (s) session = s;
    paint(force);
  }

  paintList(sessions);
  await refresh(true);
  input.focus();
  schedule(() => refresh(false).catch(() => {}), 2000);
}

// A small markdown subset (code fences, **bold**, `code`, # headings), built from text nodes only.
function richText(text) {
  const inline = (s) => s.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/).map((part) =>
    part.startsWith("**") && part.endsWith("**") && part.length > 4 ? h("strong", {}, part.slice(2, -2))
      : part.startsWith("`") && part.endsWith("`") && part.length > 2 ? h("code", {}, part.slice(1, -1))
        : part);
  return text.split(/```[^\n]*\n?([\s\S]*?)```/).map((part, i) =>
    i % 2 ? h("pre", { class: "box" }, part.replace(/\n$/, ""))
      : part.split(/^(#{1,6} .*)$/m).map((seg, j) => (j % 2 ? h("strong", {}, seg.replace(/^#+ /, "")) : inline(seg))));
}

function renderThread(session, ov, refresh) {
  const results = {};
  for (const m of session.messages) if (m.role === "tool") results[m.content.tool_call_id] = m.content;
  const out = [];
  for (const m of session.messages) {
    const c = m.content;
    if (m.role === "user") {
      out.push(h("div", { class: "msg user" }, h("div", { class: "bubble" }, c.text)));
    } else if (m.role === "assistant") {
      if (c.text) {
        out.push(h("div", { class: "msg agent" },
          h("div", { class: "who" }, "主 agent"),
          h("div", { class: `bubble${c.error ? " error" : ""}` }, richText(c.text))));
      }
      for (const tc of c.tool_calls || []) out.push(toolLine(tc, results[tc.id]));
    } else if (m.role === "plan") {
      const plan = session.plans[c.plan_id];
      if (plan) out.push(planCard(plan, session, ov, refresh));
    } else if (m.role === "event") {
      out.push(h("div", { class: "msg event" },
        h("div", { class: "event-text" }, c.text),
        c.workflow_id ? h("a", { href: `#/workflows/${enc(c.workflow_id)}` }, "查看工作流 →") : null));
    }
  }
  if (session.thinking) out.push(h("div", { class: "msg agent" }, h("div", { class: "thinking" }, h("span"), h("span"), h("span"), " 主 agent 正在处理…")));
  return out;
}

function toolLine(tc, result) {
  let args = {};
  try { args = JSON.parse(tc.arguments || "{}"); } catch (_) { /* show raw */ }
  const label = (TOOL_LABEL[tc.name] || (() => tc.name))(args);
  if (tc.name === "propose_workflow") return h("div", { class: "tool-line" }, h("span", { class: "tool-dot" }), label);
  let body = result ? result.content : "执行中…";
  try { body = JSON.stringify(JSON.parse(body), null, 2); } catch (_) { /* plain text result */ }
  return h("details", { class: "tool-line" },
    h("summary", {}, h("span", { class: "tool-dot" }), label, result ? null : h("span", { class: "muted" }, "（执行中）")),
    h("pre", { class: "box" }, body.length > 4000 ? body.slice(0, 4000) + "\n…" : body));
}

function planDestination(level, ov, zones) {
  if (zones) {
    if (!zones.length) return h("span", { class: "badge s-failed" }, "没有可执行的区域");
    return zones.map((name) => {
      const z = ov.zones.find((x) => x.name === name);
      return z && z.sealed ? h("span", { class: "badge sealed" }, lockIcon(), `${name} 区（只进不出）`) : h("span", { class: "badge" }, `${name} 区`);
    });
  }
  const sealed = ov.zones.find((z) => z.sealed && rank(level) >= rank(z.min_level) && rank(level) <= rank(z.clearance));
  if (sealed) return h("span", { class: "badge sealed" }, lockIcon(), `${sealed.name} 区（只进不出）`);
  const open = ov.zones.find((z) => !z.sealed && rank(level) >= rank(z.min_level) && rank(level) <= rank(z.clearance));
  return open ? h("span", { class: "badge" }, `${open.name} 区`) : h("span", { class: "badge s-failed" }, "没有可执行的区域");
}

const rank = (lv) => ["L0", "L1", "L2", "L3"].indexOf(lv);

function planCard(plan, session, ov, refresh) {
  const wf = plan.workflow_id && session.workflows[plan.workflow_id];
  const approve = async (btn) => {
    btn.disabled = true;
    try { await api.post(`/api/plans/${enc(plan.id)}/approve`); toast("已批准，开始执行"); refresh(); } catch (e) { toast(e.message, true); btn.disabled = false; }
  };
  const rejecting = state.rejecting && state.rejecting.plan === plan.id;
  const reasonBox = h("textarea", { class: "chat-input", rows: 2, placeholder: "拒绝理由（会告诉主 agent，帮助它修改计划）" });
  if (rejecting) reasonBox.value = state.rejecting.text || "";
  reasonBox.addEventListener("input", () => (state.rejecting.text = reasonBox.value));
  const reject = async () => {
    try {
      await api.post(`/api/plans/${enc(plan.id)}/reject`, { reason: reasonBox.value });
      state.rejecting = null;
      toast("已拒绝，主 agent 会根据理由修改");
      refresh();
    } catch (e) { toast(e.message, true); }
  };
  const sealedZones = new Set(ov.zones.filter((z) => z.sealed).map((z) => z.name));
  const toOpen = plan.spec.tasks.filter((t) => {
    const lv = plan.levels[t.id];
    return lv.zones ? lv.zones.some((z) => !sealedZones.has(z)) : !ov.zones.some((z) => z.sealed && rank(lv.level) >= rank(z.min_level));
  });
  const commands = plan.spec.tasks.reduce((n, t) => n + (t.acceptance || []).length, 0);

  return h("div", { class: `plan plan-${plan.status}` },
    h("div", { class: "row" },
      h("strong", {}, `计划：${plan.spec.name}`),
      h("span", { class: `badge ${plan.status === "pending" ? "s-running" : plan.status === "approved" ? "s-succeeded" : "s-failed"}` }, PLAN_STATUS[plan.status]),
      h("span", { class: "spacer" }),
      wf ? h("a", { href: `#/workflows/${enc(plan.workflow_id)}`, class: "row", style: "gap:6px" }, statusBadge(wf.status), "查看工作流 →") : null),
    plan.explanation ? h("div", { class: "plan-explain" }, plan.explanation) : null,
    h("table", { class: "plan-table" },
      h("thead", {}, h("tr", {}, ["任务", "能力", "依赖", "级别", "去向"].map((t) => h("th", {}, t)))),
      h("tbody", {}, plan.spec.tasks.map((t) => {
        const lv = plan.levels[t.id];
        return h("tr", {},
          h("td", {},
            h("div", {}, t.title),
            h("div", { class: "muted", style: "font-size:12px" }, t.id),
            t.workspace && t.workspace.type !== "none"
              ? h("div", { class: "muted", style: "font-size:12px" }, `工作区：${{ git: "git 仓库", dir: "目录" }[t.workspace.type] || t.workspace.type} ${t.workspace.source || ""}${t.workspace.ref ? ` @ ${t.workspace.ref}` : ""}`)
              : null,
            t.acceptance && t.acceptance.length
              ? h("div", { class: "plan-cmds" }, h("div", {}, "验收命令（在执行器上以 shell 运行）"), t.acceptance.map((c) => h("code", {}, c)))
              : null,
            t.description ? h("details", { class: "plan-desc" }, h("summary", {}, "agent 将收到的完整内容"), h("div", { class: "text-block" }, `${t.title}\n\n${t.description}`)) : null),
          h("td", {}, t.requires.map((r) => h("span", { class: "chip" }, r))),
          h("td", {}, t.depends_on.length ? t.depends_on.map((d) => h("span", { class: "chip" }, d)) : h("span", { class: "muted" }, "—")),
          h("td", { title: lv.reasons.join("\n") }, levelBadge(lv.level, true), h("div", { class: "muted", style: "font-size:11px;margin-top:2px" }, lv.reasons[lv.reasons.length - 1])),
          h("td", {}, planDestination(lv.level, ov, lv.zones)));
      }))),
    plan.status === "pending" ? [
      toOpen.length
        ? h("div", { class: "notice sealed", style: "margin-top:10px" },
          `批准前请确认：${toOpen.length} 个任务会交给普通区 agent，展开“agent 将收到的完整内容”检查其中没有不该外传的信息。`)
        : null,
      commands
        ? h("div", { class: "notice warn", style: "margin-top:10px" }, `计划包含 ${commands} 条由主 agent 编写的验收命令，会在执行器机器上运行，请逐条确认。`)
        : null,
      rejecting
        ? h("div", { style: "margin-top:10px" }, reasonBox,
          h("div", { class: "row", style: "margin-top:8px" },
            h("button", { class: "btn danger", onclick: reject }, "确认拒绝"),
            h("button", { class: "btn", onclick: () => { state.rejecting = null; refresh(); } }, "取消")))
        : h("div", { class: "row", style: "margin-top:12px" },
          h("button", { class: "btn primary", onclick: (e) => approve(e.currentTarget) }, "批准并执行"),
          h("button", { class: "btn", onclick: () => { state.rejecting = { plan: plan.id, text: "" }; refresh(); } }, "拒绝")),
    ] : null,
    plan.status === "rejected" && plan.reason ? h("div", { class: "muted", style: "margin-top:8px;font-size:13px" }, `拒绝理由：${plan.reason}`) : null);
}

// ------------------------------------------------------------------ boot

document.getElementById("logout").addEventListener("click", logout);
window.addEventListener("hashchange", route);
route();
