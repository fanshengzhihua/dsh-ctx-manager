/**
 * 离线验证 dsh-ctx-manager 的仪表盘注入逻辑。
 * 用假的 ctx / tokenMeter 驱动真实的 apply()，不开会话。
 */
import { pathToFileURL } from 'node:url'

const mod = await import(new URL('../index.js', import.meta.url).href)

let pressure = 0
let fail = null
const meter = {
  contextPressure() {
    if (fail) throw new Error(fail)
    return { pressureTokens: pressure, contextWindow: 1048576 }
  },
  measure() {
    return { totalTokens: 0, surfaceTokens: 0, nodes: [] }
  },
}

const handlers = []
const ctx = {
  tools: { register() {} },
  get(name) {
    return name === 'tokenMeter' ? meter : undefined
  },
  effect(fn) {
    fn()
  },
  on(event, handler) {
    handlers.push({ event, handler })
    return () => {}
  },
}

mod.apply(ctx)

const results = []
function check(label, ok, detail) {
  results.push({ label, ok: Boolean(ok), detail: detail === undefined ? '' : String(detail) })
}

check('注册了 agent/pre-step', handlers.filter((h) => h.event === 'agent/pre-step').length === 1, handlers.map((h) => h.event).join(','))

const handler = handlers.find((h) => h.event === 'agent/pre-step')?.handler
const session = { surface: { nodes: [] }, seq: 0 }
const agent = { id: 'sess-1', session }
const run = (payload, decision) => handler(payload, async () => decision)
const enter = (messages) => ({ kind: 'enter', messages })
const lastText = (out) => out.messages[out.messages.length - 1]?.content?.[0]?.text

// 第一次：没有上一轮可比
pressure = 58400
let out = await run({ agent, turn: 1, step: 1, messages: [] }, enter([{ id: 'a' }]))
check('第一轮追加了一条', out.messages.length === 2, out.messages.map((m) => m.id).join(','))
check('第一轮数字对', lastText(out)?.includes('58,400') && lastText(out)?.includes('36.5%（16 万建议线）'), lastText(out))
check('分母标明是建议线不是窗口', lastText(out)?.includes('建议线') && !lastText(out)?.includes('窗口'), lastText(out))
check('第一轮不显示涨幅', !lastText(out)?.includes('比上一轮'), lastText(out))

// 第二轮：有上一轮
pressure = 67100
out = await run({ agent, turn: 2, step: 1, messages: [] }, enter([{ id: 'b' }]))
check('第二轮显示涨幅', lastText(out)?.includes('比上一轮 +8,700'), lastText(out))

// 压缩之后变少：负数
pressure = 31000
out = await run({ agent, turn: 3, step: 1, messages: [] }, enter([{ id: 'c' }]))
check('变少时显示负数', lastText(out)?.includes('比上一轮 -36,100'), lastText(out))

// 同一轮的第 2 步不注入
pressure = 40000
const step2 = await run({ agent, turn: 4, step: 2, messages: [] }, enter([{ id: 'd' }]))
check('第 2 步不注入', step2.messages.length === 1, step2.messages.length)

// step 缺失时按第一步算
const noStep = await run({ agent, turn: 5, messages: [] }, enter([{ id: 'e' }]))
check('step 缺失按第一步', noStep.messages.length === 2, noStep.messages.length)

// 决策不是 enter
const notEnter = await run({ agent, turn: 6, step: 1, messages: [] }, { kind: 'baseline', messages: [{ id: 'f' }] })
check('非 enter 不注入', notEnter.messages.length === 1, notEnter.messages.length)

// 压力为 0
pressure = 0
const zero = await run({ agent, turn: 7, step: 1, messages: [] }, enter([{ id: 'g' }]))
check('压力为 0 不注入', zero.messages.length === 1, zero.messages.length)

// 计量器抛错
pressure = 40000
fail = 'meter exploded'
const broken = await run({ agent, turn: 8, step: 1, messages: [] }, enter([{ id: 'h' }]))
check('计量器抛错不拖住 agent', broken.messages.length === 1 && broken.kind === 'enter', broken.messages.length)
fail = null

