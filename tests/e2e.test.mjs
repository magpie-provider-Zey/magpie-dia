// 端到端（离线）：把整条聊天链路跑一遍 —— 换密钥、封包、发请求、解 SSE、转回 Anthropic 流。
// 用的是本地假的 Dia 服务端：它按同一套算法验我们的请求、再按同一套算法加密自己的响应。
// 这条用例不代表「真上游能通」，但能证明协议实现自洽、请求形状对、解密与转发没错位。
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { DiaPlugin, _testing } from "../index.mjs"
import {
  aeadSeal,
  buildRequestBodyAad,
  buildResponseEventAad,
  parseContextHeader,
} from "../src/watchtower.mjs"

// 私密事件取样会把事件名写进状态目录；用例不许碰用户真实的那一份。
process.env.DIA_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dia-test-state-"))

const PATH = "/claude/messages"

function frame(key, ctx, seq, event, payload) {
  const json = Buffer.from(JSON.stringify(payload), "utf8")
  const nonce = crypto.randomBytes(12)
  const sealed = aeadSeal(key, nonce, json, buildResponseEventAad(ctx, { path: PATH, seq, status: "200", event }))
  return `event: ${event}\ndata: ${Buffer.concat([nonce, sealed]).toString("base64")}\n\n`
}

/** 假 Dia：/key-exchange 给会话密钥；/claude/messages 验包、解密、回一条加密的流。 */
function fakeDia({ replyText = "你好，我是 Dia。", withToolCall = false } = {}) {
  const server = crypto.createECDH("prime256v1")
  server.generateKeys()
  const seen = { payload: null, headers: null, chatCalls: 0 }

  function serve(res, sse) {
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  }

  return {
    seen,
    transport: {
      async fetch(url, init) {
        if (url.endsWith("/key-exchange")) {
          const body = JSON.parse(init.body)
          const clientPub = Buffer.from(body.clientPublicKey, "base64")
          const shared = server.computeSecret(clientPub)
          // 服务端把 sessionKey 记在自己这边，用来解密我们随后的请求
          this.sessionKey = crypto.createHash("sha256").update(shared).digest()
          return new Response(
            JSON.stringify({
              result: {
                serverEphemeralPublicKey: server.getPublicKey().subarray(1).toString("base64"),
                encryptedSharedSecret: "kms-blob",
                scope: "chat",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }

        if (url.endsWith(PATH)) {
          seen.chatCalls += 1
          seen.headers = init.headers
          const ctx = parseContextHeader(init.headers["x-bcny-encryption-context"])
          const wire = Buffer.from(init.body)
          const nonce = wire.subarray(0, 12)
          const sealed = wire.subarray(12)
          const { aeadOpen } = await import("../src/watchtower.mjs")
          const plain = aeadOpen(this.sessionKey, nonce, sealed, buildRequestBodyAad(ctx, PATH))
          seen.payload = JSON.parse(plain.toString("utf8"))

          const text = withToolCall
            ? '\n<client_tool_call>{"name":"WebFetch","input":{"url":"https://example.com"}}</client_tool_call>\n'
            : replyText

          const sse =
            frame(this.sessionKey, ctx, 0, "message_start", {
              type: "message_start",
              message: { id: "msg_fake", model: seen.payload.model, usage: { input_tokens: 11, output_tokens: 0 } },
            }) +
            frame(this.sessionKey, ctx, 1, "session_metadata", { backend_hint: "aig-claude-bedrock" }) +
            frame(this.sessionKey, ctx, 2, "content_block_start", {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            }) +
            frame(this.sessionKey, ctx, 3, "content_block_delta", {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text },
            }) +
            frame(this.sessionKey, ctx, 4, "content_block_stop", { type: "content_block_stop", index: 0 }) +
            frame(this.sessionKey, ctx, 5, "message_delta", {
              type: "message_delta",
              delta: { stop_reason: "end_turn", stop_sequence: null },
              usage: { output_tokens: 7 },
            }) +
            frame(this.sessionKey, ctx, 6, "message_stop", { type: "message_stop" })
          return serve(null, sse)
        }

        throw new Error("unexpected url " + url)
      },
    },
  }
}

// 每个用例换一个 token：会话密钥按 token 缓存，复用 token 会拿到上一条假服务端的密钥
let tokenSeq = 0
const AUTH = async () => ({ access: `tok-${++tokenSeq}`, refresh: "rt", type: "oauth", accountId: "a@b.com" })

function reset() {
  _testing.resetRuntime()
}

async function chat(fake, body, { options } = {}) {
  const hooks = await DiaPlugin({ transport: fake.transport, magpie: { option: () => true }, ...options })
  const loader = await hooks.auth.loader(AUTH)
  const res = await loader.fetch("https://ai-service.diabrowser.engineering/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-session": "sess-9" },
    body: JSON.stringify(body),
  })
  return { res, text: await res.text(), hooks }
}

test("整条链路：换密钥 → 验包 → 解密 SSE → 转回 Anthropic 流", async () => {
  reset()
  const fake = fakeDia()
  const { res, text } = await chat(fake, {
    model: "claude-opus-5-5",
    max_tokens: 64,
    stream: true,
    messages: [{ role: "user", content: "hi" }],
  })

  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)

  // 请求侧：形状与头都对
  const payload = fake.seen.payload
  assert.equal(payload.model, "claude-opus-5-5")
  assert.equal(payload.anthropic_version, "vertex-2023-10-16")
  assert.equal(payload.feature, "clia")
  assert.equal(payload.stream, true)
  assert.equal(JSON.parse(payload.metadata.user_id).session_id, "sess-9")
  assert.equal(fake.seen.headers["x-bcny-encryption-context"].startsWith("v1:"), true)
  assert.equal(fake.seen.headers["x-server-data-encrypted"], "kms-blob")
  assert.match(fake.seen.headers["x-bcny-message-id"], /^[0-9A-F-]{36}$/)
  assert.equal(fake.seen.headers["X-Bcny-Session-Id"], "sess-9")

  // 响应侧：事件名、正文、私有事件被吃掉
  assert.match(text, /event: message_start/)
  assert.match(text, /event: content_block_delta/)
  assert.match(text, /你好，我是 Dia。/)
  assert.doesNotMatch(text, /session_metadata/, "上游私有事件不该透给客户端")
})

