# AgentArts 浏览器

把华为云 AgentArts 的浏览器沙箱（Browser sandbox）接成 DeepSeek Harness 的两个工具，让 DSH agent 直接操作云端 Chromium：打开网页、点击、输入、读取页面信息、截图，并把截图作为图片返回给模型。

浏览器接口对齐 `agentarts-sdk-js` 的 `@huaweicloud/agentarts-sdk/sdk/tools/browser`（`Browser` / `BrowserSession` 客户端），动作与 SDK 方法一一对应。插件本身不 import 任何 DSH 包，因此既能被 `dsh-acp-agentarts-runtime` 用 `--patch` 挂进 `acp` profile，也能作为 bundle 装进任意 profile。

## 1. 两个工具

### 1.1 `agentarts_browser`：驱动浏览器

| action | 对应 SDK 方法 | 说明 |
| --- | --- | --- |
| `start` | `Browser.startSession` | 显式建会话（多数情况下不必手动调用，动作会自动建） |
| `stop` | `Browser.stopSession` | 释放云端沙箱 |
| `status` | `Browser.getSession` | 会话状态 |
| `navigate` | `Browser.navigate` | 打开 URL |
| `click` | `Browser.mouseClick` | 坐标点击（left/right/middle，1–3 连击） |
| `move` | `Browser.mouseMove` | 移动指针 |
| `drag` | `Browser.mouseDrag` | 拖拽 |
| `scroll` | `Browser.mouseScroll` | 滚轮 |
| `key` / `type` / `shortcut` | `keyPress` / `keyType` / `keyShortcut` | 按键、输入文本、组合键 |
| `back` / `forward` / `refresh` | `goBack` / `goForward` / `refresh` | 历史与刷新 |
| `page` | `getPageInfo` | URL、标题、当前标签 |
| `screenshot` | `screenshot` | 视口/整页截图，默认作为图片返回 |
| `wait` | `wait` | 等待 0.1–30 秒 |
| `tabs` / `switch_tab` / `close_tab` / `new_tab` | `listTabs` / `switchTab` / `closeTab` / `newTab` | 标签管理 |
| `take_control` / `release_control` | `takeControl` / `releaseControl` | 人工接管 / 交还自动化（会话级 stream 开关） |
| `save_profile` | `Browser.saveProfile` | 把当前 cookie/存储写进 profile |

### 1.2 `agentarts_browser_admin`：管理资源

| action | 对应 SDK 方法 | 说明 |
| --- | --- | --- |
| `list` / `get` | `listBrowsers` / `getBrowser` | 找浏览器资源名或 ID |
| `create` | `createBrowser` | `authType=api_key` 时必须给 `apiKeyName` |
| `delete` | `deleteBrowser` | 必须传 `confirm=true` |
| `profiles` / `get_profile` | `listBrowserProfiles` / `getBrowserProfile` | 保存态 profile |
| `create_profile` / `delete_profile` | `createBrowserProfile` / `deleteBrowserProfile` | 删除同样必须 `confirm=true` |

两个工具都只有 `text`（以及可选 `image`）一种输出：不会把 base64 直接倒给模型，截图走 DSH 的附件服务。

## 2. 启用

### 2.1 由 ACP runtime 注入（本仓库默认路径）

`src/config.js` 在启用浏览器时给 `dsh acp` 追加 `--patch dsh-plugin/agentarts-browser.patch.yml`。开关规则：

- 设置了 `DSH_AGENTARTS_BROWSER_NAME`（浏览器资源名）即视为启用；
- 显式 `DSH_AGENTARTS_BROWSER_ENABLED=false` 可关闭；
- 自定义了 `DSH_ACP_ARGS` 或 `DSH_ACP_COMMAND` 时不会注入，需要自己带上 `--patch`（或改用 2.2 的 bundle）。

```bash
# .env
HUAWEICLOUD_SDK_AK=...
HUAWEICLOUD_SDK_SK=...
HUAWEICLOUD_SDK_REGION=cn-southwest-2
DSH_AGENTARTS_BROWSER_NAME=browser-sonar-test-001
# API_KEY 认证（浏览器资源的 auth_type=API_KEY）：
DSH_AGENTARTS_BROWSER_API_KEY=<该资源 api_key_name 对应的 key>
# 或者用 AK/SK 直接给数据面签名：
# DSH_AGENTARTS_BROWSER_AUTH_TYPE=IAM
```

### 2.2 作为 bundle 装进 profile

```bash
# 目录即包：插件页「添加插件」选择 dsh-plugin/agentarts-browser，
# 或用 plugin_manager / dsh plugin add 指向该目录。
```

bundle 的 `cordis.patch.yml` 与 ACP 注入用的是同一份 `index.js`，区别只在 patch 里的模块说明符。

