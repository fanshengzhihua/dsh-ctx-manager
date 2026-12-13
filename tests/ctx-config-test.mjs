/** 验证 dsh-ctx-manager 的提示词覆盖：传 config 生效、不传回落、坏值不崩。 */
const { apply } = await import(new URL('../index.js', import.meta.url).href)

let pass = 0
let fail = 0
function check(name, condition, detail) {
  if (condition) { pass += 1; return }
  fail += 1
  console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)))
}

function mount(config) {
  const defs = []
  const ctx = {
    tools: { register(def) { defs.push(def) } },
    effect(fn) { fn() },
    on() { return () => {} },
    get() { return undefined },
  }
  apply(ctx, config)
  return defs
}

// 1. 不传 config：沿用代码里的中文默认
const plain = mount(undefined)
check('plain: context tools first', JSON.stringify(plain.slice(0, 3).map((d) => d.name)) === JSON.stringify(['context_inspect', 'context_edit', 'context_room']), plain.map((d) => d.name))
check('plain: inspect default', plain[0].description.includes('查看这个会话的上下文'), plain[0].description.slice(0, 40))
check('plain: edit default', plain[1].description.includes('把当前上下文里的一段或多段'), plain[1].description.slice(0, 40))
check('plain: room default', plain[2].description.includes('一段工作的容器'), plain[2].description.slice(0, 40))
check('plain: view default', plain[0].parameters.properties.view.description === '选哪种视图，默认 structure。')
check('plain: edits default', plain[1].parameters.properties.edits.description.startsWith('要换的区间'), plain[1].parameters.properties.edits.description.slice(0, 40))
check('plain: room required', JSON.stringify(plain[2].parameters.required) === JSON.stringify(['action']))
check('plain: room enum', JSON.stringify(plain[2].parameters.properties.action.enum) === JSON.stringify(['start', 'end', 'cancel', 'move']), plain[2].parameters.properties.action.enum)

// 2. 传 config：描述与参数说明被覆盖，未覆盖的保持默认
const custom = mount({
  inspect: { description: '查说明', parameters: { view: '视图说明', from: '' } },
  edit: { description: '改说明', parameters: { edits: '区间说明' } },
  room: { description: '整理说明', parameters: { note: '痕迹说明' } },
})
check('custom: inspect description', custom[0].description === '查说明')
check('custom: edit description', custom[1].description === '改说明')
check('custom: room description', custom[2].description === '整理说明')
check('custom: view overridden', custom[0].parameters.properties.view.description === '视图说明')
check('custom: from kept default (empty string)', custom[0].parameters.properties.from.description.startsWith('range 的起始 seq'), custom[0].parameters.properties.from.description)
check('custom: q kept default', custom[0].parameters.properties.q.description === '搜索词，view=search 时必填（工具参数和推理也算正文）。')
check('custom: edits overridden', custom[1].parameters.properties.edits.description === '区间说明')
check('custom: room note overridden', custom[2].parameters.properties.note.description === '痕迹说明')
check('custom: required kept', JSON.stringify(custom[1].parameters.required) === JSON.stringify(['edits']))
check('custom: view enum kept', JSON.stringify(custom[0].parameters.properties.view.enum) === JSON.stringify(['structure', 'range', 'search', 'past']))

// 3. 坏值：数字 / null / 数组 一律回落，不抛
const bad = mount({ inspect: { description: 42, parameters: { view: null, from: ['x'] } }, edit: 'nope', room: { description: 0, parameters: { note: [] } } })
check('bad: inspect falls back', bad[0].description.includes('查看这个会话的上下文'))
check('bad: edit falls back', bad[1].description.includes('把当前上下文里的一段或多段'))
check('bad: room falls back', bad[2].description.includes('一段工作的容器'))
check('bad: view falls back', bad[0].parameters.properties.view.description === '选哪种视图，默认 structure。')
check('bad: from falls back', bad[0].parameters.properties.from.description.startsWith('range 的起始 seq'))
check('bad: room note falls back', bad[2].parameters.properties.note.description.startsWith('end 用'), bad[2].parameters.properties.note.description)

// 4. 覆盖不改变工具名、参数集合
const names = custom.slice(0, 3).map((d) => d.name)
check('names unchanged', JSON.stringify(names) === JSON.stringify(['context_inspect', 'context_edit', 'context_room']))
check('inspect property set unchanged', JSON.stringify(Object.keys(custom[0].parameters.properties)) === JSON.stringify(['view', 'from', 'to', 'q', 'lines']))
check('edit property set unchanged', JSON.stringify(Object.keys(custom[1].parameters.properties)) === JSON.stringify(['edits']))
check('room property set unchanged', JSON.stringify(Object.keys(custom[2].parameters.properties)) === JSON.stringify(['action', 'note', 'from']))

// 5. 工具总数：记忆库删掉之后只剩上下文三件
check('three tools in total', plain.length === 3, plain.length)

console.log(fail === 0 ? `PASS 全部 ${pass} 项` : `FAIL ${fail} 项，通过 ${pass} 项`)
process.exit(fail === 0 ? 0 : 1)
