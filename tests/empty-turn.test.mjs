import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { DiaPlugin, _testing } from "../index.mjs"
import { aeadSeal, buildResponseEventAad, parseContextHeader } from "../src/watchtower.mjs"

process.env.DIA_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dia-empty-state-"))
const PATH = "/claude/messages"

function frame(key, ctx, seq, event, payload) {
  const json = Buffer.from(JSON.stringify(payload), "utf8")
  const nonce = crypto.randomBytes(12)
  const sealed = aeadSeal(key, nonce, json, buildResponseEventAad(ctx, { path: PATH, seq, status: "200", event }))
  return `event: ${event}\ndata: ${Buffer.concat([nonce, sealed]).toString("base64")}\n\n`
}

function messageStartFrame(key, ctx, seq) {
  return frame(key, ctx, seq, "message_start", {
    type: "message_start",
    message: { id: "msg_empty", model: "claude-haiku-5-5", usage: { input_tokens: 1, output_tokens: 0 } },
  })
}

/**
 * 假 Dia：按场景拼装响应的 SSE 帧。key 可指定「服务端真实用哪把」，用来模拟解不开的帧。
 */
function emptyTurnTransport({ frames = null, wrongKey = false } = {}) {
  const server = crypto.createECDH("prime256v1")
  server.generateKeys()
  return {
    chatCalls: 0,
    async fetch(url, init) {
      if (url.endsWith("/key-exchange")) {
        const shared = server.computeSecret(Buffer.from(JSON.parse(init.body).clientPublicKey, "base64"))
        this.sessionKey = crypto.createHash("sha256").update(shared).digest()
        return new Response(
          JSON.stringify({
            result: {
              serverEphemeralPublicKey: server.getPublicKey().subarray(1).toString("base64"),
              encryptedSharedSecret: "kms",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      this.chatCalls += 1
      const ctx = parseContextHeader(init.headers["x-bcny-encryption-context"])
      const sse = (frames || defaultFrames)(this.sessionKey, ctx)
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    },
  }
}

function defaultFrames(key, ctx) {
  return (
    messageStartFrame(key, ctx, 0) +
    frame(key, ctx, 1, "session_metadata", {
      backend_hint: "aig-claude-bedrock",
      accumulated_risk: { last_processed_msg_index: 2, restriction_sources: { p: 1 } },
    })
  )
}

async function run(stream, transport, extraBody = {}) {
  _testing.resetRuntime()
  const hooks = await DiaPlugin({ transport })
  const loader = await hooks.auth.loader(async () => ({ access: `tok-empty-${Math.random()}`, refresh: "rt", type: "oauth" }))
  const res = await loader.fetch("https://ai-service.diabrowser.engineering/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-session": "s" },
    body: JSON.stringify({
      model: "claude-haiku-5-5",
      max_tokens: 16,
      stream,
      messages: [{ role: "user", content: "hi" }],
      ...extraBody,
    }),
  })
  return { res, text: await res.text() }
}

/** 抓 stderr 里的日志行，解析成对象数组；之后还原原函数。 */
function captureLogs() {
  const chunks = []
  const original = process.stderr.write
  process.stderr.write = (chunk) => {
    chunks.push(String(chunk))
    return true
  }
  const restore = () => {
    process.stderr.write = original
  }
  const raw = () => chunks.join("")
  const parsed = () =>
    raw()
      .split("\n")
      .filter((line) => line.startsWith("dia-plugin "))
      .map((line) => JSON.parse(line.slice("dia-plugin ".length)))
  return { raw, parsed, restore }
}

// ── 既有两条 ─────────────────────────────────────────────────────────────

test("空回合（200 只有 message_start + session_metadata）流式：补合法收尾，不给半截流", async () => {
  const { res, text } = await run(true, emptyTurnTransport())
  assert.equal(res.status, 200)
  assert.match(text, /event: message_start/)
  assert.match(text, /event: message_delta/)
  assert.match(text, /"stop_reason":"end_turn"/)
  assert.match(text, /event: message_stop/, "必须有 message_stop 收尾")
  assert.doesNotMatch(text, /session_metadata/)
  _testing.resetRuntime()
})

test("空回合非流式：返回空 content 的合法 message，不报上游错误", async () => {
  const { res, text } = await run(false, emptyTurnTransport())
  assert.equal(res.status, 200)
  const msg = JSON.parse(text)
  assert.equal(msg.type, "message")
  assert.deepEqual(msg.content, [])
  assert.equal(msg.stop_reason, "end_turn")
  _testing.resetRuntime()
})

// ── 三种分类 ─────────────────────────────────────────────────────────────

test("taint 空回合：日志记 empty-turn-taint + taint:true，不泄露 accumulated_risk 原文；不重试、不计熔断", async () => {
  const transport = emptyTurnTransport({
    frames: (key, ctx) =>
      messageStartFrame(key, ctx, 0) +
      frame(key, ctx, 1, "session_metadata", {
        backend_hint: "aig-claude-bedrock",
        accumulated_risk: {
          last_processed_msg_index: 2,
          restriction_sources: { policy_tool_name: "SECRET-TOOL-XYZ", prompt_rule: "SECRET-RULE-ABC" },
        },
      }),
  })
  const logs = captureLogs()
  try {
    const { res, text } = await run(true, transport)
    assert.equal(res.status, 200)
    assert.match(text, /"stop_reason":"end_turn"/)
  } finally {
    logs.restore()
  }
  const recs = logs.parsed()
  const taint = recs.find((r) => r.ev === "empty-turn-taint")
  assert.ok(taint, "必须记 empty-turn-taint")
  assert.equal(taint.lvl, "warn")
  assert.equal(taint.kind, "taint")
  assert.equal(taint.taint, true)
  assert.equal(taint.last_processed_msg_index, 2)
  assert.equal(taint.backend_hint, "aig-claude-bedrock")
  assert.equal(taint.dropped, 0)
  assert.match(taint.events, /message_start/)
  const raw = logs.raw()
  assert.doesNotMatch(raw, /SECRET-TOOL-XYZ/, "不能把工具名写进日志")
  assert.doesNotMatch(raw, /SECRET-RULE-ABC/, "不能把策略名写进日志")
  assert.doesNotMatch(raw, /accumulated_risk/, "不能把 accumulated_risk 原文写进日志")
  assert.doesNotMatch(raw, /restriction_sources/, "不能把 accumulated_risk 内部结构写进日志")

  assert.equal(_testing.brakeState().until, 0, "空回合不记熔断")
  // 第二次请求仍应到达 transport：不重试、也不进冷却
  await run(true, transport)
  assert.equal(transport.chatCalls, 2, "两次独立请求都应到达 transport")
  _testing.resetRuntime()
})

test("只有 message_start、无 session_metadata：no-metadata 也补合法收尾", async () => {
  const transport = emptyTurnTransport({ frames: (key, ctx) => messageStartFrame(key, ctx, 0) })
  const logs = captureLogs()
  try {
    const { res, text } = await run(true, transport)
    assert.equal(res.status, 200)
    assert.match(text, /event: message_delta/)
    assert.match(text, /"stop_reason":"end_turn"/)
    assert.match(text, /event: message_stop/)
  } finally {
    logs.restore()
  }
  const rec = logs.parsed().find((r) => r.ev === "empty-turn")
  assert.ok(rec, "必须记 empty-turn")
  assert.equal(rec.kind, "no-metadata")
  assert.equal(rec.taint, false)
  assert.equal(rec.backend_hint, "")
  _testing.resetRuntime()
})

test("session_metadata 无 accumulated_risk：metadata-plain，不标 taint", async () => {
  const transport = emptyTurnTransport({
    frames: (key, ctx) =>
      messageStartFrame(key, ctx, 0) + frame(key, ctx, 1, "session_metadata", { backend_hint: "aig-claude-vertex" }),
  })
  const logs = captureLogs()
  try {
    const { text } = await run(true, transport)
    assert.match(text, /"stop_reason":"end_turn"/)
    assert.match(text, /event: message_stop/)
  } finally {
    logs.restore()
  }
  const recs = logs.parsed()
  const rec = recs.find((r) => r.ev === "empty-turn")
  assert.ok(rec, "必须记 empty-turn")
  assert.equal(rec.kind, "metadata-plain")
  assert.equal(rec.taint, false)
  assert.equal(rec.backend_hint, "aig-claude-vertex")
  assert.equal(recs.some((r) => r.ev === "empty-turn-taint"), false, "普通空回合不能标成 taint")
  _testing.resetRuntime()
})

// ── 桥接 / 非流式 ────────────────────────────────────────────────────────

test("桥接流空回合：rewriter 自己补合法收尾并记分类日志，不重复补帧", async () => {
  const transport = emptyTurnTransport()
  const logs = captureLogs()
  try {
    const { res, text } = await run(true, transport, {
      tools: [
        { name: "Bash", input_schema: { type: "object" } },
        { name: "WebFetch", description: "抓网页", input_schema: { type: "object" } },
      ],
    })
    assert.equal(res.status, 200)
    assert.equal((text.match(/event: message_delta/g) || []).length, 1, "message_delta 只能有一个")
    assert.equal((text.match(/event: message_stop/g) || []).length, 1, "message_stop 只能有一个")
    assert.match(text, /"stop_reason":"end_turn"/)
  } finally {
    logs.restore()
  }
  const rec = logs.parsed().find((r) => r.ev === "empty-turn-taint")
  assert.ok(rec, "桥接空回合也要记分类日志")
  assert.equal(rec.kind, "taint")
  assert.equal(rec.taint, true)
  _testing.resetRuntime()
})

test("非流式空回合：仍返回空 content 的 message，并记分类日志", async () => {
  const logs = captureLogs()
  let text
  try {
    const out = await run(false, emptyTurnTransport())
    text = out.text
  } finally {
    logs.restore()
  }
  const msg = JSON.parse(text)
  assert.deepEqual(msg.content, [])
  assert.equal(msg.stop_reason, "end_turn")
  const rec = logs.parsed().find((r) => r.ev === "empty-turn-taint")
  assert.ok(rec, "非流式空回合也要记分类日志")
  assert.equal(rec.kind, "taint")
  _testing.resetRuntime()
})

// ── 不补帧的边界 ─────────────────────────────────────────────────────────

test("零帧 / 全丢帧（密钥错，dropped>0）：不补帧，行为不变", async () => {
  const transport = emptyTurnTransport({
    frames: (key, ctx) =>
      frame(Buffer.alloc(32, 9), ctx, 0, "message_start", { type: "message_start", message: { id: "m" } }) +
      frame(Buffer.alloc(32, 9), ctx, 1, "session_metadata", { backend_hint: "x" }),
  })
  const logs = captureLogs()
  try {
    const { res, text } = await run(true, transport)
    assert.equal(res.status, 200)
    assert.equal(text, "", "一帧都没解开，不能凭空补帧")
  } finally {
    logs.restore()
  }
  const recs = logs.parsed()
  assert.equal(recs.some((r) => /^empty-turn/.test(r.ev)), false, "零帧不能算空回合")
  const dropped = recs.find((r) => r.ev === "sse-dropped")
  assert.ok(dropped, "必须记 sse-dropped")
  assert.equal(dropped.dropped, 2)
  _testing.resetRuntime()
})

test("message_start 解开了但 session_metadata 解不开（dropped>0，无元数据）：不标 taint，保留 sse-dropped", async () => {
  const transport = emptyTurnTransport({
    frames: (key, ctx) =>
      messageStartFrame(key, ctx, 0) +
      frame(Buffer.alloc(32, 9), ctx, 1, "session_metadata", {
        backend_hint: "x",
        accumulated_risk: { allowed_tools_state: { a: 1 } },
      }),
  })
  const logs = captureLogs()
  try {
    const { text } = await run(true, transport)
    assert.match(text, /"stop_reason":"end_turn"/, "有 message_start 仍补收尾")
  } finally {
    logs.restore()
  }
  const recs = logs.parsed()
  const empty = recs.find((r) => r.ev === "empty-turn")
  assert.ok(empty, "有 message_start 且无内容事件，记 empty-turn")
  assert.equal(empty.kind, "no-metadata", "解不开的元数据不能当 taint")
  assert.equal(empty.taint, false)
  assert.equal(empty.dropped, 1)
  assert.ok(recs.some((r) => r.ev === "sse-dropped"), "保留 sse-dropped")
  _testing.resetRuntime()
})

test("有 content_block_start 但没 message_stop：截断流不补帧，行为不变", async () => {
  const transport = emptyTurnTransport({
    frames: (key, ctx) =>
      messageStartFrame(key, ctx, 0) +
      frame(key, ctx, 1, "content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  })
  const logs = captureLogs()
  try {
    const { res, text } = await run(true, transport)
    assert.equal(res.status, 200)
    assert.match(text, /event: content_block_start/)
    assert.doesNotMatch(text, /event: message_stop/, "有内容块就不补帧")
  } finally {
    logs.restore()
  }
  assert.equal(logs.parsed().some((r) => /^empty-turn/.test(r.ev)), false, "截断流不算空回合")
  _testing.resetRuntime()
})

test("session_metadata + error 事件：不补帧，行为不变", async () => {
  const transport = emptyTurnTransport({
    frames: (key, ctx) =>
      messageStartFrame(key, ctx, 0) +
      frame(key, ctx, 1, "session_metadata", {
        backend_hint: "aig-claude-bedrock",
        accumulated_risk: { last_processed_msg_index: 2, restriction_sources: { a: 1 } },
      }) +
      frame(key, ctx, 2, "error", { type: "error", error: { type: "overloaded_error", message: "过载" } }),
  })
  const logs = captureLogs()
  try {
    const { text } = await run(true, transport)
    assert.match(text, /event: error/)
    assert.doesNotMatch(text, /event: message_stop/, "error 已经是收尾信号，不补帧")
  } finally {
    logs.restore()
  }
  assert.equal(logs.parsed().some((r) => /^empty-turn/.test(r.ev)), false, "error 回合不算空回合")
  _testing.resetRuntime()
})
