# dsh-acp-agentarts-runtime

用 **AgentArts SDK for Node.js 的 Runtime** 把 **DeepSeek Harness 的 ACP 模式**（`dsh acp`）包装成一个标准 Agent 服务：

- **Token 级流式输出**：`POST /invocations` 返回 SSE，正文/思考按模型实际产生的 **token delta** 逐条下发（不是等 assistant 消息提交后才整块出现）；
- **用户权限审批回调**：`session/request_permission` 反向请求可以转发到用户自己的 HTTP 审批服务（也可以在进程内用函数处理，或按策略自动放行/拒绝）；
- **会话复用与恢复**：一个 `dsh acp` 子进程承载多个 ACP 会话，按 AgentArts `Session-Id` 复用；冷启动可用 `session/resume` 接回 DSH 持久化会话；
- **会话级系统提示词**：`systemPrompt` / `DSH_SYSTEM_PROMPT` 由 DSH 插件在 `system-prompt/assemble` 中注入，支持增量添加与直接替换（不是 MCP、不拼用户消息）；
- **浏览器工具（可选）**：`dsh-plugin/agentarts-browser` 把 AgentArts Browser 沙箱接成 `agentarts_browser` / `agentarts_browser_admin` 两个工具，同样用 `--patch` 注入，一个会话一个云端 Chromium，截图以图片形式回到模型；
- **DSH 零改动**：不修改 DSH 源码或 profile；启动时通过 `--patch` 挂载一个只写 ACP 帧的 token 转发插件，token 流不可用时自动回退到 ACP 提交块。

```
AgentArts 客户端（SSE）
        │ POST /invocations
        ▼
AgentArtsRuntimeApp  ← @huaweicloud/agentarts-sdk/sdk/runtime
        │ entrypoint → async generator → SSE frames
        ▼
DshAcpAgent ── SessionRegistry ── PromptRun ── PermissionBroker ──► 审批服务（HTTP 回调）
        │                              │
        └────────── AcpClient ◄────────┘
                       │ stdio NDJSON JSON-RPC 2.0
                       ▼
                  dsh acp 子进程
        ┌──────────────┴─────────────────────────────┐
        │ dsh-acp bridge                             │
        │   session/update（提交块、工具、权限…）     │
        │ acp-token-stream 插件（--patch 注入）       │
        │   agent/assistant-stream → token session/update
        └────────────────────────────────────────────┘
```

---

## 1. 快速开始

### 1.1 前置条件

| 依赖 | 要求 |
|---|---|
| Node.js | ≥ 20（本机验证 26.13.1） |
| `dsh` CLI | 建议 `@deepseek-ai/dsh` 0.2.2-rc.5（`dsh acp` 的 profile = `dsh-base` + `dsh-acp-app`） |
| 模型凭证 | 至少一种：项目 `.env` 里的 `DEEPSEEK_API_KEY`、`$DSH_HOME/.env`，或 DSH Web 端 Models 页保存的凭证 |
| AgentArts SDK | 本仓库通过 `file:../agentarts-sdk-js/packages/agentarts-sdk` 依赖本地 SDK 构建产物；正式发布时换成 registry 版本 |

```bash
node -v
dsh --version
npm install -g @deepseek-ai/dsh
```

### 1.2 安装与启动

```bash
cd dsh-acp-agentarts-runtime
npm install

cp .env.example .env
# 编辑 .env：至少填 DEEPSEEK_API_KEY；网关/华为云凭证按需填
npm start
# 默认监听 127.0.0.1:8080；容器内可用 AGENTARTS_BIND_IP=0.0.0.0、PORT=8080
```

`npm start` 会自动加载当前目录的 `.env`：

- `.env` 已被 `.gitignore` 忽略；仓库只提交 `.env.example`；
- **已存在的进程环境变量优先**，所以临时覆盖可直接 `DEEPSEEK_API_KEY=... npm start`；
- 用 `DSH_ENV_FILE=/path/to/.env` 可以指定别的文件；
- 示例脚本/嵌入式调用不自动加载 `.env`，可用 `node --env-file=.env examples/stream-client.mjs` 或显式 `export`。

启动日志会打印 ACP 命令、Token 流式状态、默认工作目录、权限模式、会话 TTL 和审批回调地址。

### 1.3 三个最小调用

```bash
# 1) 流式（SSE）：每行 data: 是一个 JSON 事件
curl -N -X POST http://127.0.0.1:8080/invocations \
  -H 'content-type: application/json' \
  -H 'x-hw-agentarts-session-id: s-001' \
  -d '{"prompt":"你好，用一句话介绍你自己","permission":{"mode":"allow"}}'

# 2) 非流式（一次性 JSON）
curl -s -X POST http://127.0.0.1:8080/invocations \
  -H 'content-type: application/json' \
  -d '{"prompt":"你好","stream":false,"permission":{"mode":"allow"}}'

# 3) 健康检查
curl -s http://127.0.0.1:8080/ping
# {"status":"Healthy","time_of_last_update":...}
```

### 1.4 带审批回调的示例客户端

`examples/stream-client.mjs` 会启动一个临时审批服务，把 `callbackUrl` 传给 runtime，并在终端里打印流式事件、处理审批：

```bash
# 默认自动允许
node examples/stream-client.mjs "在当前目录建 demo-output/hello.txt，并告诉我绝对路径"

# 自动拒绝（观察模型如何收尾）
node examples/stream-client.mjs "建一个文件" --reject

# 交互式审批（终端 y/N）
node examples/stream-client.mjs "建一个文件" --ask

# 连接远端 runtime
node examples/stream-client.mjs "..." --url https://your-host/invocations --api-key sk-...
```

非流式示例：

```bash
node examples/invoke-json.mjs "列一下当前目录"
```

### 1.5 Token 流式是怎么来的

`dsh acp` 的标准 `agent_message_chunk` 是**提交块**：`dsh-acp` 在 `assistant/message` 落库后才把一个 assistant 文本块作为一条 update 发出（`assistantUpdates` 按 block 投影）。所以只接 ACP 时，第一段文字要等整个消息块生成完才出现。

本适配层在启动 `dsh acp` 时额外挂载一个只读插件（`dsh-plugin/assistant-token-stream.mjs`）：

```bash
dsh --profile acp --patch <repo>/dsh-plugin/assistant-token-stream.patch.yml
# 等价于 dsh acp，但多了一个插件行
```

插件监听 DSH agent loop 的进程内事件 `agent/assistant-stream`，把每个 `text-delta` / `reasoning-delta` 写成**标准 ACP `session/update` 通知**（stdout 仍然是每行一个 JSON-RPC 帧，没有私有传输）：

```json
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"...","update":{"sessionUpdate":"agent_message_chunk","messageId":"token-<attemptId>","content":{"type":"text","text":"你"},"_meta":{"dsh-acp/token":true}}}}
```

适配层识别 `_meta["dsh-acp/token"]`：

- 把 token 更新按 `text_delta`（`token: true`）实时下发；
- 抑制随后到达的同一个提交块（否则文本会出现两次）；
- 整轮结束时对比 token 文本与 DSH 提交文本：
  - 一致：不做处理；
  - token 少了（丢帧/晚到）：补发缺失后缀（`text_delta` + `correction: true`）；
  - 不一致（重试/abandoned attempt）：发 `text_correction`，客户端用 DSH 的提交文本替换该通道已渲染内容。

插件由启动参数注入，不需要改 `~/.dsh/profiles/acp`，也不需要安装额外依赖。以下情况会自动回退到普通 `dsh acp`（只输出提交块，功能不受影响）：

- 显式传入 `acpArgs` / `DSH_ACP_ARGS`（高级用法，需自行包含 `--patch`）；
- `tokenStream:false` 或 `DSH_ACP_TOKEN_STREAM=0`；
- 自定义 `acpCommand` 且没有显式参数（无法保证是 DSH）。

> 由于插件写的是合法 ACP 更新，其他 ACP 客户端也能收到 token 帧；本适配层额外做了去重和校正。

---

## 2. 请求契约

