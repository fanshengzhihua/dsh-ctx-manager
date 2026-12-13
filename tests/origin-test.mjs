/**
 * 离线验证「谁改的」：四种 replace 来源的分辨、past 的排序、search 的标签、
 * edit 返回的原文 seq、structure 的重复检测。
 *
 * 这四类替换在日志里形状不同，是它们能被区分的前提：
 * 自动剪裁落地是 tool/result（宿主强制原地改写），兜底压缩是
 * compact-checkpoint，本插件的两种是 ctx-manager-edit / ctx-manager-room。
 */
const { apply } = await import(new URL('../index.js', import.meta.url).href)

let pass = 0
let fail = 0
function check(name, condition, detail) {
  if (condition) { pass += 1; return }
  fail += 1
  console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)))
}

// ── 假会话 ───────────────────────────────────────────────────────────────────
// seq 从 0 起算，和真实 Session 一致（`seq = log.length`）。从 1 起算会让
// `seq < session.seq` 的扫描窗口漏掉最后一条，测出来的是脚手架的错。
function makeSession(id = 'sess-origin') {
  let count = 0
  const events = new Map()
  const nodes = []
  function append(type, data, opts) {
    if (Array.isArray(type)) return type.map((input) => append(input[0], input[1], input[2]))
    const index = count
    count += 1
    const event = { type, seq: index, data, time: index, ...(opts || {}) }
    events.set(index, event)
    const op = opts && opts.surfaceOp
    if (!op || op === 'append') {
      nodes.push(index)
    } else if (op.op === 'replace') {
      const fromIdx = nodes.indexOf(op.startSeq)
      for (const s of (opts.sourceEventSeqs || [])) {
        const i = nodes.indexOf(s)
        if (i >= 0) nodes.splice(i, 1)
      }
      nodes.splice(fromIdx >= 0 ? fromIdx : nodes.length, 0, index)
    }
    return event
  }
  const session = {
    id,
    get seq() { return count },
    surface: { nodes, replaceGeneration: 0 },
    eventAt(s) { return events.get(s) },
    append,
  }
  return { session, events, nodes, append }
}

function makeCtx() {
  const defs = []
  const ctx = {
    tools: { register(def) { defs.push(def) } },
    effect(fn) { fn() },
    on() {},
    get(name) {
      if (name !== 'tokenMeter') return undefined
      return {
        contextPressure() { return { pressureTokens: 1000, contextWindow: 1000000 } },
        measure() { return { totalTokens: 1000, surfaceTokens: 500, nodes: [], baseline: { kind: 'usage' } } },
        estimateMessage() { return 10 },
      }
    },
  }
  return { ctx, defs }
}

function tool(defs, name) {
  return defs.find((def) => def.name === name)
}

let serial = 0
function message(role, content, kind) {
  serial += 1
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content
  return { role, content: blocks, source: { kind }, id: 'm' + serial }
}

