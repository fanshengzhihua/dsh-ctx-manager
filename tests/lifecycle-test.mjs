/**
 * 验证每个插件实例的会话表会跟着会话/卸载走：
 * - session/disposed 清掉这个会话的四张表，其他会话不受影响；
 * - 卸载 effect 清掉整个实例记住的东西；
 * - 两个实例的会话表和 adviceLine 不互相串；
 * - 注册清理监听失败时留下可读的故障，仪表/整理室仍可用。
 * 假的 ctx/session 驱动真实 apply()，不代表 Cordis 真机的卸载时序。
 */
const { apply } = await import(new URL('../index.js', import.meta.url).href)

let pass = 0
let fail = 0
function check(name, condition, detail) {
  if (condition) { pass += 1; return }
  fail += 1
  console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)))
}

// ── 假会话 / 假 ctx ─────────────────────────────────────────────────────────

function makeSession(id) {
  let seq = 0
  const events = new Map()
  const nodes = []
  function append(type, data, opts) {
    seq += 1
    const event = { type, seq, data, time: seq, ...(opts || {}) }
    events.set(seq, event)
    const op = opts && opts.surfaceOp
    if (!op || op === 'append') {
      nodes.push(seq)
    } else if (op.op === 'replace') {
      const fromIdx = nodes.indexOf(op.startSeq)
      for (const s of (opts.sourceEventSeqs || [])) {
        const i = nodes.indexOf(s)
        if (i >= 0) nodes.splice(i, 1)
      }
      nodes.splice(fromIdx >= 0 ? fromIdx : nodes.length, 0, seq)
    }
    return event
  }
  const session = {
    id,
    get seq() { return seq },
    surface: { nodes },
    eventAt: (s) => events.get(s),
    append,
  }
  return {
    session,
    events,
    nodes,
    user(text) {
      return append('user/message', {
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
        id: 'u' + seq,
      })
    },
  }
}

function makeHarness({ adviceLine, failDisposed = false } = {}) {
  let pressure = 1000
  let meterFails = false
  const meter = {
    contextPressure() {
      if (meterFails) throw new Error('meter down')
      return { pressureTokens: pressure, contextWindow: 1_000_000 }
    },
    measure(session) {
      const nodes = session.surface.nodes.map((seq) => ({ seq, tokens: 10, heuristicTokens: 10 }))
      return {
        totalTokens: 1000,
        surfaceTokens: 1000,
        baseline: { kind: 'estimated', tokens: 1000 },
        nodes,
      }
    },
  }
  const defs = []
  const handlers = new Map()
  const effects = []
  const ctx = {
    tools: { register(def) { defs.push(def) } },
    effect(fn, label) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effects.push({ label, cleanup })
      return () => {}
    },
    on(event, handler) {
      if (failDisposed && event === 'session/disposed') throw new Error('no disposal event')
      const list = handlers.get(event) || []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    get(name) { return name === 'tokenMeter' ? meter : undefined },
  }
  apply(ctx, adviceLine === undefined ? undefined : { meter: { adviceLine } })
  return {
    defs,
    handlers,
    effects,
    setPressure(value) { pressure = value },
    setMeterFails(value) { meterFails = value },
    step(session, turn = 1, step = 1) {
      const handler = handlers.get('agent/pre-step')[0]
      return handler({ agent: { id: session.id, session }, turn, step }, async () => ({ kind: 'enter', messages: [] }))
    },
    async tool(session, name, args) {
      const def = defs.find((item) => item.name === name)
      return def.execute(args, { agent: { id: session.id, session } })
    },
    async inspectText(session) {
      return (await this.tool(session, 'context_inspect', { view: 'structure' })).text
    },
    disposeSession(session) {
      for (const handler of handlers.get('session/disposed') || []) handler(session)
    },
    disposeState() {
      for (const item of effects) {
        if (item.label === 'ctx-manager: state') item.cleanup()
      }
    },
  }
}