`POST /invocations` 的 body 是 JSON 对象。除 `action` 外的字段都可以省略。

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `action` | `prompt` \| `list` \| `close` \| `cancel` \| `set_config` | `prompt` | 主操作；别名见 §2.2 |
| `prompt` | string \| ACP content blocks | — | `[{type:"text",text:"..."}]` 也可直接传；也接受 `input` / `message` / `query` / `text` |
| `messages` | array | — | OpenAI/AG-UI 风格消息数组；取最后一条 `role:"user"` 的文本（支持 `content` 为字符串或 content parts） |
| `sessionId` | string | 请求头 `x-hw-agentarts-session-id` | AgentArts 会话键；不传则本次调用创建**临时会话**并在结束后关闭 |
| `acpSessionId` | string | — | 显式指定要恢复的 DSH 会话 id（`session/list` 返回的就是它） |
| `cwd` | string | `DSH_AGENT_CWD` → `DSH_ACP_CWD` → 进程 cwd | 会话工作目录，必须绝对；同一会话后续请求不能改 cwd |
| `resume` | boolean | `true` | 会话不在内存时是否尝试 `session/resume` |
| `resumeStrict` | boolean | `false` | `true` 时恢复失败直接报错，不再新建会话 |
| `mcpServers` | array | `[]` | 传给 `session/new` / `session/resume` 的 MCP 服务器；支持 `{name,command,args,env}`（stdio）和 `{name,type:"http",url,headers}`（Streamable HTTP） |
| `gateway` | object | 见 §12 | AgentArts 网关 MCP 配置：`{mcpUrl}` 或 `{gatewayId,targetId/targetName}`，可带 headers/apiKey/bearerToken |
| `model` | string | `DSH_ACP_MODEL` | 会话模型；可传 ACP 的**不透明 value**，也可传选项 `name`（大小写不敏感） |
| `reasoningEffort` | string | `DSH_ACP_REASONING_EFFORT` | `reasoning_effort` 配置项 |
| `configOptions` | `[{configId,value}]` | — | 任意 ACP 会话配置项（`id` 也接受） |
| `systemPrompt` | string | `DSH_SYSTEM_PROMPT` | 会话级系统提示词；插件在 `system-prompt/assemble` 中注入，上限 256 KB |
| `systemPromptMode` | `append`/`replace`/`replace-all` | `DSH_SYSTEM_PROMPT_MODE` | 增量添加 / 替换 persona / 整段替换 |
| `stream` | boolean | `true` | `true` → SSE；`false` → 一次性 JSON |
| `permission` | object \| string | 见 §3 | 权限审批配置；`"allow"` / `"reject"` / `"cancel"` / `"callback"` 是简写 |
| `timeoutMs` | number | 600000 | 单轮 prompt 总超时；超时会取消本轮并输出 `prompt_timeout` |
| `queueTimeoutMs` | number | 60000 | 同一会话排队等待上一轮结束的超时 |
| `includeRaw` | boolean | `false` | 在每个事件里附加原始 ACP update（`raw`） |
| `includeEvents` | boolean | `false` | 非流式结果里附带完整事件数组 |
| `cursor` | string | — | `action:"list"` 的分页游标 |

请求头：

| 请求头 | 说明 |
|---|---|
| `x-hw-agentarts-session-id` | AgentArts 会话 id；body 未给 `sessionId` 时使用 |
| `x-hw-agentgateway-user-id` | 由 SDK 写入运行时上下文，当前适配层不消费 |
| `x-request-id` | 写入 `requestId`（不传则 SDK 生成 UUID） |

### 2.1 非流式结果

```json
{
  "output": "最终文本（只拼正文，不含思考）",
  "thought": "思考文本",
  "stopReason": "end_turn",
  "sessionId": "s-001",
  "acpSessionId": "73fa775e-0d95-45bf-8df0-adcc6307405c",
  "cwd": "C:\\work\\demo",
  "requestId": "5c5a91a8-...",
  "runId": "run_...",
  "configOptions": [ ... ACP 配置项完整状态 ... ],
  "mcpServers": [ { "name": "agentarts-gw", "type": "http", "url": "https://...", "headerNames": ["Authorization"] } ],
  "gateway": { "source": "direct", "endpoint": "https://...", "targetName": null },
  "toolCalls": [ { "toolCallId": "call-1", "title": "...", "status": "completed", "rawInput": {}, "rawOutput": {} } ],
  "permissions": [ { "requestId": "perm_...", "toolCall": {}, "options": [], "decision": "allow", "optionId": "allow-1", "source": "callback" } ],
  "usage": { "used": 42, "size": 1000 },
  "events": []
}
```

`output` 以 DSH 提交文本为准：token 模式结束时会把 token 文本与提交文本对齐（补后缀或 `text_correction`），因此重试、丢帧不会污染最终结果。

### 2.2 管理动作

```jsonc
// 列出 DSH 侧持久化、可恢复的会话（返回的是 ACP sessionId）
{ "action": "list", "cwd": "C:\\work\\demo" }
// → { "sessions": [{ "sessionId": "...", "cwd": "...", "title": "...", "updatedAt": "..." }], "nextCursor": null }

// 关闭会话：取消在途工作、落盘；记录仍可 resume
{ "action": "close", "sessionId": "s-001" }
// → { "closed": true, "sessionId": "s-001" }

// 取消当前轮（通知型，最终以 stopReason=cancelled 收尾）
{ "action": "cancel", "sessionId": "s-001" }
// → { "cancelled": true, "sessionId": "s-001" }

// 修改会话配置（model / reasoning_effort / 任意 configId）
{ "action": "set_config", "sessionId": "s-001", "model": "Fake Large", "reasoningEffort": "High" }
// → { "sessionId": "s-001", "configOptions": [ ... ] }
```

`prompt` 也接受别名 `invoke` / `chat` / `run`；`list` 接受 `list_sessions` / `sessions`；`set_config` 接受 `config`。

---

## 3. 用户权限审批回调

### 3.1 为什么需要它

ACP 的 `session/request_permission` 是 **agent → client 的 JSON-RPC 请求**：DSH 在执行敏感工具前发出它，客户端必须回答 `{outcome:{outcome:"selected",optionId}}` 或 `{outcome:{outcome:"cancelled"}}`，否则这一轮会一直等。

适配层把每个请求变成三件事：

1. SSE 里下发 `permission_request` 事件（让前端/日志看到"正在等谁批什么"）；
2. 调用你配置的审批通道拿决定；
3. 把决定翻译回 ACP，并下发 `permission_resolved`。

### 3.2 三种审批模式

`permission.mode`（或环境变量 `DSH_ACP_PERMISSION_MODE`）：

| 模式 | 行为 | 适用 |
|---|---|---|
| `callback`（默认） | `POST callbackUrl` 等 JSON 决定；没有 URL 且没有进程内 hook 时按 `fallback` 处理 | 人机协同、外部审批系统 |
| `allow` | 按 option `kind` 选 `allow_once`（没有则 `allow_always`） | 无人值守、信任沙箱 |
| `reject` | 选 `reject_once`（没有则 `reject_always`），工具被拒绝但模型可继续收尾 | 只读/审计场景 |
| `cancel` | 直接回 `cancelled` | 快速失败 |

进程内 hook（嵌入本模块时使用）：

```js
import { createAgentArtsServer } from 'dsh-acp-agentarts-runtime';

const { run } = createAgentArtsServer({
  onPermissionRequest: async ({ requestId, toolCall, options }) => {
    // 返回 "allow_once" / { decision: "reject" } / { optionId: "..." } 均可
    return { decision: 'allow_once' };
  },
});
run('0.0.0.0', 8080);
```

hook 的优先级高于 `callbackUrl`；请求级 `permission.callbackUrl` 覆盖实例级配置。

### 3.3 回调协议（适配层 → 你的审批服务）

请求：

```http
POST {callbackUrl}
content-type: application/json
accept: application/json
x-dsh-acp-request-id: perm_5f0c...

{
  "type": "dsh-acp/permission_request",
  "requestId": "perm_5f0c...",
  "sessionId": "s-001",                       // AgentArts 会话键
  "acpSessionId": "73fa775e-...",             // DSH 会话 id
  "createdAt": "2026-11-24T00:00:00.000Z",
  "expiresAt": "2026-11-24T00:02:00.000Z",
  "toolCall": {
    "toolCallId": "call-1",
    "title": "Write file",
    "kind": "edit",
    "status": "pending",
    "rawInput": { "path": "demo-output/hello.txt" }
  },
  "options": [
    { "optionId": "allow-1", "name": "Allow once", "kind": "allow_once" },
    { "optionId": "reject-1", "name": "Reject once", "kind": "reject_once" }
  ],
  "request": { "sessionId": "73fa775e-...", "toolCall": { ... }, "options": [ ... ] }
}
```

响应（HTTP 200，JSON；也接受裸文本 `allow` / `reject` / `cancel`）：

```jsonc
{ "decision": "allow_once" }                       // allow / allow_once / allow_always
{ "decision": "reject_once" }                      // reject / reject_once / reject_always
{ "decision": "cancel" }                           // cancel / cancelled / dismiss
{ "optionId": "allow-1" }                          // 直接选某个 option
{ "outcome": "allow" }                             // 同上，另一种写法
{ "outcome": { "outcome": "selected", "optionId": "allow-1" } }  // 原生 ACP 响应
```

判定规则：

| 回调值 | 选中的 option |
|---|---|
| `allow` / `approve` / `yes` / `true` | 优先 `allow_once`，其次 `allow_always` |
| `allow_always` | 优先 `allow_always` |
| `reject` / `deny` / `no` / `false` | 优先 `reject_once`，其次 `reject_always` |
| `reject_always` | 优先 `reject_always` |
| `cancel` / `dismiss` / `abort` | ACP `cancelled`，不选任何 option |
| `optionId` | 按 `optionId` 精确匹配（匹配不到视为非法） |

失败与超时：

| 情况 | 结果 |
|---|---|
| HTTP 非 2xx / 连接失败 / JSON 非法 / 无法识别的决定 | 使用 `permission.fallback`（默认 `cancel`），`permission_resolved.source = "fallback"`，`error.code = "permission_callback_http_error"` 等 |
| 超过 `permission.timeoutMs`（默认 5 分钟） | 回退 `fallback`，`error.code = "permission_callback_timeout"` |
| 本轮被取消 / prompt 超时 | 立即回 `cancelled`，`source = "aborted"` |
| 没有 `callbackUrl` 也没有 hook | 回退 `fallback`，`error.code = "permission_callback_not_configured"` |

> `fallback` 可用 `permission.fallback` 或 `DSH_ACP_PERMISSION_FALLBACK` 调整；`cancel` 最安全（工具不执行），`reject` 会让模型收到"被拒绝"，`allow` 等价自动放行。

