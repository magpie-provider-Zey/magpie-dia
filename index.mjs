/**
 * Dia（diabrowser.com/forwork）→ magpie 供应商插件。
 *
 * 一句话：把 Dia 浏览器自己的私有协议当成一个 Anthropic 兼容上游，
 * Claude Code / Cherry Studio / Codex 里就能像普通模型一样用它。
 *
 * 三道关，缺一不可：
 *   1. 加密   请求体 nonce‖ChaCha20-Poly1305；响应每个 SSE 事件单独加密
 *   2. 身份   Atlassian 邮箱 SSO + Ed25519 设备身份
 *   3. 传输   最后一跳由真 Chromium 发出：裸 HTTP 客户端会被 Cloudflare 403 / 上游 470 counterabuse
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  API_ORIGIN,
  MODELS,
  CHAT_PATH,
  CLIENT_VERSION,
  COUNTERABUSE_STATUS,
  KEY_PATH,
  PROVIDER,
} from "./src/constants.mjs"
import { DiaError, CODES, anthropicError, classify470, isCloudflareBlock, isCounterAbuse } from "./src/errors.mjs"
import { createDeviceIdentity } from "./src/device.mjs"
import { chromeUserAgent, createAccountClient, parseCallbackInput } from "./src/auth.mjs"
import {
  bridgeSection,
  buildPayload,
  chatHeaders,
  classifyEmptyTurn,
  createSseDecryptor,
  estimateTokens,
  extractToolCalls,
  filterTools,
  repairToolPairs,
  systemWithBridge,
  trimHistory,
} from "./src/client.mjs"
import { newContext, openErrorBody, parseContextHeader, sealBody, generateClientKeyPair } from "./src/watchtower.mjs"
import { ChromiumTransport } from "./src/chromium.mjs"
import { browserLogin } from "./src/browser-login.mjs"
import { createBridgeRewriter } from "./src/bridge-stream.mjs"
import { createRejectionBrake } from "./src/brake.mjs"
import { createBrakeLedger } from "./src/brake-store.mjs"
import { createUsageCache } from "./src/usage-cache.mjs"
import { classifyUpstreamError } from "./src/status.mjs"
import { log } from "./src/log.mjs"
import { configModels, staticCatalog } from "./src/models.mjs"
import { fetchUsage } from "./src/usage.mjs"

const STATE_DIR = process.env.DIA_STATE_DIR || path.join(os.homedir(), ".config", "magpie", "dia")
const KEY_TTL_MS = 20 * 60 * 1000

/**
 * 续期冷却要落盘，而且要**按账号分开记**。
 * magpie 的插件宿主很短命 —— 每次调用常常是新进程，进程内的闸门跨不过去，
 * 于是同一个号每八十秒被重试一次，每次还顺手拉起一台 520MB 的浏览器（2026-12-09 实测）。
 *
 * 按账号分开的原因：冷却记的是「这个 refreshToken 刚被拒过」。合成一份的话，
 * 换一个新号进来会直接被旧号的冷却挡住一小时 —— 那是最难查的一类问题。
 * 键用 refreshToken 的指纹，不存 token 本身（这个文件在磁盘上）。
 */
const stateDirNow = () => process.env.DIA_STATE_DIR || STATE_DIR
const REFRESH_BRAKE_FILE = () => path.join(stateDirNow(), "refresh-brake.json")

function readBrakeLedger() {
  try {
    const raw = JSON.parse(readFileSync(REFRESH_BRAKE_FILE(), "utf8"))
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  } catch {
    return {} // 没有、坏了、只读盘 —— 都当成「还没被拒过」
  }
}

function writeBrakeLedger(ledger) {
  try {
    mkdirSync(stateDirNow(), { recursive: true })
    writeFileSync(REFRESH_BRAKE_FILE(), JSON.stringify(ledger), { mode: 0o600 })
  } catch {
    // 只读盘也能跑：那就退化成进程内冷却
  }
}

/** 取这个账号的闸门：先看内存，再看盘，都没有就新建。 */
function refreshBrakeFor(refreshToken) {
  const key = fingerprint(String(refreshToken || ""))
  let brake = runtime.refreshBrakes.get(key)
  if (brake) return { key, brake }
  brake = createRejectionBrake({ now: () => Date.now() })
  brake.restore(readBrakeLedger()[key])
  runtime.refreshBrakes.set(key, brake)
  return { key, brake }
}

function persistBrake(key, brake) {
  const ledger = readBrakeLedger()
  const state = brake.state
  if (state.until > Date.now()) ledger[key] = state
  else delete ledger[key]
  // 顺手清掉早就过期的记录，别让这个文件越长越大
  for (const [k, v] of Object.entries(ledger)) {
    if (!(Number(v?.until) > Date.now())) delete ledger[k]
  }
  writeBrakeLedger(ledger)
}

/** 卡片右上角官网链接的唯一来源：package.json 的 magpie.providers.dia.website。
 *  读不到就当没有 —— 一个链接不该把整个插件拖垮。 */
const PROVIDER_WEBSITE = (() => {
  try {
    const manifest = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
    const site = manifest?.magpie?.providers?.[PROVIDER]?.website
    return typeof site === "string" && site.trim() ? site.trim() : undefined
  } catch {
    return undefined
  }
})()
const ICON =
  "data:image/svg+xml;base64," +
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#111"/><circle cx="32" cy="32" r="17" fill="none" stroke="#fff" stroke-width="4"/><circle cx="32" cy="32" r="6" fill="#fff"/></svg>',
  ).toString("base64")