test("非流式请求也要给出合法的 message JSON", async () => {
  reset()
  const fake = fakeDia({ replyText: "非流式的回法" })
  const { text } = await chat(fake, {
    model: "claude-haiku-5-5",
    max_tokens: 32,
    stream: false,
    messages: [{ role: "user", content: "hi" }],
  })
  const message = JSON.parse(text)
  assert.equal(message.type, "message")
  assert.equal(message.role, "assistant")
  assert.deepEqual(message.content, [{ type: "text", text: "非流式的回法" }])
})

test("工具桥接：名单外的工具不进 tools，模型正文里的 client_tool_call 翻成 tool_use", async () => {
  reset()
  const fake = fakeDia({ withToolCall: true })
  const { text } = await chat(fake, {
    model: "claude-opus-5-5",
    max_tokens: 64,
    stream: true,
    system: "你是助手",
    messages: [{ role: "user", content: "抓个网页" }],
    tools: [
      { name: "Bash", input_schema: { type: "object" } },
      { name: "WebFetch", description: "抓网页", input_schema: { type: "object" } },
    ],
  })

  // 请求侧：只有白名单里的工具上去了，另一个写进了系统提示
  assert.deepEqual(fake.seen.payload.tools.map((t) => t.name), ["Bash"])
  assert.match(fake.seen.payload.system, /<client_tools>/)
  assert.match(fake.seen.payload.system, /WebFetch/)

  // 响应侧：合成流里有 tool_use，且没有把标签原文漏出去
  assert.match(text, /"type":"tool_use"/)
  assert.match(text, /"name":"WebFetch"/)
  assert.doesNotMatch(text, /client_tool_call/)
})