function messageText(decision) {
  return decision.messages.map((message) => message?.content?.[0]?.text || '').join('\n')
}

async function rejection(promise) {
  try {
    await promise
    return undefined
  } catch (error) {
    return error
  }
}

// ── 1. session/disposed：只清这个会话，其他会话不受影响 ──────────────────

{
  const h = makeHarness()
  const a = makeSession('lifecycle-a')
  const b = makeSession('lifecycle-b')
  a.user('开局 A')
  b.user('开局 B')

  await h.step(a.session, 1)
  await h.step(b.session, 1)

  // 让两个会话都记下同样的「上次失败」，之后验证只清 A 的。
  h.setMeterFails(true)
  await h.step(a.session, 2)
  await h.step(b.session, 2)
  h.setMeterFails(false)
  check('失败先记在 A 的 structure 里', (await h.inspectText(a.session)).includes('仪表盘最近一次失败'))
  check('失败先记在 B 的 structure 里', (await h.inspectText(b.session)).includes('仪表盘最近一次失败'))

  await h.tool(a.session, 'context_room', { action: 'start' })
  await h.tool(b.session, 'context_room', { action: 'start' })

  h.disposeSession(a.session)
  const aStructure = await h.inspectText(a.session)
  const bStructure = await h.inspectText(b.session)
  check('disposed 清掉 A 的故障记录', !aStructure.includes('仪表盘最近一次失败'), aStructure.slice(-160))
  check('disposed 不影响 B 的故障记录', bStructure.includes('仪表盘最近一次失败'))

  h.setPressure(2000)
  const aNext = await h.step(a.session, 3)
  const bNext = await h.step(b.session, 3)
  check('disposed 清掉 A 的上一轮记录', !messageText(aNext).includes('比上一轮'), messageText(aNext))
  check('disposed 不动 B 的上一轮记录', messageText(bNext).includes('比上一轮 +1,000'), messageText(bNext))

  const aEnd = await rejection(h.tool(a.session, 'context_room', { action: 'end' }))
  check('disposed 清掉 A 还开着的整理室', aEnd instanceof Error && aEnd.message.includes('不在整理室'), aEnd?.message)
  const bEnd = await h.tool(b.session, 'context_room', { action: 'end' })
  check('disposed 不动 B 的整理室', bEnd.text.includes('整理结束'), bEnd.text)
}

// ── 2. session/disposed 也清掉「已经 end、等下一步收尾」的整理室 ──────────

{
  const h = makeHarness()
  const s = makeSession('lifecycle-closing')
  s.user('准备整理')
  await h.tool(s.session, 'context_room', { action: 'start' })
  await h.tool(s.session, 'context_room', { action: 'end', note: '准备收尾' })
  const seqBefore = s.session.seq
  h.disposeSession(s.session)
  await h.step(s.session, 2)
  check('disposed 清掉待收尾整理室，下一步不再替换', s.session.seq === seqBefore, { before: seqBefore, after: s.session.seq })
}

// ── 3. 卸载 effect：整个实例的表清空，包住还开着的和待收尾的 ──────────────

{
  const h = makeHarness()
  const a = makeSession('lifecycle-unload-a')
  const b = makeSession('lifecycle-unload-b')
  a.user('开局 A')
  b.user('开局 B')

  await h.step(a.session, 1)
  await h.step(b.session, 1)
  h.setMeterFails(true)
  await h.step(a.session, 2)
  h.setMeterFails(false)

  await h.tool(a.session, 'context_room', { action: 'start' })
  await h.tool(b.session, 'context_room', { action: 'start' })
  await h.tool(b.session, 'context_room', { action: 'end', note: '待收尾' })

  h.disposeState()
  const structure = await h.inspectText(a.session)
  check('卸载后故障记录清掉', !structure.includes('仪表盘最近一次失败'), structure.slice(-160))

  h.setPressure(2000)
  const next = await h.step(a.session, 3)
  check('卸载后旧 pre-step 不再追加仪表', messageText(next) === '', messageText(next))

  const end = await rejection(h.tool(a.session, 'context_room', { action: 'end' }))
  check('卸载后开着的整理室清掉', end instanceof Error && end.message.includes('不在整理室'), end?.message)

  const seqBefore = b.session.seq
  await h.step(b.session, 3)
  check('卸载后待收尾整理室不再替换', b.session.seq === seqBefore, { before: seqBefore, after: b.session.seq })
}