## 3. 认证与端点

| 环节 | 认证方式 | 需要的配置 |
| --- | --- | --- |
| 控制面（资源 / profile / 建会话 / access_endpoint） | AK/SK 签名（V11） | `HUAWEICLOUD_SDK_AK`、`HUAWEICLOUD_SDK_SK`、region |
| 数据面（会话动作） | `API_KEY`：`Authorization: Bearer <key>` | `DSH_AGENTARTS_BROWSER_API_KEY`（或 `HUAWEICLOUD_SDK_BROWSER_API_KEY`），且必须是该资源 `api_key_name` 背后的 key |
| 数据面（会话动作） | `IAM`：AK/SK V11 签名 | AK/SK；资源侧需允许 |

**端点自动发现**：控制面 `getBrowser` / `listBrowsers` 返回的 `access_endpoint`（形如 `defaultgw-xxxx.cn-southwest-2.huaweicloud-agentarts.com`）就是该资源的数据面入口，插件在第一次建会话时自动取用并缓存，无需手工配置。也可以用 `DSH_AGENTARTS_BROWSER_DATA_ENDPOINT` 覆盖（或沿用 SDK 的 `AGENTARTS_BROWSER_DATA_ENDPOINT` / `AGENTARTS_RUNTIME_DATA_ENDPOINT`）。

数据面凭据被拒时，错误信息会指明当前认证方式、该资源的 `api_key_name` 以及该改哪个环境变量，而不是只回一句 `Authentication failed!`。

## 4. 会话、并发与生命周期

- **一会话一浏览器**：以 DSH Agent 的 session id 为键，多个 ACP 会话共用一个 `dsh acp` 进程时互不干扰；同一会话内 cookie、标签页、历史都连续。
- **懒启动 + 复用**：任何动作都会确保会话存在；`stop` 或闲置超过 `idleTtlMs`（默认 15 分钟）后释放，云端回收到期后安全的动作（`navigate`/`page`/`screenshot`/`tabs`/`new_tab`/`refresh`/`wait`）会自动重开会话重试一次；`click`/`type` 等不重试，而是提示先 `start`。
- **串行**：同一会话内的动作排队执行（点击不会和导航交错），两个工具都不声明 `isConcurrencySafe`。
- **卸载即停**：插件卸载时停止所有会话并清理定时器。
- **切换资源**：调用时传 `browser` 换资源名会先停掉旧会话再建新会话。

## 5. 截图

- 默认 `format=jpeg`、`quality=80`、视口截图；`fullPage=true` 取整页。
- 实测服务返回 `{ result: { content: {"0": {type:"image", data:"<base64>", mime_type}}, is_error, structured_content } }`；插件也兼容把 Base64 放在其他常见字段（含 `data:` URI）的变体，并用魔数（PNG/JPEG/GIF/WebP）确认确实是图片，找到 https 链接时如实返回链接。
- 找到字节后：优先 `ctx.attachments.saveImage` 存成附件，模型收到的是真正的图片块（坐标即图片 CSS 像素）；没有附件服务、或当前模型路由不接受图片输入时，改写 `<cwd>/.agentarts-browser/screenshot-*.jpg` 并在结果里给出路径；超过 `maxScreenshotBytes`（默认 4 MiB）则提示降低 quality/分辨率。
- 动作失败不会伪装成成功：服务端用 `is_error: true` 标出失败动作，插件会读取 `content` 里的原因并让工具调用失败。