### 3.4 时序

```
客户端              AgentArts runtime            dsh acp                审批服务
  │ POST /invocations      │                       │                      │
  │───────────────────────►│ session/new           │                      │
  │                        │──────────────────────►│                      │
  │◄── session_ready ──────│                       │                      │
  │◄── run_started ────────│ session/prompt        │                      │
  │                        │──────────────────────►│                      │
  │◄── text_delta ─────────│◄── session/update ────│                      │
  │◄── tool_call ──────────│◄── session/update ────│                      │
  │◄── permission_request ─│◄─ request_permission ─│                      │
  │                        │── POST 审批 ─────────────────────────────────►│
  │                        │◄──────────────────────────── {decision:...} ─│
  │◄── permission_resolved │── outcome ───────────►│                      │
  │◄── tool_call_update ───│◄── session/update ────│                      │
  │◄── usage ──────────────│                       │                      │
  │◄── run_finished ───────│◄── {stopReason} ──────│                      │
```

### 3.5 安全提示

- `callbackUrl` 来自调用方时等于允许其让 runtime 向任意地址发 POST（SSRF）。多租户部署建议：固定 `DSH_ACP_APPROVAL_CALLBACK_URL`、在网络层限制出站，或只用进程内 hook。
- 审批服务应校验 `requestId` / `sessionId`（必要时加共享密钥头：`permission.headers` / `DSH_ACP_APPROVAL_HEADERS`）。
- 默认 `callback` + 无回调地址时，权限请求会被取消（不是放行）。需要无人值守放行时显式设 `permission:{mode:"allow"}` 或 `DSH_ACP_PERMISSION_MODE=allow`。

---

## 4. SSE 事件

每个 SSE 帧形如 `data: {"type":"...", ...}\n\n`。所有事件都带 `type`；`includeRaw:true` 时附带 `raw`（原始 ACP update）。

token 模式（默认）下，正文和思考会以 `token:true` 的 `text_delta` 逐 token 到达；`text_start`/`text_end` 的 `messageId` 形如 `token-<attemptId>`。回退模式（token 流不可用）下，`text_delta` 来自 ACP 提交块，没有 `token` 标记。

| `type` | 关键字段 | 说明 |
|---|---|---|
| `session_ready` | `sessionId`、`acpSessionId`、`cwd`、`configOptions`、`reused`、`resumed`、`resumeError`、`ephemeral` | 会话已创建/复用/恢复；`reused` 表示内存复用，`resumed` 表示 `session/resume` 成功 |
| `run_started` | `runId`、`requestId`、`sessionId`、`acpSessionId` | 一轮开始 |
| `text_start` | `channel`（`message`/`thought`/`user`）、`messageId`、`token?` | 一条流式消息开始；token 模式下 `messageId` 为 `token-<attemptId>` |
| `text_delta` | `channel`、`delta`、`messageId`、`token?`、`correction?` | 文本增量；token 流启用时是**模型实际 token 增量**（`token:true`），否则是 ACP 提交块 |
| `text_end` | `channel`、`messageId` | 一条消息结束 |
| `text_correction` | `channel`、`text`、`messageId`、`reason` | token 视图与 DSH 提交文本不一致时，用 `text` 替换该通道已渲染内容 |
| `content` | `channel`、`content`、`messageId` | 非文本内容块（图片/资源等） |
| `tool_call` | `toolCallId`、`title`、`name`、`kind`、`status`、`content`、`locations`、`rawInput` | 工具调用开始 |
| `tool_call_update` | `toolCallId`、`status`、`content`、`rawOutput`、... | 工具进度/结果；`status` 常见 `completed` / `failed` |
| `usage` | `used`、`size`、`cost?` | 上下文用量 |
| `permission_request` | `requestId`、`sessionId`、`acpSessionId`、`toolCall`、`options`、`expiresAt`、`request` | 需要用户决定 |
| `permission_resolved` | `requestId`、`decision`、`optionId`、`source`、`elapsedMs`、`error?` | 决定已回给 DSH；`source` ∈ `policy`/`callback`/`hook`/`fallback`/`aborted` |
| `config_option_update` | `configOptions` | 会话配置变化 |
| `session_info` | `title`、`updatedAt` | ACP `session_info_update` |
| `available_commands` / `mode` / `plan` / `compaction` | 对应 ACP 字段 | 其他标准更新 |
| `update` | `sessionUpdate`、`update` | 未识别的更新兜底 |
| `error` | `code`、`message`、`statusCode?`、`data?`、`fatal` | 本轮失败；流式调用仍以 HTTP 200 开始，错误在流里 |
| `run_finished` | `stopReason`、`runId`、`requestId`、`sessionId`、`acpSessionId`、`cwd`、`durationMs`、`error?` | 整轮结束；`stopReason` 取 ACP 值（`end_turn`/`cancelled`/...） |

非流式（`stream:false`）时，同样的语义被折叠成一个 JSON 结果（§2.1）；运行期错误会变成 HTTP 4xx/5xx + `{"error":{"code","message","data"}}`。

---

## 5. 会话、并发与生命周期

- **键映射**：AgentArts 会话键 → 一个 ACP session。优先取 body `sessionId` / `threadId` / `conversationId`，否则用请求头 `x-hw-agentarts-session-id`。
- **复用**：同一键的后续请求复用内存里的 ACP 会话（`session_ready.reused=true`）。
- **冷启动恢复**：内存里没有时会尝试 `session/resume`：
  - 传了 `acpSessionId`，或 AgentArts 键本身是 UUID（DSH session id 的形状）时尝试；
  - `cwd` 必须与创建时一致；
  - 默认失败后新建（`resumeError` 会出现在 `session_ready` 里）；`resumeStrict:true` 则直接报错。
- **无会话键**：创建临时 ACP 会话，运行结束自动 `session/close`；结果里会带 `ephemeral_*` 键，但无法再续聊。
- **串行**：ACP 同一会话一次只允许一个 prompt。适配层按会话排队，超过 `queueTimeoutMs` 返回 409 `session_busy`。
- **并发**：不同会话可并行；进程级并发上限 `DSH_ACP_MAX_RUNS`（默认 32），超过后流式返回 `service_busy` 错误事件，非流式返回 503。
- **TTL**：空闲超过 `DSH_ACP_SESSION_TTL_MS`（默认 30 分钟）的会话会被 `session/close` 回收；最多 `DSH_ACP_MAX_SESSIONS`（默认 50）个，满时淘汰最久未用的空闲会话。
- **cwd**：`session/new` 时固定；同键后续请求传不同 cwd 会 409 `session_cwd_mismatch`。默认 cwd = `DSH_AGENT_CWD` → `DSH_ACP_CWD` → 进程 cwd。DSH 的 `workspace-write` 沙箱以**会话 cwd** 为工作区根；适配层只让 DSH 子进程从隔离临时目录启动（避免它读取项目 `.env`），不影响会话工作目录。`DSH_ACP_ALLOW_CWD_OVERRIDE=0` 可禁止请求覆盖。
- **进程崩溃**：`dsh acp` 退出后，内存会话全部失效；下一次请求自动重启子进程。已持久化的 DSH 会话可用 `{action:"list"}` 拿到 id，再用 `acpSessionId` 恢复。

---

## 6. 配置项

所有配置都可用 `.env` / 环境变量（容器）或构造参数（嵌入）。显式参数优先；`npm start` 会加载 `.env`，而进程环境变量优先于 `.env`。完整键与默认值见 [.env.example](.env.example)；`DSH_ENV_FILE` 可指定其他文件。

> 安全提示：`.env` 已在 `.gitignore` 中，凭证不要提交。如果从旧版本升级，旧版本曾把部分凭证写在源码/提交历史里，建议轮换 `HUAWEICLOUD_SDK_AK/SK`、`DEEPSEEK_API_KEY` 和网关 API Key。

### 6.1 ACP 子进程

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `DSH_ACP_COMMAND` | Windows `dsh.cmd`，其他 `dsh` | 启动命令（Windows 上 `.cmd` 会自动经 `cmd.exe /d /s /c`） |
| `DSH_ACP_ARGS` | 自动注入 token/system-prompt patch | 参数，按空白/引号拆分；显式设置后不再自动注入 `--patch`（除非参数里自己包含 `--patch`） |
| `DSH_ACP_CWD` | 当前进程 cwd | 默认会话工作目录（沙箱根）；DSH 子进程本身固定从隔离临时目录启动，避免读取适配层 `.env` |
| `DSH_ACP_CHILD_ENV` | — | 追加给子进程的环境变量（JSON 对象），与父进程环境合并 |
| `DSH_ACP_REQUEST_TIMEOUT_MS` | `60000` | 非 prompt 请求（initialize/new/resume/close/...）超时 |
| `DSH_ACP_VERBOSE` | `0` | `1` 时把每个 ACP 帧打到 stderr |

> `.env` 隔离：DSH 会读取**进程 cwd** 的 `.env`，并拒绝其中任何 `DSH_*` 变量（bootstrap-only）。适配层因此让 `dsh acp` 从私有临时目录启动；会话 cwd 仍按 `DSH_AGENT_CWD` / `DSH_ACP_CWD` / 请求 `cwd` 传给 `session/new`，沙箱根也取会话 cwd。适配层自己的 `.env` 只在父进程中加载，再通过继承环境传给 DSH。

