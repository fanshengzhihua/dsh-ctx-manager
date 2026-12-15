/** 离线验证 dsh-ctx-manager 的 context_edit。 */
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const mod = await import(new URL('../index.js', import.meta.url).href)
// 搬家后的新版内置描述全文快照。
const defaults = JSON.parse(readFileSync(new URL('./default-prompts.json', import.meta.url), 'utf8'))

// ── 假会话：0 系统 / 1 用户 / 2 助手(调用) / 3 结果 / 4 用户 / 5 助手(调用) / 6 结果 / 7 用户
const PRICES = [1930, 14, 77, 500, 20, 90, 800, 30]
const events = new Map()
for (let seq = 0; seq < 8; seq += 1) {
  if (seq === 0) events.set(seq, { type: 'system/message', seq, data: { message: { content: [{ type: 'text', text: '系统提示' }] } } })
  else if (seq === 1 || seq === 4 || seq === 7) events.set(seq, { type: 'user/message', seq, data: { content: [{ type: 'text', text: `用户第 ${seq} 条` }] } })
  else if (seq === 2 || seq === 5) events.set(seq, { type: 'assistant/message', seq, data: { message: { content: [{ type: 'tool-call', id: `call${seq}`, name: 'x' }] } } })
  else events.set(seq, { type: 'tool/result', seq, data: { message: {} } })
}

