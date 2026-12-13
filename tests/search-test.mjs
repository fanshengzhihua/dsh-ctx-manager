/** 离线验证 context_inspect 的 search：当前的和被改掉的都要搜得到。 */
import { pathToFileURL } from 'node:url'

const mod = await import(new URL('../index.js', import.meta.url).href)

// 0 系统 / 1 用户 / 2 助手(调用) / 3 结果(被 seq 8 替换掉) / 4 用户 / 8 替换消息
const events = new Map([
  [0, { type: 'system/message', seq: 0, data: { message: { content: [{ type: 'text', text: '系统提示' }] } } }],
  [1, { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '帮我看看那个东西' }], source: { kind: 'user' } } }],
  [2, { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'tool-call', id: 'x', name: '旧工具' }] } } }],
  [3, { type: 'tool/result', seq: 3, data: { message: { content: [{ type: 'text', text: '旧工具返回：整理间的钥匙在第三个抽屉' }] } } }],
  [4, { type: 'user/message', seq: 4, data: { content: [{ type: 'text', text: '继续说下去' }], source: { kind: 'user' } } }],
  [8, { type: 'user/message', seq: 8, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, data: { content: [{ type: 'text', text: '[已压] 一次工具调用，结果是一把钥匙' }], source: { kind: 'ctx-manager-edit' } } }],
])

const session = {
  seq: 9,
  surface: { nodes: [0, 1, 4, 8], replaceGeneration: 1 },
  eventAt(seq) {
    return events.get(seq)
  },
  append() {
    throw new Error('这个测试只读')
  },
}

const meter = {
  measure() {
    return {
      totalTokens: 100,
      surfaceTokens: 80,
      nodes: [0, 1, 4, 8].map((seq) => ({ seq, tokens: 20 })),
    }
  },
  contextPressure() {
    return { pressureTokens: 100, contextWindow: 1048576 }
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

async function inspect(args) {
  return (await tool.execute(args, { agent: { id: 's1', session } })).text
}

// 1. 只在表面上有
let out = await inspect({ view: 'search', q: '继续说' })
check('搜得到表面上的内容', out.includes('#4') && out.includes('表面'), out)
check('表面命中时明说被遮蔽那边是 0', out.includes('表面 1、被遮蔽 0'), out)

// 2. 只被改掉的地方有——这是这次补的核心
out = await inspect({ view: 'search', q: '钥匙在第三个抽屉' })
check('搜得到被改掉的原文', out.includes('#3'), out)
check('标明它属于哪次替换、谁改的', out.includes('我改的（原 2..3）'), out)
check('计数分表面与被遮蔽', out.includes('被遮蔽 1') && !out.includes('表面 1'), out)

// 3. 两边都有
out = await inspect({ view: 'search', q: '钥匙' })
check('两边都有时都报出来', out.includes('#3') && out.includes('#8'), out)
check('计数是两边之和', out.includes('命中 2 处'), out)

// 4. 大小写不敏感
out = await inspect({ view: 'search', q: '旧工具返回' })
check('搜得到且不分大小写', out.includes('#3'), out)

// 5. 搜不到
out = await inspect({ view: 'search', q: '根本不存在的词' })
check('搜不到时给出搜索范围', out.includes('没找到') && out.includes('搜过表面 4 个节点') && out.includes('被遮蔽 seq'), out)

// 6. 同一个 seq 不因为多次替换被报两遍
const nested = new Map(events)
nested.set(12, { type: 'user/message', seq: 12, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 }, data: { content: [{ type: 'text', text: '[再压] 一把钥匙' }] } })
const nestedSession = { ...session, seq: 13, surface: { nodes: [4, 8, 12], replaceGeneration: 2 }, eventAt: (seq) => nested.get(seq) }
out = (await tool.execute({ view: 'search', q: '钥匙' }, { agent: { id: 's2', session: nestedSession } })).text
const seq3 = out.split('\n').filter((line) => line.startsWith('#3 '))
check('同一个 seq 只报一次', seq3.length === 1, out)

// 7. past 还能用（回归）
out = await inspect({ view: 'past' })
check('past 仍能列出替换', out.includes('replace @ seq 8') && out.includes('遮蔽 2..3'), out)
check('past 仍能列出被遮节点', out.includes('#3 tool/result'), out)

// 8. structure 还能用（回归）
out = await inspect({})
check('structure 仍能报位置替换次数', out.includes('位置替换 1 次'), out)
check('structure 仍带兜底线说明', out.includes('兜底线'), out)

// 9. 读不到的事件要报出来，不能当成「不匹配」
const holey = new Map(events)
holey.delete(4)
const holeySession = { ...session, eventAt: (seq) => holey.get(seq) }
out = (await tool.execute({ view: 'search', q: '继续说' }, { agent: { id: 's3', session: holeySession } })).text
check('读不到的节点会被点出来', out.includes('没读到') && out.includes('seq 4'), out)

// 10. eventAt 整个不可用时必须明说，不能装作搜过了
const blind = { seq: 9, surface: { nodes: [0, 1, 4, 8], replaceGeneration: 1 } }
out = (await tool.execute({ view: 'search', q: '随便什么' }, { agent: { id: 's4', session: blind } })).text
check('读不到单条事件时明说什么都没扫到', out.includes('什么都没扫到'), out)
check('这种情况下不说「没找到」', !out.includes('没找到'), out)

for (const r of results) {
  console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.label + (r.ok ? '' : '  → ' + r.detail))
}
const failed = results.filter((r) => !r.ok)
console.log('')
console.log(failed.length === 0 ? `全部 ${results.length} 项通过` : `${failed.length}/${results.length} 项失败`)
process.exitCode = failed.length === 0 ? 0 : 1
