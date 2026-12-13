/** 验证 structure 的新分类：按用途 + assistant 按比例拆开。 */
const { apply } = await import(new URL('../index.js', import.meta.url).href)

let pass = 0
let fail = 0
function check(name, condition, detail) {
  if (condition) { pass += 1; return }
  fail += 1
  console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)))
}

function makeSession(events) {
  const map = new Map(events.map((event) => [event.seq, event]))
  return {
    id: 's1',
    surface: { nodes: events.map((event) => event.seq), replaceGeneration: 0 },
    eventAt: (seq) => map.get(seq),
  }
}

const session = makeSession([
  { seq: 1, type: 'system/message', data: { message: { content: [{ type: 'text', text: '系统' }], source: { kind: 'system' } } } },
  { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } } },
  {
    seq: 3,
    type: 'assistant/message',
    data: {
      message: {
        content: [
          { type: 'reasoning', text: '想一想'.repeat(20), signature: 'x' },
          { type: 'text', text: '答'.repeat(5) },
          { type: 'tool-call', id: 'c', name: 'read', arguments: '{"file_path":"a"}' },
        ],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
    },
  },
  { seq: 4, type: 'tool/result', data: { message: { content: [{ type: 'text', text: '结果' }] } } },
  { seq: 5, type: 'user/message', data: { content: [{ type: 'text', text: '笔记' }], source: { kind: 'prompt-assistant' } } },
  { seq: 6, type: 'user/message', data: { content: [{ type: 'text', text: '技能目录' }], source: { kind: 'skill-catalog' } } },
  { seq: 7, type: 'user/message', data: { content: [{ type: 'text', text: '改过' }], source: { kind: 'ctx-manager-edit' } } },
  { seq: 8, type: 'user/message', data: { content: [{ type: 'text', text: '仪表' }], source: { kind: 'ctx-manager-meter' } } },
])

const tokens = new Map([[1, 100], [2, 50], [3, 300], [4, 200], [5, 30], [6, 20], [7, 40], [8, 10]])
const meter = {
  measure: () => ({ totalTokens: 1500, surfaceTokens: 750, baseline: { kind: 'estimated', tokens: 1500 }, nodes: [...tokens].map(([seq, t]) => ({ seq, tokens: t, heuristicTokens: t })) }),
  contextPressure: () => ({ contextWindow: 1048576, pressureTokens: 700 }),
}

const defs = []
const ctx = {
  tools: { register(def) { defs.push(def) } },
  tokenMeter: meter,
  effect(fn) { fn() },
  on() { return () => {} },
  get(name) { return name === 'tokenMeter' ? meter : undefined },
}
apply(ctx)

const inspect = defs.find((def) => def.name === 'context_inspect')
const out = (await inspect.execute({ view: 'structure' }, { agent: { session } })).text

check('用了按用途', out.includes('按用途：'), out.slice(0, 200))
check('有系统提示词', out.includes('系统提示词'), out)
check('有用户', out.includes('用户 '), out)
check('有推理', out.includes('推理 '), out)
check('有回答', out.includes('回答 '), out)
check('有工具调用', out.includes('工具调用 '), out)
check('有工具结果', out.includes('工具结果 '), out)
check('有注入', out.includes('注入 '), out)
check('有技能', out.includes('技能 '), out)
check('有整理痕迹', out.includes('整理痕迹 '), out)
check('说明拆分口径', out.includes('一条消息在它出现的每个类别里各计一条'), out)
check('没有拆分时不输出空括号', out.includes('拆分未报') && !out.includes('（）'), out)
check('有表面行', out.includes('表面 · 750'), out)
check('抽出不可压的系统提示词', out.includes('不可压 · 首条系统提示词'), out)
check('抽出可压的其余节点', out.includes('可压') && out.includes('个节点'), out)
check('按用途带中文密度修正', out.includes('（约'), out)
check('按用途不含旧的工具清单标记名', !out.includes('工具清单标记'), out)
check('给出下一步预计', out.includes('预计 · 下一次请求约'), out)
console.log(out)
console.log(fail === 0 ? `PASS 全部 ${pass} 项` : `FAIL ${fail} 项，通过 ${pass} 项`)
process.exit(fail === 0 ? 0 : 1)
