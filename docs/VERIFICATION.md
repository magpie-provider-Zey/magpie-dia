# 验收记录

按证据档位分栏，不跨档。**2026-12-24 记录在最上面；以下 2026-12-23、2026-12-17、2026-12-09 各节均为历史记录**，数字只代表当时状态。

## 2026-12-24 模型 id / 能力位 / 报错带 id 排查（离线，Node v24.22.1，不联网）

| 项 | 命令 | 结果 | 档位 |
|---|---|---|---|
| 全部用例 | `node --test "tests/**/*.test.mjs"` | **176 tests / 176 pass / 0 fail**（20 个用例文件） | 已跑 |
| 静态自检 | `node scripts/check.mjs` | 通过：21 个源文件、7 个模型、0 个开关、3 种登录 | 已跑 |
| 契约快照 | `node scripts/contract-snapshot.mjs` | 一致（协议/请求形状未变） | 已跑 |
| 映射核对 | `src/models.mjs`、`index.mjs`、`src/client.mjs` | 7 个公开 id 与 `api.id` / `payload.model` 一一相同，无别名映射；用例锁住 | 已跑 |
| 能力位核对 | `src/constants.mjs`、交接卡 2026-12-09 真对话记录 | `claude-haiku-5-5` 曾回 thinking + 正文，`reasoning` 由 false 改 true；无静态不可用列表 | 静态 + 历史记录 |
| 报错带模型 id | `src/errors.mjs`、`index.mjs`、离线用例 | 本地拦截与上游 400/404/429 都带 `x-magpie-error-model` 与 JSON `model` / `error.model` | 已跑（mock） |

未验证：Dia 当前未登录，旧账号 2026-12-09 曾被 470 标记；本轮未向 Dia 上游发请求，未做 3426 实发，haiku 推理位未重新实发复验。

## 2026-12-23 空回合三分类（离线，Node v24.22.1，不联网）

| 项 | 命令 | 结果 | 档位 |
|---|---|---|---|
| 语法 | `node --check index.mjs src/client.mjs` | 通过 | 已跑 |
| 全部用例 | `node --test "tests/**/*.test.mjs"` | **173 tests / 173 pass / 0 fail**（20 个用例文件） | 已跑 |
| 静态自检 | `node scripts/check.mjs` | 通过：21 个源文件、7 个模型、0 个开关、3 种登录 | 已跑 |
| 契约快照 | `node scripts/contract-snapshot.mjs` | 一致（协议/请求形状未变） | 已跑 |
| 变异测试 | `node scripts/mutation-check.mjs` | 6/6 被杀死（新增：禁用空回合补帧；空回合分支加 `tripChatBrake`） | 已跑 |
| 空回合三分类覆盖 | `tests/empty-turn.test.mjs`、`tests/chaos.test.mjs` | taint（日志 `empty-turn-taint`、`taint:true`、无 `accumulated_risk` 原文、`brakeState().until===0`、第二次请求仍到 transport）、metadata-plain、no-metadata、桥接流空回合只一个 `message_delta`/`message_stop`、非流式记日志、零帧/全丢帧不补帧、截断流不补帧、`session_metadata + error` 不补帧；`classifySessionMetadata` 坏 JSON 不抛、非 `session_metadata` 事件不留摘要 | 已跑 |

行为不变：不加错误码、不改协议/HTTP 形状、不重试、不计熔断。真上游的 taint 空回合样本**未复验**。

## 2026-12-17 离线复跑（Node v24.22.1，本机，不联网、不发上游请求）

| 项 | 命令 | 结果 | 档位 |
|---|---|---|---|
| 静态自检 | `node scripts/check.mjs` | 通过：**21 个源文件、7 个模型、0 个开关、3 种登录** | 已跑 |
| 全部用例 | `node --test "tests/**/*.test.mjs"` | **160 tests / 160 pass / 0 fail**（20 个用例文件） | 已跑 |
| 契约快照 | `node scripts/contract-snapshot.mjs` | 与 `tests/fixtures/contract-snapshot.json` 一致 | 已跑 |
| 变异测试 | `node scripts/mutation-check.mjs` | 4/4 变异被用例杀死 | 已跑 |
| 本轮新增覆盖 | 离线用例 | `tests/state.test.mjs`、`tests/security.test.mjs`、`tests/status.test.mjs`、`tests/empty-turn.test.mjs` 等：原子写/损坏备份、风控账本落盘与按账号隔离、CDP 回环与端点校验、日志递归脱敏、私密取样默认关闭、470 按 message 分类、400/422/429 映射、空回合补收尾 | 已跑 |

