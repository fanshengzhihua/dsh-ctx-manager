/**
 * 离线验证 dsh-ctx-manager 的整理室。
 * 用假 ctx / session 驱动真实 apply()，覆盖 start/end/cancel、收尾替换、
 * 自动作废、用户插话整段收、系统消息保护、起点失效。
 */
const { apply } = await import(new URL('../index.js', import.meta.url).href)

let pass = 0
let fail = 0
function check(name, condition, detail) {
  if (condition) { pass += 1; return }
  fail += 1
  console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)))
}

// ── 假会话 ──────────────────────────────────────────────────────────────────

function makeSession(id = 'sess-room') {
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
    eventAt(s) { return events.get(s) },
    snapshotEvents() { return [...events.values()] },
    append,
  }
  return {
    session,
    events,
    nodes,
    append,
    user(text, kind = 'user') {
      return append('user/message', { role: 'user', content: [{ type: 'text', text }], source: { kind }, id: 'u' + seq })
    },
    assistant(blocks = []) {
      const content = blocks.length > 0 ? blocks : [{ type: 'text', text: 'ok' }]
      return append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content, source: { kind: 'model', provider: 'p', model: 'm' }, id: 'a' + seq }, stream: [] })
    },
    toolResult(callId = 'c1') {
      return append('tool/result', { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'done' }], source: { kind: 'tool', callId }, toolCallId: callId, id: 't' + seq }, stream: [] })
    },
  }
}

function makeCtx(pressure) {
  const defs = []
  const handlers = []
  const ctx = {
    tools: { register(def) { defs.push(def) } },
    effect(fn) { fn() },
    on(event, handler) { handlers.push({ event, handler }) },
    get(name) {
      if (name !== 'tokenMeter') return undefined
      return {
        contextPressure() {
          return {
            pressureTokens: pressure.value,
            contextWindow: pressure.window ?? 1048576,
          }
        },
        measure() { return { totalTokens: pressure.value, surfaceTokens: pressure.surface ?? 0, nodes: [], baseline: { kind: 'usage' } } },
        estimateMessage() { return 10 },
      }
    },
  }
  ctx.handlers = handlers
  return { ctx, defs, handlers }
}

function tool(defs, name) {
  return defs.find((d) => d.name === name)
}

async function step(ctx, session, pressure, nextMessages = [], stepNum = 1) {
  const handler = ctx.handlers.find((h) => h.event === 'agent/pre-step').handler
  const payload = { agent: { session }, step: stepNum, turn: 2 }
  return handler(payload, async () => ({ kind: 'enter', messages: nextMessages }))
}