## 6. 配置项

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_AGENTARTS_BROWSER_ENABLED` | 有资源名即开 | `false` 彻底关闭 |
| `DSH_AGENTARTS_BROWSER_NAME` | — | 浏览器资源名 |
| `DSH_AGENTARTS_BROWSER_SESSION_NAME` | `dsh-<sessionId>` | 会话名（`[A-Za-z0-9_-]{1,128}`） |
| `DSH_AGENTARTS_BROWSER_AUTH_TYPE` | `API_KEY` | `API_KEY` / `IAM` |
| `DSH_AGENTARTS_BROWSER_API_KEY` | — | 数据面 key |
| `DSH_AGENTARTS_BROWSER_DATA_ENDPOINT` | 自动发现 | 数据面入口覆盖 |
| `DSH_AGENTARTS_BROWSER_REGION` | SDK 默认 | region |
| `DSH_AGENTARTS_BROWSER_SESSION_TIMEOUT` | `900` | 会话超时秒数 |
| `DSH_AGENTARTS_BROWSER_IDLE_TTL_MS` | `900000` | 闲置回收阈值 |
| `DSH_AGENTARTS_BROWSER_ALLOWED_DOMAINS` | — | 域名白名单（与黑名单互斥） |
| `DSH_AGENTARTS_BROWSER_BLOCKED_DOMAINS` | — | 域名黑名单 |
| `DSH_AGENTARTS_BROWSER_VERIFY_SSL` | `true` | `false` 或 CA bundle 路径 |
| `DSH_AGENTARTS_BROWSER_SCREENSHOT_DIR` | `<cwd>/.agentarts-browser` | 截图落盘目录 |
| `DSH_AGENTARTS_BROWSER_MAX_SCREENSHOT_BYTES` | `4194304` | 单张截图上限 |
| `DSH_AGENTARTS_BROWSER_MAX_TEXT_BYTES` | `16000` | 工具文本输出上限 |
| `DSH_AGENTARTS_BROWSER_DEBUG` | `false` | 输出 `[agentarts-browser]` 调试日志到 stderr |
| `AGENTARTS_SDK_PATH` | — | 指向已构建的 `@huaweicloud/agentarts-sdk` 包目录 |

loader 行里的 `config`（bundle 的 `cordis.patch.yml` 或 profile patch）优先级高于环境变量，字段同名、驼峰：`browserName`、`authType`、`apiKey`、`dataEndpoint`、`sessionTimeout`、`idleTtlMs`、`allowedDomains`、`blockedDomains`、`verifySsl`、`screenshotDir`、`maxScreenshotBytes`、`maxTextBytes`、`sdkPath`、`debug`；另可用 `browserModule` 直接注入模块（测试用）。

## 7. SDK 依赖

插件不声明 npm 依赖，按需解析 `@huaweicloud/agentarts-sdk/sdk/tools/browser`（再退到包根），最后还会从当前工作目录解析一次。SDK 未构建时工具报错会直接给出修复命令：

```bash
cd agentarts-sdk-js && pnpm --filter @huaweicloud/agentarts-sdk build
```

或用 `AGENTARTS_SDK_PATH` 指向任意已构建副本。

## 8. 验证

- `tests/agentarts-browser.test.mjs` 共 29 项：工具注册与 schema、懒启动/复用/按会话隔离、切资源、过期会话重试边界、截图（附件 / 文件 / 超限 / 只有链接 / 无法解析 / 纯文本模型）、页面与标签投影、服务端 `is_error` 转工具失败、重定向落地 URL、参数校验、凭据与资源名缺失的提示、控制面动作与 `confirm` 保护、SDK 缺失与真实 SDK 解析、设置优先级、闲置回收与卸载、运行时 `--patch` 注入。全部用假 SDK 跑，不联网、不消耗模型额度。
- 真实控制面：`agentarts_browser_admin action=list` 对 cn-southwest-2 实跑成功，返回账号下 13 个浏览器资源；`get` 返回 `access_endpoint` 与 `api_key_name`，端点自动发现即基于此。
- 真实数据面（全链路）：`browser-wj-01` + `API_KEY` 认证下，`start` → `navigate` → `get_page_info` → `screenshot` → `list_tabs` → `mouse_click` → `stop` 全部成功，截图按 53937 字节 `image/jpeg`（1280x1024）作为图片块返回。工具真实输出：

  ```
  Navigated to https://example.com. The page landed on https://example.com/.
  Title: Example Domain
  URL: https://example.com/
  Screenshot of the current viewport (image/jpeg, 1280x1024 px). Coordinates for action=click are CSS pixels of this image.
  1 open tab:
  - 5D1A984FD0D9B54B4B3C595B3320C1DE Example Domain — https://example.com/
  ```

- 实测的服务端封装（插件按此解析）：`{ result: { content: {"0": {type, text|data, mime_type}}, is_error, structured_content } }`；`structured_content` 带 `current_url` / `page_title` / `tabs` / `action_id` / `execution_time`。失败动作仍是 HTTP 200，只有 `is_error: true`，插件会把原因（如 `CDP error: ... No target with given id found`）转成工具失败。

## 9. 已知限制

- 不暴露 automation / live-view 的 WebSocket 地址与签名头：它们自带凭据，属于 UI 关注点；需要人工接管时用 `take_control` / `release_control`，再在 AgentArts 控制台看实时画面。
- `list_tabs` 的 `active` 字段当前恒为 `false`，所以标签列表通常没有 `*` 标记；判断当前页请用 `page`。
- 点击坐标是当前视口的 CSS 像素；页面滚动后需要重新 `screenshot` 或 `page` 确认位置。
- 一个会话一个浏览器：并行研究多个站点时，DSH 的多会话/子 agent 各自起自己的沙箱（受账号配额约束）。
- 服务端字段不在 SDK 契约内，投影是防御式的：识别不到结构化字段时回退为有界 JSON，不臆造字段。