未做 / 未验证（本轮）：

| 项 | 状态 | 原因 |
|---|---|---|
| 向 Dia 上游发请求、真机 canary | **未做** | 本轮约定不发任何上游请求 |
| Windows 实际 ACL 收紧（`icacls`）与真实进程清理 | **未在真机验证** | 仅静态/离线用例覆盖 |
| Bun 运行时复跑 | **未跑** | 本轮只复跑 Node v24.22.1 |
| Node 22 下界 | **未在本机验证** | 由 CI 的 Node 22 矩阵覆盖 |
| `session_metadata` 占位 / `auto_memory:false` | **只评估，未改请求体** | 需真上游验证 |
| `Task` / `TodoWrite` 白名单 | **未加** | 同上 |
| OpenAI 兼容 | **未实现** | 范围外 |

## 历史：2026-12-09 验收记录

### 已跑过、有输出的

| 项 | 命令 | 结果 | 档位 |
|---|---|---|---|
| 全部用例（Node 24.22.1） | `node --test "tests/**/*.test.mjs"` | **125 pass / 0 fail**（2026-12-09 18:37 复跑；同期代码仍在改，数字以命令输出为准） | 已跑 |
| 全部用例（Bun 1.4.4，宿主真实运行时） | `bun test` | 105 pass / 0 fail（当时 14 个用例文件；此后新增的用例**未在 Bun 下复跑**） | 已跑（当时） |
| 静态自检 | `node scripts/check.mjs` | 通过：**16 源文件 / 7 模型 / 0 开关 / 3 登录**（2026-12-09 本轮） | 已跑 |
| 端到端（离线，假 Dia 服务端） | `node --test tests/e2e.test.mjs` | 6 pass：换密钥→验包→解密 SSE→转回 Anthropic 流；401/470 分流 | 已跑 |
| 真机通道冒烟 | `bun scripts/smoke-transport.mjs` | 普通页 200（577B）、流式 4295B 完整搬回、`ADVISORY api: blocked-by-cloudflare` | 已跑 |
| 上游可达性（curl） | 见下 | 403 Cloudflare「Attention Required」 | 已跑 |
| 额度端点（真账号） | 宿主账号卡片 | 读到 `trialLimit`，显示「试用额度 · 已用 1%」（人工读取，**未留命令输出**） | 已部署 |
| 包内脚本确实能跑 | `npm run check` / `npm run diff` / `node scripts/doctor.mjs`（不带 `--probe`） | 分别 exit 0：check 通过；diff 8 项 0 差异；doctor 全部通过（浏览器 Edge、代理 7897、网关 75 个模型、`dia` 7 个、登录态文件在） | 已跑 |
| `npm run smoke`（通道冒烟） | — | **本轮未跑**：要起真浏览器并对上游发请求，本轮约定不向上游发任何请求 | 未跑 |

### 关键验证点与做法

1. **AAD 字节布局**：用例把 `buildRequestBodyAad` / `buildResponseEventAad` 的输出逐字节
   与逆向文档拼出来的期望值比对，不是「跑通就算」。
2. **原生与纯 JS 加密一致**：同一 key/nonce/AAD 下 `aeadSeal`（OpenSSL）与纯 JS 实现产出
   逐字节相同的密文；Bun 没有 `chacha20-poly1305`（实测 `Unknown cipher`），所以纯 JS 那份
   是宿主里的真实执行路径 —— `bun test` 全绿即证明它能跑。
3. **SSE 分帧**：验证了「一帧分两次到」「坏帧消耗一个 seq 后后续仍对得上」「解不开的密文
   不会顶掉明文错误帧」三条。
4. **额度语义**：四种形状（有上限 / 只有已用 / 只有余额 / 什么都没有）各一条用例，
   并确认「只有已用」时返回的是 `error` 而不是 `used: 0`。
5. **宿主契约**：`check.mjs` 断言了 `prompts` 非空（否则 authorize 永远收到 `undefined`）、
   选项 key 合法、`placement` 只能是 `"top"`、模型模态五键必须是布尔。

## 静态核对（读过、没跑）

