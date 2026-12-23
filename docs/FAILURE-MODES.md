# 失效模式表（FMEA）

做法借自可靠性工程：不问「能不能跑通」，问「**它会怎么坏、坏了能不能被发现**」。
严重度 S：1 = 用户看不见的小问题，5 = 号被封或数据错乱。
可检测性 D：1 = 插件自己会说清楚，5 = 静默坏、只能靠人肉发现。

| # | 失效模式 | 触发条件 | 现在的行为 | 检测 | S | D | 缺口 |
|---|---|---|---|---|---|---|---|
| 1 | 出口被 Cloudflare 拦 | 节点/地区被 Dia 拒 | 403 → `dia_blocked`，**不重试**，风控闸静默 3 分钟 | 错误码 + `doctor` 探针 | 4 | 1 | 无法自动换节点（需要用户/Clash） |
| 2 | 判定非官方客户端 | 传输指纹不对（如纯 Node 直连） | 470 → `dia_counterabuse`，**不重试**，静默 10 分钟 | 同上 | 5 | 1 | 无（重试反而更危险） |
| 3 | SSE 丢了中间一帧 | 上游丢包/代理截断 | 该帧解不开 → `dropped+1`，后续 seq 继续错位 → 后续全丢；记 `log.warn("sse-dropped", {dropped, frames})` | 日志有 `sse-dropped`；**界面上仍表现为回答变短** | 2 | 3 | 还没有把 dropped 暴露给宿主界面（见待办 1） |
| 4 | 流在帧中间断掉 | 网络中断、上游崩 | 半帧留在缓冲，不吐垃圾；`finish()` 补合法收尾 | 收尾帧一定存在（有测试） | 2 | 2 | 无 |
| 5 | 会话密钥对不上 | 密钥过期、context 错 | 全帧解不开 → 记 `sse-dropped` 并丢掉缓存密钥，下次重新协商 | 日志 + 无事件 | 3 | 3 | 当前这一次仍会静默返回空回答（见待办 1） |
| 6 | 浏览器起不来 | 没装 Edge/Chrome、被安全软件拦 | `dia_chromium`，并退回纯 Node（多半 470） | 错误码 | 4 | 1 | 无 |
| 7 | 浏览器 profile 被占 | 上一轮进程没退干净 | 复用前校验 CDP 端点（回环、`/json/version` wsUrl、pid 存活、proxy 未变）；一次性 profile 在系统临时目录 `dia-chromium-*`；关闭前核对命令行含 `profileDir` 才杀进程树 | 启动失败会报；日志有记录 | 3 | 2 | 老实例清理仍需 `cleanup-browsers.mjs` 或空闲收工 |
| 8 | CDP 中途断 | 浏览器被杀 | 流报 `dia_chromium` 中断 | 错误码 | 3 | 1 | 不自动重开 |
| 9 | 换密钥 401 | 登录态过期 | `dia_unauthorized`，宿主会走续期 | 错误码 | 3 | 1 | 无 |
| 10 | 登录窗口被关 | 用户中途关窗 | `dia_timeout`，文案说明可以重来 | 错误码 | 2 | 1 | 无 |
| 11 | Atlassian 改版、读不到邮箱 | 页面结构变 | 5 分钟后 `dia_timeout`（文案是「没读到邮箱」） | 错误码 | 3 | 2 | 没有兜底入口（见待办 2） |
| 12 | 回调地址变了 | Dia 改 `redirect_uri` | 拦不到 → 超时 | 错误码 | 4 | 3 | 正则写死在 `src/browser-login.mjs` |
| 13 | 工具名不在白名单 | 客户端自带新工具 | 过滤掉 → 走桥接文本 | 有单测 | 2 | 3 | 桥接依赖模型配合，不能保证一定调用 |
| 14 | 桥接标签写坏 JSON | 模型手滑 | 当普通文本发出，不编调用 | 有单测 | 1 | 2 | 无 |
| 15 | 客户端取消 | 用户点停止 | 页面里的 AbortController 真断连 | 无（止于上游额度） | 2 | 4 | 无法确认上游是否立刻停计费（未验证） |
| 16 | 额度读不到（响应里没有 `trialLimit`） | 账号形态不同、端点改版或回错 | 卡片一行提示（`dia_quota`），**不编数字**；正常路径是 `POST /subscription/v2/usage`，且**只搭已开着的浏览器**，没有就直说读不到 | `doctor` / 卡片 | 1 | 1 | 见待办 3 |
| 17 | 超大响应（>1MB） | 长回答 | 已验证可解，不分片丢 | 有测试 | 2 | 1 | 无 |
| 18 | 并发两个对话 | 多客户端同时用 | 每请求独立 id，并发跑；浏览器只起一次 | 无 | 3 | 4 | 未在真机压过 |
| 19 | 状态目录只读 | 磁盘权限 | 原子写；Windows 目录 ACL 收紧（当前用户 + SYSTEM）；`device.json` 写失败在 stderr 警告，损坏/不可读先备份 `.corrupt-<ts>` 再报错，不静默换身份 | stderr 警告 / 报错 | 4 | 2 | Windows 实际 ACL 与真实进程清理未在真机验证 |
| 20 | 系统时钟偏移大 | 本机时间错 | 设备签名时间戳旧 → 上游可能拒；`doctor` 用 `device.json` mtime 做系统时钟粗检 | `doctor` 一行提示 | 4 | 3 | 只做了粗略检查（未验证真机回拨场景） |
| 21 | 后台浏览器聊完不走 | 只要聊过一次，那台 headless 浏览器就一直挂着 | 空闲 `DIA_BROWSER_IDLE_MS`（默认 10 分钟）后连子进程一起关；额度路径只复用不新起 | 任务管理器里看得到进程消失 | 2 | 1 | 无（`DIA_BROWSER_IDLE_MS=0` 可恢复旧行为） |
| 22 | 上游 200 空回合 | 只有 `message_start` + 私有事件 | 流式补 `message_delta(stop_reason=end_turn)` + `message_stop`（桥接流由改写器自己收尾，不重复补帧）；非流式返回空 content；按 `session_metadata` 摘要分 `taint`（记 `empty-turn-taint`，`taint:true`）/ `metadata-plain` / `no-metadata`（记 `empty-turn`），日志只记摘要不记 `accumulated_risk` 原文；不重试、不计熔断 | 日志 `empty-turn-taint` / `empty-turn`（带 `kind`、`taint`、`dropped`） | 2 | 1 | 真上游是否仍会空回合未验证 |
| 23 | 短命宿主丢失冷却 | 每次调用常是新进程 | 聊天/登录账本 `chat-brake.json`（额度独立 `usage:` 键）、续期 `refresh-brake.json`、探测 `probe-brake.json` 落盘，按账号分开 | `doctor` 冷却行 | 5 | 1 | 无 |
| 24 | 470 两类混淆 | body 同时带 `suspicious_activity` 与 `counterabuse` message | 先看 message：含 `counterabuse` 归传输层；账号关键词或只有 `suspicious_activity` 归账号级 | 分类用例 + 变异测试 | 4 | 1 | 真上游分类样本未复验 |
| 25 | 响应 `x-bcny-encryption-context` 解析失败 | 上游上下文头异常 | 记 `response-context-invalid` 并返回 `dia_watchtower`；头缺失沿用旧回退 | 错误码 + 日志 | 3 | 1 | 上游头缺失路径未硬报错（有意保留） |
| 26 | 额度旧 GET 路径重新扇出 | 改错默认值 | 默认只打一次 POST，404/5xx 直接 `dia_quota`；旧 GET 仅 `DIA_USAGE_LEGACY_FALLBACK=1`；变异测试守着 | 错误码 + 变异测试 | 4 | 1 | 无 |

## 从这张表得出的三件事

1. **最危险的不是报错，是静默**：3/5 的可检测性靠 `sse-dropped` 日志改善了一档，但还没暴露到宿主界面；19/20 在 0.1.1 加了 stderr 警告与 `doctor` 时钟粗检，仍待真机验证。接口已经加了 `dropped` 计数，下一步该把它暴露出去。
2. **风控类失败（1/2/23/24）已经处理到位**：不重试 + 落盘按账号冷却，这是唯一不会把号弄没的做法。
3. **所有「未验证」集中在真机**：15/18 以及 Windows ACL / 真实进程清理只能靠真机验，而真请求有封号风险 —— 所以它们的优先级低于静默失败。