/** 模块级单例：一次会话里只起一个浏览器、只读一次设备身份。 */
const runtime = {
  device: null,
  chromium: null,
  keys: new Map(), // token 指纹 → { sessionKey, kms, at }
  // 风控账本：按账号分开、落盘，跨短命宿主进程生效（冷却期内一个字节都不发）
  chatBrakes: createBrakeLedger({ file: () => path.join(stateDirNow(), "chat-brake.json") }),
  // 续期单独一道闸（按账号一份）：续期走真浏览器通道，被拒一次就会连带拉起一台 520MB 的浏览器。
  // 冷却期内直接失败返回，既不发请求，也不去拉浏览器。状态落盘，跨宿主生效。
  refreshBrakes: new Map(),
  // 额度读取缓存：成功 60 秒、失败 5 秒、并发合并
  usageCache: createUsageCache({ now: () => Date.now() }),
  lastBrakeState: { until: 0, reason: "", hits: 0 },
}

function accountKeyFor(auth) {
  const raw = String(auth?.refresh || auth?.accountId || auth?.access || "anonymous")
  return `acct:${fingerprint(raw)}`
}

const BRAKE_ERROR = {
  counterabuse: { code: CODES.COUNTERABUSE, status: 470 },
  banned: { code: CODES.BANNED, status: 470 },
  blocked: { code: CODES.BLOCKED, status: 403 },
}

function brakedToError(braked) {
  const m = BRAKE_ERROR[braked?.code] || BRAKE_ERROR.blocked
  return new DiaError(braked?.message || "风控冷却中，稍后再试。", { code: m.code, status: m.status })
}

function tripChatBrake(accountKey, kind) {
  const out = runtime.chatBrakes.trip(accountKey, kind)
  runtime.lastBrakeState = out
  return out
}

function device() {
  runtime.device ??= createDeviceIdentity({ stateDir: stateDirNow() })
  return runtime.device
}

function chromium() {
  const timeout = Number(process.env.DIA_BROWSER_TIMEOUT_MS)
  // 聊完之后让浏览器自己收工：以前它一直挂到下次重启，11 个进程、约 520MB。
  const idleRaw = String(process.env.DIA_BROWSER_IDLE_MS ?? "").trim()
  const idle = idleRaw === "" ? Number.NaN : Number(idleRaw)
  runtime.chromium ??= new ChromiumTransport({
    stateDir: stateDirNow(),
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 300_000,
    idleMs: Number.isFinite(idle) && idle >= 0 ? idle : 10 * 60 * 1000,
  })
  return runtime.chromium
}

function fingerprint(token) {
  let h = 0
  for (const ch of String(token)) h = (h * 31 + ch.charCodeAt(0)) | 0
  return `${h >>> 0}`
}

/**
 * 主通道 + 备通道。被拦一次才换另一条，且每次重新封包，不重放旧请求。
 *
 * `launch: false` = 浏览器只复用、不新起（读额度这类装饰性请求用它）；
 * `allowNode: false` = 连裸 Node 都不许走（那些端点用 Node 撞上去会吃 470）。
 */
function hops(input, { launch = true, allowNode = true } = {}) {
  // 测试缝：宿主不会传 transport，只有用例会。生产路径永远走下面两条真实通道。
  if (input?.transport?.fetch) return [{ name: "injected", send: (u, i) => input.transport.fetch(u, i) }]
  // 顺序不是偏好，是唯一可行的顺序：裸 HTTP 客户端会被 470 拦下，
  // 所以真浏览器永远排第一；本机没有浏览器时只剩 Node 这条，那就只能试它。
  const list = []
  const browser = chromium()
  if (launch && browser.available) {
    list.push({ name: "chromium", send: (u, i) => browser.fetch(u, i, { launch: true }) })
  } else if (!launch) {
    // 只复用：本机就算没装浏览器也值得试一次 —— 上一轮留下的端点可能还活着
    list.push({ name: "chromium-reuse", send: (u, i) => browser.fetch(u, i, { launch: false }) })
  }
  if (allowNode) list.push({ name: "node", send: (u, i) => fetch(u, i) })
  return list
}

/**
 * 熔断（借自 SRE 的 circuit breaker）：被 470/403 连续拦两次的通道，两分钟内不再试。
 * 为什么值得：被墙的通道每次都要白等一整个超时，而重试还会把同一个请求再发一遍。
 * 为什么保留 fail-open：单机代理里，一个过时的熔断把 provider 整个弄死比多等一次更糟。
 */
const hopHealth = new Map()
const BREAK_AFTER = 2
const BREAK_MS = 120_000

function hopUsable(name) {
  const state = hopHealth.get(name)
  return !state || !state.until || state.until < Date.now()
}

function noteHopFailure(name) {
  const state = hopHealth.get(name) || { fails: 0, until: 0 }
  state.fails += 1
  if (state.fails >= BREAK_AFTER) state.until = Date.now() + BREAK_MS
  hopHealth.set(name, state)
}

function noteHopSuccess(name) {
  hopHealth.delete(name)
}

