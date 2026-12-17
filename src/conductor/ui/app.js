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
  const [, view, arg] = (location.hash || "#/workflows").split("/");
  for (const a of document.querySelectorAll("#nav a")) a.classList.toggle("active", a.dataset.route === view);
  refreshRunnerStatus();
  try {
    if (view === "workflows" && arg) await viewWorkflow(decodeURIComponent(arg));
    else if (view === "submit") viewSubmit();
    else if (view === "agents") await viewAgents();
    else if (view === "audit") await viewAudit();
    else await viewWorkflows();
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

// ------------------------------------------------------------------ audit

const AUDIT_LABEL = {
  "workflow.submit": "提交工作流", "workflow.cancel": "取消工作流", "task.assign": "派发任务", "run.complete": "运行结束",
  "run.expired": "租约过期", "artifact.read": "读取产物", "artifact.denied": "拒绝访问", "artifact.download": "下载产物",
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

// ------------------------------------------------------------------ boot

document.getElementById("logout").addEventListener("click", logout);
window.addEventListener("hashchange", route);
route();
