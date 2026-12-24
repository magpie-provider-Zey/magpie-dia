# 更新记录

## 0.1.3 — 2026-12-24 模型 id 排查：haiku 推理位、报错带模型 id

- **排查结论（无 OfficeAce 式映射错误）**：7 个公开 id（`claude-opus-5-5` / `claude-opus-5` / `claude-opus-4-8` / `claude-opus-4-6` / `claude-sonnet-5-5` / `claude-sonnet-5` / `claude-haiku-5-5`）的 `api.id` 与发往上游的 `payload.model` 一一相同，没有别名映射或回退旧裸 id；没有静态「不可用/已下线」列表。
- **能力位**：`claude-haiku-5-5` 的 `reasoning` 由 `false` 改为 `true` —— 交接卡与 README 记录的 2026-12-09 真对话「haiku 真回了 thinking + 正文」，且请求体对所有模型都发 `thinking: adaptive`；写死 `false` 会让宿主隐藏推理档。
- **报错带模型 id**：`anthropicError` 接受第三个参数 `model`，JSON 顶层与 `error` 对象补 `model`；`index.mjs` 用统一 `errorResponse` 给本地拦截与上游 400/404/429 等错误响应加 `x-magpie-error-model` 头（实际发往上游的 id，未知模型 404 为请求里的 id）。鉴权 `X-Magpie-Sign-In` 与 `Retry-After` 头保持不变。
- **用例**：`tests/plugin.test.mjs` 新增目录一致性断言（api.id / payload.model 等于公开 id、7 个模型 reasoning 都 true）；`tests/errors.test.mjs` 新增错误信封带 model；`tests/e2e.test.mjs` 新增未知模型 404、空 messages 400、上游 400/404/429 带 `x-magpie-error-model` 与 `model` / `error.model`；173 → 176 用例全过。
- **未验证**：Dia 未登录且旧账号 2026-12-09 曾被 470 标记，本轮未向 Dia 上游发请求、未做 3426 实发；haiku 推理位依据 2026-12-09 真对话记录，未重新实发复验。

## 0.1.2 — 未发布（2026-12-23）

空回合三分类：把「200 只有 message_start + 私有事件」拆成 taint / metadata-plain / no-metadata 三种，只加分类与日志，**行为不变**（不加错误码、不改协议与 HTTP 形状、不重试、不计熔断）。

- **分类**：`src/client.mjs` 新增并导出 `classifySessionMetadata(json)`：坏 JSON / 非对象不抛，返回 `{ present, risk, lastProcessedIndex, backend }`。`risk` 判定：`accumulated_risk` 里有真实风险信号——`allowed_tools_state` 里任意数值 > 0 或布尔 true，或 `restriction_sources` 里有非空数组 / 非空对象 / 非空字符串 / true 值；全 0 的健康统计、只有 `last_processed_msg_index` / `url_trust_state` 等进度或空字段不算。`backend` 取 `backend_hint` 前 32 字。解密器丢 `session_metadata` 时把摘要记到 `sessionMeta`（不往 out 流里加事件，私有事件照旧丢弃）。
- **判定**：`classifyEmptyTurn(events, sessionMeta)`（`src/client.mjs`）：有 `message_start` 且没有 `content_block_start` / `content_block_delta` / `content_block_stop` / `message_delta` / `message_stop` / `error` 任一时：`meta` 有且 `risk=true` → `taint`（日志事件 `empty-turn-taint`，带 `taint:true`、`last_processed_msg_index`、`backend_hint`、`dropped`）；`meta` 无 → `no-metadata`；`meta` 有且 `risk=false` → `metadata-plain`（两者日志事件 `empty-turn`）。`decryptor.dropped>0` 且没有可用元数据时归 `no-metadata`，不标 taint。
- **路径一致**：流式非桥接（补 `message_delta(stop_reason=end_turn, output_tokens=0)` + `message_stop`）、流式桥接（`rewriter.finish()` 自己收尾，不重复补帧，但记分类日志）、非流式 / 桥接非流式（`aggregate` / `bridgedMessageFrom` 返回合法空 message，也记分类日志）三条路径都走同一分类。有 `content_block_start` 但没 `message_stop` 的截断流、`session_metadata + error`、零帧（没有 `message_start`）都不补帧，行为不变。保留 `sse-dropped` / `forgetKey`。
- **日志脱敏**：空回合日志只记 `kind`、`taint`、`lastProcessedIndex` / `last_processed_msg_index`、`backend_hint`、`dropped`、事件名列表；`accumulated_risk` 原文、工具名、策略名不进日志。
- **用例**：`tests/empty-turn.test.mjs` 扩到 11 条（三类空回合、桥接流、非流式、零帧/全丢帧、截断流、`session_metadata + error`、不重试不计熔断）；`tests/chaos.test.mjs` 新增 4 条 `classifySessionMetadata` 单测（带/不带 `accumulated_risk`、坏 JSON 不抛、非 `session_metadata` 事件）。`scripts/mutation-check.mjs` 加 2 个锚点（禁用空回合补帧；补帧分支加 `tripChatBrake`），6/6 被杀死。
- **未验证**：未向 Dia 上游发任何请求；真上游 taint 空回合样本未复验。
- **仓库**：迁入组织 `magpie-provider-Zey/magpie-dia`（原 `Zey0829/magpie-dia`）；`package.json` 的 repository/homepage/bugs、README 安装命令与 issue 模板链接改指新地址，版本升到 0.1.2。