### 6.2 会话默认值

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `DSH_AGENT_CWD` | `DSH_ACP_CWD` 或进程 cwd | 会话默认工作目录 |
| `DSH_ACP_MODEL` | — | 新建会话时应用的模型（value 或 option name） |
| `DSH_ACP_REASONING_EFFORT` | — | 新建会话时应用的推理强度 |
| `DSH_SYSTEM_PROMPT` | — | 默认系统提示词；请求里的 `systemPrompt` 可覆盖（空字符串表示禁用） |
| `DSH_SYSTEM_PROMPT_MODE` | `append` | 默认模式：`append` / `replace` / `replace-all` |
| `DSH_ACP_SESSION_TTL_MS` | `1800000` | 空闲回收时间 |
| `DSH_ACP_MAX_SESSIONS` | `50` | 最大会话数 |
| `DSH_ACP_QUEUE_TIMEOUT_MS` | `60000` | 同会话排队超时 |
| `DSH_ACP_PROMPT_TIMEOUT_MS` | `600000` | 单轮总超时 |
| `DSH_ACP_MAX_RUNS` | `32` | 并发运行上限 |
| `DSH_ACP_DEFAULT_STREAM` | `true` | 未传 `stream` 时是否 SSE |
| `DSH_ACP_TOKEN_STREAM` | `true` | 是否挂载 token 转发插件；`0` 时回退到 ACP 提交块 |
| `DSH_ACP_INCLUDE_RAW` | `false` | 事件里默认附带原始 ACP update |
| `DSH_ACP_ALLOW_CWD_OVERRIDE` | `true` | 是否允许请求体覆盖 cwd |
| `DSH_ACP_EAGER` | `false` | 启动时预连接 ACP；配合 `/ping` 的 `Initing`/`Unhealthy` |

### 6.3 权限审批

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `DSH_ACP_PERMISSION_MODE` | `callback` | `callback` / `allow` / `reject` / `cancel` |
| `DSH_ACP_APPROVAL_CALLBACK_URL` | — | 实例级审批回调地址 |
| `DSH_ACP_APPROVAL_HEADERS` | `{}` | 回调附加头（JSON） |
| `DSH_ACP_APPROVAL_TIMEOUT_MS` | `300000` | 单个审批等待时长 |
| `DSH_ACP_PERMISSION_FALLBACK` | `cancel` | 回调失败/超时/未配置时的兜底决定 |

### 6.4 Runtime / 日志

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8080` | HTTP 端口 |
| `AGENTARTS_BIND_IP` / `HOST` | 容器内 `0.0.0.0`，本机 `127.0.0.1` | 监听地址 |
| `DSH_ACP_DEBUG` | `false` | Runtime SDK 的 debug 开关 |
| `DSH_ACP_MAX_CONCURRENCY` | `15` | Runtime SDK 的 `/invocations` 并发上限 |
| `DSH_ACP_LOG_LEVEL` | `info` | 适配层日志（`debug`/`info`/`warn`/`error`/`silent`） |
| `AGENTARTS_LOG_LEVEL` | `INFO` | AgentArts SDK 自身日志级别 |

### 6.5 AgentArts 网关 MCP

`DSH_AGENTARTS_GATEWAY_*` 系列（endpoint、gateway/target、headers、api key、缓存）见 §12.2。

### 6.6 AgentArts 浏览器

`DSH_AGENTARTS_BROWSER_*` 系列（资源名、认证方式、数据面 key、闲置回收、截图上限）见 §14.2。

---

## 7. 错误码

流式调用在 SSE 里给 `error` + `run_finished`；非流式/解析阶段给 HTTP 状态码。

| HTTP | `code` | 触发 |
|---|---|---|
| 400 | `invalid_payload` / `missing_prompt` / `unknown_action` | body 不合法、没有用户输入、未知 action |
| 400 | `invalid_permission_mode` / `invalid_permission_fallback` / `invalid_permission_callback` | 权限配置非法 |
| 400 | `cwd_override_disabled` | 实例禁止按请求改 cwd |
| 404 | `unknown_session` | `set_config` 指向未打开且不在内存的会话 |
| 409 | `session_cwd_mismatch` | 同会话切换 cwd |
| 409 | `session_busy` | 排队超过 `queueTimeoutMs` |
| 409 | `session_closed` / `session_resume_failed` | 会话已关闭 / 严格恢复失败 |
| 401 | `gateway_auth_required` | 网关 authorizer 要求认证但未配置 apiKey / bearerToken / accessToken |
| 502 | `acp_error` / `acp_start_failed` / `session_create_failed` / `gateway_mcp_mount_failed` | ACP 请求失败、子进程起不来、`session/new` 异常、网关 MCP 挂载失败 |
| 503 | `service_busy` / `session_limit` / `shutting_down` / `acp_not_connected` | 并发/会话数满、正在关闭 |
| 504 | `prompt_timeout` | 单轮超时（非流式）；流式在事件里给同 code |

模型凭证缺失会以 ACP 错误透传，例如：

```
Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"; ...
```

---

## 8. 代码结构

MCP 从请求到工具调用的完整链路（含代码索引和失败点）见 [docs/mcp-call-flow.md](docs/mcp-call-flow.md)；整体实现总结见 [docs/implementation-summary.md](docs/implementation-summary.md)。

```
src/
├── acp-client.js        ACP v1 stdio 客户端：NDJSON 分帧、请求/通知/反向请求、子进程生命周期
├── async-queue.js       推送式通知 → 拉取式 async generator 的桥
├── agent.js             请求解析、ACP 连接与反向请求路由、动作编排
├── config.js            环境变量/参数归一化（含 token / system-prompt 插件 patch 的启动参数）
├── env.js                零依赖 .env 解析/加载（进程环境优先）
├── event-mapper.js      session/update → 稳定的事件词表（文本 start/delta/end）
├── gateway-mcp.js       AgentArts 网关 target → ACP MCP server；header/URL/缓存/错误处理
├── system-prompt.js     会话级系统提示词文件存储（供 DSH systemPrompt 插件读取）
├── permission-broker.js 权限决定：policy / hook / HTTP callback / fallback
├── run.js               单轮 prompt：事件队列、token/提交去重与校正、超时、取消、审批应答
├── sessions.js          会话注册表：复用、恢复、排队、TTL、关闭
├── server.js            AgentArtsRuntimeApp 接线：/invocations、/ping、lifespan
├── main.js              CLI 入口（环境变量 + 优雅退出）
└── index.js             公共导出
dsh-plugin/
├── assistant-token-stream.mjs        DSH cordis 插件：agent/assistant-stream → ACP token update
├── assistant-token-stream.patch.yml  --patch 挂载文件
├── mcp-sse-bridge.mjs                legacy SSE MCP → stdio MCP 透明桥
├── system-prompt-injector.mjs        DSH 插件：按会话文件注册 systemPrompt.section
├── system-prompt.patch.yml           --patch 挂载文件
├── agentarts-browser.patch.yml       --patch 挂载文件（浏览器工具）
└── agentarts-browser/                AgentArts 浏览器工具 bundle
    ├── index.js                      DSH 插件入口：注册两个工具、闲置回收、卸载即停
    ├── package.json                  bundle 清单（dsh.bundle.patch + locale/icon）
    ├── cordis.patch.yml              bundle 安装时使用的插件行
    ├── lib/config.js                 设置解析（loader config > 环境变量 > 默认）
    ├── lib/sdk.js                    按需解析 @huaweicloud/agentarts-sdk（Browser 类）
    ├── lib/session-manager.js        每会话一个云端浏览器：懒启动、串行、端点发现、闲置回收
    ├── lib/tools.js                  两个工具的 schema / 校验 / 动作分派 / 截图落图
    ├── lib/format.js                 有界文本投影、截图 base64 识别、二进制脱敏
    ├── locale/{en,zh}.json           插件页标题与描述
    ├── docs/DETAIL.md                插件页详情文档
    ├── icon.svg
    └── README.md                     浏览器工具完整说明
