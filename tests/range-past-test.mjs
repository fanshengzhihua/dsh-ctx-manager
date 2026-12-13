/** 离线验证 range 的空区间解释，以及 past 的全文模式。 */
import { pathToFileURL } from 'node:url'

const mod = await import(new URL('../index.js', import.meta.url).href)

const SHADOWED = '第一段\n第二段\n' + '甲'.repeat(120) + '\n末段'
const events = new Map([
  [0, { type: 'system/message', seq: 0, data: { message: { content: [{ type: 'text', text: '系统提示' }] } } }],
  [1, { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '帮我看看那个东西' }], source: { kind: 'user' } } }],
  [2, { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'tool-call', id: 'x', name: '旧工具' }] } } }],
  [3, { type: 'tool/result', seq: 3, data: { message: { content: [{ type: 'text', text: SHADOWED }] } } }],
  [4, { type: 'user/message', seq: 4, data: { content: [{ type: 'text', text: '继续说下去' }], source: { kind: 'user' } } }],
  [8, { type: 'user/message', seq: 8, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, data: { content: [{ type: 'text', text: '[已压] 一次工具调用' }], source: { kind: 'ctx-manager-edit' } } }],
])

const appends = []
const session = {
  seq: 9,
  surface: { nodes: [0, 1, 4, 8], replaceGeneration: 1 },
  eventAt(seq) {
    return events.get(seq)
  },
  append(type, data, options) {
    if (Array.isArray(type)) {
      for (const [memberType, memberData, memberOptions] of type) appends.push({ type: memberType, data: memberData, options: memberOptions })
      return []
    }
    appends.push({ type, data, options })
  },
}

let measurementOverride = null
const meter = {
  measure() {
    if (measurementOverride) return measurementOverride
    return { totalTokens: 100, surfaceTokens: 80, nodes: [0, 1, 4, 8].map((seq) => ({ seq, tokens: 20 })) }
  },
  contextPressure() {
    // 真实语义：服务商没报过用量时没有 pressureTokens。
    const baseline = measurementOverride && measurementOverride.baseline
    const usage = baseline && baseline.kind === 'usage' ? baseline.usage : undefined
    return usage
      ? { pressureTokens: numberOrZero(usage.inputTokens) + numberOrZero(usage.cacheReadTokens) + numberOrZero(usage.cacheWriteTokens), contextWindow: 1048576 }
      : { contextWindow: 1048576 }
  },
}

const registered = new Map()
const ctx = {
  tools: { register: (definition) => registered.set(definition.name, definition) },
  get: (name) => (name === 'tokenMeter' ? meter : undefined),
  effect(fn) {
    fn()
  },
  on() {
    return () => {}
  },
}
mod.apply(ctx)

const tool = registered.get('context_inspect')
const results = []
function check(label, ok, detail) {
  results.push({ label, ok: Boolean(ok), detail: detail === undefined ? '' : String(detail) })
}
async function inspect(args, useSession = session) {
  return (await tool.execute(args, { agent: { id: 's1', session: useSession } })).text
}

// 1. from 指向一个被替换拿走的节点
let out = await inspect({ view: 'range', from: 2, to: 3 })
check('range 说清这个 seq 是被哪次替换拿走的', out.includes('replace @ 8') && out.includes('被'), out)
check('range 说明原文去哪读', out.includes('view=past'), out)

// 2. from 指向一个日志里根本没有的 seq——不能再和上面印成同一句
out = await inspect({ view: 'range', from: 999900, to: 999999 })
check('range 对不存在的 seq 不说被遮蔽', !out.includes('被 replace'), out)
check('range 说日志里没有这条事件', out.includes('日志里也没有这条事件'), out)
check('range 报出会话真实的 seq 上限', out.includes('seq 只到 9'), out)

// 2b. from 是负数：从尾部数
out = await inspect({ view: 'range', from: -2 })
check('range 支持从尾部数', out.includes('#4') && out.includes('#8') && !out.includes('#0') && out.includes('表面第 3..4 条'), out)
out = await inspect({ view: 'range', from: 1, to: -1 })
check('range 拒绝 to 负数', out.includes('to 不能是负数'), out)
let pastNeg
try {
  await inspect({ view: 'past', from: -2 })
} catch (error) {
  pastNeg = error.message
}
check('past 拒绝负数', pastNeg !== undefined && pastNeg.includes('不能是负数'), pastNeg)