## 0.1.1 — 2026-12-17（离线加固）

本轮只做离线改动与离线验证；**未向 Dia 上游发任何请求**，未做真机 canary。

- **新增模块**：`src/state-file.mjs`（原子写、Windows ACL 收紧、容错读）、`src/brake-store.mjs`（按账号落盘账本）、`src/status.mjs`（400/422/429 语义映射）、`src/usage-cache.mjs`（成功 60s / 失败 5s / 并发合并）。
- **风控**：聊天、登录共用 `chat-brake.json`（按账号/邮箱分开落盘）；额度在同一文件里用独立 `usage:` 键冷却，不把辅助端点的 403/470 用来停聊天/登录；续期仍用 `refresh-brake.json`；`doctor --probe` 与 `smoke-transport` 共用 `probe-brake.json`（先占位再发请求，10 分钟冷却）。冷却期映射回原 kind/code/status：`counterabuse` → `dia_counterabuse` 470，`banned` → `dia_banned` 470，`blocked` → `dia_blocked` 403。401/403/470 不跨 hop 重试；已发出（dispatched）后的超时/CDP 中断不重发；请求对象每请求只生成一次。
- **470 分类**：先看 message；含 `counterabuse` 归传输层；含 `account_mining` / `ai_farming` / `brute_forcing` / `bot_identity` 或只有 `suspicious_activity` 归账号级 `banned`。
- **额度**：默认只打一次 `POST /subscription/v2/usage`，404/5xx 直接按 `dia_quota` 返回；旧 9 条 GET 候选仅在 `DIA_USAGE_LEGACY_FALLBACK=1` 时启用；额度走风控账本与缓存。
- **浏览器**：CDP 只连回环（`127.0.0.1` / `localhost` / `::1`）；端点记录必须带 `pid` + `profileDir` + `proxy`，复用前核对 `/json/version` 的 `wsUrl` 一致、pid 存活、proxy 未变；不再回退用户默认 profile（第二个 profile 在系统临时目录 `dia-chromium-*`）；关闭前核对进程命令行包含 `profileDir` 才杀进程树；登录窗口同样校验回环 ws、目录有界重试清理。代理支持 `http` / `https` / `socks5`（`socks5h` 归一为 `socks5`），`DIA_NO_BROWSER_PROXY` 优先，不支持的协议明确报错；浏览器发现增加 Windows 注册表 App Paths 与 `LOCALAPPDATA` 等候选。
- **设备身份**：原子写，默认目录 ACL 收紧（`icacls` 当前用户 + SYSTEM）；`device.json` 损坏/不可读先备份 `.corrupt-<ts>` 再报错，不静默换身份；状态目录写失败会在 stderr 警告。
- **隐私**：`private-capture` 默认关闭（`DIA_CAPTURE_PRIVATE=1` 才写），只记数值/布尔与字段名，不记字符串值；日志递归脱敏嵌套对象/数组与值模式（Bearer/JWT/邮箱/回调 code/state/签名等）；`index.mjs` 改用 `log.info`，不再裸 `console.warn`。
- **空回合**：200 只有 `message_start` + 私有事件时，流式补 `message_delta(stop_reason=end_turn)` + `message_stop` 并记 `log.warn empty-turn`；非流式返回空 `content` 的 message；不重试。响应 `x-bcny-encryption-context` 存在但解析失败报 `dia_watchtower`；缺失时仍沿用旧回退行为。
- **契约**：`auth.keepAlive=false`；`package.json` 的 `magpie.providers.dia.risk` 声明封号风险（≤300 字符单行）；`files` 加 `assets/icon.svg`；新增 env `DIA_HISTORY_TOKENS`、`DIA_DEBUG`、`DIA_USAGE_LEGACY_FALLBACK`、`DIA_SKIP_ACL`；`count_tokens` 本地估算 `ceil(len/3.6)` 并标 `x-magpie-estimated:1`。
- **doctor**：默认网关改为 3426 shim（项目规则禁直连 3425），显示聊天冷却/续期冷却/系统时钟粗检，probe 用落盘闸，代理只显示脱敏 host，支持大小写代理 env。
- **离线自检**：新增 `scripts/contract-snapshot.mjs` + `tests/fixtures/contract-snapshot.json`、`scripts/mutation-check.mjs`（4 变异全部被杀死）；测试 20 个文件、160 用例全过（2026-12-17 本机 Node v24.22.1 离线复跑）；`check.mjs` 输出「21 个源文件、7 个模型、0 个开关、3 种登录」。CI 在 check 后加契约快照与变异测试两步（Node 22/24 都跑）。
- **文档**：LICENSE 版权改为 `Copyright (c) 2026 Zey0829 and contributors`（保留 MIT）；NOTICE 中 scaffold 版权行标为来源声明/未独立核实。
- **审查修正**：取消流的 abort 表达式恢复 `JSON.stringify(requestId)`；探测锁记录 pid 并按过期/死进程回收，写入失败返回明确原因；风控账本每次从盘同步并加短写锁；`device.json` 合法 JSON 但形状不对也先备份再报错；额度冷却改独立 `usage:` 键；`dispatched` 在 CDP evaluate 前标记；进程树杀改为等待 taskkill 退出码并重试清理临时 profile。
- **未做/未验证**：未向 Dia 上游发任何请求，未做真机 canary；`session_metadata` 占位与 `auto_memory:false` 只评估未改请求体；`Task`/`TodoWrite` 未加白名单；`CLIENT_VERSION` 仍是 `1.9.0 (292)` / Chrome 158；未实现 OpenAI 兼容；Windows 实际 ACL 与真实进程清理未在真机验证。

