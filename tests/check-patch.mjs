import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

// js-yaml 从两个地方找：插件自己的 node_modules（npm install 后），或本机 profile 的 node_modules。
function loadYaml() {
  const candidates = [
    new URL('../package.json', import.meta.url).href,
    join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules') + '/',
  ]
  for (const base of candidates) {
    try {
      return createRequire(base)('js-yaml')
    } catch {}
  }
  throw new Error('找不到 js-yaml：先在插件目录 npm install，或确认 ~/.dsh/profiles/desktop/node_modules 下有它')
}

const yaml = loadYaml()

const jsType = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  construct: (data) => 'JS(' + data + ')',
})
const schema = yaml.DEFAULT_SCHEMA.extend([jsType])

const doc = yaml.load(readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'), { schema })

let pass = 0
let fail = 0
const check = (name, condition, detail) => {
  if (condition) { pass += 1; return }
  fail += 1
  console.log('FAIL ' + name + ' :: ' + JSON.stringify(detail))
}

// 这个 bundle 只在宿主层插一行插件，不再定义预设。
check('one patch entry', doc.length === 1, doc.length)
const inserted = doc[0].insert
check('one plugin row', inserted.length === 1, inserted.length)
const row = inserted[0]
check('row id', row.id === 'ctx-manager', row.id)
check('row name', row.name === 'dsh-ctx-manager', row.name)
check('row 不带 config', row.config === undefined)

// 直接挂载默认描述，确认授权句与说明真的挂到了工具上——
// 只验代码里写了什么，验不出「写了但没接上」。
const { apply } = await import(new URL('../index.js', import.meta.url).href)
const mounted = []
apply(
  { tools: { register: (definition) => mounted.push(definition) }, effect: (fn) => fn(), on: () => () => {}, get: () => undefined },
  undefined,
)
const byName = (toolName) => mounted.find((definition) => definition.name === toolName)
check('工具共三个', mounted.length === 3, mounted.map((d) => d.name))
check('inspect 授权句在最前', byName('context_inspect').description.startsWith('你可以自行决定何时查看上下文'), byName('context_inspect').description.slice(0, 40))
check('edit 授权句在最前', byName('context_edit').description.startsWith('你可以自行决定何时改写上下文'), byName('context_edit').description.slice(0, 40))
check('room 授权句在最前', byName('context_room').description.startsWith('你可以自行决定何时进整理室'), byName('context_room').description.slice(0, 40))
check('inspect 说明挂上了', byName('context_inspect').description.includes('查看这个会话的上下文'))
check('edit 说明挂上了', byName('context_edit').description.includes('把当前上下文里的一段'))
check('room 说明挂上了', byName('context_room').description.includes('一段工作的容器'))

console.log(fail === 0 ? `PASS 全部 ${pass} 项` : `FAIL ${fail} 项，通过 ${pass} 项`)
process.exit(fail === 0 ? 0 : 1)