// 3. from 在日志里，但那个事件从来不是表面节点
const withStep = new Map(events)
withStep.set(6, { type: 'step/start', seq: 6, data: { turn: 1, step: 1 } })
const stepSession = { seq: 9, surface: { nodes: [0, 1, 4, 8], replaceGeneration: 1 }, eventAt: (seq) => withStep.get(seq) }
out = await inspect({ view: 'range', from: 6, to: 6 }, stepSession)
check('range 说清「在日志里但不在表面上」', out.includes('从来不是表面节点') && out.includes('step/start'), out)

// 4. past 不带区间：目录 + 预览
out = await inspect({ view: 'past' })
check('past 不带区间仍是目录', out.includes('replace @ seq 8'), out)
check('past 不带区间说明怎么读全文', out.includes('带上 from/to') && out.includes('读全文'), out)
check('past 不带区间只给预览（末段看不到）', !out.includes('末段'), out)

// 5. past 带区间：全文
out = await inspect({ view: 'past', from: 2, to: 3 })
check('past 带区间给全文', out.includes('末段'), out)
check('past 全文保留换行', out.includes('第一段\n第二段'), out)
check('past 全文标了字符数', /\d[\d,]* 字符/.test(out), out)
check('past 全文模式的表头说清了', out.includes('全文'), out)

// 6. 超过字符上限时要说还有节点没显示
const hugeEvents = new Map([
  [1, { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '问' }], source: { kind: 'user' } } }],
  [2, { type: 'tool/result', seq: 2, data: { message: { content: [{ type: 'text', text: '乙'.repeat(40000) }] } } }],
  [3, { type: 'user/message', seq: 3, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, data: { content: [{ type: 'text', text: '压掉了' }], source: { kind: 'ctx-manager-edit' } } }],
])
const hugeSession = { seq: 4, surface: { nodes: [1, 3], replaceGeneration: 1 }, eventAt: (seq) => hugeEvents.get(seq) }
out = await inspect({ view: 'past', from: 2, to: 2 }, hugeSession)
check('单个节点超上限时给出开头并说明', out.includes('超过上限') && out.includes('以下是开头'), out.slice(0, 200))
check('单个节点超上限时最多给 30,000 字符', out.length < 40000, out.length)

// 7. 超过节点上限时要说还有多少没列
const many = new Map()
many.set(0, { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: '问' }], source: { kind: 'user' } } })
for (let i = 1; i <= 70; i += 1) {
  many.set(i, { type: 'user/message', seq: i, data: { content: [{ type: 'text', text: '内容' + i }], source: { kind: 'user' } } })
}
many.set(71, { type: 'user/message', seq: 71, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 70 }, sourceEventSeqs: Array.from({ length: 70 }, (_, i) => i + 1), data: { content: [{ type: 'text', text: '压了 70 个' }], source: { kind: 'ctx-manager-edit' } } })
const manySession = { seq: 72, surface: { nodes: [0, 71], replaceGeneration: 1 }, eventAt: (seq) => many.get(seq) }
out = await inspect({ view: 'past' }, manySession)
check('超节点上限时说明还有多少没列', out.includes('没列出') && out.includes('最多列 60 个'), out)

// 7b. 一次改多处跨过旧替换消息：更晚的替换不能被更早的数值窗口吞掉
const chain = new Map()
for (let i = 0; i <= 6; i += 1) chain.set(i, { type: 'user/message', seq: i, data: { content: [{ type: 'text', text: 'n' + i }], source: { kind: 'user' } } })
chain.set(7, { type: 'user/message', seq: 7, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0], data: { content: [{ type: 'text', text: 'A' }], source: { kind: 'ctx-manager-edit' } } })
chain.set(8, { type: 'user/message', seq: 8, surfaceOp: { op: 'replace', startSeq: 7, endSeq: 1 }, sourceEventSeqs: [7, 1], data: { content: [{ type: 'text', text: 'B' }], source: { kind: 'ctx-manager-edit' } } })
chain.set(9, { type: 'user/message', seq: 9, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, sourceEventSeqs: [2], data: { content: [{ type: 'text', text: 'C' }], source: { kind: 'ctx-manager-edit' } } })
const chainSession = { seq: 10, surface: { nodes: [8, 9, 3, 4, 5, 6], replaceGeneration: 3 }, eventAt: (seq) => chain.get(seq) }
out = await inspect({ view: 'past' }, chainSession)
const chainCount = (out.match(/replace @ seq/g) || []).length
check('多区间跨旧替换：三次替换都还在', chainCount === 3, out)
check('多区间跨旧替换：被更晚替换拿走的节点不归给更早的', out.includes('replace @ seq 9') && out.includes('遮蔽 2..2'), out)

