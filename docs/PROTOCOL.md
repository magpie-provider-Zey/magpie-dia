# Dia 私有协议速查

结论都在这里。**出处必须分清两件事：我方自己跑出来的，和抄自第三方的。**

| 来源 | 是什么 | 我方用它做了什么 |
|---|---|---|
| `huajiqaq/dia2api` | 第三方项目的静态逆向（Python + capstone 解析 `Dia.dll`、agent-server sourcemap），**外加该项目用户提供的真机抓包** | 只读参考；`node scripts/diff-vendor.mjs` 与它逐项对账 |
| `DaBinBinah/dia-bridge` | 第三方的 JS 实现 + 470 复现记录 | 只读参考；同上对账 |
| 本机实测 | 我方自己发的请求、宿主里的行为 | 只有标了「本机实测」的段落才是 |

**我方从未做过真机抓包，也没有装官方 Dia 客户端。** 凡文中写着「真机」的字段，
出处都是 dia2api 的文档和它用户提供的抓包，不是我们自己抓的；我方对它们的核对方式是
「两台独立实现 + 机器差分 + 离线假服务端」，不是抓包。

本地参考副本（只读，**不在本仓库内**，位置由环境变量 `DIA_REF_DIR` 指定，默认仓库旁的 `./.ref`）：
里面需要 `dia2api/DIA-REQUEST-ENCRYPTION.md`、`dia2api/src/{auth.py,app.py}`、`dia-bridge/src/*.mjs`。
这两份第三方项目本身是公开的（MIT，见 `NOTICE.md`），自己 clone 一份即可。

本插件按两份第三方实现一致的部分实现；只有一处按本机实测补了约束（见「出口」）。

## 端点

| 用途 | 方法 | 地址 |
|---|---|---|
| 问邮箱走哪种登录 | POST | `https://account.diabrowser.engineering/signin/method?embed_flow=true&rebrand=true` |
| 用回调 code 换 token | POST | `https://account.diabrowser.engineering/signin/initialAuth?embed_flow=true` |
| 续期 | POST | `https://account.diabrowser.engineering/signin/refreshToken` |
| 额度（试用/订阅） | POST | `https://account.diabrowser.engineering/subscription/v2/usage`（空 body + `X-Dia-Device-Id`） |
| 换会话密钥 | POST | `https://ai-service.diabrowser.engineering/key-exchange` |
| 聊天 | POST | `https://ai-service.diabrowser.engineering/claude/messages` |

## 登录的真实形状（2026-12-09 本机实测）

出处是**我方自己发的一次请求**：`beginSso("probe@example.com")` 打 `/signin/method`，
读的是响应里的 `redirectUrl`（`docs/VERIFICATION.md`「出口修好之后」那张表）。
**不是抓包**，也没有解过任何官方客户端内存。

`/signin/method` 回的 `redirectUrl` 是一条标准 OAuth 授权链，只是被包了两层：

```
https://id.atlassian.com/signup?application=dia--windowsv2
  &email=<邮箱>                                 ← 写死在链接里
  &nativeHandoff=<JWT，sub=邮箱，约 15 分钟过期>
  &continue=https://auth.atlassian.com/authorize
       ?application=dia--dia
       &client_id=RktWKm4BpxjJ7O8Q8Z2TgTAcJX940Ahj
       &code_challenge=<服务端生成，PKCE S256>
       &redirect_uri=https://auth.diabrowser.com/sso
       &response_type=code
       &scope=read:me openid profile email offline_access auth:web-session identity:atlassian-external
       &state=<每次不同>
```

要点：

- **PKCE 由服务端生成**，`code_challenge` 与 `state` 成对存在上游；客户端只负责把 `code` 带回来，
  所以 `completeSso` 的 body 必须是 `{code, state, email, deviceId, deviceSignature}`，少一样都换不到。
- 登录成功后浏览器落到 **`https://auth.diabrowser.com/sso?code=…&state=…`** ——
  这就是要让用户粘回来的那条地址（只粘 `code` 也行，`state` 我们自己在 `beginSso` 时已经拿到）。
- 链接里写着邮箱、且 `nativeHandoff` 约 15 分钟过期 ⇒ 换邮箱或放置太久都要重新生成。

## 密钥

```
客户端 P-256 密钥对 → POST /key-exchange { clientPublicKey: base64(SEC1 未压缩点) }
服务端回 { serverEphemeralPublicKey: base64(X‖Y), encryptedSharedSecret: <KMS blob>, scope }
sessionKey = SHA256( ECDH 共享密钥 )
```

`encryptedSharedSecret` 原样回填到每个聊天请求的 `x-server-data-encrypted`，本地不需要解它。

## 请求体