async function sendWithFallback(input, url, makeRequest, hopOptions = {}) {
  let lastErr = null
  const all = hops(input, hopOptions)
  const ordered = all.filter((hop) => hopUsable(hop.name))
  // 全被熔断时 fail-open：拿最靠前的那条再试一次，别让过时的熔断把 provider 弄死
  const candidates = ordered.length > 0 ? ordered : all.slice(0, 1)
  // 请求体与头只生成一次：重试时不能换 traceparent / message-id 之类的形状
  const request = await makeRequest()
  for (const hop of candidates) {
    let res
    try {
      res = await hop.send(url, request)
    } catch (err) {
      // 「没有浏览器可复用」既不是通道故障，也不是风控信号：换下一条，不记失败
      if (err?.reason === "no-launch") {
        lastErr = err
        continue
      }
      // 已经发到上游之后的超时/中断：不能换通道重发同一单
      if (err?.dispatched) throw err
      lastErr = new DiaError(`通道 ${hop.name} 发出失败：${err.message}`, { code: CODES.NETWORK })
      continue
    }
    if (res.ok) noteHopSuccess(hop.name)
    // 只要上游**给过 HTTP 回答**，就绝不再换通道重发。
    // 403 是出口被封、470 是风控判定 —— 两者都说明「这一单已经被看见了」，
    // 换个身份再发一遍只是把自己往封号上推。只有「根本没连上」才允许换通道。
    if (res.status === COUNTERABUSE_STATUS) {
      const peek = await res.clone().text().catch(() => "")
      noteHopFailure(hop.name)
      if (classify470(peek) === "banned") {
        throw new DiaError(
          "上游把这次调用标成可疑活动（470 suspicious_activity）：可能是账号被标记，也可能只是传输层。本机 Win10 装不了官方客户端（要求 Win11），去一台 Win11/Mac 上登官方端试一句：能聊＝传输层，稍后再试；聊不了＝真封，换号。",
          { code: CODES.BANNED, status: res.status, body: peek.slice(0, 300) },
        )
      }
      throw new DiaError(
        "上游把这个请求判成非官方客户端（470 counterabuse）。已停止重试，避免继续刺激风控 —— " +
          "等几分钟再试；反复触发有封号风险。",
        { code: CODES.COUNTERABUSE, status: res.status, body: peek.slice(0, 300) },
      )
    }
    if (res.status === 403) {
      const peek = await res.clone().text().catch(() => "")
      noteHopFailure(hop.name)
      if (isCloudflareBlock(res.status, peek)) {
        throw new DiaError(
          "被 Cloudflare 挡在门外（403）：这个出口 IP 被上游拒了。已停止重试（换通道重发会加重风控）。" +
            "换个节点再试，别连点。",
          { code: CODES.BLOCKED, status: res.status, body: peek.slice(0, 300) },
        )
      }
      throw new DiaError(`上游返回 403：${peek.slice(0, 160) || "forbidden"}`, {
        code: CODES.UPSTREAM,
        status: 403,
        body: peek.slice(0, 300),
      })
    }
    return res
  }
  throw lastErr || new DiaError("请求没有发出去。", { code: CODES.NETWORK })
}

async function sessionKeyFor(input, token) {
  const id = fingerprint(token)
  const cached = runtime.keys.get(id)
  if (cached && Date.now() - cached.at < KEY_TTL_MS) return cached

  const pair = generateClientKeyPair()
  const res = await sendWithFallback(input, API_ORIGIN + KEY_PATH, () => ({
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      // 两份反推实现的 /key-exchange 都带 UA，我们原来漏了
      "User-Agent": chromeUserAgent(),
      "X-Client-Version": CLIENT_VERSION,
      "X-Dia-Device-Id": device().signedHeader(),
    },
    body: JSON.stringify({ clientPublicKey: pair.publicKey.toString("base64") }),
  }))

  const text = await res.text()
  if (!res.ok) {
    throw new DiaError(`换密钥失败：HTTP ${res.status} ${text.slice(0, 200)}`, {
      code: res.status === 401 ? CODES.UNAUTHORIZED : CODES.UPSTREAM,
      status: res.status,
      body: text.slice(0, 300),
    })
  }
  let body
  try {
    const json = JSON.parse(text)
    body = json.result && typeof json.result === "object" ? json.result : json
  } catch {
    throw new DiaError("换密钥回了非 JSON。", { code: CODES.UPSTREAM })
  }
  if (!body?.serverEphemeralPublicKey || !body?.encryptedSharedSecret) {
    throw new DiaError("换密钥回包缺字段。", { code: CODES.UPSTREAM, body })
  }
  let sessionKey
  try {
    sessionKey = pair.finish(Buffer.from(body.serverEphemeralPublicKey, "base64"))
  } catch (err) {
    throw new DiaError(`ECDH 协商失败：${err.message}`, { code: CODES.WATCHTOWER })
  }
  const entry = { sessionKey, kms: String(body.encryptedSharedSecret), at: Date.now() }
  runtime.keys.set(id, entry)
  return entry
}

function forgetKey(token) {
  runtime.keys.delete(fingerprint(token))
}

// ── SSE ─────────────────────────────────────────────────────────────────

const sseRaw = (event, json) => `event: ${event}\ndata: ${json}\n\n`