## 未发布 — 2026-12-09（续期冷却落盘，按账号分开）

观察真机日志发现的：续期每 **80 秒**重来一次，每次重来都顺手拉起一台 520MB 的浏览器。
闸门加在内存里是错的层级 —— magpie 的插件宿主很短命，每次调用常常是一个新进程，
进程内的冷却跨不过去。

- `refresh-brake.json`：冷却状态写进状态目录（`0600`），新宿主起来第一件事就是读它。
- **按账号分开记**，键是 refreshToken 的指纹（不存 token 本身）。合成一份的话，
  换一个新号进来会被旧号的冷却挡一小时 —— 最难查的那类问题。
- 过期的记录不生效，顺手清掉；文件坏了、只读盘都退化成进程内冷却，不挡续期。
- `scripts/doctor.mjs` 多一行「续期冷却」：冷却中直接说出来还要等多久、该删哪个文件。
- `scripts/cleanup-browsers.mjs --clear-brake`：换节点、换账号、或确认上游不拦了之后，
  手动把冷却清掉。只删这一个缓存文件，不动设备身份与登录态。
- 用例补到 **139** 个（Node 与 Bun 都过），其中一条专门盯「新号不被旧号的冷却连坐」。

## 2026-12-09 — 撞上 403/470 就不再往兜底路径上撞（已推送 `576c842` / `5909c84`）

