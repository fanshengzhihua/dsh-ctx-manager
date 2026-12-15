import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

// js-yaml 是 devDependency；在仓库目录运行 npm install 后即可找到。
function loadYaml() {
  try {
    return createRequire(import.meta.url)('js-yaml')
  } catch {
    throw new Error('找不到 js-yaml：请先在仓库目录运行 npm install')
  }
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
check('公开版默认关闭整理室', row.config?.room?.enabled === false, row.config?.room)
check('公开版建议线 240000', row.config?.meter?.adviceLine === 240000, row.config?.meter)

// 直接挂载默认描述，确认内置描述真的挂到了工具上（全文与快照一致）——
// 只验代码里写了什么，验不出「写了但没接上」。
const { apply } = await import(new URL('../index.js', import.meta.url).href)
const defaults = JSON.parse(readFileSync(new URL('./default-prompts.json', import.meta.url), 'utf8'))
const mounted = []
apply(
  { tools: { register: (definition) => mounted.push(definition) }, effect: (fn) => fn(), on: () => () => {}, get: () => undefined },
  undefined,
)
const byName = (toolName) => mounted.find((definition) => definition.name === toolName)
check('工具共三个', mounted.length === 3, mounted.map((d) => d.name))
check('inspect 描述全文一致', byName('context_inspect').description === defaults.inspect, byName('context_inspect').description.slice(0, 40))
check('edit 描述全文一致', byName('context_edit').description === defaults.edit, byName('context_edit').description.slice(0, 40))
check('room 描述全文一致', byName('context_room').description === defaults.room, byName('context_room').description.slice(0, 40))
check('room note 说明全文一致', byName('context_room').parameters.properties.note.description === defaults.note, byName('context_room').parameters.properties.note.description)

console.log(fail === 0 ? `PASS 全部 ${pass} 项` : `FAIL ${fail} 项，通过 ${pass} 项`)
process.exit(fail === 0 ? 0 : 1)