examples/
├── stream-client.mjs    SSE 客户端 + 内置审批服务（--allow/--reject/--ask）
├── invoke-json.mjs      非流式调用
├── gateway-target.mjs   解析并打印 AgentArts 网关 MCP target
├── gateway-token.mjs    本地获取 workload access token（网关 401 排查）
└── gateway-probe.mjs    探测网关接受的认证头组合
tests/
├── fixtures/fake-acp-agent.mjs  假 ACP agent（含 token 帧/提交块两种模式）
├── acp-client.test.mjs
├── config.test.mjs
├── env.test.mjs
├── gateway-mcp.test.mjs
├── mcp-sse-bridge.test.mjs
├── permission-broker.test.mjs
├── protocol.test.mjs
├── runtime-e2e.test.mjs
├── system-prompt.test.mjs
├── token-plugin.test.mjs
└── agentarts-browser.test.mjs        浏览器工具：注册、会话、截图、凭据、配置、patch 注入
```

关键设计取舍：

- **一个 ACP 连接、多会话**：ACP 允许一条 stdio 连接上并行多个会话，避免每个 AgentArts 会话起一个 `dsh` 进程（启动成本高、内存大）。
- **事件不落库**：适配层只做转发和聚合；DSH 的 session JSONL 才是会话账本。
- **审批在 reverse request 里同步等**：这是 ACP 的语义；等待期间流式事件仍会继续下发（例如 `permission_request` 本身），不会阻塞 SSE。
- **取消是通知**：`session/cancel` 没有响应；是否真取消看 `run_finished.stopReason`。客户端断开或超时都会发取消。

---

## 9. 测试与验证

### 9.1 自动测试（不消耗模型额度）

```bash
npm test
# 103 项：ACP 客户端 5 + 权限 9 + 协议 2 + 配置 5 + .env 3 + token 插件 3 + 网关 16 + SSE bridge 1 + 系统提示词 3 + 浏览器 29 + 端到端 27
```

浏览器工具的用例全部使用假 SDK，不联网、不消耗模型额度：工具注册与输出 schema、懒启动/复用/按会话隔离、切换资源、过期会话重试边界、截图四条回退路径（附件 / 文件 / 超限 / 只有链接 / 纯文本模型）、页面与标签投影、参数校验、凭据缺失提示、控制面 `confirm` 保护、SDK 解析（含真实构建产物）、设置优先级、闲置回收与卸载、适配层 `--patch` 注入判定。

端到端测试用 `tests/fixtures/fake-acp-agent.mjs` 替代 `dsh acp`，覆盖：

- `initialize` → `session/new` → `session/prompt` 的完整流式链路；
- token 帧（`_meta["dsh-acp/token"]`）逐段到达、提交块去重、最终文本正确；
- token 插件未启用时回退到 ACP 提交块；
- 提交文本比 token 多时补发后缀；不一致时 `text_correction`；
- AgentArts 网关 MCP target 挂载、请求级 `gateway` 覆盖、解析失败 502、SSE MCP 拒绝、会话复用后不热插拔；
- 工具调用 + `session/request_permission` → 回调服务 → 允许/拒绝；
- 会话复用（同一 `x-hw-agentarts-session-id` 返回同一 `acpSessionId`）；
- 同一会话的并发首请求只创建一个 ACP 会话，后续请求排队串行；
- 非流式 JSON、模型配置（option name → 不透明 value）、错误映射；
- `list` / `close` / `cancel`；
- `/ping` 的 `Healthy` / `HealthyBusy`；
- prompt 超时 → `prompt_timeout` + `run_finished(cancelled)`。

### 9.2 对真实 `dsh acp` 的验证（本机 0.2.2-rc.5）

```bash
# 握手 + 能力 + session/list（不需要模型凭证）
dsh --version   # 0.2.2-rc.5
# 实测返回：
# agentInfo = { name: "deepseek-harness-acp", version: "0.0.1" }
# capabilities = mcp.http / image:false / sessionCapabilities: close,list,resume
# POST {action:"list"} → {"sessions":[],"nextCursor":null}
```

默认启动参数（`dsh --profile acp --patch .../assistant-token-stream.patch.yml`）同样实测握手/list 正常；另外用 1000 条并发注入的 `session/update` 验证了插件直接写 stdout 的帧不会被 ACP 自身的响应打断（全部 1000 条 JSON 均完整解析）。

未配置凭证时跑一轮 prompt，会得到可诊断的流式错误（而不是挂起）：

```
session_ready → run_started →
error: code=acp_error, statusCode=502,
message=Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"; ...
run_finished: stopReason=cancelled
```

配置 `DEEPSEEK_API_KEY` 后即可用 `examples/stream-client.mjs` 走真实模型 + 工具 + 审批全链路。

### 9.3 手工验收清单

1. `npm start` 后 `/ping` 返回 `Healthy`。
2. `stream:true` 的 `curl -N` 能逐段看到 `text_delta`，且多条带 `token:true`（真实模型下 token 很小、到达间隔可见）。
3. `DSH_ACP_TOKEN_STREAM=0 npm start` 后仍能输出（回退为提交块，`text_delta` 没有 `token`）。
3. `permission:{mode:"allow"}` 时工具执行完成（`tool_call_update.status=completed`）。
4. `permission:{mode:"reject"}` 时工具失败（`failed`），模型收尾正常。
5. 用 `examples/stream-client.mjs --ask` 手动拒绝一次，确认 `permission_resolved.decision=reject`。
6. 同一 `sessionId` 连发两轮，第二轮 `session_ready.reused=true` 且 `acpSessionId` 不变。
7. 重启进程后用 `{action:"list"}` + `acpSessionId` + 相同 cwd 恢复会话。
8. 断开 SSE 客户端/触发 `timeoutMs`，确认 DSH 侧本轮被取消（日志 + 下一次请求不排队）。

---

## 10. 部署到 AgentArts

适配层是标准 AgentArts Runtime 应用（`/invocations` + `/ping`），可按**高代码 Agent** 部署：

| 项 | 建议 |
|---|---|
| 镜像 | `linux/amd64`，Node ≥ 20；镜像内全局安装 `@deepseek-ai/dsh@0.2.2-rc.5`；**打包 `dsh-plugin/` 目录**（token 流依赖它） |
| 启动 | `node src/main.js`，`PORT=8080`、`AGENTARTS_BIND_IP=0.0.0.0` |
| Token 流 | 默认 `--patch dsh-plugin/assistant-token-stream.patch.yml`；不要设置 `DSH_ACP_ARGS`，否则需自行包含 `--patch` |
| 模型凭证 | 以环境变量注入 `DEEPSEEK_API_KEY`（不要落 `.credentials.yaml`，避免与平台凭证管理冲突） |
| `DSH_HOME` | 挂到持久卷（会话 JSONL、投影缓存、存储）；否则重启后无法 `session/resume` |
| 工作目录 | 固定为会话工作区；`workspace-write` 沙箱根 = 会话 cwd（DSH 子进程本身从隔离临时目录启动） |
| 审批回调 | 审批服务必须能从容器访问；跨 VPC 时固定 `DSH_ACP_APPROVAL_CALLBACK_URL`，避免请求体 URL 出网 |
| 网关 MCP | 容器需能出站到 `gateway.mcpUrl` 或 target endpoint；控制面解析还需要 AK/SK 与公网/VPC 控制面连通；SSE target 会启动本地 stdio bridge（使用镜像内 `node`） |
| 健康检查 | `GET /ping`；`eager=1` 时连接前返回 `Initing`，失败返回 `Unhealthy` |
| 并发 | 平台按 Session 串行调用；适配层再按会话排队，跨会话并行（`DSH_ACP_MAX_RUNS` 控制） |
| 超时 | 平台请求超时应大于 `DSH_ACP_PROMPT_TIMEOUT_MS`，否则会先断开 SSE |

如果使用 SDK 的 `agentarts` CLI：`agentarts dev` 会在本地起同一套 `/invocations`；部署流程见 `agentarts-sdk-js` 的 toolkit 文档。

---

## 11. 已知限制

1. **只有 SSE + HTTP 回调，没有 WebSocket 审批通道**。审批决定通过回调服务或进程内 hook 返回；如果前端只能消费 SSE，需要再配一个审批端点（示例客户端就是这么做）。
2. **客户端断开只能在下一个事件时被感知**。SSE 写失败后适配层会取消本轮；若模型长时间无输出，取消会延迟到超时（`timeoutMs`）。
3. **`session/list` 返回 ACP sessionId**（DSH 语义），不是 AgentArts 会话键；恢复时用 `acpSessionId`，并保持 cwd 一致。
4. **一个 ACP 子进程是单点**。崩溃后内存会话映射丢失（DSH 侧记录仍在），需靠 `list` + `resume` 恢复；不建议在同一容器里跑多个适配层实例抢同一 `DSH_HOME`。
5. **cwd 覆盖有风险**。默认允许请求指定 cwd，便于多项目复用；托管部署建议 `DSH_ACP_ALLOW_CWD_OVERRIDE=0`，或用独立容器隔离。
6. **回调 URL 是调用方输入**。见 §3.5 的 SSRF 提示。
7. **审批只覆盖 `session/request_permission`**。`dsh acp` 刻意不暴露 `ask_user_question`、计划确认、elicitation 等 DSH 专有交互，本适配层也不会伪造这些事件；需要这类 HITL 时应在工具层或自定义 surface 实现。
8. **工具审批 ≠ 沙箱**。审批只回答 ACP 的权限请求；DSH 自身的 `sandbox-policy` / `approval` / 权限预设仍独立生效。
9. **没有 transcript 回放**。`session/resume` 恢复上下文但不重放旧的 `session/update`（ACP 语义）。
10. **token 流依赖一个小插件**。插件通过 `--patch` 注入并写合法 ACP `session/update` 帧；如果 DSH 版本变化导致 `agent/assistant-stream` 不存在或插件未挂载，会自动回退为提交块（不影响正确性，只是粒度变粗）。被放弃的重试文本会先被流式发出，整轮结束时用 `text_correction` 校正，因此前端可能短暂看到被丢弃的内容。
11. **网关 MCP 支持 Streamable HTTP 与 legacy SSE**。SSE 通过一个 stdio bridge 接入（`dsh-plugin/mcp-sse-bridge.mjs`）；`acp` transport 仍不支持。MCP server 列表在会话创建时固定，不能在同一会话内热插拔。
12. **系统提示词走 DSH 进程内 waterfall**。适配层每轮写会话 JSON，`system-prompt-injector` 在 `system-prompt/assemble` 中按 `append`/`replace`/`replace-all` 修改最终 sections；不是 MCP、无 MCP 标题/32KB 限制，复用会话可逐轮切换文本和模式，上限 256KB。显式 `acpArgs` 时需自行包含 `system-prompt.patch.yml`。

---

## 12. 集成 AgentArts 网关 MCP target

AgentArts Gateway 把后端 MCP server 注册为 **target**，对 Agent 暴露统一的 MCP 工具面。适配层把网关 target 翻译成 ACP `mcpServers`：

- **Streamable HTTP**：直接挂 `type:"http"`；
- **legacy SSE**（target 常配 `server_type:"sse"`）：通过随包附带的 `dsh-plugin/mcp-sse-bridge.mjs` 以 stdio MCP 形式挂载，桥接 SSE 上游。

```json
{
  "name": "agentarts-gateway",
  "type": "http",
  "url": "https://<gateway-or-target-endpoint>/mcp",
  "headers": [{ "name": "Authorization", "value": "Bearer <API Key>" }]
}
```

### 12.1 两种接入方式

| 方式 | 配置 | 说明 |
|---|---|---|
| **直连网关 endpoint（推荐）** | `gateway.mcpUrl` 或 `DSH_AGENTARTS_GATEWAY_MCP_URL` | 用控制台/网关给出的 MCP HTTP endpoint；可带 `apiKey` / `bearerToken` / 自定义 headers |
| **按 target 解析** | `gateway.gatewayId` + `gateway.targetId` 或 `targetName` | 用 `GatewayClient` 调控制面读取 `target_configuration.mcp_server.endpoint`；需要华为云 AK/SK（`HUAWEICLOUD_SDK_AK/SK`） |

> 控制面解析拿到的是 target **自身声明**的 MCP endpoint。SSE endpoint 会自动走 stdio bridge；如果 target 的 endpoint 不可直连，改用网关对外的 `mcpUrl`。
>
> 控制面解析也**不经过网关的鉴权/限流/审计**（它是 target 的后端地址）。生产环境优先使用网关对外的 `mcpUrl`，让调用经过 AgentArts Gateway。

最小启动：

```bash
export DSH_AGENTARTS_GATEWAY_MCP_URL='https://gateway.example.com/mcp'
export DSH_AGENTARTS_GATEWAY_API_KEY='...'                  # 默认 Authorization: Bearer
# 或
export HUAWEICLOUD_SDK_AK='...'
export HUAWEICLOUD_SDK_SK='...'
export DSH_AGENTARTS_GATEWAY_ID='gw-...'
export DSH_AGENTARTS_GATEWAY_TARGET_NAME='tools'
npm start
```

验证解析结果（不启动 runtime / DSH）：

```bash
npm run example:gateway
# { "server": { "name": "...", "type": "http", "url": "...", "headerNames": [...] }, "gateway": {...} }
```

请求级覆盖（适合多租户或不同业务线不同 target）：

```jsonc
{
  "prompt": "用网关工具查一下订单",
  "gateway": {
    "gatewayId": "gw-...",
    "targetId": "target-...",
    "headers": { "x-tenant": "t1" },
    "cacheTtlMs": 60000
  }
}
```

或直接给 endpoint：

```jsonc
{ "prompt": "...", "gateway": { "mcpUrl": "https://gateway.example.com/mcp", "apiKey": "..." } }
```

### 12.2 配置项

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `DSH_AGENTARTS_GATEWAY_ENABLED` | 自动 | 显式开关；有 `MCP_URL` 或 `GATEWAY_ID` 时默认启用 |
| `DSH_AGENTARTS_GATEWAY_MCP_URL` | — | 网关 MCP HTTP endpoint |
| `DSH_AGENTARTS_GATEWAY_ID` | — | 网关 id（控制面解析用） |
| `DSH_AGENTARTS_GATEWAY_TARGET_ID` | — | target id；不填时按名称或“唯一 target”选择 |
| `DSH_AGENTARTS_GATEWAY_TARGET_NAME` | — | target 名称 |
| `DSH_AGENTARTS_GATEWAY_SERVER_NAME` | `agentarts-gateway` | DSH 工具命名空间前缀 |
| `DSH_AGENTARTS_GATEWAY_SERVER_TYPE` | 自动 | 目标声明：`http` / `streamable_http` / `sse` |
| `DSH_AGENTARTS_GATEWAY_TRANSPORT` | `auto` | `auto` / `http` / `sse`；`auto` 在 target 为 SSE 或 URL 以 `/sse` 结尾时启用 stdio bridge |
| `DSH_AGENTARTS_GATEWAY_HEADERS` | `{}` | 附加 HTTP 头（JSON） |
| `DSH_AGENTARTS_GATEWAY_API_KEY` | — | API Key 值（AgentArts 网关用 `Authorization: Bearer`） |
| `DSH_AGENTARTS_GATEWAY_API_KEY_HEADER` | 自动 | `api_key` 授权默认 `Authorization`；未知授权默认 `x-api-key`。也可显式指定 |
| `DSH_AGENTARTS_GATEWAY_API_KEY_PREFIX` | 自动 | 头值前缀；`Authorization` 时默认 `Bearer `，其他头默认空 |
| `DSH_AGENTARTS_GATEWAY_BEARER_TOKEN` | — | 写入 `Authorization: Bearer ...`（custom_jwt） |
| `DSH_AGENTARTS_GATEWAY_ACCESS_TOKEN` | — | AgentGateway/IAM token；默认写入 `X-HW-AgentGateway-Workload-Access-Token` |
| `DSH_AGENTARTS_GATEWAY_ACCESS_TOKEN_HEADER` | `X-HW-AgentGateway-Workload-Access-Token` | token 头名；IAM 场景可改 `X-Auth-Token` |
| `DSH_AGENTARTS_GATEWAY_USER_ID` | — | 写入 `X-HW-AgentGateway-User-Id` |
| `DSH_AGENTARTS_GATEWAY_USER_ID_HEADER` | `X-HW-AgentGateway-User-Id` | 用户 id 头名 |
| `DSH_AGENTARTS_GATEWAY_USE_AUTHORIZER_KEY` | `true` | 未显式设置 apiKey 时，尝试使用网关 `authorizer_configuration` 中返回的 API Key |
| `DSH_AGENTARTS_GATEWAY_CACHE_TTL_MS` | `300000` | target 解析缓存；`0` 关闭 |

请求体里的 `gateway` 字段可以覆盖上述任意字段。`mcpServers` 与 `gateway` 会合并：同名 server 以网关配置为准。

### 12.3 运行时行为

- **挂载时机**：在 `session/new`（或 `session/resume`）之前解析网关 MCP，并随 ACP 会话创建；工具名由 DSH 按 server name 命名空间化。
- **传输选择**：AgentArts 网关的 MCP 调用 URL（`/mcp`）是 **Streamable HTTP**，默认走 `type:"http"`。只有 target 明确声明 `sse`（或 endpoint 路径以 `/sse` 结尾、或显式 `transport:"sse"`）时才走 stdio bridge。`transport:"http"` 可强制 HTTP。
- **工具调用**：模型调用 MCP 工具时，仍然走 ACP `tool_call` / `tool_call_update`；是否需要审批由 DSH 的权限策略决定，适配层照常触发 `permission_request` 回调。
- **会话复用**：MCP server 列表在会话创建时固定；同一 AgentArts 会话再次请求会复用原工具集，新的 `gateway` 配置不会热插拔。换 target 请使用新的 `sessionId`（或先 `close` 再新建）。
- **可观测**：`session_ready.mcpServers` 只暴露 `name/type/url/headerNames`（不含 header 值、env 值或 URL query），`gateway` 字段给出 `source/transport/endpoint/target/authType/authHeaderName` 摘要；非流式结果的 `gateway` 同样存在。
- **失败语义**：控制面/网关解析失败在流式调用前变成 HTTP 502 `gateway_target_unavailable`；target 不存在是 404 `gateway_target_not_found`，多个 target 未指定是 409 `gateway_target_ambiguous`；MCP 实际上挂不上时是 502 `gateway_mcp_mount_failed`（`data.gateway` 带脱敏摘要，`data.bridgeLog` 仅 SSE bridge 场景有日志）。

### 12.4 已排查与验证

**`gateway_target_endpoint_missing`**：说明 target 的详情里没有可识别的 MCP endpoint。控制面列表返回的 target 往往只是摘要，适配层现在会在选中 target 后自动再调 `getGatewayTarget` 取详情；详情仍缺失时，错误 `data.shape` 会给出 `keys` / `configurationKeys` / `mcpServerKeys`（只给键名，不含值），便于确认 target 是否是 MCP 类型、是否配置在 `target_configuration.mcp_server.endpoint`。

如果 target 详情确实没有 endpoint，请从 AgentArts 控制台拿到网关对外的 MCP URL，改用：

```bash
export DSH_AGENTARTS_GATEWAY_MCP_URL='https://.../mcp'
```

用真实 `dsh acp`（0.2.2-rc.5）分别验证了两种目标：

- **Streamable HTTP MCP mock**（暴露 `echo` 工具）：DSH 依次发出 `server/discover` → `initialize` → `notifications/initialized` → `tools/list`，`session/new` 成功；
- **legacy SSE MCP mock**：适配层生成 stdio bridge，DSH 启动 bridge 后同样完成 `server/discover` → `initialize` → `notifications/initialized` → `tools/list`，`session/new` 成功；
- 模型凭证缺失时的行为与普通会话一致（`acp_error`）。控制面 `GatewayClient` 路径由单元测试覆盖（target id/name、摘要→详情、分页、缓存、错误映射）。

> 官方调用示例见[集成高德MCP服务](https://support.huaweicloud.com/highcode-agentarts/agentarts_10_023.html)与[调用网关工具](https://support.huaweicloud.com/highcode-agentarts/agentarts_10_084.html)：MCP 调用 URL 为 Streamable HTTP，认证头是 `Authorization: Bearer <API_KEY>`，并带 `mcp-session-id` / `Mcp-Protocol-Version`（后两者由 DSH 的 MCP client 自动处理）。

> IAM 授权器：DSH 的 MCP client 不会对每个 MCP 请求做华为云 IAM 签名。优先使用 api_key/custom headers，或使用带 access token 的网关 endpoint；不要把长期 AK/SK 直接塞进 MCP headers。

### 12.5 认证（401 Authentication failed）

网关 endpoint 的鉴权与「控制面 AK/SK」是两套东西：AK/SK 只用于 `GatewayClient` 管理资源，**不会**自动给 MCP 调用签名。网关按创建时的 `authorizer_type` 校验。AgentArts 网关的 API Key 认证按[官方示例](https://support.huaweicloud.com/highcode-agentarts/agentarts_10_023.html)使用 `Authorization: Bearer <API Key>`；API Key 在网关详情页的 URN 链接进入 Agent Identity 页面获取，不是控制面 AK/SK、模型 API Key 或 `AGENTARTS_API_KEY`。

| `authorizer_type` | 需要提供 | 适配层配置 |
|---|---|---|
| `api_key` | 网关 API Key | `gateway.apiKey` / `DSH_AGENTARTS_GATEWAY_API_KEY`；AgentArts 网关按文档使用 **`Authorization: Bearer <API Key>`**，头名/前缀可覆盖 |
| `custom_jwt` | JWT | `gateway.bearerToken` / `DSH_AGENTARTS_GATEWAY_BEARER_TOKEN` |
| `iam` | IAM / AgentGateway token | `gateway.accessToken` / `DSH_AGENTARTS_GATEWAY_ACCESS_TOKEN`；头名默认 `X-HW-AgentGateway-Workload-Access-Token`，IAM token 可设 `..._ACCESS_TOKEN_HEADER=X-Auth-Token` |

> 网关还要求 `mcp-session-id` 与 `Mcp-Protocol-Version`；这些由 DSH 的 MCP Streamable HTTP client 自动完成（`initialize` 的响应头里回传 session id）。适配层只需要把 `Authorization` 等认证头配好。

运行时自动透传：如果 `/invocations` 请求头里有 `X-HW-AgentGateway-Workload-Access-Token` / `X-HW-AgentGateway-User-Id`（AgentArts 平台调用时会有），适配层会把它们转发给网关；本地 curl 不会带，所以本地测试需要自己提供。

本地获取 workload token（需要 AK/SK 与 `HUAWEICLOUD_SDK_REGION`）：

```bash
npm run example:token
# 把输出作为 DSH_AGENTARTS_GATEWAY_ACCESS_TOKEN
```

诊断字段：

- `session_ready.gateway.authType` / `authHeaderName` / `headerNames`：显示网关声明的授权类型、期望头名，以及实际发出的头名（不含值）。
- `authConfigKeys`：网关 `authorizer_configuration` 的键名（不含值）。
- `authorizerKeyAvailable`：控制面是否返回了可直接使用的 API Key。
- `authKeyFromGateway`：本次是否自动使用了该 Key（显式设置 `DSH_AGENTARTS_GATEWAY_API_KEY` 时不会覆盖）。
- 若通过控制面读到 `authorizer_type=api_key|custom_jwt` 但没有对应凭据，适配层会在建会话前返回 401 `gateway_auth_required`，而不是让 DSH 抛笼统的 MCP 错误。
- `gateway_mcp_mount_failed.data.bridgeLog` 会带 SSE bridge 的 `SSE GET 401` 等日志。

**如果设置了 API Key 仍 401**：先用新加的探测脚本确认 key/头组合：

```bash
DSH_AGENTARTS_GATEWAY_API_KEY='...' \
  npm run example:probe -- 'https://gateway-.../mcp'