const appends = []
function makeSession() {
  return {
    seq: 8,
    surface: { nodes: [0, 1, 2, 3, 4, 5, 6, 7], replaceGeneration: 0 },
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
}

const session = makeSession()
const meter = {
  measure() {
    return {
      totalTokens: PRICES.reduce((a, b) => a + b, 0),
      surfaceTokens: PRICES.reduce((a, b) => a + b, 0),
      nodes: PRICES.map((tokens, seq) => ({ seq, tokens })),
    }
  },
  contextPressure() {
    return { pressureTokens: 3461, contextWindow: 1048576 }
  },
  estimateMessage(message) {
    const text = message?.content?.[0]?.text ?? ''
    return text.length
  },
}

const registered = new Map()
const ctx = {
  tools: {
    register(definition) {
      registered.set(definition.name, definition)
    },
  },
  get(name) {
    return name === 'tokenMeter' ? meter : undefined
  },
  effect(fn) {
    fn()
  },
  on() {
    return () => {}
  },
}

mod.apply(ctx)

const results = []
function check(label, ok, detail) {
  results.push({ label, ok: Boolean(ok), detail: detail === undefined ? '' : String(detail) })
}

// 唯一形状：edits 数组；单处就是只有一项。
async function edit(args) {
  const tool = registered.get('context_edit')
  if (tool === undefined) throw new Error('context_edit 没注册')
  return tool.execute(args, { agent: { id: 'sess-1', session } })
}

async function rejects(args, label) {
  const before = appends.length
  try {
    await edit(args)
  } catch (error) {
    check(label, appends.length === before, error instanceof Error ? error.message : String(error))
    return
  }
  check(label, false, '没有抛错')
}

check('两个工具都注册了', registered.has('context_inspect') && registered.has('context_edit'), [...registered.keys()].join(','))
check('context_edit 不再提缓存代价', !(registered.get('context_edit')?.description ?? '').includes('缓存失效') && !(registered.get('context_edit')?.description ?? '').includes('净省'), '')
check('context_edit 描述是新版全文', registered.get('context_edit')?.description === defaults.edit, registered.get('context_edit')?.description?.slice(0, 40))
check('context_edit 只给一种形状', registered.get('context_edit')?.parameters?.required?.join(',') === 'edits' && !('from' in registered.get('context_edit').parameters.properties), JSON.stringify(Object.keys(registered.get('context_edit')?.parameters?.properties ?? {})))

// 正常替换：单处用 edits 数组（从 2 到 3，一次完整的工具调用与结果）
let out = await edit({ edits: [{ from: 2, to: 3, text: '一次工具调用，已执行完毕' }] })
check('正常替换写了一条事件', appends.length === 1, appends.length)
const written = appends[0]
check('事件类型是 user/message', written.type === 'user/message', written.type)
check('挂了 replace 操作', written.options?.surfaceOp?.op === 'replace' && written.options.surfaceOp.startSeq === 2 && written.options.surfaceOp.endSeq === 3, JSON.stringify(written.options?.surfaceOp))
check('覆盖全部被遮蔽节点', JSON.stringify(written.options?.sourceEventSeqs) === '[2,3]', JSON.stringify(written.options?.sourceEventSeqs))
check('消息带自己的来源标记', written.data?.source?.kind === 'ctx-manager-edit', JSON.stringify(written.data?.source))
check('消息有 id', typeof written.data?.id === 'string' && written.data.id !== '', written.data?.id)
check('报告里有前后两个数', out.text.includes('577') && out.text.includes('已改表面第 3..4 条'), out.text)
check('报告里有 token 变化', out.text.includes('tokens：577 → '), out.text)

// 关键：改得更大也照做，不拦
const longText = '很长的一段'.repeat(500)
out = await edit({ edits: [{ from: 4, to: 4, text: longText }] })
check('改得更大也执行（不拦）', appends.length === 2, appends.length)
check('报告如实显示变大', out.text.includes('+'), out.text)

// 单独一个节点
out = await edit({ edits: [{ from: 7, to: 7, text: '一句' }] })
check('可以只改一个节点', appends.length === 3, appends.length)

await rejects({ edits: [{ from: 99, to: 99, text: 'x' }] }, '起点不在上下文里会拒绝')
await rejects({ edits: [{ from: 1, to: 99, text: 'x' }] }, '终点不在上下文里会拒绝')
await rejects({ edits: [{ from: 5, to: 1, text: 'x' }] }, '起点在终点后面会拒绝')
await rejects({ edits: [{ from: 1, to: 2, text: '' }] }, '空文本会拒绝')
await rejects({ edits: [{ from: 0, to: 1, text: 'x' }] }, '碰到系统消息会拒绝')
await rejects({ edits: [{ from: 3, to: 6, text: 'x' }] }, '起点把调用和结果分开会拒绝')
await rejects({ edits: [{ from: 1, to: 2, text: 'x' }] }, '终点把调用和结果分开会拒绝')
await rejects({ edits: [{ from: 1, text: 'x' }] }, '缺 to 会拒绝')
await rejects({ edits: [{ to: 1, text: 'x' }] }, '缺 from 会拒绝')
await rejects({ from: 1, to: 2, text: 'x' }, '不给 edits（只给旧参数）会拒绝')

// 缓存代价已从返回里移除：只报落位、前后 token 与改后表面大小
out = await edit({ edits: [{ from: 7, to: 7, text: '一句' }] })
check('改的返回不再给缓存代价', !out.text.includes('不按缓存算') && !out.text.includes('算不出缓存代价') && !out.text.includes('净省') && !out.text.includes('这一刀'), out.text)

// ── 一次调用改多处 ──────────────────────────────────────────────
function freshSession() {
  const local = []
  const session = {
    seq: 8,
    surface: { nodes: [0, 1, 2, 3, 4, 5, 6, 7], replaceGeneration: 0 },
    eventAt: (seq) => events.get(seq),
    append(type, data, options) {
      if (Array.isArray(type)) {
        for (const [memberType, memberData, memberOptions] of type) local.push({ type: memberType, data: memberData, options: memberOptions })
        return []
      }
      local.push({ type, data, options })
    },
  }
  return { session, appends: local }
}

const editTool = registered.get('context_edit')
const multi = freshSession()
const multiOut = await editTool.execute(
  { edits: [{ from: 2, to: 3, text: '第一处' }, { from: 7, to: 7, text: '第二处' }] },
  { agent: { id: 's-multi', session: multi.session } },
)
check('多处：两次写入', multi.appends.length === 2, multi.appends.length)
check('多处：从后往前写（先 7 后 2）', multi.appends[0]?.options?.surfaceOp?.startSeq === 7 && multi.appends[1]?.options?.surfaceOp?.startSeq === 2, JSON.stringify(multi.appends.map((a) => a.options.surfaceOp)))
check('多处：每处 sourceEventSeqs 各自正确', JSON.stringify(multi.appends[0]?.options?.sourceEventSeqs) === '[7]' && JSON.stringify(multi.appends[1]?.options?.sourceEventSeqs) === '[2,3]', JSON.stringify(multi.appends.map((a) => a.options.sourceEventSeqs)))
check('多处：报告说改了两处', multiOut.text.includes('已改 2 处'), multiOut.text)
check('多处：报告每行带输入序号和 seq 范围', multiOut.text.includes('第 1 处（原文 seq 2..3）') && multiOut.text.includes('第 2 处（原文 seq 7..7）'), multiOut.text)
check('多处：报告每处一行', multiOut.text.includes('表面第 3..4 条') && multiOut.text.includes('表面第 8..8 条'), multiOut.text)
check('多处：报告有合计', multiOut.text.includes('合计：'), multiOut.text)

// 每类拒绝都要说清是第几处、哪一段；坏一处整次不写。
async function editError(args) {
  const target = freshSession()
  try {
    await editTool.execute(args, { agent: { id: 's-err', session: target.session } })
  } catch (error) {
    return { message: error instanceof Error ? error.message : String(error), appends: target.appends.length }
  }
  return { message: '', appends: target.appends.length }
}

let err = await editError({ edits: [{ from: 2, to: 4, text: 'a' }, { from: 4, to: 5, text: 'b' }] })
check('多处：重叠拒绝并报两处范围', err.appends === 0 && err.message.includes('第 1 处（seq 2..4）') && err.message.includes('第 2 处（seq 4..5）'), err.message)

err = await editError({ edits: [{ from: 999, to: 999, text: 'x' }] })
check('不在表面时给出最近的表面节点', err.message.includes('最近的表面节点：7、6、5'), err.message)

// 被替换拿走的 seq 要指向 past，不能指向 range
events.set(100, { type: 'user/message', seq: 100, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, data: { content: [{ type: 'text', text: '[新]' }], source: { kind: 'ctx-manager-edit', range: { startSeq: 2, endSeq: 2 } } } })
const shadowedSession = freshSession()
shadowedSession.session.surface.nodes = [0, 1, 100, 3, 4, 5, 6, 7]
shadowedSession.session.seq = 101
try {
  await editTool.execute({ edits: [{ from: 2, to: 2, text: 'y' }] }, { agent: { id: 's-shadow', session: shadowedSession.session } })
  check('被替换拿走的 seq 指向 past', false, '没有抛错')
} catch (error) {
  check('被替换拿走的 seq 指向 past', error.message.includes('view=past') && error.message.includes('replace @ 100'), error.message)
}

err = await editError({ edits: [{ from: 2, to: 3, text: 'a' }, { from: 99, to: 99, text: 'b' }] })
check('多处：一处不合法整次拒绝并报第几处', err.appends === 0 && err.message.includes('第 2 处（seq 99..99）'), err.message)

err = await editError({ edits: [{ from: 2, to: 3, text: 'a' }, { from: 3, to: 6, text: 'b' }] })
check('多处：拆配对整次拒绝并报第几处', err.appends === 0 && err.message.includes('第 2 处（seq 3..6）'), err.message)

err = await editError({ edits: [{ from: 120, to: 121, text: 'a' }] })
check('单处：错误不带序号', err.message.includes('seq 120 不在表面上'), err.message)

await rejects({ edits: [] }, '多处：空数组会拒绝')
await rejects({ edits: [{ from: 2, to: 3, text: '' }] }, '多处：空文本会拒绝')

// 写入中断：一次提交全部区间，宿主拒绝就整次没写——不能出现"改了一半"
const failing = freshSession()
failing.session.append = () => {
  throw new Error('宿主拒绝写入')
}
let interruptMessage = ''
try {
  await editTool.execute({ edits: [{ from: 2, to: 3, text: 'a' }, { from: 7, to: 7, text: 'b' }] }, { agent: { id: 's-fail', session: failing.session } })
} catch (error) {
  interruptMessage = error instanceof Error ? error.message : String(error)
}
check('写入被拒：整次没写，上下文不动', interruptMessage.includes('整次没写') && failing.appends.length === 0, interruptMessage + ' / appends=' + failing.appends.length)

// 单处也一样：一次提交，失败整次没写
const singleFail = freshSession()
singleFail.session.append = () => {
  throw new Error('宿主拒绝写入')
}
let singleMessage = ''
try {
  await editTool.execute({ edits: [{ from: 2, to: 3, text: 'a' }] }, { agent: { id: 's-sfail', session: singleFail.session } })
} catch (error) {
  singleMessage = error instanceof Error ? error.message : String(error)
}
check('单处被拒：整次没写、不带「第 1 处」', singleMessage.includes('整次没写') && !singleMessage.includes('第 1 处') && singleFail.appends.length === 0, singleMessage + ' / appends=' + singleFail.appends.length)

// 压缩锁
const locked = new Map(events)
locked.set(9, { type: 'compaction/start', seq: 9, data: {} })
const lockedSession = { ...makeSession(), seq: 10, eventAt: (seq) => locked.get(seq) }
const beforeLocked = appends.length
try {
  await registered.get('context_edit').execute({ edits: [{ from: 2, to: 3, text: 'x' }] }, { agent: { id: 's2', session: lockedSession } })
  check('压缩进行中会拒绝', false, '没有抛错')
} catch (error) {
  check('压缩进行中会拒绝', appends.length === beforeLocked, error.message)
}

// 返回只报落位、前后 token 与改后表面大小，不再报缓存代价
const nSession = makeSession()
const nOut = await registered.get('context_edit').execute({ edits: [{ from: 1, to: 1, text: '十'.repeat(40) }] }, { agent: { id: 's-n', session: nSession } })
check('返回报改后表面大小', nOut.text.includes('改后表面约') && !nOut.text.includes('不按缓存算'), nOut.text)

// 检查 inspect 没被改坏
const inspect = registered.get('context_inspect')
const structure = await inspect.execute({}, { agent: { id: 'sess-1', session } })
check('context_inspect 还能用', (structure.text.includes('估算 ·') || structure.text.includes('实测 ·')) && structure.text.includes('窗口'), structure.text.split('\n')[0])

// dryRun：只预估不写入
const drySession = makeSession()
const beforeDry = appends.length
const dryOut = await registered.get('context_edit').execute(
  { edits: [{ from: 1, to: 1, text: '试试看' }], dryRun: true },
  { agent: { id: 's-dry', session: drySession } },
)
check('dryRun 不写入', appends.length === beforeDry, dryOut.text)
check('dryRun 报试运行与预计', dryOut.text.includes('试运行') && dryOut.text.includes('若执行'), dryOut.text)
check('dryRun 报 token 预估', /tokens：\d/.test(dryOut.text), dryOut.text)

// dryRun 与真实写入的落位一致
const realSession = makeSession()
const realOut = await registered.get('context_edit').execute(
  { edits: [{ from: 1, to: 1, text: '试试看' }] },
  { agent: { id: 's-real', session: realSession } },
)
check('dryRun 与实写落位一致', realOut.text.includes('已改表面第 2..2 条') && dryOut.text.includes('若执行：会改表面第 2..2 条'), realOut.text + ' | ' + dryOut.text)

// dryRun 也走全部校验：拆开工具对的区间照样拒绝
await rejects({ edits: [{ from: 3, to: 6, text: 'x' }], dryRun: true }, 'dryRun 下拆开调用对也拒绝')

// dryRun 不依赖 append：没有 append 的会话也能预估
const noAppend = { seq: 8, surface: { nodes: [0, 1, 2, 3, 4, 5, 6, 7], replaceGeneration: 0 }, eventAt: (seq) => events.get(seq) }
const noAppendDry = await registered.get('context_edit').execute(
  { edits: [{ from: 1, to: 1, text: 'x' }], dryRun: true },
  { agent: { id: 's-na', session: noAppend } },
)
check('append 不可用时 dryRun 仍能预估', noAppendDry.text.includes('试运行') && noAppendDry.text.includes('若执行'), noAppendDry.text)

// 同一会话正常写入仍要求 append
try {
  await registered.get('context_edit').execute({ edits: [{ from: 1, to: 1, text: 'x' }] }, { agent: { id: 's-na2', session: noAppend } })
  check('append 不可用时正常写入会拒绝', false, '没有抛错')
} catch (error) {
  check('append 不可用时正常写入会拒绝', /append/.test(error.message), error.message)
}

// estimateMessage 不可用：报量不出来，不崩溃
const savedEstimate = meter.estimateMessage
meter.estimateMessage = () => {
  throw new Error('estimate 不可用')
}
try {
  const noEstimateOut = await registered.get('context_edit').execute(
    { edits: [{ from: 1, to: 1, text: 'x' }], dryRun: true },
    { agent: { id: 's-ne', session: makeSession() } },
  )
  check('estimateMessage 不可用时 dryRun 报量不出来', noEstimateOut.text.includes('量不出来'), noEstimateOut.text)
} finally {
  meter.estimateMessage = savedEstimate
}

// 多处 edits 的 dryRun：逐处行与合计都带试运行口径
const multiDry = await registered.get('context_edit').execute(
  { edits: [{ from: 2, to: 3, text: '第一处' }, { from: 7, to: 7, text: '第二处' }], dryRun: true },
  { agent: { id: 's-md', session: makeSession() } },
)
check('多处 dryRun 每处带试运行标记', multiDry.text.includes('若执行：会改 2 处') && multiDry.text.includes('试运行不写') && multiDry.text.includes('合计：'), multiDry.text)

// 非布尔 dryRun 拒绝，防止「传错值变成真写入」
await rejects({ edits: [{ from: 1, to: 1, text: 'x' }], dryRun: 'true' }, 'dryRun 非布尔会拒绝')

for (const r of results) {
  console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.label + (r.ok ? '' : '  → ' + r.detail))
}
const failed = results.filter((r) => !r.ok)
console.log('')
console.log(failed.length === 0 ? `全部 ${results.length} 项通过` : `${failed.length}/${results.length} 项失败`)
process.exitCode = failed.length === 0 ? 0 : 1
