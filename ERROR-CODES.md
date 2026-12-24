# 错误码

每条错误都带一个稳定的 `code`（机器读）和一句人话（人读）。共 12 条，清单以
`src/errors.mjs` 的 `CODES` 为准。插件把错误按 Anthropic 的信封吐回 magpie：

```json
{ "type": "error", "model": "claude-opus-5-5", "error": { "type": "counterabuse", "message": "…", "code": "dia_counterabuse", "model": "claude-opus-5-5" } }
```

错误响应同时带 `x-magpie-error-model` 响应头，值为发往上游的实际模型 id；本地拦截（未登录、冷却、未知模型 404、空 messages 400）和上游 400/404/429 都能看出是哪个 id 导致的。

| code | HTTP | 意思 | 用户该做什么 |
|---|---|---|---|
| `dia_network` | 502 | 通道没把请求发出去（断网、代理断开、DNS） | 查网络 / 代理；Clash 断了就会这样 |
| `dia_blocked` | 403 | Cloudflare 403：这个出口 IP 被上游拒了 | 换出口节点。换完等冷却过去（3 分钟，连续被拒最多 6 分钟）再试 |
| `dia_counterabuse` | 470 | 上游判定为非官方客户端（传输层），message 含 `counterabuse` | 确认本机有 Edge/Chrome（真浏览器通道是唯一能过的路）。**别连点**，静默 10 分钟（连续被拒翻倍到 20 分钟） |
| `dia_banned` | 470 | 账号级可疑活动：message 含 `account_mining` / `ai_farming` / `brute_forcing` / `bot_identity`，或只有 `suspicious_activity` | 换号或去 Win11/Mac 登官方客户端试一句；插件对落盘账号静默 60 分钟（连续被拒翻倍到 120 分钟） |
| `dia_unauthorized` | 401 | 登录被拒（401），或 SSO 换 token 失败 / `sso_state_expired` | 重新登录。响应头会带 `X-Magpie-Sign-In: expired` |
| `dia_rate_limited` | 429 | 上游限流或用量到顶（如 `reached_token_limit` / `usage limit exceeded`，原话透传，`Retry-After` 一起带回） | 等额度重置；或在 Dia 里换号 |
| `dia_quota` | 502 | 读不到额度：默认只发一次 `POST /subscription/v2/usage`，404/5xx 或缺 `trialLimit` 都按此码返回 | 插件不编数字。先在 Dia 自己的 Settings → Usage 里核对；旧 GET 候选只在 `DIA_USAGE_LEGACY_FALLBACK=1` 时启用 |
| `dia_upstream` | 上游原码 | 上游其它错误，`message` 里是上游原话 | 看原话 |
| `dia_watchtower` | 502 | 加密协商失败（ECDH / 密钥派生 / 封包），或响应 `x-bcny-encryption-context` 存在但解析失败。**响应解密失败不走这个码**：那种情况插件丢掉解不开的帧并换掉缓存的会话密钥（记 `sse-dropped`）；响应头缺失时仍沿用旧回退行为 | 重试一次；持续失败请提 issue |
| `dia_timeout` | 502 | 浏览器通道超时（默认 300 秒，可用 `DIA_BROWSER_TIMEOUT_MS` 调整） | 调大 `DIA_BROWSER_TIMEOUT_MS`，或换通道 |
| `dia_chromium` | 502 | 起不了 headless 浏览器 / CDP 断了 | 装 Edge/Chrome，或用 `DIA_CHROMIUM_BIN` 指定路径 |
| `dia_bad_request` | 400 | 插件自己发请求前就发现请求体不对；或上游 400/422 语义错误（末尾 assistant 预填充、temperature 超出 0..1、未识别工具名） | 按 `message` 调整请求；插件不会自动改你的对话 |

### 400 / 422 / 429 语义映射

上游 400/422/429 先经 `src/status.mjs` 翻译，不改 401/403/470 风控语义，也不触发重试；未知错误原样透传：

| 上游响应特征 | 映射 code | 状态码 | 处理 |
|---|---|---|---|
| 429 含 `reached_token_limit` / `usage limit exceeded` / `quota` / `token limit` | `dia_rate_limited` | 429 | 等额度重置或换号 |
| 400/422 含 assistant message prefill | `dia_bad_request` | 原码 | 把最后一条改成 user |
| 400/422 temperature 范围错误 | `dia_bad_request` | 原码 | 调到 0 到 1 |
| 400/422 unrecognized tool / unknown tool | `dia_bad_request` | 原码 | 工具白名单不匹配 |
| `sso_state_expired` / state expired | `dia_unauthorized` | 401 | 重新点登录（state 约 15 分钟有效） |