```

它会依次尝试 `x-api-key`、`Authorization: Bearer`、裸 `Authorization`、`X-Auth-Token`、workload token、query 参数，只打印头名和状态码。全部 401 说明这个 key 不是该网关的 API Key（控制面 AK/SK、模型 API Key、`AGENTARTS_API_KEY` 都不是）。若某个组合返回 200，按它配置 `..._API_KEY_HEADER` / `..._API_KEY_PREFIX` / `..._BEARER_TOKEN`。

也可以先**不设置** `DSH_AGENTARTS_GATEWAY_API_KEY` 重试：如果网关详情返回了 authorizer key（`authorizerKeyAvailable=true`），适配层会自动使用它。

如果确认 key 就是网关 detail → URN → Agent Identity 页面里的 API Key，但仍然 401，请检查：
- 是否把 key 放到了 `Authorization: Bearer`（适配层已默认这样做）；
- 网关 `authorizer_type` 是否确实是 `api_key`；
- 网关 URL 是否是对应环境的 `/mcp` 入口。

> 如果网关只允许 **IAM 签名**（AK/SK 直接签名，而不是 token），当前 DSH MCP client 不支持逐请求签名，需要网关侧改用 api_key/JWT，或加一个会签名的代理。

---

## 13. 系统提示词注入

支持 **增量添加** 和 **直接替换**，按会话级生效：

```jsonc
{
  "prompt": "帮我检查这个仓库",
  "systemPrompt": "你是一名只读代码审查员。不要修改文件；先列出风险点。",
  "systemPromptMode": "replace",
  "sessionId": "review-1"
}
```

`systemPromptMode` 可选：

| 模式 | 语义 |
|---|---|
| `append`（默认） | **增量添加**：保留现有 system prompt，在 persona prefix 之后追加这段文本 |
| `replace` | **替换 persona 段**：替换部署的 `deployment:persona-prefix`，保留 DSH 固定身份、运行时上下文和工具说明 |
| `replace-all` | **整段替换**：最终只保留这段文本作为 system prompt section（工具 schema 仍独立存在；仅保留 required 运行时上下文） |

默认值也可以用环境变量设置：

```bash
export DSH_SYSTEM_PROMPT='You are a careful coding agent. Prefer minimal changes.'
export DSH_SYSTEM_PROMPT_MODE='append'
```

### 13.1 实现方式

- [system-prompt.js](dsh-acp-agentarts-runtime/src/system-prompt.js) 为每个 ACP 会话在私有临时目录写一个 `<sessionId>.json`：`{ text, mode }`（0600），并把目录传给 `dsh acp` 的 `DSH_SYSTEM_PROMPT_DIR`；
- [system-prompt-injector.mjs](dsh-acp-agentarts-runtime/dsh-plugin/system-prompt-injector.mjs) 监听 `system-prompt/assemble` waterfall（`prepend: true`）：
  - `await next()` 拿到所有其他插件的最终贡献；
  - 按当前 `mode` 对 `assembly.sections` 做追加、替换 persona、或整段替换；
  - `text` 直接来自会话文件，`interpolate: false`（`{{...}}` 原样保留）；
- 插件通过默认启动参数 `--patch .../system-prompt.patch.yml` 挂载；
- 每轮 prompt 开始前写文件，`finally` 删除文件；会话关闭/退出时清理目录。

这样做的好处：

- **不是 MCP**：没有 `### MCP server: ...` 标题、没有 32KB MCP-instructions 限制、不额外起 MCP 子进程；
- **真正的 systemPrompt**：进入模型请求的 system prompt，而不是拼到用户消息；
- **逐轮生效**：每轮 assembly 重新读文件，复用会话也能切换文本和模式；
- **模式可选**：append 保留原 prompt，replace 替换 persona，replace-all 完全替换。