真机观察出来的：出口 IP 被 Cloudflare 挡住的那段时间，日志里每次额度轮询都打 **6 个**请求
（`/subscription/v2/usage` + 5 个兜底猜测路径），续期也在被反复重试，每重试一次就重新拉起一台浏览器。

- `fetchUsage`：403 / 470 之后**立即收手**。上游已经回答过，换路径重发只是再撞一次 ——
  和聊天路径上「被拦一次就不再试」是同一条纪律。实测每次轮询从 6 个请求降到 1 个。
- `auth.refresh`：单独一道闸（`runtime.refreshBrake`）。续期排在真浏览器通道上，
  被拒之后还继续重试等于每几秒拉起一台 520MB 的浏览器去撞同一堵墙。
  冷却期内直接失败返回，不发请求也不拉浏览器；真成功一次就清零。
- 新增 2 个用例（共 **135** 个，Node 与 Bun 都过）：403 时只打一次、续期冷却期内零请求。

## 2026-12-09 — 浏览器不再白占内存（已推送 `c2091ec`）

起因：本机实测发现 magpie 每次重启后都会多出一台 headless Edge —— 11 个进程、约 520MB，
而且聊完也不关，一直挂到下次重启。查下来是两条路各自踩了一脚。

- **额度只搭车，不开车**：`usage()` 原来走 `fallbackTransport()`，而它排第一的通道是 Chromium，
  于是「读一个百分比」就起一整台浏览器。现在额度只复用已经开着的浏览器
  （`{ launch: false }`），没有就明说读不到，既不开浏览器，也不退回裸 Node ——
  这个辅助端点用 Node 撞上去吃过 470，不值得为一行数字冒险。
- **聊完自己收工**：新增 `src/idle.mjs`（`createIdleCloser`），按「请求在飞」计数，
  归零后等 `DIA_BROWSER_IDLE_MS`（默认 10 分钟）再关；期间来新请求就作废。
  计时器 `unref`，不拖住宿主退出。
- **收工要连子进程一起收**：Windows 上 `TerminateProcess` 不带走子进程，
  渲染进程会变孤儿继续占内存 —— `close()` 改成 `taskkill /T /F`，并且只删自己写的那条
  `cdp-endpoint.json`（复用来的浏览器不杀、记录不删）。
- **顺手修掉一个静默 bug**：`ReadableStream` 的 `start/cancel` 里 `this` 是底层源对象而不是 transport，
  原来写的 `this.timeoutMs` 取到 `undefined`，超时判断等于永远不触发。改用捕获的 `transport`。
- 新增 `tests/idle-and-reuse.test.mjs`（7 个用例）：计时器行为、无端点时拒绝启动、
  有端点时只复用不新起、`close` 不删别人的记录。全套 **133 个用例**在 Node 与 Bun 下都过。
- 顺手堵一个测试污染：`client.test.mjs` / `e2e.test.mjs` 会构造私密事件，原来把取样写进
  用户真实的 `~/.config/magpie/dia/private-events.jsonl`；现在两个文件都把 `DIA_STATE_DIR`
  指到临时目录。
- **注意**：`refresh`（登录续期）仍走真浏览器 —— 裸 Node 在那个端点上会吃 470。
  所以重启 magpie 后仍可能看到浏览器出现一次，但空闲 10 分钟会自己关。这是有意的取舍。

## 未发布 — 2026-12-09（开源协作文件 + 全仓脱敏）

把仓库整理成「可以公开、别人能提 issue」的形态。没有推 GitHub，只做本地准备。

