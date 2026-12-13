// 检查《地图.md》里反引号中的符号是否还存在于 index.js。
// 只认「纯标识符」（字母/数字/下划线/$，字母或下划线或 $ 开头）：
// 带路径、点、横线、空格的反引号内容（如 `scripts/check-map.mjs`）不是符号，跳过。
import { readFileSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "..")
const map = readFileSync(resolve(root, "地图.md"), "utf8")
const code = readFileSync(resolve(root, "index.js"), "utf8")

const symbols = [...new Set([...map.matchAll(/`([A-Za-z_$][A-Za-z0-9_$]*)`/g)].map((m) => m[1]))]
const missing = symbols.filter((s) => {
  const pattern = new RegExp(`\\b${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`)
  return !pattern.test(code)
})

console.log(`符号 ${symbols.length} 个，缺失 ${missing.length} 个`)
if (missing.length) {
  console.log("缺失：", missing.join(", "))
  process.exitCode = 1
}