async function run() {
  const { ctx, defs } = makeCtx()
  apply(ctx)
  const s = makeSession()
  const exec = { agent: { session: s.session } }

  // 表面底子。工具调用与结果必须配对，否则 `balanceCuts` 拒绝一切编辑。
  const u1 = s.append('user/message', message('user', '开场里有「鲸落」两个字', 'user'))
  const a2 = s.append('assistant/message', { message: message('assistant', 'A'.repeat(120), 'model') })
  const a3 = s.append('assistant/message', { message: message('assistant', 'A'.repeat(120), 'model') })
  const a4 = s.append('assistant/message', {
    message: message('assistant', [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }], 'model'),
  })
  const r5 = s.append('tool/result', { message: message('tool', '工具结果的原文在这里', 'tool') })

  // 四种来源各一次
  const prune = s.append('tool/result', { message: message('tool', '剪过的头尾', 'tool') }, {
    surfaceOp: { op: 'replace', startSeq: r5.seq, endSeq: r5.seq },
    sourceEventSeqs: [r5.seq],
  })
  const edit = s.append('user/message', message('user', '我压成一句话', 'ctx-manager-edit'), {
    surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: u1.seq },
    sourceEventSeqs: [u1.seq],
  })
  const room = s.append('user/message', message('user', '[整理] 痕迹', 'ctx-manager-room'), {
    surfaceOp: { op: 'replace', startSeq: a2.seq, endSeq: a2.seq },
    sourceEventSeqs: [a2.seq],
  })
  const compact = s.append('user/message', message('user', '摘要', 'compact-checkpoint'), {
    surfaceOp: { op: 'replace', startSeq: a3.seq, endSeq: a3.seq },
    sourceEventSeqs: [a3.seq],
  })
  check('场景自洽：工具调用与结果都在表面', s.nodes.includes(a4.seq) && s.nodes.includes(prune.seq), s.nodes)

  // ── 1. past：四种来源分开计数 ─────────────────────────────────────────
  {
    const out = await tool(defs, 'context_inspect').execute({ view: 'past' }, exec)
    check('past 分清四种来源', out.text.includes('我改的 1')
      && out.text.includes('整理室 1')
      && out.text.includes('兜底压缩 1')
      && out.text.includes('自动剪裁 1'), out.text)
    check('past 每行带来源名', out.text.includes(`replace @ seq ${edit.seq} · 我改的`)
      && out.text.includes(`replace @ seq ${prune.seq} · 自动剪裁`), out.text)
    check('past 把我改的排在自动剪裁前面',
      out.text.indexOf(`replace @ seq ${edit.seq}`) < out.text.indexOf(`replace @ seq ${prune.seq}`), out.text)
    check('past 把整理室排在兜底压缩前面',
      out.text.indexOf(`replace @ seq ${room.seq}`) < out.text.indexOf(`replace @ seq ${compact.seq}`), out.text)
  }

  // ── 2. search：被遮蔽命中带上来源 ─────────────────────────────────────
  {
    const out = await tool(defs, 'context_inspect').execute({ view: 'search', q: '鲸落' }, exec)
    check('search 命中被遮蔽的原文', out.text.includes(`#${u1.seq}`), out.text)
    check('search 说清是谁改的', out.text.includes(`我改的（原 ${u1.seq}..${u1.seq}）`), out.text)
    check('search 的计数用「被遮蔽」', out.text.includes('被遮蔽 1'), out.text)
    check('search 的头部列出各来源', out.text.includes('我改的 1 · 整理室 1 · 兜底压缩 1 · 自动剪裁 1'), out.text)
  }

  // ── 3. structure：同文重复要报出来 ────────────────────────────────────
  {
    const dup1 = s.append('user/message', message('user', 'B'.repeat(120), 'user'))
    const dup2 = s.append('user/message', message('user', 'B'.repeat(120), 'user'))
    const out = await tool(defs, 'context_inspect').execute({}, exec)
    check('structure 报同文重复', out.text.includes('另有重复') && out.text.includes('同文 1 组'), out.text)
    check('structure 重复行不再列举 seq', !out.text.includes(`#${dup1.seq} = #${dup2.seq}`), out.text)
  }

  // ── 3b. 前缀相同、结尾不同不算重复（只看前 400 字符会误判）────────────
  {
    const prefix = 'C'.repeat(400)
    const a = s.append('user/message', message('user', prefix + '尾巴甲', 'user'))
    const b = s.append('user/message', message('user', prefix + '尾巴乙', 'user'))
    const out = await tool(defs, 'context_inspect').execute({}, exec)
    check('structure 不把前缀相同的两条当成重复', out.text.includes('同文 1 组') && !out.text.includes('同文 2 组'), out.text)
  }

  // ── 4. edit：返回被遮蔽的 seq 数值范围 ────────────────────────────────
  {
    const target = s.nodes[s.nodes.length - 1]
    const out = await tool(defs, 'context_edit').execute({ edits: [{ from: target, to: target, text: '压掉这一条' }] }, exec)
    check('edit 单处也回报原文 seq', out.text.includes(`原文在 seq ${target}..${target}`), out.text)
    check('edit 提示 past 读得回', out.text.includes('view=past 读得回'), out.text)
  }

  // ── 5. 系统消息：非首条能改（宿主只保护 surface node 0） ──────────────
  {
    const sys = s.append('system/message', { message: message('system', '第二份系统提示（重复的那份）', 'system-prompt') })
    check('场景里首条不是系统消息', s.nodes[0] !== sys.seq, s.nodes)
    const out = await tool(defs, 'context_edit').execute({ edits: [{ from: sys.seq, to: sys.seq, text: '压掉重复的系统提示' }] }, exec)
    check('非首条系统消息能改', out.text.includes(`原文在 seq ${sys.seq}..${sys.seq}`), out.text)
  }

  console.log(`全部 ${pass} 项通过`)
  if (fail > 0) { console.log(`${fail} 项失败`); process.exit(1) }
}

await run()