// 8. structure 要说清这个总数有多可信
const priced = (baseline) => ({
  totalTokens: 5000,
  surfaceTokens: 3000,
  ...(baseline === undefined ? {} : { baseline }),
  nodes: [0, 1, 4, 8].map((seq) => ({ seq, tokens: 20 })),
})
measurementOverride = priced({ kind: 'usage', tokens: 5000, usage: { inputTokens: 4800, cacheReadTokens: 200, outputTokens: 300 } })
out = await inspect({})
check('structure 说清这是实测', out.includes('实测 · 最近一次请求：输入'), out)
check('structure 的实测含回复', out.includes('回复 300'), out)
check('structure 不再猜「多半是工具定义」', !out.includes('多半'), out)
check('structure 抽出不可压的系统提示词', out.includes('不可压 · 首条系统提示词'), out)
check('structure 抽出可压的其余节点', out.includes('可压'), out)
check('structure 给出中文密度修正值', /约 [\d,]+（中文按 0\.9 token\/字修正/.test(out), out)

measurementOverride = priced({ kind: 'estimated', tokens: 5000 })
out = await inspect({})
check('structure 标出这是估算', out.includes('表面 ·') && out.includes('4 字符 1 token 估算'), out)
check('structure 区分「估算基线」和「没报过」', out.includes('这次用量没高过锚点'), out)

measurementOverride = priced(undefined)
out = await inspect({})
check('structure 没有真实用量时说清只有估算', out.includes('服务商还没有报过用量'), out)

// 9. 表面 seq 乱序时，range 和 edit 必须指的是同一段
//    6 是 replace 事件（遮蔽 2..3），它被插回原来的位置，所以表面是 [0,1,6,4,5]
const shuffled = new Map([
  [0, { type: 'system/message', seq: 0, data: { message: { content: [{ type: 'text', text: '系统提示' }] } } }],
  [1, { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '第一句' }], source: { kind: 'user' } } }],
  [2, { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: '被压掉的一句' }], source: { kind: 'user' } } }],
  [3, { type: 'user/message', seq: 3, data: { content: [{ type: 'text', text: '被压掉的另一句' }], source: { kind: 'user' } } }],
  [4, { type: 'user/message', seq: 4, data: { content: [{ type: 'text', text: '第四句' }], source: { kind: 'user' } } }],
  [5, { type: 'user/message', seq: 5, data: { content: [{ type: 'text', text: '第五句' }], source: { kind: 'user' } } }],
  [6, { type: 'user/message', seq: 6, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, data: { content: [{ type: 'text', text: '[已压] 两句' }], source: { kind: 'ctx-manager-edit' } } }],
])
const shuffledSession = {
  seq: 7,
  surface: { nodes: [0, 1, 6, 4, 5], replaceGeneration: 1 },
  eventAt: (seq) => shuffled.get(seq),
  append: (type, data, options) => {
    if (Array.isArray(type)) {
      for (const [memberType, memberData, memberOptions] of type) appends.push({ type: memberType, data: memberData, options: memberOptions })
      return []
    }
    appends.push({ type, data, options })
  },
}
out = await inspect({ view: 'range', from: 1, to: 5 }, shuffledSession)
const listed = out.split('\n').filter((line) => line.startsWith('#')).length
check('range 在乱序表面里列全了这一段', listed === 4 && out.includes('#6'), out)
const before9 = appends.length
await registered.get('context_edit').execute({ edits: [{ from: 1, to: 5, text: '[整段]' }] }, { agent: { id: 's9', session: shuffledSession } })
const covered = appends[before9].options.sourceEventSeqs
check('range 列出的节点数正是 edit 改掉的数', listed === covered.length, listed + ' vs ' + covered.length)
check('edit 改掉的节点和 range 列出的完全一致', JSON.stringify(covered) === JSON.stringify([1, 6, 4, 5]), JSON.stringify(covered))
try {
  await registered.get('context_edit').execute({ edits: [{ from: 6, to: 4, text: '[倒着来]' }] }, { agent: { id: 's9', session: shuffledSession } })
  check('edit 接受数值倒序、位置正序的一对', true, '')
} catch (error) {
  check('edit 接受数值倒序、位置正序的一对', false, error.message)
}