// ── 4. 两个实例：adviceLine 和会话表都不互相串 ────────────────────────────

{
  const one = makeHarness()
  const two = makeHarness({ adviceLine: 300000 })
  const oneSession = makeSession('same-session-id')
  const twoSession = makeSession('same-session-id')
  oneSession.user('一')
  twoSession.user('二')

  one.setPressure(50000)
  two.setPressure(50000)
  const oneOut = await one.step(oneSession.session, 1)
  const twoOut = await two.step(twoSession.session, 1)
  check('实例一仍用自己的 16 万建议线', messageText(oneOut).includes('16 万建议线'), messageText(oneOut))
  check('实例二用自己的 30 万建议线', messageText(twoOut).includes('30 万建议线'), messageText(twoOut))

  await one.tool(oneSession.session, 'context_room', { action: 'start' })
  const twoEnd = await rejection(two.tool(twoSession.session, 'context_room', { action: 'end' }))
  check('同 id 的整理室不跨实例', twoEnd instanceof Error && twoEnd.message.includes('不在整理室'), twoEnd?.message)
}

// ── 5. session/disposed 监听注册失败：留下可读故障，不打断其他功能 ────────

{
  const h = makeHarness({ failDisposed: true })
  const s = makeSession('lifecycle-no-disposed')
  s.user('你好')
  check('清理监听注册失败后 pre-step 仍注册', h.handlers.get('agent/pre-step')?.length === 1)

  await h.step(s.session, 1)
  const structure = await h.inspectText(s.session)
  check('注册失败在 structure 里可读', structure.includes('仪表盘最近一次失败：session/disposed 监听注册失败'), structure.slice(-200))

  await h.tool(s.session, 'context_room', { action: 'start' })
  const ended = await h.tool(s.session, 'context_room', { action: 'end', note: '仍可用' })
  check('清理监听注册失败时整理室仍可用', ended.text.includes('整理结束'), ended.text)
}

// ── 6. 清理键取 session.id；即使 agent.id 不同也找得到 ───────────────────

{
  const h = makeHarness()
  const s = makeSession('lifecycle-keyed-by-session')
  s.user('你好')
  const handler = h.handlers.get('agent/pre-step')[0]
  const payload = (turn) => ({ agent: { id: 'different-agent-id', session: s.session }, turn, step: 1 })
  const enter = async () => ({ kind: 'enter', messages: [] })

  await handler(payload(1), enter)
  h.disposeSession(s.session)
  h.setPressure(2000)
  const text = messageText(await handler(payload(2), enter))
  check('清表按 session.id，不靠 agent.id：disposed 后上一轮记录仍清掉',
    text.includes('第 2 轮') && !text.includes('比上一轮'), text)
}

// ── 7. 卸载发生在 await next() 期间：恢复后不再补仪表 ────────────────────

{
  const h = makeHarness()
  const s = makeSession('lifecycle-inflight')
  s.user('你好')
  const handler = h.handlers.get('agent/pre-step')[0]
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const pending = handler(
    { agent: { id: s.id, session: s.session }, turn: 1, step: 1 },
    async () => { await gate; return { kind: 'enter', messages: [] } },
  )
  h.disposeState()
  release()
  const decision = await pending
  check('await next() 期间卸载：恢复后不再补仪表', messageText(decision) === '', messageText(decision))
}

console.log(fail === 0 ? `PASS 全部 ${pass} 项` : `FAIL ${fail} 项，通过 ${pass} 项`)
process.exit(fail === 0 ? 0 : 1)