test("上游 401：把账号标成要重新登录，而不是默默失败", async () => {
  reset()
  const transport = {
    async fetch(url) {
      if (url.endsWith("/key-exchange")) {
        const server = crypto.createECDH("prime256v1")
        server.generateKeys()
        this.server = server
        return new Response(
          JSON.stringify({ result: { serverEphemeralPublicKey: server.getPublicKey().subarray(1).toString("base64"), encryptedSharedSecret: "k" } }),
          { status: 200 },
        )
      }
      return new Response("unauthorized", { status: 401 })
    },
  }
  const hooks = await DiaPlugin({ transport })
  const loader = await hooks.auth.loader(AUTH)
  const res = await loader.fetch("https://ai-service.diabrowser.engineering/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }], max_tokens: 8 }),
  })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("X-Magpie-Sign-In"), "expired")
})

test("上游 470：报 counterabuse，且不标成登录失效", async () => {
  reset()
  const transport = {
    async fetch(url) {
      if (url.endsWith("/key-exchange")) {
        const server = crypto.createECDH("prime256v1")
        server.generateKeys()
        return new Response(
          JSON.stringify({ result: { serverEphemeralPublicKey: server.getPublicKey().subarray(1).toString("base64"), encryptedSharedSecret: "k" } }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ error: { code: "counterabuse" } }), { status: 470 })
    },
  }
  const hooks = await DiaPlugin({ transport })
  const loader = await hooks.auth.loader(AUTH)
  const res = await loader.fetch("https://ai-service.diabrowser.engineering/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }], max_tokens: 8 }),
  })
  const body = await res.json()
  assert.equal(res.status, 470)
  assert.equal(body.error.code, "dia_counterabuse")
  assert.equal(res.headers.get("X-Magpie-Sign-In"), null)
})

test("未登录时不返回 loader（宿主自己报未登录），也不发任何请求", async () => {
  let called = 0
  const hooks = await DiaPlugin({ transport: { fetch: async () => { called += 1; return new Response("") } } })
  const loader = await hooks.auth.loader(async () => undefined)
  assert.deepEqual(loader, {})
  assert.equal(called, 0)
})

test("不认识的模型回 404：宿主只搁置这一个模型，不会把 provider 当坏掉", async () => {
  reset()
  const fake = fakeDia()
  const hooks = await DiaPlugin({ transport: fake.transport })
  const loader = await hooks.auth.loader(AUTH)
  const res = await loader.fetch("https://x/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "dia-not-a-model", messages: [{ role: "user", content: "hi" }], max_tokens: 8 }),
  })
  assert.equal(res.status, 404)
  const body = await res.json()
  assert.match(body.error.message, /没有这个模型/)
  assert.equal(body.model, "dia-not-a-model")
  assert.equal(body.error.model, "dia-not-a-model")
  assert.equal(res.headers.get("x-magpie-error-model"), "dia-not-a-model")
  assert.equal(fake.seen.chatCalls, 0, "不该把不认识的模型发到上游")
})

test("空 messages 回 400，不发请求", async () => {
  reset()
  const fake = fakeDia()
  const hooks = await DiaPlugin({ transport: fake.transport })
  const loader = await hooks.auth.loader(AUTH)
  const res = await loader.fetch("https://x/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5-5", messages: [], max_tokens: 8 }),
  })
  assert.equal(res.status, 400)
  assert.equal(fake.seen.chatCalls, 0)
  const body = await res.json()
  assert.equal(body.model, "claude-opus-5-5")
  assert.equal(res.headers.get("x-magpie-error-model"), "claude-opus-5-5")
})

test("max_tokens 超过模型上限时夹住，不交给上游去报 400", async () => {
  reset()
  const fake = fakeDia()
  await chat(fake, { model: "claude-haiku-5-5", max_tokens: 999_999, stream: true, messages: [{ role: "user", content: "hi" }] })
  assert.equal(fake.seen.payload.max_tokens, 8192, "haiku 的输出上限是 8192")
})