## 被拒之后的静默期（风控闸）

上游给过一次 403/470 之后，插件会**安静一段时间**，这期间一个字节都不发。聊天、登录共用 `chat-brake.json` 风控账本，按账号/邮箱分开落盘，跨短命宿主进程生效；额度在同一文件里用独立 `usage:` 键冷却，不把辅助端点的 403/470 用来停聊天/登录；续期仍用 `refresh-brake.json`。冷却期映射回原 kind/code/status：`counterabuse` → `dia_counterabuse` 470，`banned` → `dia_banned` 470，`blocked` → `dia_blocked` 403。

| 上一次的拒绝 | 静默多久 | 为什么 |
|---|---|---|
| 470 `counterabuse` → `dia_counterabuse` | 10 分钟（连续被拒翻倍到 20 分钟） | 传输层判定，多发一次都是在给自己加分 |
| 470 账号级（`suspicious_activity` 或账号关键词） → `dia_banned` | 60 分钟（连续被拒翻倍到 120 分钟） | 取中间值：够长到不当场连撞，又不至于把一个还能用的号停一天 |
| 403 Cloudflare → `dia_blocked` | 3 分钟（连续被拒翻倍到 6 分钟） | 出口被封，换节点就能好，所以给的时间短 |
| `doctor --probe` / `smoke-transport` 探测 | 10 分钟（`probe-brake.json`，先占位再发请求） | 探测同样会触发上游风控 |
| 续期被拒 | 冷却落盘 `refresh-brake.json`，按 refreshToken 指纹分开 | 避免反复续期拉起浏览器撞同一堵墙 |

静默期内的请求**不会发到网络**，直接返回对应的 code，`message` 里写明还剩多少秒。
成功一次就清零（连续被拒的计数一起清）。`src/brake.mjs` 是规则实现，`src/brake-store.mjs` 是落盘账本。

## 两条 470 必须分清

470 分类**先看 message**：含 `counterabuse` → 传输层；含 `account_mining` / `ai_farming` / `brute_forcing` / `bot_identity`，或只有 `suspicious_activity` → 账号级封禁。

| | `dia_banned`（470 账号级） | `dia_counterabuse`（470 `counterabuse`） |
|---|---|---|
| 判定层 | 账号层：这个号被标记封禁 | 传输层：这一单看起来不像官方客户端发的 |
| 换设备 / 换通道有用吗 | 没用 | 有用（真 Chromium 最后一跳） |
| 等一会儿会好吗 | 不会 | 会（10 分钟后可以再试一次） |
| 插件做什么 | 静默 60 分钟，提示换号 | 静默 10 分钟，**绝不换通道重发同一单** |
| 该怎么处理 | 换一个账号登录 | 确认本机有 Edge/Chrome、浏览器走代理，再试 |

两条都**不重试**。这是本项目最硬的一条规则：同一单被上游回过 403/470 之后，换条路再发一遍等于主动往封号上撞。

## 几条判定规则

- **470 ≠ 登录失效。** 它是风控：换 Node / Chromium 才可能过，重新登录没用。插件不标 `expired`；在冷却期内宿主重试也会在本地被直接拒掉（返回 470/403 信封，不发网络请求），所以不存在「宿主 30 秒重试撞冷却」的矛盾。
- **401 才是登录失效。** 只有它会让账号被标成「需要重新登录」。
- **401 / 403 / 470 不跨 hop 重试**；请求**已发出（dispatched）**后的超时或 CDP 中断也不重发；请求对象每请求只生成一次。
- **限流、5xx 原样透传**，交给 magpie 自己换号或换模型。限流会标成 `dia_rate_limited`，但 body 仍是上游原话。
- **续期冷却落盘**在 `refresh-brake.json`：冷却期内不再发续期请求、不拉浏览器；宿主即使按自己的节奏重试，也会命中文中落盘冷却。插件仍守住「一次性的 refresh token 不被用第二次」。
- 上游的原始消息优先：能把上游的话带回来就带回来，不自己编一句「服务异常」。