- 协议形状以两份**第三方**逆向结果为准：`huajiqaq/dia2api`（静态逆向 `Dia.dll`，其文档里另有
  **该项目用户提供的**真机抓包解密记录）与 `DaBinBinah/dia-bridge`（JS 实现 + 470 复现记录）。
  **我方从未做过真机抓包**；两台实现一致的部分才写进代码，再由 `scripts/diff-vendor.mjs` 机器对账。
- 宿主侧行为以 `MYCF711/magpie` 仓库的 `docs/subsystems/provider-plugins.md` 为准
  （该仓库是 magpie 主程序的 fork，含 Go 源码与文档）。

## 仍未验证（缺条件）

这张表只放**现在还没验的**。已经验过的（宿主加载、真账号登录、额度读取）在下面的分节里。

| 项 | 为什么 | 怎么才能验 |
|---|---|---|
| 真上游的流式桥接与工具桥接 | 改过流式桥接与传输并发，只在离线假服务端与用例上验过；改完没有真请求复验 | 发**一次**真对话，带一个白名单外的工具，看桥接标签能不能翻回 `tool_use` |
| body 逐字段与官方客户端一致 | 我方没有官方客户端的抓包能力（参考抓包来自第三方项目 dia2api 的用户） | 装官方 Dia 客户端抓一次 HAR，或拿到一份可公开的样例 |
| Node 22 下界 | 本机只有 Node 24.22.1 | CI 的 Node 22 那一格（`.github/workflows/ci.yml`），推上 GitHub 后才有输出 |
| 取消对话后上游是否立刻停计费 | 客户端 AbortController 只保证本机断连，上游行为看不到 | 需要能看账单的测试账号 |

## 宿主内加载验收（2026-12-09，维护者授权后执行）

| 步骤 | 命令 | 结果 |
|---|---|---|
| 改前备份 | 宿主配置备份脚本（仓库外，路径不写进仓库） | 备份了 `plugins.json` 与 `plugins/package.json`，两处 SHA-256 都记在本地；备份目录同样在仓库外 |
| 安装 | `magpie plugin add <本仓库路径>` | 退出码 0，`plugins.json` 新增一条指向该路径的 `spec` |
| 重启 | 宿主重启脚本 `-Target both`（先 `-DryRun` 看计划） | window 与 gateway 两个进程都换新、退出码 0；两个 owner 记录都写了 |
| 加载 | `magpie plugin list` | `E:\Claude\magpie-dia  on` / `dia (Dia, 7 models)  not signed in · magpie plugin login dia` |
| 网关 | `curl 127.0.0.1:3425/v1/models` / `:3426/v1/models` | 都是 200；未登录的 provider 不进模型表（croli 同样不在），登录后才会出现 |
| 真实错误路径 | 一个临时脚本（走真浏览器通道打账号域，脚本本身没进仓库） | `code=dia_blocked status=403`，message 为「被 Cloudflare 拦在门外（HTTP 403）。换出口、或让请求走真浏览器通道再试。」 |

结论：**插件在宿主里加载成功**，`magpie plugin list` 能看到 7 个模型。
（模型要不要出现在 `/v1/models` 取决于有没有登录态 —— 未登录的 provider 不进那张表，croli 同样不在。）

## 出口修好之后（2026-12-09 同日，换好出口节点后复测）

| 步骤 | 结果 |
|---|---|
| 切到 `🚀 节点选择 → 🇺🇸 美国` | 出口 `138.199.35.198`（Los Angeles, AS212238） |
| `curl -A <Chrome UA>` 打 `/signin/method` | **470 counterabuse**（不再是 403） |
| `curl -A <Chrome UA>` 打 `/key-exchange` | **401**（正常缺鉴权，Cloudflare 层已过） |
| 真浏览器通道 POST `/key-exchange` | **401**，body 为空（通道正常） |
| `beginSso("probe@example.com")` | 返回真实 SSO 地址：`https://id.atlassian.com/signup?application=dia--windowsv2…` |

两个附带修好的真 bug（都是这轮复测逼出来的）：

1. **浏览器没走代理** —— Edge 有自己的 PAC，会绕过系统代理；同一个地址 curl 通、浏览器 403。
   现在启动时显式带 `--proxy-server`（先探本机 7897 是否监听，不监听就不带）。
2. **一条 tab 只认一个 origin** —— 账号域与聊天域是两个源，跨源 fetch 直接被 CORS 挡。
   现在按 origin 各开一条 tab 复用。

⇒ 原先记的「出口被封」是**真事但可解**：403 是 IP/地区层，470 才是指纹层。
**这里只证到「账号域的 403 层过了、浏览器通道能拿到业务响应」**；聊天端点后来仍出现过 403/470，
不要把这句读成「两层都永久通了」。

