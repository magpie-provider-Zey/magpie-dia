// 故障注入：不测「正常路径」，专门喂坏数据。
// 这些场景在真实网络里都会出现，而它们出错的方式通常是**静默**的（界面一直转圈、内容重复、少一段）。
import assert from "node:assert/strict"
import test from "node:test"

import { classifySessionMetadata, createSseDecryptor } from "../src/client.mjs"
import { createBridgeRewriter } from "../src/bridge-stream.mjs"
import { aeadSeal, buildResponseEventAad } from "../src/watchtower.mjs"

const KEY = Buffer.alloc(32, 3)
const CTX = Buffer.from("0123456789abcdef", "utf8")
const PATH = "/claude/messages"

function frame(seq, event, payload, { key = KEY, eol = "\n" } = {}) {
  const json = Buffer.from(JSON.stringify(payload), "utf8")
  const nonce = Buffer.from(String(seq).padStart(12, "0"), "utf8")
  const sealed = aeadSeal(key, nonce, json, buildResponseEventAad(CTX, { path: PATH, seq, status: "200", event }))
  return `event: ${event}${eol}data: ${Buffer.concat([nonce, sealed]).toString("base64")}${eol}${eol}`
}

const textDelta = (t) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } })

test("上游在帧中间断掉：不抛、不吐半帧，收尾仍合法", () => {
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const full = frame(0, "message_start", { type: "message_start" }) + frame(1, "content_block_delta", textDelta("hello"))
  const out = d.push(full.slice(0, full.length - 10)) // 砍掉尾部
  assert.equal(out.length, 1, "完整的那帧照常出")
  assert.equal(out[0].event, "message_start")
  // 半帧留在缓冲里，不产生任何事件（也不能当明文透出去）
  assert.equal(d.push("").length, 0)
})

test("缺一个 seq：后面全解不开，但只记账、不崩、不吐垃圾", () => {
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  d.push(frame(0, "message_start", { type: "message_start" }))
  // 跳过 seq=1，直接给 seq=2 的帧（上游丢帧时就是这个样子）
  const out = d.push(frame(2, "content_block_delta", textDelta("x")))
  assert.equal(out.length, 0, "顺序对不上就不该硬解")
  assert.ok(d.dropped >= 1, "必须记账，而不是假装没发生")
})

test("seq 乱序：严格丢帧、不硬解、不崩（这是设计，不是缺陷）", () => {
  // seq 是 AAD 的一部分，顺序错了就解不开；解密器仍然为每一条 data 消耗一个 seq，
  // 所以乱序之后不会「自动对齐」—— 宁可丢，也不要吐半截乱码。
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  assert.equal(d.push(frame(1, "content_block_delta", textDelta("b"))).length, 0)
  assert.equal(d.push(frame(2, "content_block_delta", textDelta("c"))).length, 0)
  assert.equal(d.dropped, 2)
  // 计数器此时停在 2：上游若从这里继续（seq=2），仍然解得开，不会因为前面乱了就永久失能
  assert.equal(d.push(frame(2, "content_block_delta", textDelta("d"))).length, 1)
})

test("单帧正文 1MB 也能解（不分片爆栈、不截断）", () => {
  const big = "x".repeat(1024 * 1024)
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const out = d.push(frame(0, "content_block_delta", textDelta(big)))
  assert.equal(out.length, 1)
  assert.equal(JSON.parse(out[0].json).delta.text.length, big.length)
})

test("注释行、空行、CRLF 混在一起：照样认帧", () => {
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const mixed = ": ping\r\n\r\n" + frame(0, "message_start", { type: "message_start" }, { eol: "\r\n" }) + "\r\n"
  const out = d.push(mixed)
  assert.equal(out.length, 1)
  assert.equal(out[0].event, "message_start")
})

test("上游中途发 error 事件：明文透传，不吞", () => {
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  const out = d.push('event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n')
  assert.equal(out.length, 1)
  assert.equal(JSON.parse(out[0].json).error.type, "overloaded_error")
})

test("桥接改写器：上游断在标签中间，收尾把字吐出去而不是丢掉", () => {
  const rw = createBridgeRewriter()
  rw.push({ event: "message_start", json: JSON.stringify({ message: { id: "m" } }) })
  rw.push({ event: "content_block_delta", json: JSON.stringify(textDelta("前<client_tool_call>{\"name\":\"Ba")) })
  const tail = rw.finish().join("")
  assert.match(tail, /message_stop/, "收尾帧必须有")
  assert.match(tail, /text_delta/, "半截标签要当文本发出去")
  assert.doesNotMatch(tail, /"type":"tool_use"/, "没凑齐标签就不能编一个调用")
})