async function run() {
  // ── 1. start / 幂等 start / end / 下一步收尾 ────────────────────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s1')
    s.user('先聊别的')
    s.assistant()
    s.user('笔记注入', 'prompt-assistant')

    // 开始整理：真实流程里 assistant 消息（含 tool-call）先落盘，再执行工具
    s.assistant([{ type: 'tool-call', id: 'c1', name: 'context_room', arguments: '{"action":"start"}' }])
    const startSeq = s.nodes[s.nodes.length - 1]
    const started = await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    check('start 报出起点', started.text.includes('起点 seq ' + startSeq), started.text)
    s.toolResult('c1')

    const again = await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    check('再次 start 沿用起点', again.text.includes('还在整理室里') && again.text.includes(String(startSeq)), again.text)

    // 整理期间：想、试、改
    s.assistant([{ type: 'text', text: '这里想一下' }])
    s.assistant([{ type: 'tool-call', id: 'c2', name: 'context_room', arguments: '{"action":"end","note":"这次整理试了两处"}' }])
    const ended = await tool(defs, 'context_room').execute({ action: 'end', note: '这次整理试了两处' }, { agent: { session: s.session } })
    check('end 报出收尾', ended.text.includes('整理结束'), ended.text)
    s.toolResult('c2')
    const beforeSeq = s.nodes[s.nodes.length - 1]

    const nodesBefore = s.nodes.length
    const eventsBefore = s.events.size
    // 收尾发生在轮中（第 2 步）：正常轮内不够 3 万不发仪表，收尾这一步要补一行。
    // 报的是收尾后表面的估算（measure().surfaceTokens + 中文修正），不是收尾前
    // 那次请求的 pressureTokens（value）。surface 独立可配，才验得出用的是哪个。
    pressure.value = 5000
    pressure.surface = 300
    // 工具清单也算进去：headerToolsPrice = ceil(JSON.stringify(tools).length / 4) + 4
    // = ceil(14 / 4) + 4 = 8。
    s.session.requestHeader = () => ({ tools: [{ name: 'x' }] })
    const settledDecision = await step(ctx, s.session, pressure, [], 2)
    const closeEvent = s.events.get(s.session.seq)
    check('收尾写了一条 replace', closeEvent && closeEvent.surfaceOp && closeEvent.surfaceOp.op === 'replace', closeEvent?.surfaceOp)
    check('收尾 source kind', closeEvent.data.source.kind === 'ctx-manager-room', closeEvent.data.source.kind)
    check('收尾原文范围', closeEvent.surfaceOp.startSeq === startSeq && closeEvent.surfaceOp.endSeq === beforeSeq, closeEvent.surfaceOp)
    check('收尾文本带 note', closeEvent.data.content[0].text.includes('这次整理试了两处'), closeEvent.data.content[0].text)
    check('收尾文本带 seq 范围', closeEvent.data.content[0].text.includes(`seq ${startSeq}..${beforeSeq}`), closeEvent.data.content[0].text)
    check('表面被收窄', s.nodes.length === nodesBefore - (beforeSeq - startSeq + 1) + 1, s.nodes.length)
    check('收尾进表面', s.nodes.includes(closeEvent.seq), s.nodes)
    check('收尾那一步补发仪表', settledDecision.messages.some((m) => JSON.stringify(m).includes('整理室收尾后')), settledDecision.messages)
    const settledText = settledDecision.messages.map((m) => m?.content?.[0]?.text ?? '').join('\n')
    const settledNumber = Number((settledText.match(/([\d,]+) tokens（估算）/) ?? [])[1]?.replace(/,/g, ''))
    // 332 = 300（surface）+ round(37 × 0.65)（收尾后表面 37 个中文字）+ 8（工具清单）。
    // 收尾前是 21 个中文字，算错表面会给 314；不加中文修正会给 308；不加工具给 324。
    check('收尾那一步报收尾后的大小', settledNumber === 332, settledDecision.messages)

    // 再走一步：不会重复收尾，也不重复补发仪表
    const seqAfter = s.session.seq
    const afterDecision = await step(ctx, s.session, pressure, [], 3)
    check('不会重复收尾', s.session.seq === seqAfter, s.session.seq)
    check('收尾之后不再补发', !afterDecision.messages.some((m) => JSON.stringify(m).includes('整理室收尾后')), afterDecision.messages)
  }

  // ── 2. cancel：不替换，过程留下 ──────────────────────────────────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s2')
    s.user('开场')
    s.assistant([{ type: 'tool-call', id: 'c1', name: 'context_room', arguments: '{"action":"start"}' }])
    await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    s.toolResult('c1')
    s.assistant()
    const cancelled = await tool(defs, 'context_room').execute({ action: 'cancel' }, { agent: { session: s.session } })
    check('cancel 报作废', cancelled.text.includes('已作废'), cancelled.text)
    const seqBefore = s.session.seq
    await step(ctx, s.session, pressure)
    check('cancel 后不收尾', s.session.seq === seqBefore, s.session.seq)
    const endAfter = await tool(defs, 'context_room').execute({ action: 'end' }, { agent: { session: s.session } }).then(() => null, (e) => e)
    check('cancel 后 end 被拒', endAfter instanceof Error && endAfter.message.includes('不在整理室'), endAfter?.message)
  }

  // ── 2b. move：把起点挪到别的 seq，收尾跟着新起点 ──────────────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s2b')
    s.user('开场')
    s.assistant([{ type: 'tool-call', id: 'c1', name: 'context_room', arguments: '{"action":"start"}' }])
    const startSeq = s.nodes[s.nodes.length - 1]
    await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    s.toolResult('c1')
    s.assistant([{ type: 'text', text: '探路' }])
    const firstSeq = s.nodes[0]

    const noFrom = await tool(defs, 'context_room').execute({ action: 'move' }, { agent: { session: s.session } }).then(() => null, (e) => e)
    check('move 缺 from 被拒', noFrom instanceof Error && noFrom.message.includes('要带 from'), noFrom?.message)

    const badSeq = await tool(defs, 'context_room').execute({ action: 'move', from: 999999 }, { agent: { session: s.session } }).then(() => null, (e) => e)
    check('move 到不存在的 seq 被拒', badSeq instanceof Error && badSeq.message.includes('不在表面上'), badSeq?.message)

    // 拆对的位置：工具结果处（调用在区间外、结果在区间内）
    s.assistant([{ type: 'tool-call', id: 'cX', name: 'foo', arguments: '{}' }])
    s.toolResult('cX')
    const splitSeq = s.nodes[s.nodes.length - 1]
    const split = await tool(defs, 'context_room').execute({ action: 'move', from: splitSeq }, { agent: { session: s.session } }).then(() => null, (e) => e)
    check('move 到拆对位置被拒', split instanceof Error && split.message.includes('分到两边'), split?.message)

    // 合法移动：往回挪到开场
    const moved = await tool(defs, 'context_room').execute({ action: 'move', from: firstSeq }, { agent: { session: s.session } })
    check('move 报出迁移', moved.text.includes('起点已从 seq ' + startSeq) && moved.text.includes('移到 seq ' + firstSeq), moved.text)

    const same = await tool(defs, 'context_room').execute({ action: 'move', from: firstSeq }, { agent: { session: s.session } })
    check('move 到原地报没动', same.text.includes('没动'), same.text)

    // end 之后收尾从新起点开始
    await tool(defs, 'context_room').execute({ action: 'end', note: '只收开场到现在' }, { agent: { session: s.session } })
    s.assistant([{ type: 'tool-call', id: 'c2', name: 'context_room', arguments: '{"action":"end"}' }])
    s.toolResult('c2')
    const beforeCloseSeq = s.nodes[s.nodes.length - 1]
    await step(ctx, s.session, pressure)
    const closeEvent = s.events.get(s.session.seq)
    check('收尾起点跟随 move', closeEvent.surfaceOp.startSeq === firstSeq, closeEvent.surfaceOp)
    check('收尾终点是最后一条', closeEvent.surfaceOp.endSeq === beforeCloseSeq, closeEvent.surfaceOp)
  }

  // ── 2c. move 到系统消息：拒绝 ───────────────────────────────────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s2c')
    s.user('开场')
    s.append('system/message', { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'sys' }], source: { kind: 'system-prompt' }, id: 'sys' } })
    const sysSeq = s.nodes[s.nodes.length - 1]
    s.assistant([{ type: 'tool-call', id: 'c1', name: 'context_room', arguments: '{"action":"start"}' }])
    await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    s.toolResult('c1')
    s.assistant([{ type: 'text', text: '之后' }])
    const sysMove = await tool(defs, 'context_room').execute({ action: 'move', from: sysSeq }, { agent: { session: s.session } }).then(() => null, (e) => e)
    check('move 到系统消息被拒', sysMove instanceof Error && sysMove.message.includes('系统消息'), sysMove?.message)
  }

  // ── 2d. move 跨中间系统消息：允许（收尾会保留最新一条） ─────────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s2d')
    s.user('开场')
    s.assistant([{ type: 'tool-call', id: 'c1', name: 'context_room', arguments: '{"action":"start"}' }])
    await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    s.toolResult('c1')
    const firstSeq = s.nodes[0]
    s.append('system/message', { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'sys' }], source: { kind: 'system-prompt' }, id: 'sys' } })
    s.assistant([{ type: 'text', text: '之后' }])
    const moved = await tool(defs, 'context_room').execute({ action: 'move', from: firstSeq }, { agent: { session: s.session } })
    check('move 跨中间系统消息不再被拒', moved.text.includes('移到 seq ' + firstSeq), moved.text)
  }

  // ── 2e. start 跳过系统消息：起点选在它前面 ───────────────────────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s2e')
    s.user('开场')
    s.assistant()
    s.append('system/message', { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'sys' }], source: { kind: 'system-prompt' }, id: 'sys' } })
    const sysSeq = s.nodes[s.nodes.length - 1]
    const started = await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    check('start 跳过系统消息', !started.text.includes('seq ' + sysSeq), started.text)
    check('start 起点在系统消息之前', started.text.includes('seq ' + s.nodes[1]), started.text)
  }

  // ── 3. 自动作废：水位到兜底线的 90%（窗口 500k → 兜底 400k → 作废线 360k） ──
  {
    const pressure = { value: 0, window: 500000 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s3')
    s.user('开场')
    s.assistant([{ type: 'tool-call', id: 'c1', name: 'context_room', arguments: '{"action":"start"}' }])
    await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    s.toolResult('c1')
    s.assistant()

    pressure.value = 340000 // 兜底线的 85%：不触发
    let seqBefore = s.session.seq
    await step(ctx, s.session, pressure)
    check('兜底线的 85% 不作废', s.session.seq === seqBefore, s.session.seq)

    pressure.value = 370000 // 兜底线的 92.5%：触发
    await step(ctx, s.session, pressure)
    const noteEvent = s.events.get(s.session.seq)
    check('自动作废 append 一条', noteEvent && noteEvent.type === 'user/message' && noteEvent.surfaceOp === 'append', noteEvent?.surfaceOp)
    check('自动作废文本', noteEvent.data.content[0].text.includes('自动作废'), noteEvent.data.content[0].text)

    const endAfter = await tool(defs, 'context_room').execute({ action: 'end' }, { agent: { session: s.session } }).then(() => null, (e) => e)
    check('自动作废后 end 被拒', endAfter instanceof Error && endAfter.message.includes('不在整理室'), endAfter?.message)
    seqBefore = s.session.seq
    await step(ctx, s.session, pressure)
    check('自动作废后不再收尾', s.session.seq === seqBefore, s.session.seq)
  }

  // ── 4. 用户插话：整段收掉，包括插话 ──────────────────────────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s4')
    s.user('开场')
    s.assistant([{ type: 'tool-call', id: 'c1', name: 'context_room', arguments: '{"action":"start"}' }])
    const startSeq = s.nodes[s.nodes.length - 1]
    await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    s.toolResult('c1')
    s.assistant([{ type: 'text', text: '整理中' }])
    const lastAssistant = s.nodes[s.nodes.length - 1]
    const userMsg = s.user('用户插话')

    await tool(defs, 'context_room').execute({ action: 'end' }, { agent: { session: s.session } })
    s.assistant([{ type: 'tool-call', id: 'c2', name: 'context_room', arguments: '{"action":"end"}' }])
    s.toolResult('c2')
    const surfaceEnd = s.nodes[s.nodes.length - 1]
    await step(ctx, s.session, pressure)
    const closeEvent = s.events.get(s.session.seq)
    check('插话处收尾', closeEvent.surfaceOp.endSeq === surfaceEnd, { end: closeEvent.surfaceOp.endSeq, want: surfaceEnd })
    check('插话那条也被收了', !s.nodes.includes(userMsg.seq), s.nodes)
    check('收尾起点对', closeEvent.surfaceOp.startSeq === startSeq, closeEvent.surfaceOp)
  }

  // ── 5. 系统消息：中间照收，最新一条留在表面 ────────────────────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s5')
    // 真实会话的表面第一条永远是系统提示：收尾区间从它之后开始，它不动。
    s.append('system/message', { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'sys-head' }], source: { kind: 'system-prompt' }, id: 'sys-head' } })
    const headSys = s.nodes[s.nodes.length - 1]
    s.user('开场')
    s.assistant([{ type: 'tool-call', id: 'c1', name: 'context_room', arguments: '{"action":"start"}' }])
    const startSeq = s.nodes[s.nodes.length - 1]
    await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    s.toolResult('c1')
    // 第一次重启注入的系统消息：落在区间中间，照收。
    s.append('system/message', { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'sys-old' }], source: { kind: 'system-prompt' }, id: 'sys-old' } })
    const oldSys = s.nodes[s.nodes.length - 1]
    s.assistant([{ type: 'text', text: '中间过程' }])
    const midContent = s.nodes[s.nodes.length - 1]
    // 第二次重启注入的最新系统消息：留在表面。
    s.append('system/message', { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'sys-new' }], source: { kind: 'system-prompt' }, id: 'sys-new' } })
    const newSys = s.nodes[s.nodes.length - 1]
    await tool(defs, 'context_room').execute({ action: 'end', note: '中间收掉' }, { agent: { session: s.session } })
    pressure.value = 5000
    await step(ctx, s.session, pressure)
    const closeEvent = s.events.get(s.session.seq)
    check('收尾停在最新系统消息之前', closeEvent && closeEvent.surfaceOp && closeEvent.surfaceOp.endSeq === midContent, closeEvent?.surfaceOp)
    check('中间系统消息被收', !s.nodes.includes(oldSys), s.nodes)
    check('最新系统消息保留', s.nodes.includes(newSys), s.nodes)
    check('首条系统提示保留', s.nodes.includes(headSys), s.nodes)
    check('起点到中间的内容被收', !s.nodes.includes(startSeq) && !s.nodes.includes(midContent), s.nodes)
    check('收尾后只剩首条系统提示和最新系统消息', s.nodes.filter((seq) => s.events.get(seq)?.type === 'system/message').length === 2, s.nodes)
  }

  // ── 5b. 区间里没有系统消息：收整段到末尾 ───────────────────────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s5b')
    s.append('system/message', { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'sys-head' }], source: { kind: 'system-prompt' }, id: 'sys-head' } })
    const headSys = s.nodes[s.nodes.length - 1]
    s.user('开场')
    s.assistant([{ type: 'tool-call', id: 'c1', name: 'context_room', arguments: '{"action":"start"}' }])
    const startSeq = s.nodes[s.nodes.length - 1]
    await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    s.toolResult('c1')
    await tool(defs, 'context_room').execute({ action: 'end', note: '整段收' }, { agent: { session: s.session } })
    const beforeClose = s.nodes[s.nodes.length - 1]
    pressure.value = 5000
    await step(ctx, s.session, pressure)
    const closeEvent = s.events.get(s.session.seq)
    check('区间里没有系统消息时收到末尾', closeEvent && closeEvent.surfaceOp && closeEvent.surfaceOp.endSeq === beforeClose, closeEvent?.surfaceOp)
    check('首条系统提示保留（5b）', s.nodes.includes(headSys), s.nodes)
    check('起点到末尾全收走', !s.nodes.includes(startSeq), s.nodes)
  }

  // ── 6. 没开始就 end / cancel：报错 ─────────────────────────────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s6')
    s.user('开场')
    s.assistant()
    const endErr = await tool(defs, 'context_room').execute({ action: 'end' }, { agent: { session: s.session } }).then(() => null, (e) => e)
    check('没开始就 end 报错', endErr instanceof Error && endErr.message.includes('先 start'), endErr?.message)
    const cancelErr = await tool(defs, 'context_room').execute({ action: 'cancel' }, { agent: { session: s.session } }).then(() => null, (e) => e)
    check('没开始就 cancel 报错', cancelErr instanceof Error && cancelErr.message.includes('不在整理室'), cancelErr?.message)
    const badAction = await tool(defs, 'context_room').execute({ action: 'jump' }, { agent: { session: s.session } }).then(() => null, (e) => e)
    check('未知 action 报错', badAction instanceof Error && badAction.message.includes('start / end / cancel'), badAction?.message)
  }

  // ── 7. 起点被别的替换拿走：放弃收尾，状态保留 ──────────────────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s7')
    s.user('开场')
    s.assistant([{ type: 'tool-call', id: 'c1', name: 'context_room', arguments: '{"action":"start"}' }])
    const startSeq = s.nodes[s.nodes.length - 1]
    await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    s.toolResult('c1')
    // 模拟更早的一次替换把起点拿走了
    s.append('user/message', { role: 'user', content: [{ type: 'text', text: '占位' }], source: { kind: 'ctx-manager-edit' }, id: 'x' }, { surfaceOp: { op: 'replace', startSeq, endSeq: startSeq }, sourceEventSeqs: [startSeq] })
    await tool(defs, 'context_room').execute({ action: 'end' }, { agent: { session: s.session } })
    const seqBefore = s.session.seq
    await step(ctx, s.session, pressure)
    const failNote = s.events.get(s.session.seq)
    check('起点失效：不收尾，留一句没收成', failNote && failNote.data.content[0].text.includes('没收成'), failNote?.data.content[0].text)
  }

  // ── 8. start 前面有兄弟工具结果：起点回退到安全切口 ────────────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s8')
    s.user('开场')
    // 同一条 assistant 消息里先调 inspect、再调 start；inspect 的结果先落盘
    s.assistant([{ type: 'tool-call', id: 'x', name: 'context_inspect' }, { type: 'tool-call', id: 'c1', name: 'context_room' }])
    const assistantSeq = s.nodes[s.nodes.length - 1]
    s.toolResult('x')
    const started = await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    check('起点回退到 assistant 消息，不落在兄弟结果上', started.text.includes('起点 seq ' + assistantSeq), started.text + ' / want ' + assistantSeq)
    s.toolResult('c1')
    s.assistant([{ type: 'text', text: '结束' }])
    await tool(defs, 'context_room').execute({ action: 'end' }, { agent: { session: s.session } })
    await step(ctx, s.session, pressure)
    const closeEvent = s.events.get(s.session.seq)
    check('兄弟结果场景：收尾成功', closeEvent && closeEvent.surfaceOp && closeEvent.surfaceOp.op === 'replace', closeEvent?.surfaceOp)
  }

  // ── 9. 收尾还没跑时再 start：拒绝，避免新间起点被旧间收走 ──────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s9')
    s.user('开场')
    s.assistant([{ type: 'tool-call', id: 'c1', name: 'context_room' }])
    await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    s.toolResult('c1')
    s.assistant([{ type: 'text', text: '完' }])
    await tool(defs, 'context_room').execute({ action: 'end' }, { agent: { session: s.session } })
    const again = await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } }).then(() => null, (e) => e)
    check('收尾未完成时再 start 被拒', again instanceof Error && again.message.includes('还没收尾'), again?.message)
  }

  // ── 10. note 超兜底上限：拒绝且不收尾，写短了还能 end ────────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s10')
    s.user('开场')
    await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    const seqBefore = s.session.seq
    let tooLong
    try {
      await tool(defs, 'context_room').execute({ action: 'end', note: '长'.repeat(6001) }, { agent: { session: s.session } })
    } catch (error) {
      tooLong = error.message
    }
    check('note 超长被拒', tooLong !== undefined && tooLong.includes('上限 6000'), tooLong)
    check('note 超长不收尾', s.session.seq === seqBefore, s.session.seq)
    const retry = await tool(defs, 'context_room').execute({ action: 'end', note: '短' }, { agent: { session: s.session } }).then(() => null, (e) => e)
    check('写短了能正常 end', retry === null, retry?.message)
  }

  // ── 11. 整理室里碰起点：context_edit 当场拒绝，不等 end ──────────────
  {
    const pressure = { value: 0 }
    const { ctx, defs } = makeCtx(pressure)
    apply(ctx)
    const s = makeSession('s11')
    s.user('开场')
    s.assistant([{ type: 'tool-call', id: 'c1', name: 'context_room' }])
    const startSeq = s.nodes[s.nodes.length - 1]
    await tool(defs, 'context_room').execute({ action: 'start' }, { agent: { session: s.session } })
    s.toolResult('c1')
    // 区间从起点前一条到最后一条：不拆工具对，但把起点包在里面
    const fromSeq = s.nodes[0]
    const toSeq = s.nodes[s.nodes.length - 1]
    const nodesBefore = s.nodes.length
    let originError
    try {
      await tool(defs, 'context_edit').execute({ edits: [{ from: fromSeq, to: toSeq, text: '改' }] }, { agent: { session: s.session } })
    } catch (error) {
      originError = error
    }
    check('整理室里碰起点被拒', originError !== undefined && String(originError.message).includes('整理室的起点'), originError?.message)
    check('被拒后表面没变', s.nodes.length === nodesBefore, s.nodes.length)
  }

  console.log(fail === 0 ? `PASS 全部 ${pass} 项` : `FAIL ${fail} 项，通过 ${pass} 项`)
  process.exit(fail === 0 ? 0 : 1)
}

run()