function aggregate(events, model) {
  const message = {
    id: `msg_${Math.random().toString(36).slice(2, 14)}`,
    type: "message",
    role: "assistant",
    model,
    content: [],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  }
  const blocks = new Map()
  for (const { event, json } of events) {
    let data
    try {
      data = JSON.parse(json)
    } catch {
      continue
    }
    if (event === "message_start" && data.message) {
      message.id = data.message.id || message.id
      message.model = data.message.model || message.model
      if (data.message.usage) message.usage = { ...message.usage, ...data.message.usage }
      continue
    }
    if (event === "content_block_start" && data.content_block) {
      const block = { ...data.content_block }
      if (block.type === "tool_use") block.__json = ""
      if (block.type === "text") block.text = block.text || ""
      blocks.set(data.index, block)
      continue
    }
    if (event === "content_block_delta" && data.delta) {
      const block = blocks.get(data.index)
      if (!block) continue
      const d = data.delta
      if (d.type === "text_delta") block.text = (block.text || "") + (d.text || "")
      else if (d.type === "input_json_delta") block.__json = (block.__json || "") + (d.partial_json || "")
      else if (d.type === "thinking_delta") block.thinking = (block.thinking || "") + (d.thinking || "")
      else if (d.type === "signature_delta") block.signature = (block.signature || "") + (d.signature || "")
      continue
    }
    if (event === "content_block_stop") {
      const block = blocks.get(data.index)
      if (block && block.type === "tool_use") {
        try {
          block.input = block.__json ? JSON.parse(block.__json) : block.input || {}
        } catch {
          block.input = block.input || {}
        }
        delete block.__json
      }
      continue
    }
    if (event === "message_delta") {
      if (data.delta?.stop_reason) message.stop_reason = data.delta.stop_reason
      if (data.usage) message.usage = { ...message.usage, ...data.usage }
    }
  }
  message.content = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b)
  return message
}

function bridgedMessageFrom(events, model) {
  const text = events
    .filter((f) => f.event === "content_block_delta")
    .map((f) => {
      try {
        const d = JSON.parse(f.json)
        return d.delta?.type === "text_delta" ? d.delta.text || "" : ""
      } catch {
        return ""
      }
    })
    .join("")
  const { calls, text: cleaned } = extractToolCalls(text)
  return {
    id: `msg_${Math.random().toString(36).slice(2, 14)}`,
    type: "message",
    role: "assistant",
    model,
    content: [
      ...(cleaned ? [{ type: "text", text: cleaned }] : []),
      ...calls.map((c) => ({ type: "tool_use", id: `toolu_${Math.random().toString(36).slice(2, 18)}`, name: c.name, input: c.input })),
    ],
    stop_reason: calls.length ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  }
}

// ── 插件本体 ────────────────────────────────────────────────────────────