```
wire = nonce(12) ‖ ChaCha20-Poly1305(明文 JSON, sessionKey, nonce, AAD_req)
AAD_req = "ai-watchtower/e2e/v1" ‖ 00 00 ‖ context(16) ‖ u64(4)‖"POST" ‖ u64(len)‖"/claude/messages"
          ‖ 16×00 ‖ u64(4)‖"body"
context 放在头里：x-bcny-encryption-context: v1:<base64url 无填充>
```

明文 JSON 的字段（**出处：dia2api 的 `DIA-REQUEST-ENCRYPTION.md`「真机 body 顶层字段」一节，
那份抓包由该项目用户提供，不是我方抓的**；我方既没装官方客户端也没抓包，见
`docs/GAPS-AND-METHODS.md` 第四节）：`model / messages / system / tools / max_tokens /
thinking{type:"adaptive",display:"summarized"} / output_config{effort} / metadata.user_id /
stream:true / anthropic_version:"vertex-2023-10-16" / feature:"clia" / sub_feature:"chat" /
qos:"user_blocking"`。

## 响应

SSE，每个事件单独加密：

```
event: <事件名>
data: base64( nonce(12) ‖ ChaCha20-Poly1305(明文 JSON, sessionKey, nonce, AAD_resp) )

AAD_resp = label ‖ 00 01 ‖ context ‖ u64(4)‖"POST" ‖ u64(len)‖path ‖ u64(seq)
           ‖ u64(len)‖"200" ‖ u64(len)‖"sse:"+事件名
```

`seq` 从 0 开始，**每一条 data 都要 +1**（解不开的那条也算一条，否则后面全错位）。
解密后的内容就是 Anthropic 事件：`message_start / content_block_start / content_block_delta /
content_block_stop / message_delta / message_stop`。另有几个 Dia 私有事件
（`safety_check_result`、`session_metadata` 等）本插件直接丢弃。

### 响应头与空回合（0.1.2 同步）

- 响应头 `x-bcny-encryption-context` 存在但解析失败 → 记 `response-context-invalid`，返回 `dia_watchtower`；缺失时仍沿用旧回退行为（用请求时的 context 尝试解密），不是硬报错。
- `x-response-encrypted: false` 时按明文 SSE 透传。
- 解不开的帧会被丢弃并记 `log.warn("sse-dropped", { dropped, frames })`；若一帧都没解开，缓存密钥会被清除，下次重新协商。
- **空回合**：200 但只有 `message_start` + 私有事件（没有内容块/收尾事件）时，流式响应补发 `message_delta(stop_reason=end_turn, output_tokens=0)` + `message_stop`；非流式返回空 `content` 的 message；**不重试、不计熔断**。按 `session_metadata` 摘要分三类（行为相同，仅日志不同）：`taint`（`accumulated_risk` 里有真实风险信号：`allowed_tools_state` 里任意数值 > 0 或布尔 true，或 `restriction_sources` 里有非空数组 / 非空对象 / 非空字符串 / true；全 0 的健康统计、只有进度或空字段不算；记 `empty-turn-taint`，带 `taint:true`）、`metadata-plain`（有 `session_metadata` 但无风险信号，记 `empty-turn`）、`no-metadata`（没有可用元数据，含元数据帧解不开的情况，记 `empty-turn`）。日志只记 `kind`、`taint`、`last_processed_msg_index`、`backend_hint`（前 32 字）、`dropped`、事件名列表，不记 `accumulated_risk` 原文/工具名/策略名。桥接流由改写器自己收尾并记同一分类日志；桥接非流式与非流式同样记日志。有 `content_block_start` 无 `message_stop` 的截断流、带 `error` 事件的回合、零帧（没有 `message_start`）都不补帧。
- 工具桥接改为增量化流式：正文逐段发出，只保留可能是桥接标签开头的尾巴，不再等整条流结束。
- `count_tokens` 请求本地估算 `ceil(len/3.6)`，响应带 `x-magpie-estimated: 1`（上游独立端点形状未证实）。

⚠ 请求体里我方**没有** `session_metadata` 这个顶层字段。dia2api 文档记录的真机 body 有它
（该文档里那份用户提供的抓包，内容是 DLP 风控态与 `backend_hint`）。我们不发它也能聊通，
但它是不是必需项**未验证**。

**2026-12-09 我方自己取样**（用的是自己的取样器，不是抓包）：一次真实对话的 5 个
`session_metadata` 事件，顶层字段只有 `backend_hint`，**没有任何用量/额度字段**。
也就是说「Tasks 用量藏在聊天响应里」这个猜想被否掉了。
取样文件在 `~/.config/magpie/dia/private-events.jsonl`（只记数值/布尔与字段名，不记字符串值；**0.1.1 起默认关闭**，只有设 `DIA_CAPTURE_PRIVATE=1` 才写）。