### 13.2 行为与限制

- **上限 256,000 字节**；超限返回 400 `system_prompt_too_large`。
- **会话级**：请求里的 `systemPrompt` 覆盖 `DSH_SYSTEM_PROMPT`；空字符串表示清除该会话的提示词。
- **模式别名**：`add`/`increment` → `append`；`override` → `replace`；`replaceAll`/`complete` → `replace-all`。
- **可见性**：事件只给 `systemPrompt: { bytes, applied, mode }`，不返回原文；也不会出现在 `mcpServers` 里。
- **更新**：同一 `sessionId` 的新请求会重写文件，后续 assembly 使用新文本/模式；`applied` 表示本轮已接受该提示词。
- 若显式设置了 `acpArgs` / `DSH_ACP_ARGS`，需要自行包含 `--patch .../system-prompt.patch.yml`，否则提示词文件不会被读取。
- `replace-all` 会移除 DSH 的固定身份与工具使用说明，并只保留 required 运行时上下文；工具 schema 仍然存在，但模型可能不再遵守 DSH 的工具约定，建议只在完全自控的部署里使用。
- 系统提示词文本会落到本机临时目录（0600），每轮结束删除；多租户部署请确保临时目录权限受控。

真实 `dsh acp`（0.2.2-rc.5）已验证三种模式的最终 `system-prompt/assemble` 结果：append 保留 persona、replace 移除 persona、replace-all 只剩自定义 section；单元测试覆盖文件写入/读取、模式别名与三种模式组装。测试总数见 §9.1。

---

## 14. 集成 AgentArts 浏览器（browser sandbox）

