<div align="center">

<img src="assets/icon.svg" width="112" alt="Dia">

# Dia for magpie

### 把 Dia 浏览器自带的 Claude 模型接进 magpie：加密、设备签名、真浏览器最后一跳，插件全包。

[![version](https://img.shields.io/badge/version-0.1.3-111111)](CHANGELOG.md)
[![models](https://img.shields.io/badge/models-7-6ea8fe)](#模型)
[![channel](https://img.shields.io/badge/channel-Dia%20private%20protocol-2f81f7)](#它解决的三件事)
[![license](https://img.shields.io/badge/license-MIT-111111)](LICENSE)

<sub>非官方 · 独立分支 · 维护 <a href="https://github.com/Zey0829">Zey0829</a></sub>

</div>

---

把 **Dia**（[diabrowser.com](https://www.diabrowser.com/forwork)，The Browser Company / Atlassian 的浏览器）自带的 Claude 模型接进 [magpie](https://usemagpie.ai)。接好之后，Claude Code、Cherry Studio、Codex 这些客户端里就能像选普通模型一样选 `dia/claude-opus-5-5`。

> **非官方、非官方、非官方。** 走的是 Dia 客户端自己的私有协议，不是公开 API。用你自己的账号、自己承担风险：上游有反滥用策略（见下），触发限流或封号与本插件无关。

---

## 它解决的三件事

Dia 的聊天不是「发一个 HTTP 请求」那么简单，直连要同时过三道关：

| 关 | 现象 | 本插件的做法 |
|---|---|---|
| **加密** | 请求体必须是 `nonce(12) ‖ ChaCha20-Poly1305(明文)`，AAD 里还拼着 label、context、方法、路径、`body` | `src/watchtower.mjs`，原生 OpenSSL 与纯 JS 两份实现逐字节一致 |
| **身份** | 登录走 Atlassian 邮箱 SSO；每个请求要带 Ed25519 签名的 `X-Dia-Device-Id` | `src/auth.mjs` + `src/device.mjs`，设备种子落盘一次长期复用 |
| **传输指纹** | 同一份请求：Node 发 → `470 counterabuse`；真 Chromium 页面发 → `200`。裸 curl 还会被 Cloudflare 403 | `src/chromium.mjs`：加密仍在本机算，只把最后一跳放进后台 headless Edge/Chrome |

三道缺一，请求就到不了模型。

---

## 怎么用

1. magpie 里装本插件（本地路径或 npm 包名都行）。
2. 点「**浏览器登录 Dia**」。宿主不问任何问题，插件**自己弹出 Atlassian 的官方页面**（交回宿主的只是一条入口地址，真正打开窗口的是插件）——注册和登录都在那一页，和你在浏览器里登 Dia 看到的是同一个。
3. 用你的 Dia 账号登完。窗口会变成「**登录完成**」，可以关掉。
4. 插件自己换 token，账号卡片变已登录。
5. 随便挑个客户端，选 `dia/claude-opus-5-5` 开聊。

另外两种方式留着备用：

- **手动粘贴回调地址**：机器上没有浏览器、或自动窗口起不来时用。在自己浏览器里登录，把落到 `auth.diabrowser.com/sso?code=…&state=…` 的整条地址粘回去。
- **粘贴 refresh token**：已有 token 的账号直接用。

> 为什么还要先登一次官方页：Dia 换 token 的接口**必须带邮箱**（空邮箱直接 400 invalid_request），而邮箱只有 Atlassian 知道。所以流程是：官方页登录 → 从 Atlassian 自己的登录请求里读出邮箱 → 带着这个邮箱再走一次 Dia 的 SSO（此时会话已存在，通常直接放行到回调）。全程没有自制的登录表单。
>
> 为什么能自动收尾：回调不是一个本地端口，而是 `https://auth.diabrowser.com/sso`（它自己会把 code 用掉）。所以窗口是插件开的**受控窗口**，用 CDP 的 `Fetch` 域在请求发出之前把它停住，取走 code，再喂一张「登录完成」静态页。

### 前提

- 本机要有 **Edge / Chrome / Chromium** 之一（Windows 一般自带 Edge；也会查 Windows 注册表 App Paths 与 `LOCALAPPDATA` 等常见目录）。没有的话「真浏览器通道」起不来，而纯 Node 通道大概率被 470 拦下。
- **浏览器会被显式指到本机代理**（默认 `127.0.0.1:7897`，先探测再指）。代理支持 `http` / `https` / `socks5`（`socks5h` 归一为 `socks5`）；`DIA_NO_BROWSER_PROXY=1` 优先强制直连；不支持的协议会明确报错。可用 `HTTPS_PROXY` / `HTTP_PROXY`（大小写都认）覆盖。原因是 Edge 有自己的 PAC，会绕过系统代理 —— 表现就是「curl 通、浏览器 403」。
- **CDP 只连回环地址**（`127.0.0.1` / `localhost` / `::1`）。落盘端点记录必须带 `pid` + `profileDir` + `proxy`，复用前核对 `/json/version` 的 `wsUrl` 一致、pid 存活、代理未变；不再回退用户默认 profile（一次性 profile 在系统临时目录 `dia-chromium-*`）。关闭前核对进程命令行包含 `profileDir` 才杀进程树。
- **那台后台浏览器有两条收敛规则**：① 读额度只搭开着的浏览器，绝不为此新起一台，也不走裸 Node；② 聊完之后空闲 `DIA_BROWSER_IDLE_MS`（默认 10 分钟）就自己收工，连子进程一起关。以前它一次聊天后就一直挂到下次重启（实测 11 个进程、约 520MB）。
- 客户端自己要有 Dia 账号。新账号有一段试用（`trialLimit.tier` 形如 `trial-2026-07-b`）；试用结束后的订阅条件以 Dia 自己的定价页为准 —— **这一条本仓库没有验证过**。
- 同一账号别在两台机器同时登：token 会互相挤掉。

---

## 账号安全（先看这段）

上游有反滥用层，**反复触发会把自己搞进风控**。插件在这一点上的规矩是硬的：

| 情况 | 插件怎么做 |
|---|---|
| 收到 470 `counterabuse` | **一次就是一次，绝不换通道重试**。换条路再把同一单发一遍等于主动往封号上撞。然后**静默 10 分钟**：这期间一个字节都不发 |
| 收到 470 `suspicious_activity`（账号被封） | 同样不重试；**静默 60 分钟**并提示换号。这个等不会好 |
| 被 Cloudflare 403（出口被封） | 同样不重试；**静默 3 分钟**（换个节点就能好）。连续被拒会叠加到最多 6 分钟 |
| 单纯网络错误（连不上/断开） | 换另一条通道试一次，仅此一次；但请求**已发出（dispatched）**后的超时或 CDP 中断不重发 |
| 自己测 | `scripts/doctor.mjs --probe` 与 `smoke-transport.mjs` 共用落盘 `probe-brake.json`（先占位再发请求，10 分钟冷却）：反复探测会被拒 |

聊天、登录共用 `chat-brake.json` 风控账本，按账号/邮箱分开落盘，跨短命宿主进程生效；额度在同一文件里用独立 `usage:` 键冷却，不把辅助端点的 403/470 用来停聊天/登录；续期仍用 `refresh-brake.json`。冷却期映射回原 kind/code/status（`counterabuse` → `dia_counterabuse` 470，`banned` → `dia_banned` 470，`blocked` → `dia_blocked` 403）。470 分类先看 message：含 `counterabuse` 归传输层，含账号级关键词（`account_mining` / `ai_farming` / `brute_forcing` / `bot_identity`）或只有 `suspicious_activity` 归账号级。401/403/470 不跨 hop 重试；请求对象每请求只生成一次。

排查顺序：先 `node scripts/doctor.mjs`（只读，不花额度），确认浏览器、代理、网关、模型都在；**再**考虑 `--probe`。

---

## 没有开关

插件**不开任何选项**。真浏览器通道、工具过滤、工具桥接这三件事都是「不这么做就坏」的行为：

- 裸 HTTP 客户端会被上游 470 拦下 → 最后一跳永远走真浏览器（本机没有浏览器时才退回 Node）；
- 上游对名单外的工具名整单 400 → 工具永远先过滤；
- 被过滤掉的工具如果不桥接，就等于永远用不了 → 永远桥接。

把它们做成开关，只会让人关掉然后怪插件。

---

## 模型

| id | 说明 |
|---|---|
| `claude-opus-5-5` | 默认首选，200K 上下文 |
| `claude-opus-5` / `claude-opus-4-8` / `claude-opus-4-6` | 同族 |
| `claude-sonnet-5-5` / `claude-sonnet-5` | 快一些 |
| `claude-haiku-5-5` | 最轻；2026-12-09 真对话里回过 thinking + 正文，`reasoning` 位为 `true` |

上游没有「列模型」端点，这张表是静态的（共 7 个）。账号实际能调哪些，以 Dia 自己的界面为准。
公开 id 与发往上游的模型 id 一一相同（`api.id`、请求体 `model` 都不做别名映射或回退旧裸 id）。

---

## 额度

额度走账号域的 **`POST https://account.diabrowser.engineering/subscription/v2/usage`**（空 body + 设备签名头 `X-Dia-Device-Id`），回 `trialLimit`：套餐代号（如 `trial-2026-07-b`）、`currentSession.usedUnits` / `usageLimitUnits`、以及本周期 `period.endsAt`。插件把它翻译成卡片上的一条进度条 —— **试用期上游给的单位是百分比**，所以卡片上是「试用额度 · 已用 1%」这种占比，不是一个余额数字。

默认**只打这一次 POST**；404/5xx 直接按 `dia_quota` 返回。旧版 9 条 GET 候选路径全 404，只在设 `DIA_USAGE_LEGACY_FALLBACK=1` 时才启用。额度读取走风控账本与缓存（成功 60 秒、失败 5 秒、并发合并），缓存按账号指纹区分，多账号不串值。

证据：2026-12-09 在本机宿主里用真账号读到 `trialLimit`，账号卡片显示「试用额度 · 已用 1%」（`docs/VERIFICATION.md` 的额度一行）。早期版本用 **GET** 猜了 9 条 `account/*` 路径全 404，据此写过「Dia 不下发额度」—— 那是方法猜错，不是上游没有这个端点。

读不到时才显示一行说明，**绝不编一个 0%**。

为什么不编：magpie 用 `used` 给账号排路由顺序，漏报等价于「满额」，会把一个用完的号顶到队首。宁可显示「不知道」。

---

## 文件对照

```
index.mjs              插件入口（只导出 DiaPlugin 一个函数）
src/constants.mjs      地址、客户端版本、工具白名单（21 个）、模型表（7 个）
src/watchtower.mjs     ChaCha20-Poly1305 + AAD 构造 + ECDH
src/device.mjs         Ed25519 设备身份（损坏先备份再报错，不静默换身份）
src/auth.mjs           账号域：SSO / 初登 / 续期
src/client.mjs         请求体整形、工具过滤与桥接、SSE 解密
src/chromium.mjs       CDP 驱动的真浏览器最后一跳（只连回环、端点校验）
src/models.mjs         模型条目
src/usage.mjs          额度读取（subscription/v2/usage → trialLimit）
src/usage-cache.mjs    额度缓存（成功 60s / 失败 5s / 并发合并）
src/quota.mjs          额度窗口构造守卫（来自 magpie-plugin-scaffold，MIT）
src/browser-login.mjs  浏览器登录（官方页 → 读邮箱 → 拦回调）
src/idle.mjs           浏览器空闲收工（默认 10 分钟）
src/bridge-stream.mjs  流式桥接改写器（增量化，不憋整条流）
src/brake.mjs          风控闸与探测闸（470 静默 10 分钟 / 403 静默 3 分钟 / 封禁静默 60 分钟）
src/brake-store.mjs    按账号落盘的风控账本（chat-brake.json）
src/state-file.mjs     状态文件原子写、Windows ACL 收紧、容错读
src/status.mjs         400/422/429 上游错误语义映射
src/errors.mjs         错误码与 Anthropic 信封（470 按 message 分类）
src/log.mjs            一行一 JSON 的 stderr 日志（递归脱敏嵌套对象/数组与值模式）
src/private-capture.mjs 私密事件取样（默认关闭，只记数值/布尔与字段名，不记字符串值）
scripts/               自检、契约快照、变异测试、排查、冒烟、清理浏览器（随 npm 包发布）
```

入口 + `src/` 共 21 个源文件（`scripts/check.mjs` 的「21 个源文件」就是这个数）。

---

## 自检

```bash
node --test "tests/**/*.test.mjs"   # 全部离线用例：AAD 布局、原生/纯 JS 一致、SSE 分帧与 CRLF、故障注入、桥接改写、整条链路、额度语义、风控闸、日志脱敏、宿主契约、状态文件、空回合三分类、安全边界
node scripts/check.mjs              # 发布前静态检查：21 个源文件、7 个模型、0 个开关、3 种登录
node scripts/contract-snapshot.mjs  # 契约快照：请求体字段名/类型与协议常量必须与 tests/fixtures/contract-snapshot.json 一致
node scripts/mutation-check.mjs     # 变异测试：全部注入错误都应被用例杀死
```

四条命令都**不联网、不需要账号**，也是 CI 跑的步骤（`.github/workflows/ci.yml`，Node 22 与 24；check 之后依次跑契约快照与变异测试）。本地复跑记录在 `docs/VERIFICATION.md`。用例数会随开发变化，**以命令输出为准**。

运行时：宿主 magpie 用 **Bun** 跑插件（本仓库在 Bun 1.4.4 下 `bun test` 通过），`package.json` 的 `engines` 只约束 Node —— 因为 `check` / `test` / `doctor` 都是 Node 脚本，而 Node 22 那一格由 CI 负责。

---

## 常见故障（按症状查）

| 症状 | 真正的原因 | 怎么办 |
|---|---|---|
| `dia_blocked`（403，Cloudflare「Attention Required」） | 出口 IP 被 Dia 的 Cloudflare 策略挡了。本机实测：某几个香港/台湾节点 403，换新加坡节点即通 | 换个节点。**换完必须把旧浏览器关掉**（`node scripts/cleanup-browsers.mjs`）—— 浏览器的代理隧道在连接那一刻就绑死了出口，不关它，`cf-ray` 还会是旧地区。另：同一个节点上 `curl` 403 而真浏览器 404 是正常现象，别拿 curl 判断节点好坏 |
| `dia_counterabuse`（470） | 402 层过了，但被判成非官方客户端：通常是本机没有 Edge/Chrome（退回了纯 Node 通道），或浏览器没走代理 | 装 Edge/Chrome 或设 `DIA_CHROMIUM_BIN`；确认 Clash 的 7897 在监听（插件会自动探测并把浏览器指过去）。静默期内别再点；冷却落盘在 `chat-brake.json` |
| `dia_banned`（470 `suspicious_activity` 或账号级关键词） | 这个账号被上游标了 | 换账号。不是网络问题，等一下不会好；插件对该账号静默 60 分钟（按账号落盘到 `chat-brake.json`） |
| 明明改好了，还是不通 | 多半是上一个账号的冷却还没到点，或 `probe-brake.json` 还在 10 分钟冷却里 | 跑 `node scripts/doctor.mjs`，它会显示聊天冷却、续期冷却、系统时钟粗检和还要等多久；确定上游不拦了可以 `node scripts/cleanup-browsers.mjs --clear-brake` |
| 登录页打不开 / 403 | 账号域同样在 Cloudflare 后面 | 同上，先解决出口 |
| 登录后立刻又要求登录 | refreshToken 被服务端拒（400） | 重新走 SSO 登录；粘 token 时确认整段都在 |
| 模型能回但工具不生效 | 客户端给的工具名不在上游白名单里（21 个），桥接也没接上 | 看 `docs/ERROR-CODES.md`；桥接是固定行为，不生效请提 issue |
| 额度显示「读不到」 | 响应里没有 `trialLimit`（账号形态不同），或 `subscription/v2/usage` 回 404/5xx | 插件默认只打一次 POST、不扇出旧 GET 路径，也不编数字；去 Dia 的 Settings → Usage 看，或先跑 `node scripts/doctor.mjs` |
| 登录窗口没弹出来 | 本机没有 Chrome/Edge，或被安全软件拦了 | 用「手动粘贴回调地址」这条路，或用 `DIA_CHROMIUM_BIN` 指一个浏览器 |
| 200 但回答是空的 | 上游空回合（只有 `message_start` + 私有事件） | 插件补 `message_delta(stop_reason=end_turn)` + `message_stop`，日志按 `session_metadata` 摘要分成 `empty-turn-taint`（taint）/ `empty-turn`（metadata-plain、no-metadata），**行为不变**；不重试、不计熔断，重新发一次即可 |

完整错误码（12 条）与静默期规则见 [`ERROR-CODES.md`](ERROR-CODES.md)。

错误响应会带上导致这次失败的模型 id：响应头 `x-magpie-error-model`，JSON 顶层 `model` 与 `error.model`（发往上游的实际 id）。本地拦截（未登录、冷却、未知模型 404、空 messages 400）和上游 400/404/429 都带，能直接看出是哪个 id 出错。

### 自检脚本

```powershell
# 一眼看清哪一层不通（只读，不花额度；需要宿主在跑）
node scripts/doctor.mjs

# 静态检查 + 全部用例（不联网、不需要账号、不需要浏览器）
node scripts/check.mjs
node --test "tests/**/*.test.mjs"

# 通道冒烟：起一个 headless Edge，验证最后一跳（需要本机有 Edge/Chrome + 能出网）
node scripts/smoke-transport.mjs

# 登录机制冒烟：验证「官方页 → 读邮箱 → 拦回调」整条链（不需要账号）
node scripts/smoke-login.mjs

# 差分：把我们的协议常量与两份第三方逆向实现机械对一遍
# 需要先有参考副本，否则每项都是「找不到」并 exit 2
node scripts/diff-vendor.mjs            # 读 $env:DIA_REF_DIR；没设就用仓库旁边的 ./.ref

# 清理自己起过的浏览器（只认记录里的 pid，不按名字扫）
node scripts/cleanup-browsers.mjs --dry
```

`smoke-transport.mjs` 会打印三段：普通页面、流式响应、上游可达性（最后一段是 `ADVISORY`，被墙时不算失败）。报告落在 `smoke-report.json`。

`scripts/` 会随 npm 包一起发布，所以装完也能跑上面这些命令；**`tests/` 不进包**，`node --test` 那条要在仓库里跑。

---

## 环境变量

| 变量 | 作用 |
|---|---|
| `DIA_STATE_DIR` | 状态目录（设备种子、CDP 端点、续期冷却、`chat-brake.json`、`probe-brake.json`），默认 `~/.config/magpie/dia` |
| `DIA_BROWSER_TIMEOUT_MS` | 浏览器通道单次请求超时，默认 300000 |
| `DIA_BROWSER_IDLE_MS` | 聊完之后浏览器多久自己收工，默认 600000（10 分钟）；设 `0` 表示一直留着 |
| `DIA_CHROMIUM_BIN` | 指定用哪个浏览器（默认按 Chrome → Edge 顺序找，另查 Windows 注册表 App Paths 与 `LOCALAPPDATA` 等候选） |
| `HTTPS_PROXY` / `HTTP_PROXY` | 浏览器最后一跳走哪个代理（大小写 env 都认，默认探测本机 7897）；支持 `http` / `https` / `socks5`（`socks5h` 归一为 `socks5`） |
| `DIA_NO_BROWSER_PROXY` | 设了就不给浏览器加代理参数，优先于代理 env |
| `DIA_HISTORY_TOKENS` | 发给上游的历史消息 token 预算，默认 12000 |
| `DIA_USAGE_LEGACY_FALLBACK` | 设 `1` 才启用旧版 9 条 GET 额度候选路径；默认只打一次 POST `/subscription/v2/usage` |
| `DIA_CAPTURE_PRIVATE` | 默认关闭；设 `1` 才写私密事件取样文件（只记数值/布尔与字段名，不记字符串值） |
| `DIA_DEBUG` | 设 `1` 或 `true` 时把 info 级日志也打出来（默认只输出 warn/error） |
| `DIA_SKIP_ACL` | 设 `1` 跳过 Windows 状态目录 ACL 收紧（测试或受限环境） |

---

## 已知边界

- 同一进程里并发起两个 headless 浏览器是没意义的，所以 `maxConcurrency` 给的是 2；同一个 origin 复用同一个 tab。
- 工具桥接模式下响应改为**增量化流式**（正文逐段发出，只保留可能是桥接标签开头的尾巴），不再等整条流结束。
- 上游的 `session_metadata` / `safety_check_result` 这类私有事件会被丢弃，不转给客户端。
- 200 只有 `message_start` + 私有事件的空回合：按 `session_metadata` 摘要分 `taint` / `metadata-plain` / `no-metadata` 三类，**行为不变**——流式补 `message_delta(stop_reason=end_turn)` + `message_stop`（桥接流由改写器自己收尾，不重复补帧），非流式返回空 `content` 的 message；日志记 `empty-turn-taint`（带 `taint:true`）或 `empty-turn`，只记 `kind`、`taint`、`last_processed_msg_index`、`backend_hint`、`dropped`、事件名，不记 `accumulated_risk` 原文；都不重试、不计熔断。
- `count_tokens` 为本地估算 `ceil(len/3.6)`，响应带 `x-magpie-estimated:1`（上游独立端点形状未证实）。
- 只做 Anthropic 形状。客户端要 `@ai-sdk/openai-compatible` 的请走别的插件。

### 离线加固摘要（0.1.1）

- 风控账本按账号/邮箱落盘（`chat-brake.json`），聊天/登录共用，额度用独立 `usage:` 键不连坐聊天；续期 `refresh-brake.json`；探测共用 `probe-brake.json` 且先占位再发请求。401/403/470 不跨 hop 重试，已发出后的超时/CDP 中断不重发。
- 状态文件原子写、Windows 目录 ACL 收紧（当前用户 + SYSTEM）、`device.json` 损坏先备份 `.corrupt-<ts>` 再报错，不静默换身份；写失败在 stderr 警告。
- 浏览器只连回环 CDP，端点记录校验 pid/profileDir/proxy 与 `wsUrl`；关闭前核对进程命令行包含 `profileDir`。
- `private-capture` 默认关闭；日志递归脱敏嵌套对象/数组与值模式（Bearer/JWT/邮箱/回调 code/state/签名等）。
- 契约快照（`tests/fixtures/contract-snapshot.json`）与变异测试纳入离线自检；`package.json` 声明 `auth.keepAlive=false`、`magpie.providers.dia.risk`。
- **未做/未验证**：未向 Dia 上游发任何请求、未做真机 canary；`session_metadata` 占位与 `auto_memory:false` 只评估未改请求体；`Task`/`TodoWrite` 未加白名单；`CLIENT_VERSION` 仍是 `1.9.0 (292)` / Chrome 158；未实现 OpenAI 兼容；Windows 实际 ACL 与真实进程清理未在真机验证。

---

## 验证到哪一步

这张表是**证据索引**：每条都指向一个具体产物（测试、命令输出、宿主数据），追不到产物的一律写「未验证」。

| 项 | 状态 | 证据 |
|---|---|---|
| 宿主加载、7 个模型 | 已验证 | `magpie plugin list` → `dia (Dia, 7 models)`；`docs/VERIFICATION.md` 宿主内加载验收 |
| 浏览器登录（真账号） | 已验证 | 账号卡片已登录；`node scripts/doctor.mjs` 读到 7 个 `dia/*` 模型 + 登录态文件在（2026-12-09） |
| 登录的回调拦截（CDP） | 已验证（模拟页） | `node scripts/smoke-login.mjs` → `PASS`；官方页换成一个写着邮箱的静态页，其余流程一样 |
| 真对话（流式 + thinking） | **成功过一次，改动后未复验** | `docs/VERIFICATION.md` 末段 |
| 工具白名单过滤 + 桥接 | 离线用例通过；**真上游未验** | `tests/toolbridge.test.mjs`、`tests/chaos.test.mjs` |
| 额度（`trialLimit` → 百分比） | 已验证 | 卡片「试用额度 · 已用 1%」（2026-12-09，真账号） |
| 协议形状（AAD / 封包 / ECDH） | 已验证（离线，逐字节比对） | `tests/watchtower.test.mjs`；形状来源是第三方逆向，见 `docs/PROTOCOL.md` |
| 加密原生实现与纯 JS 实现一致 | 已验证 | `tests/watchtower.test.mjs`「原生实现与纯 JS 实现产出同一份密文」 |
| 离线加固（状态文件 / 风控账本 / CDP 校验 / 脱敏 / 空回合） | 离线用例通过（2026-12-17，160 用例 / 20 文件） | `tests/state.test.mjs`、`security.test.mjs`、`empty-turn.test.mjs`、`log.test.mjs`、`usage.test.mjs` |
| 空回合三分类（taint / metadata-plain / no-metadata，行为不变） | 离线用例通过 | `tests/empty-turn.test.mjs`、`tests/chaos.test.mjs`、`scripts/mutation-check.mjs`；`docs/VERIFICATION.md` |
| 模型 id 排查（2026-12-24） | 无映射错误；haiku `reasoning` 改 true；错误带模型 id（离线用例） | `tests/plugin.test.mjs`、`tests/errors.test.mjs`、`tests/e2e.test.mjs`；`docs/VERIFICATION.md` 顶部 |
| Windows 实际 ACL 收紧、真实进程清理 | **未在真机验证** | 仅静态/离线用例；见 `docs/VERIFICATION.md` |
| 真机 canary / 真上游请求 | **未做**（本轮未向 Dia 上游发任何请求） | — |
| Node 22 能跑测试 | **未在本机验证**（本机 Node 24.22.1） | CI 的 Node 22 / 24 矩阵会跑 |
| 真机抓包比对（body 逐字段与官方客户端一致） | **未做，也没有能力做** | 见 `docs/GAPS-AND-METHODS.md` 第四节 |

协议、宿主契约、错误码的细节分别见 `docs/PROTOCOL.md`、`docs/VERIFICATION.md`、[`ERROR-CODES.md`](ERROR-CODES.md)。

---

## 安装与卸载

```powershell
magpie plugin add <本仓库路径>                # 从本地装（路径指向你 clone 下来的这个目录）
magpie plugin add github:magpie-provider-Zey/magpie-dia  # 或直接从 GitHub 装
magpie plugin list                           # 确认它出现在列表里
magpie plugin rm magpie-dia                  # 卸
```

装完要重启 magpie 宿主才会加载（`magpie` 的常规行为：插件在宿主启动时读入）。

### 名字冲突说明

本包名为 `magpie-dia`、provider id 为 `dia`。若已装过 `nircikt/magpie-dia`（同样使用 `magpie-dia` / `dia`），两者使用同一组标识；宿主对重复 provider id 的具体处理**未验证**。为避开冲突，先 `magpie plugin rm magpie-dia` 卸掉旧的再装。本仓库不提供自动迁移。

---

## 参与

- **报错 / 装不上**：先读 [`ERROR-CODES.md`](ERROR-CODES.md)，再跑 `node scripts/doctor.mjs`（只读、不花额度），然后按 issue 模板提。**不要贴 token、cookie、邮箱、完整回调地址。**
- **想改代码**：[`CONTRIBUTING.md`](CONTRIBUTING.md) 写了怎么本地跑、提交前必须全绿什么、哪些改动不会被接受。
- **发现安全问题**：[`SECURITY.md`](SECURITY.md) —— 走 GitHub 的私密 advisory，别开公开 issue 贴凭据。
- **第三方来源、许可与商标**：[`NOTICE.md`](NOTICE.md)。本项目与 Dia / Atlassian / The Browser Company 无任何关联。

---

## 许可

MIT。与 Dia / Atlassian / The Browser Company 无任何关联。
