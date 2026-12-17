# conductor

把多个 agent 工具（opencode、Claude Code、Codex、Gemini CLI……）组织成一个常驻的协同系统；敏感任务只交给运行在可信区、连接公司私有模型服务的 agent，且可信区的结果只进不出。

设计说明见 [docs/design.md](docs/design.md)。

## 快速开始

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -e '.[dev]'
pytest
```

### 1. 启动编排服务

```bash
export CONDUCTOR_ADMIN_TOKEN=... CONDUCTOR_TRUSTED_ZONE_TOKEN=... CONDUCTOR_GENERAL_ZONE_TOKEN=... CONDUCTOR_HOOK_SECRET=...
conductor serve --config examples/server.yaml --host 0.0.0.0 --port 8700
```

### 2. 在各区域启动执行器

可信区主机（网络出口只放行编排服务和私有模型服务）：

```bash
export CONDUCTOR_TRUSTED_ZONE_TOKEN=... COMPANY_LLM_KEY=...
conductor runner --config examples/runner-trusted.yaml
```

普通区主机：

```bash
export CONDUCTOR_GENERAL_ZONE_TOKEN=... ANTHROPIC_API_KEY=... OPENAI_API_KEY=...
conductor runner --config examples/runner-general.yaml
```

### 3. 打开网页控制台

浏览器访问 `http://<编排服务地址>:8700/`，输入 `CONDUCTOR_ADMIN_TOKEN` 登录。控制台提供：

- **工作流**：列表与进度；详情页显示任务关系图（实时刷新）、每个任务的级别判定依据、执行者、产物下载和运行日志。只进不出区域执行的任务带锁形标记，只显示状态。
- **提交工作流**：在线编辑 YAML，内置示例，提交后立即显示每个任务的敏感级别和判定依据。
- **Agent 与区域**：各区域的权限级别、执行器是否在线，各 agent 的能力和当前并发。
- **审计日志**：按内容筛选，可只看被拒绝的访问。

控制台和 API 使用同一个管理令牌，令牌只保存在当前浏览器标签页中。服务直接以 HTTP 提供页面，跨网络使用时请放在 HTTPS 反向代理之后。

### 4. 用命令行提交工作流

```bash
export CONDUCTOR_ADMIN_TOKEN=... CONDUCTOR_SERVER=http://conductor.internal.example.com:8700
conductor submit examples/workflow-payment.yaml --wait
conductor status <workflow-id>
```

也可以通过 webhook 触发，见 `examples/server.yaml` 中的 `triggers`。

## 示例文件

| 文件 | 说明 |
| --- | --- |
| `examples/server.yaml` | 区域、agent、分类规则、webhook 触发器 |
| `examples/runner-trusted.yaml` | 可信区执行器（opencode + 私有模型） |
| `examples/runner-general.yaml` | 普通区执行器（Claude Code、Codex、Gemini） |
| `examples/opencode-private.json` | 只允许使用公司私有模型服务的 opencode 配置 |
| `examples/workflow-payment.yaml` | 普通任务与敏感任务混合的工作流 |
