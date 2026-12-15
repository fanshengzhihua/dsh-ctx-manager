/**
 * 真实 Cordis 4.2.0 的 Context 冒烟，不是普通离线套件的一部分。
 * 加载的是本仓库根目录的真实 index.js，但 tools / tokenMeter / session 是假的；
 * `session/disposed` 是测试手动 emit 的，不是由宿主删除一个生产会话触发的。
 *
 * 在本机（Windows Desktop 自带 Electron 当 Node）：
 *   $env:ELECTRON_RUN_AS_NODE='1'
 *   & $env:DSH_NODE_EXECUTABLE tests\cordis-lifecycle-probe.mjs
 * 需要 DSH_INSTALL_DIR 指向运行中的 DSH 安装。
 *
 * 验证：插件能被真实 Context 加载；sessionIdOf 优先取 session.id；
 * 真实 emit 的 session/disposed 清掉该会话的故障记录；另一个会话不受影响；
 * await fiber.dispose() 后，插件 state effect 清掉表里剩余记录。
 */
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const cordisDir = path.dirname(require.resolve('@deepseek-ai/cordis/package.json', { paths: [process.env.DSH_INSTALL_DIR] }))
const { Context } = await import(pathToFileURL(path.join(cordisDir, 'lib/index.js')).href)
const plugin = await import(pathToFileURL(fileURLToPath(new URL('../index.js', import.meta.url))).href)

let pass = 0
let fail = 0
function check(name, condition, detail) {
  if (condition) { pass += 1; console.log('PASS ' + name); return }
  fail += 1
  console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)))
}

function makeSession(id) {
  let seq = 0
  const events = new Map()
  const nodes = []
  function append(type, data) {
    seq += 1
    const event = { type, seq, data, time: seq }
    events.set(seq, event)
    nodes.push(seq)
    return event
  }
  const session = {
    id,
    get seq() { return seq },
    surface: { nodes },
    eventAt: (s) => events.get(s),
    append,
  }
  append('user/message', { role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' }, id: 'u1' })
  return session
}

const defs = []
const root = new Context()
let pressureFails = false
const meter = {
  contextPressure() {
    if (pressureFails) throw new Error('probe meter down')
    return { pressureTokens: 1000, contextWindow: 1_000_000 }
  },
  measure(session) {
    const nodes = session.surface.nodes.map((seq) => ({ seq, tokens: 10, heuristicTokens: 10 }))
    return { totalTokens: 1000, surfaceTokens: 1000, baseline: { kind: 'estimated', tokens: 1000 }, nodes }
  },
}
root.provide('tools', { register(def) { defs.push(def) } })
root.provide('tokenMeter', meter)

const fiber = await root.plugin(plugin)
check('真实 Cordis Context 加载插件并注册 context_inspect/edit', defs.some(d => d.name === 'context_inspect') && defs.some(d => d.name === 'context_edit'), defs.map(d => d.name))
const inspectDef = defs.find(d => d.name === 'context_inspect')
const sessionA = makeSession('cordis-probe-a')
const sessionB = makeSession('cordis-probe-b')
const payloadA = { agent: { id: 'AGENT-ID-DIFFERENT', session: sessionA }, turn: 1, step: 1 }
const payloadB = { agent: { id: 'AGENT-ID-DIFFERENT', session: sessionB }, turn: 1, step: 1 }
const next = async () => ({ kind: 'enter', messages: [] })

check('运行时 Context 有 waterfall', typeof root.waterfall === 'function')
async function structure(session) {
  return (await inspectDef.execute({ view: 'structure' }, { agent: { session } })).text
}

pressureFails = true
await root.waterfall('agent/pre-step', payloadA, next)
const aFault = await structure(sessionA)
check('agent.id 与 session.id 不同，失败仍记在 session.id 的会话表里并在 structure 可见', aFault.includes('仪表盘最近一次失败：probe meter down'), aFault.slice(-300))
check('另一个会话不串到这条失败', !(await structure(sessionB)).includes('仪表盘最近一次失败'))

root.emit('session/disposed', sessionA)
check('真实 Cordis emit(session/disposed) 后，该会话的故障记录被清掉', !(await structure(sessionA)).includes('仪表盘最近一次失败'))

await root.waterfall('agent/pre-step', payloadA, next)
check('清理后再次失败，仍可重新记下', (await structure(sessionA)).includes('仪表盘最近一次失败'))
check('卸载前故障线存在', (await structure(sessionA)).includes('仪表盘最近一次失败'))
await fiber.dispose()
const afterDispose = await structure(sessionA)
check('真实 Cordis await fiber.dispose() 后，插件 state effect 清掉了会话表', !afterDispose.includes('仪表盘最近一次失败'), afterDispose.slice(-300))

console.log(`SUMMARY pass=${pass} fail=${fail}`)
process.exitCode = fail === 0 ? 0 : 1
