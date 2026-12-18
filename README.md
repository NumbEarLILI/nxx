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
export CONDUCTOR_ADMIN_TOKEN=... CONDUCTOR_TRUSTED_ZONE_TOKEN=... CONDUCTOR_GENERAL_ZONE_TOKEN=... CONDUCTOR_HOOK_SECRET=... CONDUCTOR_COORDINATOR_TOKEN=...
conductor serve --config examples/server.yaml --host 0.0.0.0 --port 8700
```

各令牌自行生成（如 `openssl rand -hex 32`），且必须互不相同。

### 2. 在各区域启动执行器

可信区主机（网络出口只放行编排服务和私有模型服务）：

```bash
export CONDUCTOR_TRUSTED_ZONE_TOKEN=... COMPANY_LLM_KEY=...
conductor runner --config examples/runner-trusted.yaml
```

普通区主机（默认优先使用 Cursor CLI；它用 Cursor 的云端模型，所以只放在普通区）：

```bash
curl https://cursor.com/install -fsS | bash      # 安装 Cursor CLI（命令名 agent）
export CONDUCTOR_GENERAL_ZONE_TOKEN=... CURSOR_API_KEY=...   # 或在本机执行一次 agent login
conductor runner --config examples/runner-general.yaml
```

Claude Code、Codex、Gemini CLI 的接入方式见 `examples/runner-general.yaml`，不用的 agent 从执行器配置和 `server.yaml` 中删掉即可。

### 3. 在可信区启动主 agent

主 agent 负责和你对话、拆分任务、调度其他 agent。它能看到对话的全部内容，所以部署在可信区，只连接公司私有模型服务（任意 OpenAI 兼容、支持 tools 的接口）：

```bash
export CONDUCTOR_COORDINATOR_TOKEN=... PRIVATE_LLM_API_KEY=...
conductor coordinator --config examples/coordinator.yaml
```

主 agent 只能*提出*计划，由你在控制台批准后才执行（可用 `coordinator.auto_approve_max_level` 让低级别、且不含验收命令的计划自动执行）。它看不到只进不出区域的任何结果。模型建议使用 30B 以上的指令模型，过小的模型经常误解拒绝理由。

### 4. 打开网页控制台

浏览器访问 `http://<编排服务地址>:8700/`，输入 `CONDUCTOR_ADMIN_TOKEN` 登录。控制台提供：

- **对话**（默认页）：和主 agent 交谈。它提交的计划以卡片显示：每个任务的能力、依赖、敏感级别和判定依据、会去哪个区域、工作区和验收命令，可展开查看 agent 将收到的完整内容；点“批准并执行”或填写理由“拒绝”。工作流结束后主 agent 会读取结果并汇报。
- **工作流**：列表与进度；详情页显示任务关系图（实时刷新）、每个任务的级别判定依据、执行者、产物下载和运行日志。只进不出区域执行的任务带锁形标记，只显示状态。
- **提交工作流**：在线编辑 YAML，内置示例，提交后立即显示每个任务的敏感级别和判定依据。
- **Agent 与区域**：各区域的权限级别、执行器是否在线，各 agent 的能力和当前并发。
- **配置**：各 agent 实际执行的命令、区域与令牌环境变量、各执行器的工作区剔除和来源白名单、主 agent 用的模型和地址、敏感级别判定规则、webhook 触发器。执行器和主 agent 启动后 1 分钟内会把自己的配置上报给编排服务（环境变量只报名称，命令行里像密钥的参数会被隐藏）；服务端声明了却没有执行器提供的 agent、或执行器提供了却没声明的 agent 会醒目提示。
  - **在线编辑服务端配置**：点“编辑服务端配置”直接改 `server.yaml`。保存前列出与正在运行配置的每一处差异；降低隔离强度的修改（取消只进不出、提高区域级别、删除或下调判定规则、关闭内置检测、放宽自动批准、新增 webhook 等）必须勾选确认。保存后立即生效、无需重启，旧版本备份到 `data_dir/config-history/`，并记入审计日志。`data_dir` 和已有的令牌环境变量不能在线修改；新增区域或触发器引用的令牌必须已设置、至少 16 个字符且不与其他令牌相同。
  - 执行器的命令和主 agent 的模型保存在各自机器上，仍然是改对应 YAML 并重启该进程。
- **审计日志**：按内容筛选，可只看被拒绝的访问。

控制台和 API 使用同一个管理令牌，令牌只保存在当前浏览器标签页中。服务直接以 HTTP 提供页面，跨网络使用时请放在 HTTPS 反向代理之后。

### 5. 用命令行提交工作流

```bash
export CONDUCTOR_ADMIN_TOKEN=... CONDUCTOR_SERVER=http://conductor.internal.example.com:8700
conductor submit examples/workflow-payment.yaml --wait
conductor status <workflow-id>
```

也可以通过 webhook 触发，见 `examples/server.yaml` 中的 `triggers`。

## 示例文件

| 文件 | 说明 |
| --- | --- |
| `examples/server.yaml` | 区域、agent、分类规则、主 agent 接入、webhook 触发器 |
| `examples/coordinator.yaml` | 主 agent（私有模型服务地址、团队约定） |
| `examples/runner-trusted.yaml` | 可信区执行器（opencode + 私有模型） |
| `examples/runner-general.yaml` | 普通区执行器（Cursor CLI 优先，另有 Claude Code、Codex、Gemini） |
| `examples/opencode-private.json` | 只允许使用公司私有模型服务的 opencode 配置 |
| `examples/workflow-payment.yaml` | 普通任务与敏感任务混合的工作流 |
