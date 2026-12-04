# AgentArts 浏览器

驱动华为云 AgentArts 浏览器沙箱，给 DSH agent 两个工具。

> 本文件是插件页展示的详情文档，完整说明见包内 `README.md`。

## 能做什么

- `agentarts_browser`：用动作集完成 `navigate`、`click`、`type`、`key`、`scroll`、`drag`、`page`、`tabs`、`screenshot`、`wait`、`stop` 等操作。每个动作对应 `@huaweicloud/agentarts-sdk/sdk/tools/browser` 的 `Browser` 方法。
- `agentarts_browser_admin`：列出 / 查看 / 创建 / 删除浏览器资源与 profile；删除必须显式 `confirm=true`。

## 使用前提

1. 账号下已有一个浏览器资源（用 `agentarts_browser_admin action=list` 查名字）。
2. 提供 AK/SK 供控制面签名：`HUAWEICLOUD_SDK_AK`、`HUAWEICLOUD_SDK_SK`。
3. 数据面凭据二选一：
   - 资源是 `auth_type=API_KEY`：填 `DSH_AGENTARTS_BROWSER_API_KEY`（必须是对应 `api_key_name` 的 key）；
   - 资源允许 IAM：`DSH_AGENTARTS_BROWSER_AUTH_TYPE=IAM`。
4. 指定资源名：`DSH_AGENTARTS_BROWSER_NAME=<资源名>`。

数据面入口默认从控制面返回的 `access_endpoint` 自动发现，通常不需要额外配置。

## 行为

- 一个 DSH 会话对应一个云端浏览器；首次动作时懒启动，之后的动作复用同一会话（cookie、标签页连续）。
- 闲置 15 分钟或调用 `stop` 后释放；云端会话过期时，导航/读页/截图类动作会自动重开一次，点击/输入类则要求先 `start`。
- 截图默认以图片块返回（走 DSH 附件服务）；没有附件服务或当前模型不接受图片时改写 `<cwd>/.agentarts-browser/` 并在结果里给出文件路径。
- 同一会话内的动作串行执行，避免点击与导航交错。

## 限制

- 不返回 automation / live-view 的 WebSocket 地址与签名头（含凭据）；人工接管用 `take_control` 后在 AgentArts 控制台观看。
- `screenshot` / `get_page_info` / `list_tabs` 的服务端响应字段不在 SDK 契约内，插件做防御式解析，识别不到时回退为有界 JSON。
- 未构建 `@huaweicloud/agentarts-sdk` 时工具会报错并给出构建命令，或用 `AGENTARTS_SDK_PATH` 指向已构建副本。