export const DiaPlugin = async (input = {}) => {
  // 账号域与聊天域在同一个 Cloudflare 后面，所以登录/续期也走同一条兜底链路。
  // body 都是字符串，可以安全地重发一次。
  const fallbackTransport = (hopOptions = {}) => ({
    fetch: (url, init) => sendWithFallback(input, url, async () => ({ ...(init || {}), body: init?.body }), hopOptions),
  })
  const accounts = () => createAccountClient({ transport: fallbackTransport(), device: device() })

  // 统一续期入口：所有续期（auth.refresh 与粘贴 refreshToken）都过同一道落盘冷却
  async function refreshAccount(refreshToken, { email = "" } = {}) {
    // 聊天风控冷却期间不触发续期（续期会拉起浏览器并触达上游）
    const chatKey = `acct:${fingerprint(String(refreshToken || ""))}`
    const chatBraked = runtime.chatBrakes.check(chatKey)
    if (chatBraked) throw Object.assign(new Error(chatBraked.message), { code: `dia_${chatBraked.code}` })
    const { key, brake } = refreshBrakeFor(refreshToken)
    const braked = brake.check()
    if (braked) throw Object.assign(new Error(braked.message), { code: `dia_${braked.code}` })
    try {
      const creds = await accounts().refresh(refreshToken, { email })
      brake.reset()
      persistBrake(key, brake)
      return creds
    } catch (err) {
      if (err?.status === 400 || err?.status === 401) {
        throw Object.assign(new Error("Dia 登录已失效，请重新登录"), { signIn: "expired" })
      }
      if ([CODES.BLOCKED, CODES.COUNTERABUSE, CODES.BANNED].includes(err?.code)) {
        brake.trip(String(err.code).replace(/^dia_/, ""))
        persistBrake(key, brake)
      }
      throw err
    }
  }

  // 登录入口（beginSso / completeSso）也走同一本风控账本，按邮箱分开记
  const loginKey = (email) => `login:${fingerprint(String(email || "").toLowerCase())}`
  function checkLoginBrake(email) {
    const braked = runtime.chatBrakes.check(loginKey(email))
    if (braked) throw brakedToError(braked)
  }
  function tripLoginBrake(email, err) {
    const kind =
      err?.code === CODES.BANNED ? "banned" : err?.code === CODES.COUNTERABUSE ? "counterabuse" : err?.code === CODES.BLOCKED ? "blocked" : ""
    if (kind) runtime.chatBrakes.trip(loginKey(email), kind)
  }

  async function doChat(requestInput, init, getAuth) {
    const fresh = await getAuth()
    if (!fresh?.access) {
      const mapped = anthropicError(new DiaError("Dia 未登录。", { code: CODES.UNAUTHORIZED }), 401)
      return new Response(JSON.stringify(mapped.body), { status: mapped.status, headers: { "content-type": "application/json" } })
    }
    const accountKey = accountKeyFor(fresh)
    const braked = runtime.chatBrakes.check(accountKey)
    if (braked) {
      const mapped = anthropicError(brakedToError(braked))
      return new Response(JSON.stringify(mapped.body), { status: mapped.status, headers: { "content-type": "application/json" } })
    }

    const url = typeof requestInput === "string" ? requestInput : requestInput?.url || String(requestInput)
    let rawBody = "{}"
    if (typeof init?.body === "string") rawBody = init.body
    else if (init?.body instanceof Uint8Array) rawBody = new TextDecoder().decode(init.body)
    else if (init?.body) rawBody = await new Response(init.body).text()

    // 上下文计数：上游有独立端点但形状未证实，按字数给估算并标注
    if (/count_tokens/.test(url)) {
      return new Response(JSON.stringify({ input_tokens: Math.ceil(rawBody.length / 3.6) }), {
        status: 200,
        headers: { "content-type": "application/json", "x-magpie-estimated": "1" },
      })
    }

    let incoming
    try {
      incoming = JSON.parse(rawBody)
    } catch {
      const mapped = anthropicError(new DiaError("请求体不是 JSON。", { code: CODES.BAD_REQUEST }), 400)
      return new Response(JSON.stringify(mapped.body), { status: mapped.status, headers: { "content-type": "application/json" } })
    }

    // 模型名先对一遍：不认识就回 404 —— 宿主看到 404 只搁置这一个模型，
    // 回 400 会让整个 provider 看起来坏掉。
    const known = MODELS.find((m) => m.id === (incoming.model || ""))
    if (!known) {
      const mapped = anthropicError(
        new DiaError(`Dia 没有这个模型：${incoming.model || "(空)"}。可用：${MODELS.map((m) => m.id).join(", ")}`, {
          code: CODES.BAD_REQUEST,
          status: 404,
        }),
        404,
      )
      return new Response(JSON.stringify(mapped.body), { status: 404, headers: { "content-type": "application/json" } })
    }
    if (!Array.isArray(incoming.messages) || incoming.messages.length === 0) {
      const mapped = anthropicError(new DiaError("messages 不能为空。", { code: CODES.BAD_REQUEST, status: 400 }), 400)
      return new Response(JSON.stringify(mapped.body), { status: 400, headers: { "content-type": "application/json" } })
    }
    // 超出模型自己的输出上限时夹住，而不是让上游 400
    if (Number(incoming.max_tokens) > known.output) incoming = { ...incoming, max_tokens: known.output }

    const wantedStream = incoming.stream !== false
    // 过滤与桥接不是可选项：上游对名单外的工具名整单 400，
    // 不过滤就等于把一半客户端搞坏；不桥接就等于那些工具永远用不了。
    const filterOn = true
    const bridgeOn = true
    // tool_choice: "none"（或 {type:"none"}）时上游不接受同时带 tools，参考实现都是直接删掉
    const choice = incoming.tool_choice
    const toolsOff = choice === "none" || (choice && typeof choice === "object" && choice.type === "none")
    if (toolsOff) {
      incoming = { ...incoming, tools: undefined }
      delete incoming.tools
      delete incoming.tool_choice
    }
    const { kept, removed } = filterTools(incoming.tools, { enabled: filterOn })
    const bridging = bridgeOn && removed.length > 0
    const system = bridging ? systemWithBridge(incoming.system, bridgeSection(removed)) : incoming.system

    const headers = new Headers(init?.headers || {})
    const sessionId = headers.get("x-magpie-session") || globalThis.crypto.randomUUID()
    const model = String(incoming.model || "claude-opus-5-5")

    // 上下文的两个卫生动作：先修 tool_use/tool_result 配对（上游见到半截直接 400），
    // 再按预算裁历史（长对话不裁会被上游自己截，截在奇怪的边界上）。
    const repaired = repairToolPairs(incoming.messages)
    const trimmed = trimHistory(repaired, Number(process.env.DIA_HISTORY_TOKENS) > 0 ? Number(process.env.DIA_HISTORY_TOKENS) : 12000)
    log.info("history-trim", { from: incoming.messages.length, to: trimmed.length, tokens: estimateTokens(trimmed) })

    const payload = buildPayload(
      { ...incoming, system, tools: kept, messages: trimmed },
      { model, deviceId: device().telemetryId, sessionId },
    )

    let session
    try {
      session = await sessionKeyFor(input, fresh.access)
    } catch (err) {
      if (err?.code === CODES.BANNED) tripChatBrake(accountKey, "banned")
      else if (err?.code === CODES.COUNTERABUSE) tripChatBrake(accountKey, "counterabuse")
      else if (err?.code === CODES.BLOCKED) tripChatBrake(accountKey, "blocked")
      const mapped = anthropicError(err)
      return new Response(JSON.stringify(mapped.body), { status: mapped.status, headers: { "content-type": "application/json" } })
    }

    const context = newContext()
    const wire = sealBody(Buffer.from(JSON.stringify(payload), "utf8"), session.sessionKey, context, CHAT_PATH)
    const messageId = globalThis.crypto.randomUUID().toUpperCase()

    let res
    try {
      res = await sendWithFallback(input, API_ORIGIN + CHAT_PATH, () => ({
        method: "POST",
        headers: chatHeaders({
          token: fresh.access,
          deviceHeader: device().signedHeader(),
          context,
          kms: session.kms,
          messageId,
          sessionId,
        }),
        body: wire,
        signal: init?.signal,
      }))
    } catch (err) {
      forgetKey(fresh.access)
      if (err?.code === CODES.BANNED) tripChatBrake(accountKey, "banned")
      else if (err?.code === CODES.COUNTERABUSE) tripChatBrake(accountKey, "counterabuse")
      else if (err?.code === CODES.BLOCKED) tripChatBrake(accountKey, "blocked")
      const mapped = anthropicError(err)
      return new Response(JSON.stringify(mapped.body), { status: mapped.status, headers: { "content-type": "application/json" } })
    }

    if (!res.ok) {
      let text = await res.text().catch(() => "")
      // 上游的错误体通常也是加密的：不解的话用户只会看到一段 base64 乱码
      const looksEncrypted = !/^\s*[{[]/.test(text) && text.trim().length > 24
      if (looksEncrypted) {
        const plain = openErrorBody(text, session.sessionKey, context, { path: CHAT_PATH, status: String(res.status) })
        if (plain) text = plain.toString("utf8")
      }
      if (res.status === COUNTERABUSE_STATUS) tripChatBrake(accountKey, classify470(text) === "banned" ? "banned" : "counterabuse")
      else if (res.status === 403) tripChatBrake(accountKey, "blocked")
      const authIssue = res.status === 401
      const rateLimited = res.status === 429
      const semantic = classifyUpstreamError(res.status, text)
      const err = semantic
        ? new DiaError(semantic.message, { code: semantic.code, status: semantic.status, body: text.slice(0, 400) })
        : new DiaError(text.slice(0, 400) || `上游 HTTP ${res.status}`, {
            code: authIssue ? CODES.UNAUTHORIZED : rateLimited ? CODES.RATE_LIMITED : CODES.UPSTREAM,
            status: res.status,
            body: text.slice(0, 400),
          })
      const mapped = anthropicError(err)
      const outHeaders = { "content-type": "application/json" }
      if (authIssue || semantic?.code === CODES.UNAUTHORIZED) outHeaders["X-Magpie-Sign-In"] = "expired"
      // 限流把上游的等待时间原样带回去，宿主据此换号或让路
      const retryAfter = res.headers.get("retry-after")
      if (retryAfter) outHeaders["Retry-After"] = retryAfter
      return new Response(JSON.stringify(mapped.body), { status: mapped.status, headers: outHeaders })
    }

    runtime.chatBrakes.reset(accountKey) // 真拿到 200 就说明这个号这条路是通的
    // 上游用这个头声明「响应是否加密」。没说就沿用旧行为（一律尝试解），
    // 明确说 false 就按明文 SSE 透传 —— 免得把明文当密文全丢掉。
    const encryptedFlag = String(res.headers.get("x-response-encrypted") || "").toLowerCase()
    if (encryptedFlag === "false") {
      return new Response(res.body, {
        status: 200,
        headers: { "content-type": res.headers.get("content-type") || "text/event-stream", "cache-control": "no-cache" },
      })
    }

    const respCtxHeader = res.headers.get("x-bcny-encryption-context")
    let respContext = context
    if (respCtxHeader) {
      try {
        respContext = parseContextHeader(respCtxHeader)
      } catch {
        log.warn("response-context-invalid", { bytes: String(respCtxHeader).length })
        const mapped = anthropicError(new DiaError("上游响应的 x-bcny-encryption-context 无法解析。", { code: CODES.WATCHTOWER }))
        return new Response(JSON.stringify(mapped.body), { status: mapped.status, headers: { "content-type": "application/json" } })
      }
    }

    const decryptor = createSseDecryptor({ sessionKey: session.sessionKey, context: respContext, path: CHAT_PATH })
    const reader = res.body?.getReader?.()
    if (!reader) {
      const mapped = anthropicError(new DiaError("上游没有返回流。", { code: CODES.UPSTREAM }))
      return new Response(JSON.stringify(mapped.body), { status: mapped.status, headers: { "content-type": "application/json" } })
    }

    const textDecoder = new TextDecoder()
    const encoder = new TextEncoder()
    const collected = []
    // 桥接模式下不再「等整条流跑完」：正文照常一段段发，只把可能还是标签开头的尾巴留住
    const rewriter = bridging && wantedStream ? createBridgeRewriter() : null

    const stream = new ReadableStream({
      async pull(controller) {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) {
            const tail = decryptor.push(textDecoder.decode())
            for (const frame of tail) collected.push(frame)

            if (wantedStream) {
              if (rewriter) {
                for (const frame of tail) {
                  for (const piece of rewriter.push(frame)) controller.enqueue(encoder.encode(piece))
                }
                for (const piece of rewriter.finish()) controller.enqueue(encoder.encode(piece))
              }
              // 非桥接的流在上面的循环里已经逐帧发出去了，这里**不能**再发一遍
            } else if (bridging) {
              controller.enqueue(encoder.encode(JSON.stringify(bridgedMessageFrom(collected, model))))
            } else {
              controller.enqueue(encoder.encode(JSON.stringify(aggregate(collected, model))))
            }
            const emptyTurn = classifyEmptyTurn(collected, decryptor.sessionMeta)
            if (emptyTurn) {
              // 只记分类摘要：不写 accumulated_risk 原文、工具名或策略名。
              log.warn(emptyTurn.taint ? "empty-turn-taint" : "empty-turn", {
                kind: emptyTurn.kind,
                taint: emptyTurn.taint,
                lastProcessedIndex: emptyTurn.lastProcessedIndex,
                last_processed_msg_index: emptyTurn.lastProcessedIndex,
                backend_hint: emptyTurn.backendHint,
                dropped: decryptor.dropped,
                events: emptyTurn.events.join(","),
              })
            }
            // 空回合（taint / metadata-plain / no-metadata 行为相同）：200 但只有 message_start + 私有事件。
            // 桥接流由 rewriter.finish() 自己收尾，不重复补帧；非流式返回合法空 message。
            // 不重试、不计熔断 —— 上游没给内容，再发一次只是往风控上撞。
            // 零帧（没有 message_start）与截断但有内容事件的流都不算空回合，不补帧。
            if (wantedStream && !rewriter && emptyTurn) {
              controller.enqueue(
                encoder.encode(
                  sseRaw(
                    "message_delta",
                    JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } }),
                  ),
                ),
              )
              controller.enqueue(encoder.encode(sseRaw("message_stop", JSON.stringify({ type: "message_stop" }))))
            }
            if (decryptor.dropped > 0) log.warn("sse-dropped", { dropped: decryptor.dropped, frames: collected.length })
            if (collected.length === 0 && decryptor.dropped > 0) {
              // 一帧都没解开 = 密钥或 context 对不上，缓存留着只会继续错
              forgetKey(fresh.access)
            }
            controller.close()
            return
          }

          const frames = decryptor.push(textDecoder.decode(value, { stream: true }))
          for (const frame of frames) {
            collected.push(frame)
            if (!wantedStream) continue
            if (rewriter) {
              for (const piece of rewriter.push(frame)) controller.enqueue(encoder.encode(piece))
            } else {
              controller.enqueue(encoder.encode(sseRaw(frame.event, frame.json)))
            }
          }
          if (frames.length > 0) return
        }
      },
      cancel() {
        reader.cancel().catch(() => {})
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": wantedStream ? "text/event-stream" : "application/json",
        "cache-control": "no-cache",
      },
    })
  }

  return {
    /** ① provider 与静态模型表：未登录也必须给，否则显示 0 models。 */
    config(cfg) {
      cfg.provider ??= {}
      const existing = cfg.provider[PROVIDER] ?? {}
      const next = {
        ...existing,
        name: existing.name || "Dia",
        npm: "@ai-sdk/anthropic",
        api: API_ORIGIN,
        // 每条都带 limit.context / limit.output —— 宿主把它展平成芯片上的「200K」标记
        models: { ...configModels(), ...(existing.models ?? {}) },
      }
      // 卡片右上角的官网链接：宿主只认 provider.website（对照 magpie-shadowbot/index.mjs:368）
      if (!next.website && PROVIDER_WEBSITE) next.website = PROVIDER_WEBSITE
      cfg.provider[PROVIDER] = next
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 2,
      // 不让宿主在后台为闲置账号自动续期：续期要走真浏览器通道并触碰上游风控
      keepAlive: false,
      refreshLead: 5 * 60_000,

      methods: [
        {
          type: "oauth",
          label: "浏览器授权登录（可加多个账号）",
          // 不向宿主提问：邮箱在弹出来的窗口里填 —— 别的插件也是这个体验
          prompts: [],
          async authorize() {
            const client = accounts()
            return {
              url: "https://www.diabrowser.com/forwork",
              instructions:
                "登录窗口会直接打开 Atlassian 官方页面（注册和登录都在那一页）。完成后窗口会显示「登录完成」，不用复制任何东西，magpie 自己继续。",
              method: "auto",
              // 窗口我们自己开（要拦回调），告诉宿主别再开一个
              opened: true,
              async callback() {
                try {
                  const got = await browserLogin({
                    beginSso: async (email) => {
                      checkLoginBrake(email)
                      try {
                        return await client.beginSso(email)
                      } catch (err) {
                        tripLoginBrake(email, err)
                        throw err
                      }
                    },
                  })
                  checkLoginBrake(got.email)
                  let creds
                  try {
                    creds = await client.completeSso({ email: got.email, code: got.code, state: got.state })
                  } catch (err) {
                    tripLoginBrake(got.email, err)
                    throw err
                  }
                  return {
                    type: "success",
                    access: creds.access,
                    refresh: creds.refresh,
                    expires: creds.expires,
                    accountId: creds.email || got.email,
                    uid: creds.userId || "",
                  }
                } catch (err) {
                  if (err?.code === CODES.TIMEOUT) {
                    return { type: "failed", error: String(err.message || err) }
                  }
                  return { type: "failed", error: String(err?.message || err) }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "粘贴回调地址（备用）",
          prompts: [
            {
              type: "text",
              key: "email",
              message: "Dia 账号邮箱",
              placeholder: "you@example.com",
              validate: (v) => (String(v || "").includes("@") ? undefined : "需要邮箱地址"),
            },
          ],
          async authorize(inputs) {
            const email = String(inputs?.email || "").trim()
            checkLoginBrake(email)
            let flow
            try {
              flow = await accounts().beginSso(email)
            } catch (err) {
              tripLoginBrake(email, err)
              throw err
            }
            return {
              url: flow.redirectUrl,
              instructions:
                "在自己的浏览器里用这个邮箱登录。登录完成后浏览器会跳到一条带 code=… 的地址（auth.diabrowser.com/sso），把整条地址粘到下面的输入框（只粘 code 也行）。",
              method: "code",
              opened: false,
              async callback(codeInput) {
                const { code, state } = parseCallbackInput(codeInput, flow.state)
                if (!code) return { type: "failed", error: "没有读到 code" }
                checkLoginBrake(flow.email)
                try {
                  const creds = await accounts().completeSso({ email: flow.email, code, state })
                  return {
                    type: "success",
                    access: creds.access,
                    refresh: creds.refresh,
                    expires: creds.expires,
                    accountId: creds.email || email,
                    uid: creds.userId || "",
                  }
                } catch (err) {
                  tripLoginBrake(flow.email, err)
                  return { type: "failed", error: String(err?.message || err) }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "粘贴 refreshToken；已有账号可用",
          prompts: [
            {
              type: "text",
              key: "refresh_token",
              message: "已有 Dia 账号的 refreshToken",
              placeholder: "粘贴到这里",
            },
          ],
          async authorize(inputs) {
            const token = String(inputs?.refresh_token || "").trim()
            return {
              url: "https://www.diabrowser.com/forwork",
              instructions: token ? "已收到 token，继续即可。" : "把 refreshToken 粘到下面的输入框。",
              method: "code",
              opened: false,
              async callback(codeInput) {
                const refreshToken = String(codeInput || token || "").trim()
                if (!refreshToken) return { type: "failed", error: "没有 refresh token" }
                try {
                  const creds = await refreshAccount(refreshToken)
                  return {
                    type: "success",
                    access: creds.access,
                    refresh: creds.refresh,
                    expires: creds.expires,
                    accountId: creds.email || "Dia 账号",
                    uid: creds.userId || "",
                  }
                } catch (err) {
                  return { type: "failed", error: String(err?.message || err) }
                }
              },
            }
          },
        },
      ],

      /** ③ 续期。被风控拦住 ≠ 登录失效：只有 400/401 才标 expired。 */
      async refresh(auth) {
        if (!auth?.refresh) return undefined
        const creds = await refreshAccount(auth.refresh, { email: auth.accountId || "" })
        return {
          access: creds.access,
          refresh: creds.refresh || auth.refresh,
          expires: creds.expires,
          ...(creds.email ? { accountId: creds.email } : {}),
        }
      },

      /** ④ 请求接管。 */
      async loader(getAuth) {
        const auth = await getAuth()
        if (!auth) return {}
        return {
          baseURL: API_ORIGIN,
          apiKey: auth.access,
          headers: {},
          fetch: (requestInput, init) => doChat(requestInput, init, getAuth),
        }
      },

      /** ⑤ 额度。读不到就如实说，不编数字。 */
      async usage(getAuth) {
        const auth = await getAuth()
        if (!auth?.access) return { error: "未登录", windows: [] }
        const accountKey = accountKeyFor(auth)
        // 额度有独立的 usage: 冷却键，不把辅助端点的 403/470 用来停聊天/登录
        const usageKey = `usage:${accountKey}`
        const braked = runtime.chatBrakes.check(accountKey) || runtime.chatBrakes.check(usageKey)
        if (braked) return { error: braked.message, windows: [] }
        try {
          return await runtime.usageCache.get(accountKey, () =>
            // 额度是装饰：只搭已经开着的浏览器，绝不为此新起一台（实测 11 个进程、约 520MB），
            // 也不走裸 Node —— 这个辅助端点用 Node 撞上去吃过 470，不值得为一行百分比冒险。
            fetchUsage({
              transport: fallbackTransport({ launch: false, allowNode: false }),
              token: auth.access,
              device: device(),
            }),
          )
        } catch (err) {
          if ([CODES.BLOCKED, CODES.COUNTERABUSE, CODES.BANNED].includes(err?.code)) {
            const kind = err.code === CODES.COUNTERABUSE ? "counterabuse" : "blocked"
            const out = runtime.chatBrakes.trip(usageKey, kind)
            runtime.lastBrakeState = out
          }
          if (err?.reason === "no-launch") {
            // 不能编 0%：那等于告诉路由「这个号满额」
            return { error: "没有正在运行的浏览器通道；聊过一次之后额度会自己读到。", windows: [] }
          }
          return { error: String(err?.message || err), windows: [] }
        }
      },
    },

    /** ⑦ 每账号模型目录。上游没有列表端点，用静态表。 */
    provider: {
      id: PROVIDER,
      async models() {
        return staticCatalog()
      },
    },

    /** ⑧ 每请求加头：把 magpie 的会话 id 带进去。 */
    "chat.headers": async (chatInput, output) => {
      const id = chatInput?.model?.providerID ?? chatInput?.provider?.info?.id
      if (id !== PROVIDER || !chatInput?.sessionID) return
      output.headers["x-magpie-session"] = String(chatInput.sessionID).slice(0, 128)
    },
  }
}

/** 仅测试用：把模块级状态（风控闸、会话密钥缓存）清回初始，避免用例之间互相污染。 */
export const _testing = {
  resetRuntime() {
    runtime.chatBrakes.clearAll()
    runtime.lastBrakeState = { until: 0, reason: "", hits: 0 }
    runtime.usageCache.clear()
    runtime.refreshBrakes.clear()
    // 冷却已经落盘，用例之间要把它也清掉，否则下一个用例一上来就是「被拒过」
    try {
      rmSync(REFRESH_BRAKE_FILE(), { force: true })
    } catch {
      // ignore
    }
    runtime.keys.clear()
    // 浏览器单例也要收掉，否则用例之间会互相继承端口与计时器
    try {
      runtime.chromium?.close()
    } catch {
      // ignore
    }
    runtime.chromium = null
  },
  brakeState() {
    return runtime.lastBrakeState
  },
}
