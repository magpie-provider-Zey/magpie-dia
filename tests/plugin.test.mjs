import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { DiaPlugin } from "../index.mjs"
import { MODELS } from "../src/constants.mjs"
import { buildPayload } from "../src/client.mjs"

// 续期冷却会写进状态目录；用例不许碰用户真实的那一份。
process.env.DIA_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dia-test-state-"))

const hooks = await DiaPlugin({})

test("入口只导出一个插件工厂，钩子齐全", () => {
  assert.equal(typeof DiaPlugin, "function")
  for (const key of ["config", "auth", "provider", "chat.headers"]) {
    assert.ok(hooks[key], `缺 ${key}`)
  }
  assert.equal(typeof hooks.auth.refresh, "function")
  assert.equal(typeof hooks.auth.loader, "function")
  assert.equal(typeof hooks.auth.usage, "function")
  assert.equal(typeof hooks.provider.models, "function")
})

test("config 钩子：@ai-sdk/anthropic + 静态模型，未登录也有 7 个", () => {
  const cfg = {}
  hooks.config(cfg)
  const provider = cfg.provider.dia
  assert.equal(provider.npm, "@ai-sdk/anthropic")
  assert.equal(provider.api, "https://ai-service.diabrowser.engineering")
  assert.equal(provider.name, "Dia")
  const ids = Object.keys(provider.models)
  assert.equal(ids.length, 7)
  assert.ok(ids.includes("claude-opus-5-5"))
  const model = provider.models["claude-opus-5-5"]
  assert.equal(model.tool_call, true, "config 钩子里是 tool_call，带下划线")
  assert.deepEqual(model.modalities.input, ["text", "image"])
  // 芯片上的「200K」标记来自这里：config 表漏了 limit，芯片就只剩名字
  for (const [id, entry] of Object.entries(provider.models)) {
    assert.ok(entry.limit, `${id}: config 钩子里缺 limit`)
    assert.ok(entry.limit.context > 0, `${id}: limit.context 必须是正数`)
    assert.ok(entry.limit.output > 0, `${id}: limit.output 必须是正数`)
    // 芯片上的「200K」灰标签：宿主自己只给 ≥1M 的模型画上下文徽章，
    // 200K 得靠插件给的 tag（host.js 的 tagOf：≤16 字，超了静默截断）
    assert.equal(entry.tag, "200K", `${id}: tag 不对`)
    assert.ok([...entry.tag].length <= 16, `${id}: tag 超过 16 字会被宿主截断`)
  }
  // 卡片右上角的官网链接来自 package.json 的 magpie.providers.dia.website
  assert.equal(provider.website, "https://www.diabrowser.com/forwork")
})

test("config 钩子不覆盖宿主已经写好的 website", () => {
  const cfg = { provider: { dia: { website: "https://example.org/x" } } }
  hooks.config(cfg)
  assert.equal(cfg.provider.dia.website, "https://example.org/x")
})

test("config 钩子不覆盖宿主已有的同名字段", () => {
  const cfg = { provider: { dia: { name: "我的 Dia" } } }
  hooks.config(cfg)
  assert.equal(cfg.provider.dia.name, "我的 Dia")
  assert.ok(Object.keys(cfg.provider.dia.models).length > 0)
})

test("provider.models 的每条都有 capabilities 五个模态布尔（漏了会静默误判）", async () => {
  const catalog = await hooks.provider.models({}, {})
  for (const [id, model] of Object.entries(catalog)) {
    assert.equal(model.id, id)
    assert.equal(typeof model.capabilities.input.image, "boolean", `${id} 的 image 必须是布尔`)
    assert.equal(typeof model.capabilities.input.audio, "boolean")
    assert.equal(typeof model.capabilities.toolcall, "boolean")
    assert.equal(model.api.npm, "@ai-sdk/anthropic")
    assert.ok(model.limit.context > 0)
    assert.equal(model.tag, "200K", `${id}: 目录里的模型也要带 tag`)
  }
})

test("模型目录：公开 id 与发上游的 id 一一相同，7 个模型都声明 reasoning", async () => {
  const cfg = {}
  hooks.config(cfg)
  const catalog = await hooks.provider.models({}, {})
  assert.deepEqual(Object.keys(catalog).sort(), MODELS.map((m) => m.id).sort())
  for (const model of MODELS) {
    // 公开 id 就是发给上游的 id：api.id、payload.model 都不做别名映射
    assert.equal(catalog[model.id].api.id, model.id, `${model.id}: api.id 必须等于公开 id`)
    const payload = buildPayload({ model: model.id, messages: [] }, { model: model.id, deviceId: "d", sessionId: "s" })
    assert.equal(payload.model, model.id, `${model.id}: 请求体里的上游模型 id 被改了`)
    // claude-haiku-5-5 在 2026-12-09 真对话里回过 thinking + 正文，能力位不能写死 false
    assert.equal(cfg.provider.dia.models[model.id].reasoning, true, `${model.id}: config 钩子 reasoning`)
    assert.equal(catalog[model.id].capabilities.reasoning, true, `${model.id}: provider.models reasoning`)
  }
})