- **issue 表单**（`.github/ISSUE_TEMPLATE/`）：
  - `bug_report.yml` 收：magpie 宿主版本、插件版本、客户端、操作系统、**错误码（`dia_*`）**、
    复现步骤、`doctor` 输出（已脱敏）、日志（已脱敏），外加三条必勾确认。
    顶部醒目写 **不要贴 token、cookie、邮箱、完整回调地址**，并列了具体要删的字段。
  - `feature_request.yml` 先说场景再要方案，并明说「不加开关」的立场。
  - `config.yml` 放两条入口：先读 `ERROR-CODES.md`、先跑 `node scripts/doctor.mjs`。
- **`PULL_REQUEST_TEMPLATE.md`**：要求贴真实命令输出、改行为必须带用例、确认没提交凭据与本机路径。
- **`CONTRIBUTING.md`**：本地三条命令（`check.mjs` / `node --test` / `doctor.mjs`）、提交前全绿、
  改行为带用例、不许做的事（加重试、编额度、把固定行为做成开关、测试打真上游、提交账号信息）、
  代码风格（ESM、零运行时依赖、Bun 与 Node 双跑）。
- **`SECURITY.md`**：非官方 + 私有协议 + 上游随时改版或风控；账号可能被限流/封号；
  漏洞走 **GitHub Security Advisories** 私报，不开公开 issue 贴凭据；列出「算 / 不算」安全问题的分界。
- **`NOTICE.md`**：两份第三方来源 `DaBinBinah/dia-bridge`（MIT, binbin ye）与
  `huajiqaq/dia2api`（MIT, Dia2API contributors），加 `MYCF711/magpie-plugin-scaffold`（MIT，
  `src/quota.mjs` 原样复用）；写清各自被复用了什么（协议常量、AAD 结构、额度端点线索、额度窗口守卫）；
  以及**与 Dia / Atlassian / The Browser Company / Anthropic 无任何关联**。
- **全仓脱敏**（逐处）：
  - `docs/PROTOCOL.md`：两处本机参考副本绝对路径 → 「参考副本不在本仓库内，位置由 `DIA_REF_DIR`
    指定（默认 `./.ref`）」，并说明这两份第三方项目本身公开、可自行 clone。
  - `README.md`：`diff-vendor.mjs` 的默认路径改成 `./.ref`；安装命令里的本机绝对路径换成
    `<本仓库路径>` 与 `github:Zey0829/magpie-dia`。
  - `docs/VERIFICATION.md`：去掉宿主备份脚本路径与配置 SHA-256、进程 pid、临时脚本路径、
    浏览器安装绝对路径、插件目录里的用户目录名；带姓名的授权记录改成「维护者授权」。
  - `docs/ECOSYSTEM.md`：本机插件目录与解压副本目录改成通用说法。
  - `docs/GAPS-AND-METHODS.md`：去掉子代理报告的本地 jsonl 路径（含内部会话编号）。
  - `docs/UI-GAPS.md`：去掉宿主重启脚本的绝对路径、账号来源描述（QQ/Gmail）。
  - 复查：参考截图逐张看过，账号名都已打码，没有邮箱或本机路径；**截图不进仓库，本地已删除**（`.gitignore` 仍挡着这个目录，防止误加）。
    `smoke-report.json` 里仍有本机临时目录，但它被 `.gitignore` 排除，不会进仓库。
    代码侧（`scripts/`）的参考副本路径也已改为 `DIA_REF_DIR` / `./.ref`。
- **`README.md`**：新增「参与」一节，指向 `ERROR-CODES.md` / `CONTRIBUTING.md` / `SECURITY.md` / `NOTICE.md`。

## 未发布 — 2026-12-09（文档与仓库收口）

只动文档与包元数据：`index.mjs`、`src/`、`tests/`、`scripts/` 一行没改。
（本轮期间会话里的其他人还在改代码，用例数从 112 涨到 125；下面所有数字按当时的真实输出写。）