// 10. 位置区间可以是数值倒序的（startSeq > endSeq），必须照 sourceEventSeqs 读回来
const reversedMap = new Map([
  [0, { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: '第一句' }], source: { kind: 'user' } } }],
  [40, { type: 'user/message', seq: 40, data: { content: [{ type: 'text', text: '第四十句' }], source: { kind: 'user' } } }],
  [50, { type: 'user/message', seq: 50, data: { content: [{ type: 'text', text: '第五十句' }], source: { kind: 'user' } } }],
  [60, { type: 'user/message', seq: 60, data: { content: [{ type: 'text', text: '第六十句' }], source: { kind: 'user' } } }],
  [100, { type: 'user/message', seq: 100, surfaceOp: { op: 'replace', startSeq: 100, endSeq: 60 }, sourceEventSeqs: [40, 50, 60], data: { content: [{ type: 'text', text: '[已压] 三句' }], source: { kind: 'ctx-manager-edit' } } }],
])
const reversedSession = { seq: 101, surface: { nodes: [0, 100], replaceGeneration: 1 }, eventAt: (seq) => reversedMap.get(seq) }

out = await inspect({ view: 'past' }, reversedSession)
check('startSeq 大于 endSeq 的替换也能被 past 读到', out.includes('replace @ seq 100'), out)
check('被遮蔽的节点按 sourceEventSeqs 列出', ['#40', '#50', '#60'].every((tag) => out.includes(tag)), out)

out = await inspect({ view: 'search', q: '第五十句' }, reversedSession)
check('倒序替换里的原文也搜得到', out.includes('#50') && out.includes('被遮蔽'), out)

out = await inspect({ view: 'range', from: 40, to: 40 }, reversedSession)
check('倒序替换遮蔽的节点说清是被遮蔽的', out.includes('replace @ 100'), out)

// 11. 替换跨度里没有消息的事件（tool/call 等）也要能读回来
const gapMap = new Map([
  [0, { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: '第一句' }], source: { kind: 'user' } } }],
  [40, { type: 'user/message', seq: 40, data: { content: [{ type: 'text', text: '被压的第一句' }], source: { kind: 'user' } } }],
  [50, { type: 'tool/call', seq: 50, data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{"path":"D:\\\\x.txt"}' } }],
  [60, { type: 'tool/result', seq: 60, data: { message: { content: [{ type: 'text', text: '工具返回' }] } } }],
  [100, { type: 'user/message', seq: 100, surfaceOp: { op: 'replace', startSeq: 40, endSeq: 60 }, sourceEventSeqs: [40, 60], data: { content: [{ type: 'text', text: '[已压]' }], source: { kind: 'ctx-manager-edit' } } }],
])
const gapSession = { seq: 101, surface: { nodes: [0, 100], replaceGeneration: 1 }, eventAt: (seq) => gapMap.get(seq) }

out = await inspect({ view: 'past' }, gapSession)
check('past 列出跨度里没有消息的事件', out.includes('#50 tool/call'), out)
out = await inspect({ view: 'search', q: 'x.txt' }, gapSession)
check('search 搜得到被遮蔽的工具调用参数', out.includes('#50'), out)

// 12. 嵌套替换：后一次不能把前一次拿走的原文算到自己名下
const nestedMap = new Map([
  [0, { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: '零' }], source: { kind: 'user' } } }],
  [1, { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '一' }], source: { kind: 'user' } } }],
  [2, { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: '二' }], source: { kind: 'user' } } }],
  [3, { type: 'user/message', seq: 3, data: { content: [{ type: 'text', text: '三' }], source: { kind: 'user' } } }],
  [4, { type: 'user/message', seq: 4, data: { content: [{ type: 'text', text: '四' }], source: { kind: 'user' } } }],
  [5, { type: 'user/message', seq: 5, data: { content: [{ type: 'text', text: '五' }], source: { kind: 'user' } } }],
  [8, { type: 'user/message', seq: 8, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 5 }, sourceEventSeqs: [2, 3, 4, 5], data: { content: [{ type: 'text', text: '[压了 2..5]' }], source: { kind: 'ctx-manager-edit' } } }],
  [9, { type: 'user/message', seq: 9, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 8 }, sourceEventSeqs: [1, 8], data: { content: [{ type: 'text', text: '[压了 1 和 8]' }], source: { kind: 'ctx-manager-edit' } } }],
])
const nestedSession = { seq: 10, surface: { nodes: [1, 9], replaceGeneration: 2 }, eventAt: (seq) => nestedMap.get(seq) }

