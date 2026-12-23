// 变异测试（最小版）：在临时副本里给源码注入小错误，确认对应用例真的会变红。
// 不联网、不改仓库文件；每个变异单独跑一个测试文件，退出码非 0 才算「被杀死」。
// 用法：node scripts/mutation-check.mjs
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dia-mutation-"))
fs.cpSync(root, temp, {
  recursive: true,
  filter: (src) => !/[\\/]\.git([\\/]|$)/.test(src) && !/[\\/]node_modules([\\/]|$)/.test(src),
})

const MUTATIONS = [
  {
    name: "470 分类退化成永远 counterabuse",
    file: "src/errors.mjs",
    from: 'if (low.includes("counterabuse")) return "counterabuse"',
    to: 'if (low.includes("counterabuse")) return "banned"',
    test: "tests/errors.test.mjs",
  },
  {
    name: "counterabuse 冷却时长改成 1 毫秒",
    file: "src/brake.mjs",
    from: "counterabuse: 10 * 60_000,",
    to: "counterabuse: 1,",
    test: "tests/brake.test.mjs",
  },
  {
    name: "请求体 anthropic_version 写错",
    file: "src/client.mjs",
    from: 'anthropic_version: "vertex-2023-10-16"',
    to: 'anthropic_version: "vertex-1999-01-01"',
    test: "tests/client.test.mjs",
  },
  {
    name: "额度候选路径默认重新扇出",
    file: "src/usage.mjs",
    from: "legacyFallback = process.env.DIA_USAGE_LEGACY_FALLBACK === \"1\",",
    to: "legacyFallback = true,",
    test: "tests/usage.test.mjs",
  },
  {
    name: "空回合不再补合法收尾",
    file: "index.mjs",
    from: "if (wantedStream && !rewriter && emptyTurn) {",
    to: "if (false && wantedStream && !rewriter && emptyTurn) {",
    test: "tests/empty-turn.test.mjs",
  },
  {
    name: "空回合被当成熔断信号（tripChatBrake）",
    file: "index.mjs",
    from: "const emptyTurn = classifyEmptyTurn(collected, decryptor.sessionMeta)",
    to: "const emptyTurn = classifyEmptyTurn(collected, decryptor.sessionMeta); if (emptyTurn) tripChatBrake(accountKeyFor(fresh), \"blocked\")",
    test: "tests/empty-turn.test.mjs",
  },
]

let survived = 0
for (const m of MUTATIONS) {
  const target = path.join(temp, m.file)
  const original = fs.readFileSync(target, "utf8")
  if (!original.includes(m.from)) {
    console.log(`SKIP ${m.name}（找不到锚点）`)
    continue
  }
  fs.writeFileSync(target, original.replace(m.from, m.to))
  const r = spawnSync(process.execPath, ["--test", m.test], { cwd: temp, encoding: "utf8", timeout: 60_000 })
  const killed = r.status !== 0
  if (!killed) survived += 1
  console.log(`${killed ? "KILLED" : "SURVIVED"}  ${m.name} -> ${m.test} (exit ${r.status})`)
  fs.writeFileSync(target, original)
}

try {
  fs.rmSync(temp, { recursive: true, force: true })
} catch {
  // 临时目录删不掉不影响结论
}
console.log(`变异测试完成：${MUTATIONS.length - survived}/${MUTATIONS.length} 被用例杀死`)
process.exit(survived === 0 ? 0 : 1)