- **CI**：新增 `.github/workflows/ci.yml` —— push 与 PR 时在 Node 22、24 上跑
  `node scripts/check.mjs` 与 `node --test "tests/**/*.test.mjs"`。不引用任何密钥，没有发布步骤。
  仓库还没推 GitHub，所以它**还没真跑过**。
- **`package.json`**：`files` 补上 `scripts`（README 让人跑的 `doctor` / `smoke-*` / `cleanup-browsers`
  得跟着包一起走），`index.mjs`、`src`、`docs`、`README.md`、`ERROR-CODES.md`、`LICENSE`、
  `registry-entry.json` 原本就在。`engines` 保持 `^22.19.0 || >=24.0.0`；本机只有 Node 24.22.1，
  **Node 22 下界未在本机复验**，由 CI 的 22 那一格覆盖。依赖没动。
- **`registry-entry.json`**：summary 中英两版都写清真实能力 —— 7 个 Claude 模型、浏览器登录官方
  Atlassian 页、额度走 `subscription/v2/usage`（试用期是百分比）、非官方。
- **额度写回事实**：全文把「读不到额度 / Dia 不下发 Tasks」改成 —— 额度走
  `POST https://account.diabrowser.engineering/subscription/v2/usage`，回 `trialLimit`，
  试用期给的是百分比（真账号读到「试用额度 · 已用 1%」）。早期那 9 条 GET 路径 404 是方法猜错，
  已逐处标注。涉及 `README.md`、`docs/UI-GAPS.md`、`docs/GAPS-AND-METHODS.md`、
  `docs/FAILURE-MODES.md`、`ERROR-CODES.md`。
- **出处改准**：`docs/PROTOCOL.md` 开头加了来源表 —— 协议结论来自第三方 `huajiqaq/dia2api`
  （静态逆向，其文档里的真机抓包**由该项目用户提供**）与 `DaBinBinah/dia-bridge`；
  **本项目从未做过真机抓包，也没装官方客户端**。凡写「真机」的段落都标明出处，
  标「本机实测」的才是我们自己发请求得到的（例如 `/signin/method` 返回的 SSO 地址）。
  `docs/VERIFICATION.md` 的静态核对栏同步改口。
- **数字对齐真实输出**：`node scripts/check.mjs` → `16 个源文件、7 个模型、0 个开关、3 种登录`；
  `node --test "tests/**/*.test.mjs"` → `125 pass / 0 fail`（2026-12-09 18:37）。文档里
  105 / 112 / 14 源文件 / 100 条用例这类旧数字全部改对，并注明「以命令输出为准」；
  README 的文件清单补上漏掉的 `src/log.mjs`、`src/private-capture.mjs`。
- **错误码补全两条 470**：`dia_banned`（470 `suspicious_activity`＝账号封禁，静默 24 小时）与
  `dia_counterabuse`（传输层，静默 10 分钟）在 `ERROR-CODES.md` 里各自成行，另加一张表把两者
  的判定层、能否靠换通道解决、该怎么办分开写；静默期表里的翻倍规则跟 `src/brake.mjs` 对齐
  （封禁连拒翻倍到 48 小时）。
- **README 补「验证到哪一步」**：一张证据索引表，每条指向测试、宿主数据或明确的「未验证」，
  外部工程师不用猜哪句是吹的。另外修掉两处自相矛盾：故障表让人「打开开关」（本插件 0 个开关），
  以及「工具桥接关着」的说法。
- **README 自检段**：注明 `tests/` 不进 npm 包、`scripts/diff-vendor.mjs` 需要 `DIA_REF_DIR`
  指向参考副本，否则每项都是「找不到」并 exit 2。`package.json` 的五条脚本逐条实跑过
  （`check` / `diff` / `doctor` 都有输出；`test` 同上；`smoke` 会向上游发请求，本轮按约定没跑）。

## 未发布 — 2026-12-09（卡片 UI 对齐 ShadowBot）

照 `docs/UI-GAPS.md` 第三节做，只动呈现，不动协议与计费语义。