out = await inspect({ view: 'past' }, nestedSession)
const sections = out.split(/^replace @ seq /m).slice(1)
const second = sections.find((part) => part.startsWith('9'))
check('嵌套替换有两条', sections.length === 2, out)
check('后一次替换不把前一次拿走的原文算到自己名下', second !== undefined && !/^\s+#[2345] /m.test(second), second)

out = await inspect({ view: 'range', from: 2, to: 2 }, nestedSession)
check('range 对同一个 seq 只报一个拿走它的替换', out.includes('replace @ 8') && !out.includes('replace @ 9'), out)

// 13. 标题的「命中 N 个」要等于实际列出来的行数
out = await inspect({ view: 'past' }, nestedSession)
const listedRows = out.split('\n').filter((line) => line.startsWith('  #')).length
check('标题的命中数等于实际列出的行数', out.includes(`命中被遮蔽节点 ${listedRows} 个`), out)

// 14. lines 交调用者定：给多少行就多少行
out = await inspect({ view: 'range', lines: 2 })
check('range 按 lines 截断', out.includes('显示 2 条') && out.includes('截断了 2 条'), out)

out = await inspect({ view: 'range', lines: 999 })
check('range 的 lines 超过上限也不报错、节点少时全给', out.includes('显示 4 条') && !out.includes('截断'), out)

out = await inspect({ view: 'range' })
check('range 不传 lines 还是默认 80', out.includes('显示 4 条'), out)

// 15. range 标注工具名：tool/result 只带 callId，要能看出是哪个工具产生的
const toolEvents = new Map([
  [20, { type: 'system/message', seq: 20, data: { message: { content: [{ type: 'text', text: '系统' }], source: { kind: 'system-prompt' } } } }],
  [21, { type: 'assistant/message', seq: 21, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call_x', name: 'read', arguments: '{}' }], source: { kind: 'model', provider: 'p', model: 'm' } } } }],
  [22, { type: 'tool/result', seq: 22, data: { message: { role: 'tool', content: [{ type: 'text', text: '结果' }], source: { kind: 'tool', callId: 'call_x' }, toolCallId: 'call_x' } } }],
])
const toolSession = { seq: 23, surface: { nodes: [20, 21, 22], replaceGeneration: 0 }, eventAt: (seq) => toolEvents.get(seq) }
out = await inspect({ view: 'range' }, toolSession)
check('range 给 assistant 标注调了哪个工具', out.includes('调用 read'), out)
check('range 给 tool/result 标注是哪个工具的结果', out.includes('#22 tool/result · read'), out)

// 16. 重复调用：同一个工具、同一份参数，旧副本要被标出来
const runEvents = new Map([
  [30, { type: 'system/message', seq: 30, data: { message: { content: [{ type: 'text', text: '系统' }], source: { kind: 'system-prompt' } } } }],
  [31, { type: 'assistant/message', seq: 31, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'r1', name: 'read', arguments: '{"file_path":"a.md"}' }], source: { kind: 'model', provider: 'p', model: 'm' } } } }],
  [32, { type: 'tool/result', seq: 32, data: { message: { role: 'tool', content: [{ type: 'text', text: '内容' }], source: { kind: 'tool', callId: 'r1' }, toolCallId: 'r1' } } }],
  [33, { type: 'assistant/message', seq: 33, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'r2', name: 'read', arguments: '{"file_path":"a.md"}' }], source: { kind: 'model', provider: 'p', model: 'm' } } } }],
  [34, { type: 'tool/result', seq: 34, data: { message: { role: 'tool', content: [{ type: 'text', text: '内容' }], source: { kind: 'tool', callId: 'r2' }, toolCallId: 'r2' } } }],
])
const runSession = { seq: 35, surface: { nodes: [30, 31, 32, 33, 34], replaceGeneration: 0 }, eventAt: (seq) => runEvents.get(seq) }
out = await inspect({ view: 'range' }, runSession)
check('range 标出旧副本并指向最新一次', out.includes('旧副本，后面 #34 重做过'), out)
check('range 最新的那次不标旧副本', !out.includes('#34 tool/result · read（旧副本'), out)
out = await inspect({ view: 'structure' }, runSession)
check('structure 报出重复调用', out.includes('另有重复') && out.includes('同工具同参数 1 组'), out)

for (const r of results) {
  console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.label + (r.ok ? '' : '  → ' + r.detail))
}
const failed = results.filter((r) => !r.ok)
console.log('')
console.log(failed.length === 0 ? `全部 ${results.length} 项通过` : `${failed.length}/${results.length} 项失败`)
process.exitCode = failed.length === 0 ? 0 : 1