test("470 带 suspicious_activity：判成封号，不判成「等一会儿」", async () => {
  reset()
  const transport = {
    async fetch(url) {
      if (url.endsWith("/key-exchange")) {
        const server = crypto.createECDH("prime256v1")
        server.generateKeys()
        return new Response(
          JSON.stringify({ result: { serverEphemeralPublicKey: server.getPublicKey().subarray(1).toString("base64"), encryptedSharedSecret: "k" } }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ error: { code: "suspicious_activity" } }), { status: 470 })
    },
  }
  const hooks = await DiaPlugin({ transport })
  const loader = await hooks.auth.loader(AUTH)
  const res = await loader.fetch("https://x/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }], max_tokens: 8 }),
  })
  const body = await res.json()
  assert.equal(body.error.code, "dia_banned")
  // 文案不许把「可能封号」说成「一定封号」：本机装不了官方客户端（Dia 要 Win11），分辨不了
  assert.match(body.error.message, /可疑活动/)
  assert.match(body.error.message, /Win11|Mac/)
  assert.doesNotMatch(body.error.message, /被封禁/)
})

test("上游回 400 且错误体是密文：用户看到翻译后的话，不是 base64", async () => {
  reset()
  const server = crypto.createECDH("prime256v1")
  server.generateKeys()
  let key = null
  let ctxBuf = null
  const transport = {
    async fetch(url, init) {
      if (url.endsWith("/key-exchange")) {
        const shared = server.computeSecret(Buffer.from(JSON.parse(init.body).clientPublicKey, "base64"))
        key = crypto.createHash("sha256").update(shared).digest()
        return new Response(
          JSON.stringify({ result: { serverEphemeralPublicKey: server.getPublicKey().subarray(1).toString("base64"), encryptedSharedSecret: "k" } }),
          { status: 200 },
        )
      }
      ctxBuf = parseContextHeader(init.headers["x-bcny-encryption-context"])
      const payload = Buffer.from(JSON.stringify({ error: { message: "这个模型今天用完了" } }), "utf8")
      const nonce = crypto.randomBytes(12)
      const sealed = aeadSeal(key, nonce, payload, buildResponseEventAad(ctxBuf, { path: "/claude/messages", seq: 1, status: "400", event: "body" }))
      return new Response(Buffer.concat([nonce, sealed]).toString("base64"), { status: 400 })
    },
  }
  const hooks = await DiaPlugin({ transport })
  const loader = await hooks.auth.loader(AUTH)
  const res = await loader.fetch("https://x/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }], max_tokens: 8 }),
  })
  const body = await res.json()
  assert.equal(res.status, 400)
  assert.match(body.error.message, /这个模型今天用完了/)
  assert.doesNotMatch(body.error.message, /^[A-Za-z0-9+/=]{20,}$/, "不能把 base64 当错误信息")
  assert.equal(body.model, "claude-opus-5-5")
  assert.equal(res.headers.get("x-magpie-error-model"), "claude-opus-5-5")
})

test("上游 400/404/429 错误带模型 id：JSON 与 x-magpie-error-model 头", async () => {
  const cases = [
    [400, '{"error":{"message":"bad request"}}'],
    [404, "not found"],
    [429, "reached_token_limit"],
  ]
  for (const [status, errText] of cases) {
    reset()
    const server = crypto.createECDH("prime256v1")
    server.generateKeys()
    const transport = {
      async fetch(url) {
        if (url.endsWith("/key-exchange")) {
          return new Response(
            JSON.stringify({ result: { serverEphemeralPublicKey: server.getPublicKey().subarray(1).toString("base64"), encryptedSharedSecret: "k" } }),
            { status: 200 },
          )
        }
        return new Response(errText, { status })
      },
    }
    const hooks = await DiaPlugin({ transport })
    const loader = await hooks.auth.loader(AUTH)
    const res = await loader.fetch("https://x/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }], max_tokens: 8 }),
    })
    const body = await res.json()
    assert.equal(res.status, status, `${status}: HTTP 状态要原样`)
    assert.equal(body.model, "claude-opus-5-5", `${status}: 顶层 model`)
    assert.equal(body.error.model, "claude-opus-5-5", `${status}: error.model`)
    assert.equal(res.headers.get("x-magpie-error-model"), "claude-opus-5-5", `${status}: 响应头`)
  }
})