AgentArts 的 Browser 沙箱在 SDK 里是 `@huaweicloud/agentarts-sdk/sdk/tools/browser` 的 `Browser` 客户端（控制面：资源与 profile；数据面：会话与 `invoke` 动作）。本项目把它接成**两个 DSH 工具**，通过 `--patch` 挂进 `acp` profile，因此不需要改 DSH、不需要 MCP、也不需要额外进程。

```
AgentArts 客户端 ── POST /invocations ──► DshAcpAgent ── dsh acp 子进程
                                                            │ agentarts-browser 插件（--patch 注入）
                                                            ├─ agentarts_browser        → Browser.invoke / startSession / getSession …
                                                            └─ agentarts_browser_admin  → listBrowsers / createBrowser / profiles …
                                                                         │ HTTPS（AK/SK 签名 + 数据面凭据）
                                                                         ▼
                                                            AgentArts 浏览器沙箱（云端 Chromium）
```

### 14.1 工具与动作

`agentarts_browser` 的动作与 `Browser` 方法一一对应：`start`/`stop`/`status`（会话）、`navigate`、`click`、`move`、`drag`、`scroll`、`key`、`type`、`shortcut`、`back`/`forward`/`refresh`、`page`、`screenshot`、`wait`、`tabs`/`switch_tab`/`close_tab`/`new_tab`、`take_control`/`release_control`、`save_profile`。`agentarts_browser_admin` 负责 `list`/`get`/`create`/`delete` 资源与 `profiles`/`get_profile`/`create_profile`/`delete_profile`（删除必须 `confirm=true`）。

行为要点：

- **一会话一浏览器**：以 DSH Agent 的 session id 为键，会话内 cookie/标签/历史连续，多个 ACP 会话互不共享；
- **懒启动与复用**：第一个动作自动建会话；`stop` 或闲置 `idleTtlMs`（默认 15 分钟）后释放；云端会话过期时导航/读页/截图类动作自动重开一次，点击/输入类会提示先 `start`；
- **串行**：同一会话的动作排队执行，点击不会与导航交错；
- **截图**：默认以 DSH 图片附件返回（模型能直接看），无附件服务或模型不接受图片时改写 `<cwd>/.agentarts-browser/` 并给出路径；
- **凭据失败可诊断**：数据面返回 `Authentication failed!` 时，错误里会补上当前认证方式、该资源的 `api_key_name` 以及该改哪个环境变量。

### 14.2 配置项

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `DSH_AGENTARTS_BROWSER_ENABLED` | 有资源名即开 | `false` 彻底关闭；启用时适配层追加 `--patch` |
| `DSH_AGENTARTS_BROWSER_NAME` | — | 浏览器资源名（`agentarts_browser_admin action=list` 查） |
| `DSH_AGENTARTS_BROWSER_SESSION_NAME` | `dsh-<sessionId>` | 会话名，`[A-Za-z0-9_-]{1,128}` |
| `DSH_AGENTARTS_BROWSER_AUTH_TYPE` | `API_KEY` | `API_KEY`（Bearer）或 `IAM`（AK/SK 签数据面） |
| `DSH_AGENTARTS_BROWSER_API_KEY` | — | 数据面 key，必须是资源 `api_key_name` 背后的 key；回退 `HUAWEICLOUD_SDK_BROWSER_API_KEY` |
| `DSH_AGENTARTS_BROWSER_DATA_ENDPOINT` | 自动发现 | 数据面入口；默认取控制面返回的 `access_endpoint` |
| `DSH_AGENTARTS_BROWSER_REGION` | `HUAWEICLOUD_SDK_REGION` | region |
| `DSH_AGENTARTS_BROWSER_SESSION_TIMEOUT` | `900` | 会话超时秒数 |
| `DSH_AGENTARTS_BROWSER_IDLE_TTL_MS` | `900000` | 闲置回收阈值 |
| `DSH_AGENTARTS_BROWSER_ALLOWED_DOMAINS` / `BLOCKED_DOMAINS` | — | 域名白/黑名单（互斥，逗号分隔） |
| `DSH_AGENTARTS_BROWSER_VERIFY_SSL` | `true` | `false` 或 CA bundle 路径 |
| `DSH_AGENTARTS_BROWSER_SCREENSHOT_DIR` | `<cwd>/.agentarts-browser` | 截图落盘目录 |
| `DSH_AGENTARTS_BROWSER_MAX_SCREENSHOT_BYTES` | `4194304` | 单张截图上限 |
| `DSH_AGENTARTS_BROWSER_MAX_TEXT_BYTES` | `16000` | 工具文本输出上限 |
| `DSH_AGENTARTS_BROWSER_DEBUG` | `false` | 插件调试日志（stderr） |
| `AGENTARTS_SDK_PATH` | — | 指向已构建的 `@huaweicloud/agentarts-sdk` 包目录 |

控制面始终用 AK/SK 签名；数据面按 `AUTH_TYPE` 用 Bearer 或 IAM。数据面入口通常无需配置：插件在第一次建会话时用 `listBrowsers` 找到资源并取 `access_endpoint`（形如 `defaultgw-xxxx.<region>.huaweicloud-agentarts.com`）。

### 14.3 落地形态：既是 `--patch` 插件，也是 bundle

`dsh-plugin/agentarts-browser/` 是一个完整的 DSH bundle（`package.json` + `cordis.patch.yml` + `index.js` + locale/icon/docs），两种挂载方式共用同一份实现：

```bash
# 方式 A：本仓库默认，适配层注入（不改 profile）
#   src/config.js 在启用时追加： dsh --profile acp --patch .../agentarts-browser.patch.yml ...

# 方式 B：装进任意 profile（插件页「添加插件」选择该目录，或）
dsh plugin --profile acp add C:\path\to\dsh-acp-agentarts-runtime\dsh-plugin\agentarts-browser
```

插件不 import 任何 DSH 包，SDK 按需解析（`@huaweicloud/agentarts-sdk/sdk/tools/browser` → 包根 → 工作目录 → `AGENTARTS_SDK_PATH`），因此 SDK 未构建时是**可恢复的工具错误**而不是插件加载失败：

```bash
cd agentarts-sdk-js && pnpm --filter @huaweicloud/agentarts-sdk build
```

> 两种方式二选一：如果已经把 bundle 装进 `acp` profile，就不要再让适配层注入同一个 patch（两个插件行 id 相同，工具名也会冲突）。

### 14.4 已验证与限制

- **单元测试**：`tests/agentarts-browser.test.mjs` 29 项（假 SDK，不联网、不耗额度）覆盖注册与 schema、懒启动/复用/按会话隔离、切资源、过期会话重试边界、截图五条回退路径、页面/标签投影、服务端 `is_error` 转工具失败、重定向落地 URL、参数校验、凭据与资源名缺失提示、控制面 `confirm` 保护、SDK 解析、设置优先级、闲置回收、`--patch` 注入判定。
- **真实数据面（全链路已跑通）**：资源 `browser-wj-01` + `API_KEY` 认证下，建会话 → `navigate` → `get_page_info` → `screenshot` → `list_tabs` → `mouse_click` → `stop` 全部成功。工具最终给模型的内容形如：

  ```
  Navigated to https://example.com. The page landed on https://example.com/.
  Title: Example Domain
  URL: https://example.com/
  Screenshot of the current viewport (image/jpeg, 1280x1024 px). Coordinates for action=click are CSS pixels of this image.   [text + image 块]
  1 open tab:
  - 5D1A984FD0D9B54B4B3C595B3320C1DE Example Domain — https://example.com/
  ```

- **服务返回的封装**（实测，已按此解析）：`{ result: { content: {"0": {...}}, is_error, structured_content } }`；`content[0]` 是文本块或 `{type:"image", data:"<base64>", mime_type}`，`structured_content` 带 `current_url` / `page_title` / `tabs` / `action_id` / `execution_time`。失败动作仍是 HTTP 200，只是 `is_error: true`，插件会把 `content` 里的原因（如 `CDP error: ... No target with given id found`）转成工具失败，避免把失败的点击当成功。
- **凭据失败可诊断**：数据面拒凭据时补上当前认证方式、资源 `api_key_name` 与该改的环境变量。
- **未暴露**：automation / live-view 的 WebSocket 地址与签名头（自带凭据，属 UI 关注点）；人工接管用 `take_control` 后在 AgentArts 控制台观看。
- **标签高亮依赖服务端**：`list_tabs` 的 `active` 字段当前恒为 `false`，所以列表里通常看不到 `*` 标记；判断当前页请用 `page`。

> DSH 0.2.2-rc.5 的工具输出 schema 不接受属性级 `required: true`（只接受对象级 `required: [...]`）；插件按后者声明，已在 `dsh acp` 实测加载成功。

---

## 15. 与其它示例的关系

- `dsh-acp-demo/`：零依赖 ACP 客户端示例，说明 `dsh acp` 的协议细节（本项目 ACP 客户端与其同源，但增加了超时、反向请求路由与进程恢复）。
- `agentarts-sdk-js/`：Runtime SDK 的来源（`AgentArtsRuntimeApp`、SSE、`/ping`、`AsyncLocalStorage` 上下文）；浏览器工具用的 `Browser` 客户端也来自这里。
- `agentarts-adapter-js/`：另一个空的适配器脚手架；本项目不依赖它，直接以 ACP 进程外方式包装，通过启动 patch 注入 token 插件，不修改 DSH 安装。