## 浏览器登录的机制验收（2026-12-09，不需要账号）

```
$ bun scripts/smoke-login.mjs
PASS {"code":"FAKE-CODE-123","state":"SIMULATED","email":"real.user@example.org","beginSsoCalledWith":["real.user@example.org"],"ms":1263}
```

覆盖的是完整链路：开窗 → 官方登录页 → 读到邮箱 → `beginSso(email)` → 跳到 Dia 的 SSO →
回调在**请求发出之前**被 CDP 拦下 → 取出 code/state → 交回上层换 token。
（用例把「官方页」换成一个写着邮箱的静态页，其余流程一模一样。）

做法：开一个真窗口，让它 JS 跳转到 `https://auth.diabrowser.com/sso?code=…&state=…`，
插件用 CDP 的 `Fetch.enable`（requestStage=Request）在请求**发出之前**停住，取走 code+state，
再返回一张「登录完成」静态页。1 秒内拿到，用户全程不用复制粘贴。

⚠ 必须在 `Page.navigate` 之前装钩子，否则首次请求就漏过去 —— 这条是本地
marvis / officeace 的 `isolated-login` 记过的坑，这里照做。

## 风控与测试纪律（2026-12-09 现场教训）

连续发了几次探测请求后，上游回过一次 470。这不是加密或代码问题，是**风控**。
从那一刻起的规矩，已经写进代码：

1. **只要上游给过 HTTP 回答（403 / 470），就绝不换通道重发**。见 `index.mjs` 的 `sendWithFallback`。
2. **风控闸**（`src/brake.mjs`）：被拒之后一段时间内一个字节都不发 —— 470 静默 10 分钟，
   403 静默 3 分钟，连续被拒叠加到最多翻倍。冷却期内请求直接失败并把剩余时间说清楚。
3. **同一单绝不重发**：重试只在「根本没连上」时发生，且沿用同一个 `x-bcny-message-id` 与同一份密文。
2. `doctor.mjs --probe` 加 10 分钟冷却，冷却期直接拒绝。
3. 验收优先用离线证据（单测、录制的帧、`/v1/models`、`/v1/magpie/quotas`），
   真对话只在必须时发一次。
4. 如果需要清理测试留下的浏览器，只用 `scripts/cleanup-browsers.mjs`：它只认
   `cdp-endpoint.json` 里记的 pid，且会先核对进程名，绝不按名字扫。

## 账号状态（2026-12-09 晚，重要）

同一账号在同一天里出现了三种结果，按时间排：

| 时间 | 动作 | 结果 |
|---|---|---|
| 18:0x | `POST /subscription/v2/usage` | 200，读到 `trial-2026-07-b`、已用 1% |
| 18:1x | 同端点再读 | **470 `suspicious_activity`** |
| 18:4x | 一次带工具的聊天请求 | **401**（token 过期，不是风控） |
| 18:5x | **重新登录**（`/signin/initialAuth` 换 token） | **470 `suspicious_activity`** |

判断：聊天端点是 401（纯过期），而额度端点与登录端点都回 `suspicious_activity`。
按 dia2api 的分类这就是账号级标记；按 dia-bridge 的说法它也可能是传输层。本机 Win10 装不了
官方客户端（Dia 要求 Win11，安装包清单最低 build 22000），**在本地无法用官方端做对照**。

处置：停止一切上游请求；插件按 60 分钟静默并给出「去 Win11/Mac 用官方端验一句」的提示。

## 环境事实（供以后复核）

```
$ curl -s -o /dev/null -w "%{http_code}" https://ai-service.diabrowser.engineering/claude/messages
403            # Cloudflare "Attention Required! | Cloudflare"

$ bun scripts/smoke-transport.mjs
PASS plain-page {"status":200,"bytes":577,"ms":1114}
PASS stream     {"status":200,"bytes":4295,"ms":491}
ADVISORY api: blocked-by-cloudflare

本机浏览器：Edge（系统默认安装位置）
Node v24.22.1 / Bun 1.4.4 / 插件装在 magpie 的插件目录（默认 `~/.config/magpie/plugins`）
```

结论：**通道实现与协议实现**都已验证（通道用真机冒烟、协议用离线假服务端 + 静态核对）。
真上游的端到端对话只成功过一次、且改代码后未复验，见上面「仍未验证」那张表。