// 消息形状
pressure = 45000
out = await run({ agent, turn: 9, step: 1, messages: [] }, enter([{ id: 'i' }]))
const msg = out.messages[out.messages.length - 1]
check('角色是 user', msg.role === 'user', msg.role)
check('带来源标记', msg.source?.kind === 'ctx-manager-meter', JSON.stringify(msg.source))
check('id 带轮号', msg.id === 'ctx-manager-meter-9', msg.id)
check('包在 system-reminder 里', msg.content[0].text.startsWith('<system-reminder>') && msg.content[0].text.endsWith('</system-reminder>'), msg.content[0].text)

// 原 decision 的其余字段要保留
const extra = await run({ agent, turn: 10, step: 1, messages: [] }, { kind: 'enter', messages: [], extra: 'kept' })
check('其余字段保留', extra.extra === 'kept', extra.extra)

// 不同会话的上一轮互不串
const agentB = { id: 'sess-2', session }
pressure = 9000
const fresh = await run({ agent: agentB, turn: 1, step: 1, messages: [] }, enter([{ id: 'j' }]))
check('新会话没有上一轮', !lastText(fresh)?.includes('比上一轮'), lastText(fresh))

// 轮内按涨幅补行：一轮跑很多步时，只有轮首那行会过期
const agentC = { id: 'sess-3', session }
pressure = 100000
await run({ agent: agentC, turn: 1, step: 1, messages: [] }, enter([{ id: 'k' }]))
pressure = 129999
const noJump = await run({ agent: agentC, turn: 1, step: 2, messages: [] }, enter([{ id: 'l' }]))
check('轮内涨 29,999 不注入', noJump.messages.length === 1, noJump.messages.length)
pressure = 130000
const jump = await run({ agent: agentC, turn: 1, step: 2, messages: [] }, enter([{ id: 'm' }]))
check('轮内涨 3 万注入', jump.messages.length === 2, jump.messages.length)
check('轮内写「比上次」', lastText(jump)?.includes('比上次 +30,000'), lastText(jump))
check('轮内 id 带步号', jump.messages[1]?.id === 'ctx-manager-meter-1-s2', jump.messages[1]?.id)
pressure = 170000
const jump2 = await run({ agent: agentC, turn: 1, step: 3, messages: [] }, enter([{ id: 'n' }]))
check('轮内接着涨再补一行', jump2.messages.length === 2, jump2.messages.length)

// 重启后内存里没有上一轮：从日志取到的「上次请求」和当前压力是同一个数，不能报 +0
const restartEvents = new Map()
restartEvents.set(1, { type: 'assistant/message', seq: 1, data: { usage: { inputTokens: 0, cacheReadTokens: 10000, cacheWriteTokens: 0 } } })
const restartSession = { surface: { nodes: [] }, seq: 2, eventAt: (s) => restartEvents.get(s) }
pressure = 10000
const restart = await run({ agent: { id: 'sess-restart', session: restartSession }, turn: 1, step: 1, messages: [] }, enter([{ id: 'o' }]))
check('重启后无可比对象时不显示 +0', !lastText(restart)?.includes('比上一轮'), lastText(restart))

// 建议线可配：config.meter.adviceLine 覆盖默认 16 万
const cfgHandlers = []
const cfgCtx = {
  tools: { register() {} },
  get(name) { return name === 'tokenMeter' ? meter : undefined },
  effect(fn) { fn() },
  on(event, handler) { cfgHandlers.push({ event, handler }); return () => {} },
}
mod.apply(cfgCtx, { meter: { adviceLine: 300000 } })
const cfgHandler = cfgHandlers.find((h) => h.event === 'agent/pre-step')?.handler
pressure = 90000
const cfgOut = await cfgHandler({ agent: { id: 'sess-advice', session }, turn: 1, step: 1, messages: [] }, async () => enter([{ id: 'p' }]))
check('adviceLine 配置生效', lastText(cfgOut)?.includes('30 万建议线'), lastText(cfgOut))
check('adviceLine 配置下百分比跟着变', lastText(cfgOut)?.includes('30.0%'), lastText(cfgOut))

for (const r of results) {
  console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.label + (r.ok ? '' : '  → ' + r.detail))
}
const failed = results.filter((r) => !r.ok)
console.log('')
console.log(failed.length === 0 ? `全部 ${results.length} 项通过` : `${failed.length}/${results.length} 项失败`)
process.exitCode = failed.length === 0 ? 0 : 1