test("桥接改写器：正文里出现类似标签的普通文本（不闭合）不该被吃掉", () => {
  const rw = createBridgeRewriter()
  rw.push({ event: "message_start", json: JSON.stringify({ message: { id: "m" } }) })
  rw.push({ event: "content_block_delta", json: JSON.stringify(textDelta("代码里写 <client_tool_call 是标签开头")) })
  const out = rw.push({ event: "content_block_delta", json: JSON.stringify(textDelta("，这里只是说明")) }).join("") + rw.finish().join("")
  const texts = [...out.matchAll(/"text":"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`)).join("")
  assert.match(texts, /这里只是说明/)
})

// ── session_metadata 摘要分类（空回合 taint 判定） ─────────────────────

test("classifySessionMetadata：带 accumulated_risk 且有关键字段 → risk=true 并抽出摘要", () => {
  const a = classifySessionMetadata(
    JSON.stringify({
      backend_hint: "aig-claude-bedrock-very-long-backend-name",
      accumulated_risk: {
        last_processed_msg_index: 4,
        restriction_sources: { "destructive:true": ["taint_any_destructive"] },
        allowed_tools_state: { arbitrary_execution: { constrained: 1 } },
        secret_extra: "不改进日志的东西",
      },
    }),
  )
  assert.equal(a.present, true)
  assert.equal(a.risk, true)
  assert.equal(a.lastProcessedIndex, 4)
  assert.equal(a.backend.length, 32, "backend_hint 只留前 32 字")
  assert.equal(a.backend, "aig-claude-bedrock-very-long-bac")
  assert.equal("accumulated_risk" in a, false, "返回值里不带原文")

  // 单靠 allowed_tools_state 里的计数 > 0 也判 risk
  assert.equal(classifySessionMetadata({ accumulated_risk: { allowed_tools_state: { Bash: true } } }).risk, true)
  assert.equal(classifySessionMetadata({ accumulated_risk: { allowed_tools_state: { arbitrary_execution: { constrained: 1 } } } }).risk, true)
  // 单靠 restriction_sources 里有非空限制也判 risk
  assert.equal(classifySessionMetadata({ accumulated_risk: { restriction_sources: { "destructive:true": ["taint_any_destructive"] } } }).risk, true)
  assert.equal(classifySessionMetadata({ accumulated_risk: { restriction_sources: { p: "x" } } }).risk, true)
})

test("classifySessionMetadata：没有 accumulated_risk / 全 0 健康样本 / 只有进度字段 → risk=false", () => {
  assert.deepEqual(classifySessionMetadata({ backend_hint: "b" }), {
    present: true,
    risk: false,
    lastProcessedIndex: null,
    backend: "b",
  })
  assert.equal(classifySessionMetadata({ accumulated_risk: {} }).risk, false)
  assert.equal(classifySessionMetadata({ accumulated_risk: null }).risk, false)
  assert.equal(classifySessionMetadata({ accumulated_risk: { allowed_tools_state: {} } }).risk, false)
  assert.equal(classifySessionMetadata({ accumulated_risk: { restriction_sources: {} } }).risk, false)
  assert.equal(classifySessionMetadata({ accumulated_risk: { restriction_sources: { p: [] } } }).risk, false, "空数组不算")
  // issue #1 的排除实验：健康样本 allowed_tools_state 全 0，多字段但无风险 → metadata-plain
  const healthy = classifySessionMetadata({
    backend_hint: "aig-claude-bedrock",
    accumulated_risk: {
      allowed_tools_state: {
        arbitrary_execution: { constrained: 0 },
        destructive: { true: 0 },
        untrusted_destination_exfil: { direct: 0, indirect: 0 },
      },
      restriction_sources: {},
      dlp_token_window: 9,
      url_trust_state: {},
      last_processed_msg_index: 3,
    },
  })
  assert.equal(healthy.present, true)
  assert.equal(healthy.risk, false, "全 0 的健康统计不是 taint")
  assert.equal(healthy.lastProcessedIndex, 3)
  assert.equal(classifySessionMetadata({ accumulated_risk: { last_processed_msg_index: 3, url_trust_state: {} } }).risk, false, "只有进度字段不算")
  assert.equal(classifySessionMetadata({ accumulated_risk: { last_processed_msg_index: "3", x: 1 } }).risk, false)
  assert.equal(classifySessionMetadata({ accumulated_risk: { last_processed_msg_index: Infinity, x: 1 } }).risk, false)
  assert.equal(classifySessionMetadata({ accumulated_risk: { last_processed_msg_index: NaN, x: 1 } }).risk, false)
  assert.equal(classifySessionMetadata({ accumulated_risk: [] }).risk, false, "数组不是对象")
  assert.equal(classifySessionMetadata({ backend_hint: 123 }).backend, "")
  // 数字 0 是合法的有限数，不能被当成「没有」
  assert.equal(classifySessionMetadata({ accumulated_risk: { last_processed_msg_index: 0 } }).lastProcessedIndex, 0)
})

test("classifySessionMetadata：坏 JSON / 非对象不抛，present=false", () => {
  const bad = { present: false, risk: false, lastProcessedIndex: null, backend: "" }
  for (const input of ["{oops", "", null, undefined, "null", "123", "[]", 42, JSON.stringify([1, 2]), JSON.stringify("str")]) {
    assert.deepEqual(classifySessionMetadata(input), bad, `输入 ${JSON.stringify(input)} 应返回 present=false`)
  }
})

test("classifySessionMetadata：非 session_metadata 事件在解密器里不留摘要；session_metadata 只留摘要", () => {
  const d = createSseDecryptor({ sessionKey: KEY, context: CTX, path: PATH })
  // subagent_metadata / safety_check_result 也是丢弃事件，但不能被当成 session_metadata
  d.push(frame(0, "subagent_metadata", { backend_hint: "x", accumulated_risk: { allowed_tools_state: { a: 1 } } }))
  d.push(frame(1, "safety_check_result", { result: "allowed", backend_hint: "y" }))
  assert.deepEqual(d.sessionMeta, [], "非 session_metadata 不记摘要")

  const out = d.push(
    frame(2, "session_metadata", { backend_hint: "b1", accumulated_risk: { restriction_sources: { p: 1 } } }) +
      frame(3, "session_metadata", "不是对象" ),
  )
  assert.equal(out.length, 0, "session_metadata 仍然不进 out 流")
  assert.equal(d.sessionMeta.length, 2)
  assert.deepEqual(d.sessionMeta[0], { present: true, risk: true, lastProcessedIndex: null, backend: "b1" })
  assert.equal(d.sessionMeta[1].present, false, "坏元数据记成 present=false，不崩")
  assert.equal(JSON.stringify(d.sessionMeta).includes("restriction_sources"), false, "摘要里不带原文")
})