- **官网链接**：`config` 钩子给 `cfg.provider.dia.website`，值取自 `package.json` 的
  `magpie.providers.dia.website`（`https://www.diabrowser.com/forwork`），宿主已有的值不覆盖。
  读不到就当没有，不让一个链接拖垮插件。参照 `magpie-shadowbot/index.mjs:368`。
- **模型芯片的上下文标记**：宿主自己的上下文徽章只画 ≥1M 的模型
  （`internal/gui/assets/app.js` 的 `contextTag`：`if (!(n >= 1e6)) return null`，
  注释原话「128K–400K 一律不标，几乎每个模型都有」），所以 200K 得靠插件自己的灰标签：
  `src/models.mjs` 的 `configModels()` 与 `defaultEntry()` 都加 `tag: "200K"`
  （宿主规矩在 `host.js` 的 `tagOf`：一行纯文本、最多 16 字、超了静默截断）。
  `limit.context / limit.output` 本来就有，这次补的是用例与发布检查，以后删了会先红。
  UI-GAPS 第二节那句「现在只有 provider.models 那边有」是过期结论。
- **额度区从两行红字收成一行**：上游 9 个候选路径全 404 时，报错文案由
  「Dia 不下发 Tasks 用量，只能在 Dia 自己的 Settings → Usage 里看。」缩到
  「在 Dia 设置 → Usage 里看」。宿主会在前面加「暂时无法获取额度：」，短句才不会被折成两行。
  仍然**不给任何数字**、不写 `used`、不编 `limit` —— `used` 是路由排序输入，编了等于谎报。
  新增离线用例走真实兜底分支（假 transport 全 404），断言 code、长度与「不含数字」。
- 不做：倍率 `1x`（Dia 按 Tasks 计费，编就是谎报）；签到（Dia 没有签到机制）。

## 0.1.0 — 2026-12-09

首个版本。

- Dia 私有协议直连：`/key-exchange` 换会话密钥（P-256 ECDH → SHA256），
  请求体 `nonce‖ChaCha20-Poly1305`，响应逐事件解密。
- 登录三种：**浏览器登录**（点一下直接弹 Atlassian 官方注册/登录页，注册登录都在官方页；
  插件从登录请求里读邮箱、再走 Dia 的 SSO，回调在发出前被 CDP 拦下，登完自动继续）、
  手动粘回调地址（备用）、直接粘 refreshToken。
- 设备身份：Ed25519 签名的 `X-Dia-Device-Id`，种子落盘复用。
- 真浏览器通道：CDP 驱动 headless Edge/Chrome 发出最后一跳，过 Cloudflare 与 470。
- 工具：按上游白名单过滤，名单外的走系统提示桥接再翻回 tool_use。
- 额度：读得到就报占比 / 余额，读不到就说读不到，不编 0%。（0.1.0 时只试过 9 条 GET 猜测路径，
  真实端点是 `POST /subscription/v2/usage`，见上面一节）
- 去掉全部插件开关：真浏览器通道 / 工具过滤 / 工具桥接改为固定行为（开了才正常的事不该给人关）。
- 边界：模型白名单（不认识回 404）、空 messages 回 400、max_tokens 夹到模型上限；
  风控闸；流式桥接；传输层并发（不再全局串行）与页面槽位回收。
- 审计修复（三份子代理报告逐条落地）：SSE 分帧改 CRLF 安全；登录的邮箱过滤 TDZ bug；
  429 映射到 `dia_rate_limited`；错误文案不再提已删的开关；`DIA_BROWSER_TIMEOUT_MS`；
  `magpie.providers`；文档三处越档改写。
- 宿主内加载验收通过：`magpie plugin add` → 重启 → `dia (Dia, 7 models)`。
- 用例：0.1.0 时 105 条（当前 125 条）：AAD 字节布局、原生与纯 JS 加密一致、SSE 分帧与 seq（含 CRLF）、故障注入（断流/丢帧/乱序/1MB/标签截断）、流式桥接改写的「任意切点结果不变」、整条链路（假 Dia 服务端验包+回密文）、额度语义、设备身份、错误分类、风控闸、日志脱敏、宿主契约。