test("登录方式：第一个完全不问宿主，后两个各自带 prompts", () => {
  assert.ok(Array.isArray(hooks.auth.methods))
  assert.equal(hooks.auth.methods.length, 3)

  // 第一个是「点一下就弹窗，邮箱在窗口里填」—— 它不需要宿主问任何问题，
  // 所以 prompts 为空是**故意的**（authorize 收到 undefined 也没关系）。
  const browser = hooks.auth.methods[0]
  assert.match(browser.label, /浏览器授权登录/)
  assert.deepEqual(browser.prompts, [])
  assert.equal(typeof browser.authorize, "function")

  // 后两个是备用路径，用户要在宿主的对话框里填东西，prompts 必须非空
  for (const method of hooks.auth.methods.slice(1)) {
    assert.ok(Array.isArray(method.prompts) && method.prompts.length > 0, `${method.label} 缺少 prompts`)
    for (const prompt of method.prompts) {
      assert.ok(prompt.key)
      assert.ok(prompt.message)
    }
  }
})

test("不开任何插件开关：修正项是行为，不是用户偏好", () => {
  // 真浏览器通道 / 工具过滤 / 工具桥接 都是「不这么做就坏」的东西，
  // 露成开关只会让用户把它关掉然后怪插件。所以 auth.options 必须不存在。
  assert.equal(hooks.auth.options, undefined)
})

test("未登录时 usage 说「未登录」，不抛也不编数", async () => {
  const result = await hooks.auth.usage(async () => undefined)
  assert.equal(result.error, "未登录")
  assert.deepEqual(result.windows, [])
})

test("没有 refresh token 时 refresh 返回 undefined（expires 为 0 永不续期）", async () => {
  assert.equal(await hooks.auth.refresh({ access: "a", refresh: "" }), undefined)
})

test("loader 在未登录时不返回任何东西，让宿主自己报未登录", async () => {
  assert.deepEqual(await hooks.auth.loader(async () => undefined), {})
})

test("loader 登录后给 baseURL + fetch，且 fetch 是函数", async () => {
  const result = await hooks.auth.loader(async () => ({ access: "tok", type: "oauth" }))
  assert.equal(result.baseURL, "https://ai-service.diabrowser.engineering")
  assert.equal(result.apiKey, "tok")
  assert.equal(typeof result.fetch, "function")
})

test("chat.headers 只对自己的 provider 生效，并把 session 写进头", async () => {
  const output = { headers: {} }
  await hooks["chat.headers"]({ model: { providerID: "dia" }, sessionID: "sess-1" }, output)
  assert.equal(output.headers["x-magpie-session"], "sess-1")

  const other = { headers: {} }
  await hooks["chat.headers"]({ model: { providerID: "openai" }, sessionID: "sess-1" }, other)
  assert.deepEqual(other.headers, {})

  const noSession = { headers: {} }
  await hooks["chat.headers"]({ model: { providerID: "dia" } }, noSession)
  assert.deepEqual(noSession.headers, {})
})

test("续期撞上 403 就进冷却：冷却期内不再发请求，也不会再去拉浏览器", async () => {
  const { _testing } = await import("../index.mjs")
  _testing.resetRuntime()
  let calls = 0
  const transport = {
    async fetch() {
      calls += 1
      return new Response("cloudflare attention required", { status: 403 })
    },
  }
  const plugin = await DiaPlugin({ transport })
  const auth = { access: "a", refresh: "r", accountId: "who@example.invalid" }
  await assert.rejects(() => plugin.auth.refresh(auth), (err) => {
    assert.equal(err.code, "dia_blocked")
    return true
  })
  assert.equal(calls, 1)
  await assert.rejects(() => plugin.auth.refresh(auth), (err) => {
    assert.match(err.message, /403|出口/)
    return true
  })
  assert.equal(calls, 1, "冷却期内一个字节都不该发出去")
  _testing.resetRuntime()
})

test("换一个新号不会被旧号的冷却挡住：冷却按账号分开记", async () => {
  const { _testing } = await import("../index.mjs")
  _testing.resetRuntime()
  let calls = 0
  const transport = {
    async fetch() {
      calls += 1
      return new Response("cloudflare attention required", { status: 403 })
    },
  }
  const plugin = await DiaPlugin({ transport })
  await assert.rejects(() => plugin.auth.refresh({ access: "a", refresh: "OLD-TOKEN" }))
  assert.equal(calls, 1)
  // 旧号还在冷却里
  await assert.rejects(() => plugin.auth.refresh({ access: "a", refresh: "OLD-TOKEN" }))
  assert.equal(calls, 1)
  // 新号应当照常去试一次，不被旧号的冷却连坐
  await assert.rejects(() => plugin.auth.refresh({ access: "b", refresh: "NEW-TOKEN" }))
  assert.equal(calls, 2, "新号要能发出去")
  _testing.resetRuntime()
})