## 请求头（聊天）

```
content-type: application/octet-stream
authorization: Bearer <accessToken>
x-bcny-encryption-context: v1:…
x-server-data-encrypted: <KMS blob>
x-bcny-message-id: <大写 UUID>
x-bcny-session-id: <会话 UUID>
x-dia-device-id: <UUID>:<base64url(hex(ts) | hex(sig) | hex(pub))>
x-client-version: Dia Windows 1.9.0 (292)
anthropic-version: 2023-06-01
anthropic-beta: claude-code-20250219,interleaved-thinking-2025-05-14,…（见 src/constants.mjs）
traceparent / sec-fetch-* / priority
```

设备签名内容是 `"<UUID>|<毫秒时间戳>"`，Ed25519 签。

## 工具

上游只认一份固定工具名清单（`src/constants.mjs` 的 `ALLOWED_TOOLS`），
发一个不在清单里的名字会**整单 400**（"Request contains an unrecognized tool"）。
清单外的工具只能走提示词桥接。

## 额度端点（2026-12-09 补上：用 POST 真打通过）

```
POST https://account.diabrowser.engineering/subscription/v2/usage
headers: content-type/json, authorization: Bearer, x-dia-device-id: <签名>
body: {}
→ { trialLimit: { tier: "trial-2026-07-b",
                   currentSession: { usageLimitUnits: { minorUnits, currency },
                                     usedUnits: { minorUnits },
                                     period: { endsAt } } } }
```

之前我方拿 **GET** 猜了 9 条 `account/*` 路径（`src/usage.mjs` 的 `CANDIDATE_PATHS`）全 404，
于是错误地写成「Dia 不下发额度」。**错在方法**：上游要的是 `POST` + 设备签名头。

**端点形状的出处**：dia2api 的实现 —— 参考副本里的 `dia2api/src/auth.py` 的 `usage()`
（约 769–779 行）与 `app.py` 的 `format_quota()`（约 67–122 行）。第三方来源，不是我方抓包。

**我方验证到哪一档**：2026-12-09 在本机宿主里用真账号调这个端点，读到 `trialLimit`
（`trial-2026-07-b`），账号卡片显示「试用额度 · 已用 1%」。方法、路径、字段都对得上，
不是「抄完就算」。

**0.1.1 行为**：默认只打一次 `POST /subscription/v2/usage`；404/5xx 直接按 `dia_quota` 返回，不再扇出 9 条 GET。旧 9 条 GET 候选只在 `DIA_USAGE_LEGACY_FALLBACK=1` 时启用。额度读取走风控账本与缓存（成功 60 秒、失败 5 秒、并发合并，按账号指纹分 key）。

## 470 响应体与分类（0.1.1 同步）

上游 470 的 body 可能同时带 `code=suspicious_activity` 与 `message` 文本。插件**先看 message**：

| message 特征 | 分类 | 落盘冷却 | 映射错误 |
|---|---|---|---|
| 含 `counterabuse` | 传输层 | 10 分钟（连续被拒翻倍到 20 分钟） | `dia_counterabuse` 470 |
| 含 `account_mining` / `ai_farming` / `brute_forcing` / `bot_identity`，或只有 `suspicious_activity` | 账号级 | 60 分钟（连续被拒翻倍到 120 分钟） | `dia_banned` 470 |

403 Cloudflare → `dia_blocked` 403，静默 3 分钟（翻倍到 6 分钟）。聊天、登录共用 `chat-brake.json`（按账号/邮箱分开落盘，跨短命宿主生效）；额度用独立 `usage:` 键冷却，不连坐聊天；续期用 `refresh-brake.json`；`doctor --probe` 与 `smoke-transport` 共用 `probe-brake.json`（先占位再发请求，10 分钟冷却）。401/403/470 不跨 hop 重试，已发出（dispatched）后的超时/CDP 中断不重发。

## 出口（这一条是本机实测加的）

两层，别混：

| 现象 | 层 | 解法 |
|---|---|---|
| 403「Attention Required / you have been blocked」 | Cloudflare 按出口 IP / 地区拦 | 换节点。本机实测：HK 403，US（Los Angeles, AS212238）通 |
| 470 `counterabuse` | 传输层指纹：判定不是官方客户端 | 最后一跳交给真 Chromium |

2026-12-09 同一天两种都撞到了：先 403（出口），换节点后变 470（指纹），
再让真浏览器带代理发出去，账号域返回正常的业务响应（`beginSso` 拿到了 Atlassian 的 SSO 地址）。

⚠ 浏览器必须显式走代理：Edge 自带 PAC 会绕过系统代理，出现「curl 通、浏览器 403」。
