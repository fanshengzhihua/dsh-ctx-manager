/**
 * dsh-ctx-manager — context control for one session, mounted as one host-plane
 * plugin row in the bundle patch instead of inside an agent preset.
 *
 * It does three things:
 *   1. Registers the tool `context_inspect` (read-only views of the context).
 *   2. Registers the tool `context_edit` (replace a range with text of your
 *      own). It refuses what would break the surface (missing nodes, unbalanced
 *      tool pairing, a compaction in flight) and reports the size before and
 *      after instead of judging the trade: whether a rewrite is worth its cache
 *      cost is the caller's judgement, not ours. One policy refusal sits beyond
 *      the contract — surface node 0 holds the system prompt the host protects
 *      (see editContext); every later system message is ordinary surface.
 *   3. Injects one meter line at the first step of every turn, so the model
 *      always knows how full the context is without having to ask. The line is
 *      APPENDED as a new `user/message`, never used to replace an older one:
 *      replacing rewrites the surface and drops the prefix cache.
 *
 * Why this file imports no package: a plugin installed into a profile resolves
 * bare specifiers from the profile's node_modules, and a profile may not carry
 * `@deepseek-ai/dsh-tools` (this profile only has cosmokit/schemastery under
 * `@deepseek-ai/`). A relative import of a file next to this one is not a bare
 * specifier, so that one is fine. `ctx.tools.register()` accepts a plain
 * definition object —
 * it only requires `name`, `description`, `parameters` and
 * `output: { schema, render }` — so the object `defineTool()` would build is
 * constructed by hand here. No runtime API beyond the documented `ctx` services
 * is used.
 *
 * Tool: `context_inspect`
 *   view=structure : total tokens, context window, token split by event type (few lines)
 *   view=range     : one line per surface node; from/to optional (default: whole surface, 200 lines)
 *   view=search    : find `q` in everything the session still holds, incl. shadowed text
 *   view=past      : original text shadowed by a surface `replace`, read from the log
 *
 * Tool: `context_edit` — replace one contiguous surface span with your own
 *   text. The span runs by surface position, the same span view=range prints;
 *   the original stays readable through view=past.
 *
 * Data sources (verified against the installed 0.3.0-rc.1 packages):
 *   exec.agent.session            — runtime-types.ts:194 (`readonly session: Session`)
 *   session.surface.nodes         — dsh-session/src/surface.ts:245 (`SessionSurface.nodes`)
 *   session.surface.replaceGeneration — same file, line 249
 *   session.eventAt(seq)          — dsh-session/src/index.ts:745 (deprecated but working)
 *   session.seq                   — dsh-session/src/index.ts:791
 *   ctx.tokenMeter.measure(session)          — dsh-token-meter/src/index.ts:151
 *   ctx.tokenMeter.contextPressure(session)  — dsh-token-meter/src/index.ts:122
 *
 * Structure: 结构.md (blocks, dependencies, current state).
 * Map: 地图.md (feature→symbol, symptom→check; scripts/check-map.mjs verifies).
 *
 * @module dsh-ctx-manager
 */


/** Cordis plugin name (must stay the value the bundle patch mounts). */
export const name = 'dsh-ctx-manager'

/** The tool registry is the only service this plugin cannot work without. */
export const inject = ['tools']

/** Accepted `view` values. */
const VIEWS = ['structure', 'range', 'search', 'past']

// Bounded outputs: a context tool must never itself flood the context.
const DEFAULT_RANGE_ROWS = 200
const MAX_RANGE_ROWS = 500
const MAX_SEARCH_HITS = 40
const MAX_PAST_REPLACEMENTS = 20
const MAX_PAST_SHADOWED = 60
const MAX_SCAN_EVENTS = 100000
const SNIPPET_CHARS = 80
/** Character budget for `past` in full-text mode: a range means "read it out". */
const PAST_FULL_CHARS = 30000
const SEARCH_BEFORE = 40
const SEARCH_AFTER = 80

const INSPECT_DESCRIPTION = [
  '查看当前会话的上下文，只读，不改变任何东西。',
  'structure：整体形状——总量、窗口、最近一次请求的压力（是最近一次请求的数字，不是当下）、可压的部分与下一次请求的预计、按用途的 token 分布、重复内容。',
  'range：按表面位置列出节点，每条给 seq、类型、来源、大小和开头；省略范围从第一条起，默认 200 行，lines 可调到 500；超出会说明截断。',
  'search：在上下文和被替换掉的原文里搜关键词，返回命中的 seq 与上下文；思维链也算正文；一次最多列 40 条命中（会说明还剩多少）。',
  'past：读回被替换掉的原文；不带范围列每次替换并分组（最多 20 次替换、60 个节点），带范围打印全文，一次最多 3 万字符。',
].join('\n')

const INSPECT_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    view: {
      type: 'string',
      enum: VIEWS,
      description: '选哪种视图，默认 structure。',
    },
    from: {
      type: 'number',
      description: 'range 的起始 seq（含），-1 是最后一条；省略从头。只在 range/past 下用；view=search 传 from/to 会报错，structure 忽略。past 里按 seq 数值取。',
    },
    to: {
      type: 'number',
      description: 'range 的结束 seq（含），省略到尾，负数会被拒绝；past 里是上界。只与 range/past 一起用；search 传会报错，structure 忽略。',
    },
    q: {
      type: 'string',
      description: '搜索词，view=search 时必填（工具参数和推理也算正文）。',
    },
    lines: {
      type: 'number',
      description: 'range 一次显示多少行；默认 200（表面更短时给整条），最多 500；超出截断会说明。',
    },
  },
}

const EDIT_DESCRIPTION = [
  '把上下文里的一段或多段换成你写的文字。换进去的内容以 user 消息落在原位，写成你希望它读起来的样子，别模仿用户的口吻。',
  '原文不会丢，context_inspect 的 past 视图读得回。',
  '一处不合法则整次不写：不能拆开一次工具调用和它的结果，不能盖住表面第一条系统消息（宿主保护）或整理室的起点；切点会把一次工具调用和它的结果分到两边时，会给出最近的合法切点。',
  '按表面位置取段：from 在表面上排在 to 之前即可；同一个节点只换这一条；区间不能重叠；text 不能为空。',
  '改一处也写成数组；一次带多处是同一个请求，按同一份表面一起校验，不会改一半。',
  '改完报落位位置、被替换原文的 seq 范围（past 按这个读全文）、前后 token 和改后表面字符量。',
  'dryRun 为 true 时只校验和预估，不写入。',
].join('\n')

const EDIT_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['edits'],
  properties: {
    edits: {
      type: 'array',
      description: '要换的区间，每项 {from, to, text}。按表面位置取：from 在表面上排在 to 之前即可（同一个节点只换这一条；数值大小不设限，from 晚于 to 会被拒绝）。两端必须是表面上的节点；区间不能重叠；text 非空；改一处也写成数组。',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['from', 'to', 'text'],
        properties: {
          from: { type: 'number', description: '这段第一个节点的 seq（含），必须是当前上下文里的节点。' },
          to: { type: 'number', description: '这段最后一个节点的 seq（含），在表面上不早于 from（同一个节点时只换这一条）。' },
          text: { type: 'string', description: '换进去的内容，非空；换完上下文要还读得通。' },
        },
      },
    },
    dryRun: {
      type: 'boolean',
      description: '为 true 时只校验、只预估，不写入上下文（返回若执行会改哪里、token 前后估多少）；默认 false，照常替换。',
    },
  },
}

/** note 的兜底上限（字符）：只拦异常（误粘贴、词循环），日常的一两句话远低于它。 */
const ROOM_NOTE_MAX_CHARS = 6000

const ROOM_DESCRIPTION = [
  '整理室是一段工作的容器：进去之后照常翻查改，退出时把整段过程浓缩成一段摘要——这段摘要写多准，取决于你在里面看了多少。原文和过程仍可从日志读回。',
  'start：进入，记一个起点；已在里面时 start 不重开，要重开先 cancel。',
  'move：把起点挪到另一个 seq——往回扩、往后缩都行；起点必须能切开一次完整的工具调用对，不能是系统消息。',
  'end：退出，从起点到最新一条系统消息之前整段（含推理、工具调用与结果、期间换进去的文字，用户消息也在内）被 note 替换。note 是唯一出口，收尾在下一步生效。',
  'cancel：整段都不想收了，退出来，过程原样留在表面、不替换；进错了段用 move 改起点，不用退。',
  '上下文接近兜底压缩线时它自动作废（插件按窗口 80% 估算；真实兜底线由预设决定、可能更早，兜底压缩也可能先把整理室里的内容压走）。上一个整理还没收尾时 start 会被拒。',
].join('\n')

const ROOM_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['start', 'end', 'cancel', 'move'],
      description: '要执行的动作：start 进入（已在里面再按不重开，要重开先 cancel）；move 把起点移到 from；end 退出并收尾；cancel 作废。',
    },
    note: {
      type: 'string',
      description: `这一段变成的摘要；不给用默认句（等于没留信息）；超过 ${ROOM_NOTE_MAX_CHARS} 字符会被拒、整理室保持开启，写短再 end。`,
    },
    from: {
      type: 'number',
      description: 'move 用：新的起点 seq。必须是表面节点，且从它切开会把一次工具调用和它的结果分到两边的位置会被拒绝。',
    },
  },
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { text: { type: 'string' } },
  required: ['text'],
}

/** Both tools answer in one plain-text blob. */
function renderText(_args, value) {
  return [{ type: 'text', text: String(value?.text ?? '') }]
}

/**
 * Prompt overrides from the mounting row's `config`.
 *
 * A profile can give the same tools different wording without duplicating
 * this file: the row's `config` overrides descriptions and parameter
 * descriptions, and anything absent falls back to the Chinese defaults above.
 * No `Config` schema is declared on purpose — a schema validates at activation
 * and rejects bad values, but prompt experiments need "edit the patch and go";
 * the type checks below drop a bad value to the fallback instead of breaking
 * the mount.
 *
 * Shape:
 *   { inspect: { description?, parameters?: { view?, from?, to?, q? } },
 *     edit:    { description?, parameters?: { from?, to?, text? } } }
 */
function promptOverrides(config) {
  const root = isRecord(config) ? config : {}
  return {
    inspect: isRecord(root.inspect) ? root.inspect : {},
    edit: isRecord(root.edit) ? root.edit : {},
    room: isRecord(root.room) ? root.room : {},
  }
}

/** Non-empty string wins; anything else falls back. */
function textOverride(fallback, value) {
  return typeof value === 'string' && value.trim() !== '' ? value : fallback
}

/** Override only the named parameter descriptions; keep names and enums. */
function parametersWith(parameters, overrides) {
  if (!isRecord(overrides)) return parameters
  const properties = {}
  for (const [key, property] of Object.entries(parameters.properties)) {
    const description = overrides[key]
    properties[key] =
      typeof description === 'string' && description.trim() !== ''
        ? { ...property, description }
        : property
  }
  return { ...parameters, properties }
}

/**
 * Mount the tools into the calling context.
 * The bundle patch mounts this plugin at the host plane; every session in the
 * profile sees the tools this plugin registers (inspect/edit, and room unless
 * config.room.enabled is false). Registration is an effect of this plugin's fiber.
 * @param {import('@deepseek-ai/cordis').Context} ctx - owning context.
 * @param {unknown} config - the declaring row's `config`, if any.
 */
export function apply(ctx, config) {
  // 每个插件实例一份会话表与配置：热重载或同进程多实例时不互相串。
  const state = createManagerState()
  const overrides = promptOverrides(config)
  const inspectPrompt = overrides.inspect
  const editPrompt = overrides.edit
  const roomPrompt = overrides.room
  ctx.tools.register({
    name: 'context_inspect',
    description: textOverride(INSPECT_DESCRIPTION, inspectPrompt.description),
    parameters: parametersWith(INSPECT_PARAMETERS, inspectPrompt.parameters),
    output: { schema: OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      return inspect(ctx, args, exec, state)
    },
  })
  ctx.tools.register({
    name: 'context_edit',
    description: textOverride(EDIT_DESCRIPTION, editPrompt.description),
    parameters: parametersWith(EDIT_PARAMETERS, editPrompt.parameters),
    output: { schema: OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      return editContext(ctx, args, exec, state)
    },
  })
  // 预设在 config.room.enabled 明确设为 false 时不注册整理室；默认仍注册。
  const roomEnabled = !(isRecord(config) && isRecord(config.room) && config.room.enabled === false)
  if (roomEnabled) {
    ctx.tools.register({
      name: 'context_room',
      description: textOverride(ROOM_DESCRIPTION, roomPrompt.description),
      parameters: parametersWith(ROOM_PARAMETERS, roomPrompt.parameters),
      output: { schema: OUTPUT_SCHEMA, render: renderText },
      async execute(args, exec) {
        return roomAction(ctx, args, exec, state)
      },
    })
  }
  installMeter(ctx, state)
  // 建议线可按 config 覆盖：不同模型的上下文在什么水位比较好不一样。
  const meterConfig = isRecord(config) && isRecord(config.meter) ? config.meter : {}
  if (typeof meterConfig.adviceLine === 'number' && Number.isFinite(meterConfig.adviceLine) && meterConfig.adviceLine > 0) {
    state.adviceLine = Math.round(meterConfig.adviceLine)
  }
  // 卸载 / 热重载后不留下这个实例的会话表；会话结束的及时清理走 session/disposed。
  ctx.effect(() => () => disposeManagerState(state), 'ctx-manager: state')
}

// ── per-turn meter ───────────────────────────────────────────────────────────

/** 兜底线默认占窗口的比例：DSH 默认兜底阈值（预设可改，插件拿不到真实值，按默认口径估算）。 */
const FALLBACK_RATIO = 0.8
/** 建议线默认值：到这个量就该考虑压缩。不同模型的合适水位不同，可用 `config.meter.adviceLine` 覆盖。 */
const METER_ADVICE = 160000
/**
 * 每个 `apply` 一份，跟着插件实例走：四张会话表和它自己的建议线。
 * 同一个进程里重载或并存两个实例时，不能共用模块级表/变量。
 */
function createManagerState() {
  return {
    lastReported: new Map(),
    meterFaults: new Map(),
    openRooms: new Map(),
    closingRooms: new Map(),
    adviceLine: METER_ADVICE,
    disposed: false,
  }
}

/** 卸载 / 重载后清掉这个实例的四张会话表，并挡住还在路上的旧回调。 */
function disposeManagerState(state) {
  state.disposed = true
  state.lastReported.clear()
  state.meterFaults.clear()
  state.openRooms.clear()
  state.closingRooms.clear()
}

/** Marker on the injected message, so nothing mistakes it for something the user wrote. */
const METER_SOURCE_KIND = 'ctx-manager-meter'

/**
 * In-turn reporting: a turn that runs many steps leaves the turn-start line as
 * the last thing the model saw, however far the context has grown since. Report
 * again once the pressure has climbed this far past the last line. 35,000 is
 * about 7% of the degradation line; a fixed step count would report
 * growth that is not there and stay silent when it is.
 */
const STEP_REPORT_DELTA = 30000

/**
 * Why the meter last failed, per session. Kept instead of swallowed: a meter
 * that silently stops injecting looks exactly like a context that never grows.
 *
 * The state is keyed by sessionId because one plugin instance serves every
 * session of this preset. The empty key holds a failure that has no session yet
 * (registration). `state.meterFaults` belongs to one plugin instance only.
 */

/** Record a meter failure for one session ('' when the session is unknown). */
function noteFault(state, sessionId, reason) {
  state.meterFaults.set(sessionId, reason)
}

/** The meter for this session is healthy again. */
function clearFault(state, sessionId) {
  state.meterFaults.delete(sessionId)
}

/** Why the meter last failed for this session, or '' if it has not. */
function faultOf(state, sessionId) {
  return state.meterFaults.get(sessionId) ?? state.meterFaults.get('') ?? ''
}

/**
 * Append one meter line at the first step of every turn.
 *
 * `agent/pre-step` is a waterfall: `next()` produces the decision and a handler
 * may return a modified copy. Other plugins hook the same event, so this handler
 * must never own the decision — it awaits `next()` and only edits `messages`,
 * spreading everything else. Nothing here may stall the agent, so every failure
 * path returns the untouched decision and records the reason.
 * @param {import('@deepseek-ai/cordis').Context} ctx - owning context.
 */
function installMeter(ctx, state) {
  try {
    // Per-session bookkeeping lives in this apply's state. Without this
    // listener every finished session would stay in the maps; the host
    // announces disposal. The outer effect clears the whole state on unload.
    try {
      ctx.on('session/disposed', (session) => {
        const sessionId = session && session.id ? String(session.id) : ''
        if (sessionId === '') return
        state.openRooms.delete(sessionId)
        state.closingRooms.delete(sessionId)
        state.lastReported.delete(sessionId)
        state.meterFaults.delete(sessionId)
      })
    } catch (error) {
      // Keep going without the listener, but don't hide that cleanup is missing.
      noteFault(state, '', 'session/disposed 监听注册失败: ' + errorText(error))
    }
    ctx.effect(
      () =>
        ctx.on('agent/pre-step', async (payload, next) => {
          // Unload may happen while this callback is queued or awaiting next().
          // The listener is then removed by Cordis, but an in-flight callback
          // must not repopulate the cleared tables or append a stale meter line.
          if (state.disposed) return next()
          // The room settles before next(): the host builds this step's messages
          // from the surface after our append, so the step that follows an exit
          // no longer carries the worked-through stretch. Settling after next()
          // would push the closing replace one request too late.
          let settledRoom = false
          try {
            settledRoom = settleRoom(ctx, payload, state) === true
          } catch (error) {
            noteFault(state, sessionIdOf(payload), 'room: ' + errorText(error))
          }
          const decision = await next()
          if (state.disposed) return decision
          try {
            return attachMeter(ctx, payload, decision, state, settledRoom)
          } catch (error) {
            noteFault(state, sessionIdOf(payload), 'pre-step: ' + errorText(error))
            return decision
          }
        }),
      'ctx-manager: meter',
    )
  } catch (error) {
    noteFault(state, '', 'register: ' + errorText(error))
  }
}

/**
 * Build the meter line and append it to this step's messages.
 * @returns the decision, changed only when a line was produced.
 */
function attachMeter(ctx, payload, decision, state, afterRoom = false) {
  if (state.disposed || !decision || decision.kind !== 'enter') return decision
  const { lastReported } = state
  const step = stepOf(payload)
  const atTurnStart = step === 1
  const sessionId = sessionIdOf(payload)
  const agent = payload ? payload.agent : undefined
  const session = agent ? agent.session : undefined
  if (!session || typeof session !== 'object') {
    noteFault(state, sessionId, 'payload.agent.session 拿不到')
    return decision
  }
  const meter = typeof ctx.get === 'function' ? ctx.get('tokenMeter') : undefined
  // 收尾这一步不能用 pressureTokens：它是收尾前那次请求的实测。也不能用
  // projectedTokens：contextPressure() 只返回 pressureTokens 和 contextWindow，
  // 那个字段根本不在返回值里。改用 measure() 的 surfaceTokens（收尾后的表面，
  // 「4 字符 1 token」口径），再补上中文密度修正和工具清单——和 context_inspect
  // 的「预计 → 约」用同一套算法（estimatedNextRequest）。报出来的是「下一次
  // 请求会有多大」，仍是估算，所以标「估算」；下一轮第一步回到实测。
  let rawTokens
  if (afterRoom) {
    const measured = callMeter(meter, 'measure', session)
    if (!measured.ok) {
      noteFault(state, sessionId, 'measure: ' + measured.reason)
      return decision
    }
    rawTokens = estimatedNextRequest(session, measured.value?.surfaceTokens)
  } else {
    const pressure = callMeter(meter, 'contextPressure', session)
    if (!pressure.ok) {
      noteFault(state, sessionId, pressure.reason)
      return decision
    }
    rawTokens = pressure.value && typeof pressure.value.pressureTokens === 'number' ? pressure.value.pressureTokens : undefined
  }
  const tokens = typeof rawTokens === 'number' ? Math.round(rawTokens) : 0
  // 0 means "no settled call yet" (the very first step of a session); a line of
  // zeros would only teach the model to ignore the meter.
  if (!Number.isFinite(tokens) || tokens <= 0) return decision
  // In-memory when available; otherwise read the last settled request out of the
  // log, so a restart still gets a "比上一轮" instead of a bare percentage.
  const previous = sessionId === '' ? undefined : (lastReported.get(sessionId) ?? settledInputOf(session))
  // A turn-start line always goes out, and so does the step that just closed a
  // room: the context just shrank by a large amount and the next decision needs
  // that number. Inside a turn, otherwise wait until the context has actually
  // grown past the last line; the step number says nothing about size.
  if (!atTurnStart && !afterRoom) {
    const grew = typeof previous === 'number' && tokens - previous >= STEP_REPORT_DELTA
    if (!grew) return decision
  }
  // 收尾这一步报的是估算，不能当下一轮的基线——下一轮第一步让它走 settledInputOf。
  if (sessionId !== '') {
    if (afterRoom) lastReported.delete(sessionId)
    else lastReported.set(sessionId, tokens)
  }
  const turn = Number(payload.turn)
  const messages = Array.isArray(decision.messages) ? decision.messages.slice() : []
  const suffix = atTurnStart ? '' : '-s' + step
  const id = 'ctx-manager-meter-' + (Number.isFinite(turn) && turn > 0 ? turn : 0) + suffix + (afterRoom ? '-room' : '')
  const message = {
    id,
    role: 'user',
    content: [{ type: 'text', text: meterText(turn, tokens, previous, atTurnStart ? '上一轮' : '上次', afterRoom, state.adviceLine) }],
    source: { kind: METER_SOURCE_KIND, form: 'instructions' },
  }
  // A re-run of the same step (e.g. a plugin changed the prompt and the host
  // recomposes) must replace in place; two messages sharing one id would make
  // the host drop one of them.
  const existing = messages.findIndex((current) => current && current.id === id)
  if (existing >= 0) messages[existing] = message
  else messages.push(message)
  clearFault(state, sessionId)
  return { ...decision, messages }
}

/**
 * 收尾那一步要报的「下一次请求会有多大」= 表面 4 字符口径 + 中文密度修正 +
 * 工具清单。和 context_inspect 的「预计 → 约」同一套算法：中文字符数按
 * renderStructure 的 surfaceCjk 规则取（assistant 走 assistantChunks 三块，
 * 其余走 charSplitOf），先取整再加工具清单。工具清单读不到就不加——
 * headerToolsPrice 返回 undefined，不能当 0 以外的数猜。
 */
function estimatedNextRequest(session, surfaceTokens) {
  if (typeof surfaceTokens !== 'number' || !Number.isFinite(surfaceTokens)) return undefined
  let cjk = 0
  const nodes = session && session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes : []
  for (const seq of nodes) {
    const event = eventAt(session, seq)
    const message = event ? messageOf(event) : undefined
    if (!message) continue
    if (event.type === 'assistant/message') {
      const chunks = assistantChunks(message)
      cjk += chunks.reasoning.cjk + chunks.answer.cjk + chunks['tool-call'].cjk
    } else {
      cjk += charSplitOf(message).cjk
    }
  }
  let total = Math.round(surfaceTokens + cjk * CJK_EXTRA_PER_CHAR)
  const tools = headerToolsPrice(session)
  if (tools !== undefined) total += tools.tokens
  return total
}

/**
 * One line: which turn, how big, how close to the ceiling, how it moved.
 * Chinese because the user reads these. Outside the room-close step the number is the real
 * `pressureTokens`. The room-close step is the exception: `pressureTokens` is still the
 * pre-close call, so it reports `estimatedNextRequest` instead (post-close surface +
 * CJK density correction + tool schemas) and marks it 估算. The plain "4 characters = 1
 * token" heuristic alone would undercount Chinese by about 2.4x; that correction is
 * already applied, the number is only an estimate because it is not provider-measured.
 *
 * The ceiling is labelled 兜底线 ("fallback line"), never "window". A reader
 * who also sees `context_inspect` reporting the real window (1,048,576) would
 * otherwise meet two denominators with no way to tell them apart, and guess
 * wrong about which one is the model's limit.
 */
function meterText(turn, tokens, previous, previousLabel = '上一轮', afterRoom = false, adviceLine = METER_ADVICE) {
  const parts = []
  parts.push(`第 ${Number.isFinite(turn) && turn > 0 ? turn : '?'} 轮`)
  parts.push(`${numberText(tokens)} tokens${afterRoom ? '（估算）' : ''}`)
  const adviceLabel = adviceLine % 10000 === 0 ? `${adviceLine / 10000} 万` : numberText(adviceLine)
  parts.push(`${((tokens / adviceLine) * 100).toFixed(1)}%（${adviceLabel}建议线）`)
  if (typeof previous === 'number' && Number.isFinite(previous)) {
    const delta = tokens - previous
    // 0 多半是「重启后拿上次请求比，其实是同一个数」，不是「没增长」，所以不显示。
    // 收尾这一步是表面估算对实测值，两个口径，不相减——差值不报。
    if (!afterRoom && delta !== 0) parts.push(`比${previousLabel} ${delta >= 0 ? '+' : '-'}${numberText(Math.abs(delta))}`)
  }
  const head = afterRoom ? '[上下文仪表·整理室收尾后]' : '[上下文仪表]'
  return ['<system-reminder>', `${head} ${parts.join(' · ')}`, '</system-reminder>'].join('\n')
}

// ── 整理室 ───────────────────────────────────────────────────────────────────

/** source.kind of the note a room leaves behind. */
const ROOM_SOURCE_KIND = 'ctx-manager-room'
const ROOM_DEFAULT_NOTE = '这里整理过一次，整理过程已收走。'
/** The open room gives way to the fallback at this share of the ceiling. */
const ROOM_CANCEL_RATIO = 0.9
// 整理室的两张表在 state 里：sessionId → startSeq（开着）/
// { startSeq, note }（已退出、等下一步收尾）。下面用局部名方便读。

/**
 * start / end / cancel for one session's room.
 *
 * A room is a boundary, not a container: everything after `start` is ordinary
 * history while it is open, and the closing replace is what removes it. That is
 * why entering again is idempotent and why `cancel` costs nothing to undo — the
 * only state is one seq per session, in this apply's memory. A restart drops
 * it; the next `start` then opens a fresh room instead of silently resuming a
 * point that is no longer tracked.
 */

/**
 * start / end / cancel for one session's room.
 *
 * A room is a boundary, not a container: everything after `start` is ordinary
 * history while it is open, and the closing replace is what removes it. That is
 * why entering again is idempotent and why `cancel` costs nothing to undo — the
 * only state is one seq per session, in memory. A restart drops it; the next
 * `start` then opens a fresh room instead of silently resuming a point that is
 * no longer tracked.
 */
function roomAction(_ctx, args, exec, state) {
  const { openRooms, closingRooms } = state
  const input = isRecord(args) ? args : {}
  const action = typeof input.action === 'string' ? input.action : ''
  const session = exec?.agent?.session
  if (!session || typeof session !== 'object') {
    throw new Error('context_room: 这次调用没有关联会话（session 不可用），整理室没法跟踪')
  }
  const sessionId = session.id ? String(session.id) : ''
  if (sessionId === '') throw new Error('context_room: 这个会话没有 id，整理室跟踪不了')
  if (action === 'start') {
    const existing = openRooms.get(sessionId)
    if (existing !== undefined) {
      return { text: `还在整理室里，起点仍是 seq ${existing}。再按开始不会重开；要重开先 cancel。` }
    }
    if (closingRooms.has(sessionId)) {
      throw new Error('context_room: 上一个整理还没收尾（下一步开始前会收）。现在开新间，旧间的收尾会把它的起点一起收走；等那一步过去再开')
    }
    const nodes = session.surface?.nodes
    if (!Array.isArray(nodes) || nodes.length === 0) throw new Error('context_room: 这个会话没有表面节点，整理室没东西可记——等有内容再 start')
    // The last node is not necessarily where the room's stretch begins: in the
    // same assistant message an earlier tool call's result may have landed
    // already, and taking it as the start would make the closing cut split a
    // call from its result — refusing forever after `end` promised success.
    // Walk back to the nearest balanced cut instead.
    const cuts = balanceCuts(session, nodes)
    let startIdx = nodes.length - 1
    while (startIdx > 0 && (cuts[startIdx] !== true || isSystemMessage(session, nodes[startIdx]))) startIdx -= 1
    if (isSystemMessage(session, nodes[startIdx])) throw new Error('context_room: 表面末尾只有系统消息，没有可收的内容')
    const startSeq = nodes[startIdx]
    openRooms.set(sessionId, startSeq)
    return { text: `已进入整理室，起点 seq ${startSeq}。从这里起的思考和调用，退出时会一次收成一句话；期间照常用 context_edit 改。` }
  }
  if (action === 'move') {
    if (closingRooms.has(sessionId)) {
      throw new Error('context_room: 整理室已经结束、正在收尾，此刻改不了起点')
    }
    const current = openRooms.get(sessionId)
    if (current === undefined) throw new Error('context_room: 现在不在整理室里（先 start）')
    const from = Number(input.from)
    if (!Number.isFinite(from)) throw new Error('context_room: move 要带 from（新起点的 seq）')
    const nodes = session.surface?.nodes
    if (!Array.isArray(nodes) || nodes.length === 0) throw new Error('context_room: 这个会话没有表面节点，整理室没东西可记——等有内容再 start')
    const fromIdx = nodes.indexOf(from)
    if (fromIdx === -1) {
      throw new Error(`context_room: seq ${from} 不在表面上（可能已被遮蔽或不存在）；先用 context_inspect 的 range 看清当前表面`)
    }
    if (from === current) return { text: `起点已经是 seq ${from}，没动。` }
    const event = eventAt(session, from)
    if (event && event.type === 'system/message') {
      throw new Error(`context_room: seq ${from} 是系统消息，不能当起点；换一个非系统消息的节点`)
    }
    const cuts = balanceCuts(session, nodes)
    if (cuts[fromIdx] !== true) {
      const hint = cutHint(nodes, cuts, fromIdx, 'from')
      throw new Error(`context_room: 从 seq ${from} 切开会把一次工具调用和它的结果分到两边，换个起点${hint ? '——最近的合法起点是 ' + hint : ''}`)
    }
    // 中间的系统消息不挡路：收尾会把它们一起收走，只把最新一条留在表面。
    openRooms.set(sessionId, from)
    return { text: `起点已从 seq ${current} 移到 seq ${from}。现在从 seq ${from} 起到最新一条系统消息之前（没有则到末尾）都会收走。` }
  }
  if (action === 'end') {
    const startSeq = openRooms.get(sessionId)
    if (startSeq === undefined) throw new Error('context_room: 现在不在整理室里（先 start）')
    const rawNote = typeof input.note === 'string' ? input.note.trim() : ''
    if (rawNote.length > ROOM_NOTE_MAX_CHARS) {
      throw new Error(`context_room: note 太长（${rawNote.length} 字，上限 ${ROOM_NOTE_MAX_CHARS}）。整理室没收尾、过程还在；写短一点再 end 一次。`)
    }
    const note = rawNote !== '' ? rawNote : ROOM_DEFAULT_NOTE
    openRooms.delete(sessionId)
    closingRooms.set(sessionId, { startSeq, note })
    return { text: `整理结束。下一步开始前，从 seq ${startSeq} 到最新一条系统消息之前（没有则到末尾）会被收成一句痕迹——本步剩下的调用也会被一起收；中间你说了话也一样——要不要留某一句，是写痕迹时的事。原文用 view=past 读得回。` }
  }
  if (action === 'cancel') {
    const open = openRooms.delete(sessionId)
    const closing = closingRooms.delete(sessionId)
    if (!open && !closing) throw new Error('context_room: 现在不在整理室里，也没有待收尾的整理')
    return { text: '整理室已作废。整理过程保留在上下文里，不再收走；兜底压缩会把它当普通历史一起处理。' }
  }
  throw new Error(`context_room: action 只能是 start / end / cancel / move，收到的是 ${JSON.stringify(action)}`)
}

/**
 * Run before every `agent/pre-step`: close an exited room, or let an open one
 * give way when the fallback is about to trigger.
 *
 * The fallback is a separate plugin acting on its own threshold, so the room
 * cannot pause it. Giving way is what it can do: once the pressure is close
 * enough, the room drops its boundary and leaves the stretch as ordinary
 * history, so the fallback compacts one whole instead of two competing rewrites.
 */
function settleRoom(ctx, payload, state) {
  if (state.disposed) return false
  const { openRooms, closingRooms } = state
  const session = payload?.agent?.session
  if (!session || typeof session !== 'object') return
  const sessionId = session.id ? String(session.id) : ''
  if (sessionId === '') return
  if (closingRooms.has(sessionId)) {
    const { startSeq, note } = closingRooms.get(sessionId)
    try {
      closeRoom(session, startSeq, note)
      closingRooms.delete(sessionId)
      return true
    } catch (error) {
      // Retrying every step would leave the room stuck forever while the model
      // was already told it closed; the fault channel is also wiped by the next
      // successful meter line. Give the state up and leave one visible line:
      // the stretch stays as ordinary history for the fallback to compact.
      closingRooms.delete(sessionId)
      try {
        appendRoomNote(
          session,
          `整理间没收成：${errorText(error)}。整理过程留在上下文里，交给兜底压缩。`,
        )
      } catch (noteError) {
        noteFault(state, sessionId, 'room: ' + errorText(error) + ' / 留话也失败: ' + errorText(noteError))
      }
      // 失败分支没有替换、上下文没变，别补「收尾后」仪表——那会和「没收成」矛盾。
      return false
    }
  }
  if (!openRooms.has(sessionId)) return
  const meter = typeof ctx.get === 'function' ? ctx.get('tokenMeter') : undefined
  // Use the same measure the fallback compacts on, not `contextPressure`: the
  // pressure is the last settled call's prompt and omits whatever this step has
  // added since, so the fallback could cross its threshold first and take the
  // room's start with it.
  const measured = callMeter(meter, 'measure', session)
  if (!measured.ok) return
  const tokens = Number(measured.value?.totalTokens)
  if (!Number.isFinite(tokens)) return
  const pressured = callMeter(meter, 'contextPressure', session)
  const window = pressured.ok && typeof pressured.value?.contextWindow === 'number' ? pressured.value.contextWindow : undefined
  if (window === undefined) return
  const fallbackLine = window * FALLBACK_RATIO
  if (tokens < fallbackLine * ROOM_CANCEL_RATIO) return
  openRooms.delete(sessionId)
  appendRoomNote(
    session,
    `整理间自动作废：上下文已到兜底线（窗口的 ${Math.round(FALLBACK_RATIO * 100)}%）的 ${Math.round((tokens / fallbackLine) * 100)}%。整理过程保留在上下文里，交给兜底压缩。`,
  )
}

/**
 * Replace the stretch from `startSeq` to the newest system message (exclusive)
 * with one note.
 *
 * The end is re-read from the current surface, not remembered at `end`, so a
 * compaction or another edit in between cannot make us replace a stale span.
 * Middle system messages are ordinary history and go with the stretch; the
 * newest one is the current run's environment and stays, so the surface keeps
 * exactly one system message. The whole stretch goes, user messages included;
 * keeping a sentence of the user's is the model's choice when it writes the note,
 * not the room's.
 */
function closeRoom(session, startSeq, note) {
  if (typeof session.eventAt !== 'function') {
    throw new Error('读不到会话日志（session.eventAt 不可用），无法确认收尾区间')
  }
  const nodes = session.surface?.nodes
  if (!Array.isArray(nodes)) throw new Error('这个会话没有表面节点，收尾没法确认')
  const fromIdx = nodes.indexOf(startSeq)
  if (fromIdx === -1) {
    throw new Error(`起点 seq ${startSeq} 已经不在上下文里了（可能被别的替换拿走），这次收尾只能放弃`)
  }
  // 收尾停在最新一条系统消息之前：中间的系统消息照收（它们只是历史注入），
  // 最新那条是当下的会话环境，留着不动；首条系统提示本来就不在区间里。
  let toIdx = nodes.length - 1
  for (let index = nodes.length - 1; index >= fromIdx; index -= 1) {
    if (isSystemMessage(session, nodes[index])) {
      toIdx = index - 1
      break
    }
  }
  if (toIdx < fromIdx) {
    throw new Error(`从 seq ${startSeq} 到最新一条系统消息之间没有可收的内容`)
  }
  // 退出时整段收掉：用户消息也一样，只要它在整理室里。
  // 要不要把用户的某句话带进 note，是模型在写 note 时自己判断的事，
  // 不由整理室代它决定；原文在 past 里读得回。
  const endSeq = nodes[toIdx]
  const shadowedSeqs = nodes.slice(fromIdx, toIdx + 1)
  assertNoCompaction(session)
  const cuts = balanceCuts(session, nodes)
  if (cuts[fromIdx] !== true) {
    const hint = cutHint(nodes, cuts, fromIdx, 'from')
    throw new Error(`从 seq ${startSeq} 切开会把一次工具调用和它的结果分到两边${hint ? '——最近的合法起点是 ' + hint : ''}`)
  }
  if (cuts[toIdx + 1] !== true) {
    const hint = cutHint(nodes, cuts, toIdx + 1, 'to')
    throw new Error(`到 seq ${endSeq} 切开会把一次工具调用和它的结果分到两边${hint ? '——最近的合法终点是 ' + hint : ''}`)
  }
  const message = userMessage(roomCloseText(note, startSeq, endSeq), {
    kind: ROOM_SOURCE_KIND,
    range: { startSeq, endSeq },
  })
  session.append('user/message', message, {
    surfaceOp: { op: 'replace', startSeq, endSeq },
    sourceEventSeqs: shadowedSeqs,
  })
}

/** One appended note, no replacement — used when a room gives way. */
function appendRoomNote(session, text) {
  const message = userMessage(text, { kind: ROOM_SOURCE_KIND })
  session.append('user/message', message, { surfaceOp: 'append' })
}

function roomCloseText(note, startSeq, endSeq) {
  return `[整理] ${note}\n（整理过程已收走，原文在日志 seq ${startSeq}..${endSeq}，view=past 可读。）`
}

/** Which model request inside the current turn this is; the host may omit it. */
function stepOf(payload) {
  const raw = payload ? payload.step : undefined
  const step = Number(raw)
  return raw === null || raw === undefined || !Number.isFinite(step) ? 1 : step
}

/**
 * The session this step belongs to, as a map key; '' when the host gives none.
 * Prefer the session object so this key matches what `session/disposed` clears.
 * Agent.id is the same id in the installed host, but it is only the fallback here.
 */
function sessionIdOf(payload) {
  const agent = payload ? payload.agent : undefined
  const session = agent ? agent.session : undefined
  const sessionId = session ? session.id : undefined
  const id = sessionId === undefined || sessionId === null ? (agent ? agent.id : undefined) : sessionId
  return id === undefined || id === null ? '' : String(id)
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

// ── tool body ────────────────────────────────────────────────────────────────

function inspect(ctx, args, exec, state) {
  const input = isRecord(args) ? args : {}
  const view = input.view === undefined || input.view === null ? 'structure' : input.view
  if (typeof view !== 'string' || !VIEWS.includes(view)) {
    throw new Error(`context_inspect: view 只能是 ${VIEWS.join(' / ')}，收到的是 ${JSON.stringify(view)}`)
  }
  // search 不接受 from/to：先于 optionalSeq 检查，否则 from=-2 会先报「不能是负数」，误导。
  // 用非 null 判断（null 与 undefined 一样算「没传」）。
  if (view === 'search' && ((input.from !== undefined && input.from !== null) || (input.to !== undefined && input.to !== null))) {
    throw new Error('context_inspect: view=search 不支持按范围过滤；要定位先 view=range')
  }
  // range 的 from 支持「从尾部数」（-1 是最后一条）；past 按 seq 数值过滤，负数没有意义。
  const tailOk = view === 'range'
  const from = optionalSeq(input.from, 'from', tailOk)
  const to = optionalSeq(input.to, 'to', tailOk)
  // No numeric `from > to` guard: range reads a surface-position span, where two
  // descending seqs can name an ascending span (see renderRange). past filters
  // numerically and simply matches nothing in that case.
  const agent = exec?.agent
  const session = agent?.session
  if (!session || typeof session !== 'object') {
    throw new Error('context_inspect: 这次调用没有关联会话（session 不可用），查不了')
  }
  const surface = session.surface
  if (!surface || !Array.isArray(surface.nodes)) {
    throw new Error('context_inspect: 这个会话没有表面节点，查不了')
  }
  const tokenMeter = typeof ctx.get === 'function' ? ctx.get('tokenMeter') : undefined
  switch (view) {
    case 'range':
      return { text: renderRange(session, surface, tokenMeter, from, to, input.lines) }
    case 'search': {
      const raw = input.q
      if (typeof raw !== 'string' || raw.trim() === '') {
        throw new Error('context_inspect: view=search 要一个非空的 q（要搜的词）')
      }
      // Search the trimmed term: the emptiness check trims, so searching the raw
      // string would say "not found" for something the check just accepted.
      return { text: renderSearch(session, surface, raw.trim()) }
    }
    case 'past':
      return { text: renderPast(session, from, to, surface) }
    default:
      return { text: renderStructure(session, surface, tokenMeter, state) }
  }
}

// ── editing ──────────────────────────────────────────────────────────────────

/** Marker on the replacement message, so nothing mistakes it for the user's own words. */
const EDIT_SOURCE_KIND = 'ctx-manager-edit'

/**
 * Read the requested ranges from `edits`. There is only one shape: a list;
 * a single-range call is a list of one. The older from/to/text form is gone on
 * purpose — one shape means one rule set, and a rule stated once cannot drift.
 */
function parseEditSpans(input) {
  if (input.edits === undefined) {
    throw new Error('context_edit: 要给 edits 数组——改一处也是 [{from, to, text}]')
  }
  if (!Array.isArray(input.edits) || input.edits.length === 0) {
    throw new Error('context_edit: edits 要一个非空数组')
  }
  return input.edits.map((item, index) => {
    if (!isRecord(item)) throw new Error(`context_edit: edits[${index}] 要是一个 {from, to, text} 对象`)
    return {
      from: requiredSeq(item.from, `edits[${index}].from`),
      to: requiredSeq(item.to, `edits[${index}].to`),
      text: requiredText(item.text, `edits[${index}].text`),
    }
  })
}

/**
 * Replace one or more contiguous spans of the current context with text of our own.
 *
 * A span is named by two surface nodes and runs by POSITION, the same span
 * `view=range` prints: a replace event is spliced back where it shadowed while
 * carrying the largest seq in the log, so surface order is not numeric order and
 * `from > to` can still be an ascending span.
 *
 * One call can carry several spans (`edits`), and that is the point: every extra
 * tool call is another request, and each request re-pays the prefix from the
 * earliest changed span. All spans are checked against the same untouched
 * surface before anything is written, so one bad span costs a refused call, not
 * a half-applied edit.
 *
 * Most checks are preconditions the surface contract would reject anyway: a seq
 * that is not a node, a cut that would strand a tool result, an open compaction
 * bracket. One is a policy choice beyond the contract — a `system/message` in
 * the span is refused even though the host only protects surface node 0. It
 * bends "capability, not constraint" on purpose: changing the system prompt is a
 * separate decision, not something a trim should carry along. Kept because no
 * caller has needed it; revisit if one does.
 *
 * What is deliberately absent is judgement about the trade — whether the
 * replacement is shorter, whether the span was worth keeping. The model gets the
 * sizes back and decides for itself. Saving context only pays when the whole of
 * the work shrinks, and only the caller can price that (dsh-doc, `tool-design`).
 */
function editContext(ctx, args, exec, state) {
  const { openRooms } = state
  const input = isRecord(args) ? args : {}
  if (input.dryRun !== undefined && typeof input.dryRun !== 'boolean') {
    throw new Error('context_edit: dryRun 只认 true/false——不传就是照常写入；传别的值按拒绝处理，不会悄悄写入。')
  }
  const wantDryRun = input.dryRun === true
  const spans = parseEditSpans(input)
  const agent = exec?.agent
  const session = agent?.session
  if (!session || typeof session !== 'object') {
    throw new Error('context_edit: 这次调用没有关联会话（session 不可用），改不了')
  }
  // Every safety check below reads the log through `eventAt`. Without it the
  // pairing walk sees no tool calls, the system check sees no system message and
  // the compaction lock sees no bracket — all three would pass vacuously and the
  // write would land unchecked. Refuse instead of guessing.
  if (typeof session.eventAt !== 'function') {
    throw new Error('context_edit: 读不到会话日志（session.eventAt 不可用），工具配对、系统消息和压缩锁都检查不了，所以不改。')
  }
  const surface = session.surface
  if (!surface || !Array.isArray(surface.nodes)) {
    throw new Error('context_edit: 这个会话没有表面节点，改不了')
  }
  const nodes = surface.nodes
  const plans = []
  for (const [index, span] of spans.entries()) {
    const where = spans.length === 1 ? '' : `第 ${index + 1} 处（seq ${span.from}..${span.to}）：`
    const fromIdx = nodes.indexOf(span.from)
    const toIdx = nodes.indexOf(span.to)
    if (fromIdx === -1) throw new Error(`context_edit: ${where}${missingNodeText(session, nodes, span.from)}`)
    if (toIdx === -1) throw new Error(`context_edit: ${where}${missingNodeText(session, nodes, span.to)}`)
    if (fromIdx > toIdx) throw new Error(`context_edit: ${where}seq ${span.from} 在上下文里排在 ${span.to} 后面`)
    const shadowedSeqs = nodes.slice(fromIdx, toIdx + 1)
    const headSeq = nodes[0]
    for (const seq of shadowedSeqs) {
      const event = eventAt(session, seq)
      // The host protects exactly one node: surface node 0, and only by
      // insisting that a replace covering it is itself a system message over
      // that single node. Every later system message is ordinary surface. So the
      // policy now stops at the head and says why, instead of refusing a whole
      // class the caller may have decided on purpose to cut — a resumed session
      // carrying the same system prompt twice is exactly that case.
      if (event && event.type === 'system/message' && seq === headSeq) {
        throw new Error(`context_edit: ${where}seq ${seq} 是表面第一条系统消息（系统提示），宿主保护它，改不了；其余系统消息可以改。`)
      }
    }
    plans.push({ ...span, inputIndex: index, fromIdx, toIdx, shadowedSeqs })
  }
  // Overlap is checked by surface index: two spans sharing a node cannot both be
  // replaced, and the error says which pair, not just "bad edits".
  for (let i = 0; i < plans.length; i += 1) {
    for (let j = i + 1; j < plans.length; j += 1) {
      if (plans[i].fromIdx <= plans[j].toIdx && plans[j].fromIdx <= plans[i].toIdx) {
        throw new Error(`context_edit: 第 ${i + 1} 处（seq ${plans[i].from}..${plans[i].to}）和第 ${j + 1} 处（seq ${plans[j].from}..${plans[j].to}）的区间重叠了——改成不重叠的区间，或者合并成一处。`)
      }
    }
  }
  const cuts = balanceCuts(session, nodes)
  for (const [index, plan] of plans.entries()) {
    const where = plans.length === 1 ? '' : `第 ${index + 1} 处（seq ${plan.from}..${plan.to}）：`
    if (cuts[plan.fromIdx] !== true) {
      const hint = cutHint(nodes, cuts, plan.fromIdx, 'from')
      throw new Error(`context_edit: ${where}从 seq ${plan.from} 切开会把一次工具调用和它的结果分到两边，换个起点${hint ? '——最近的合法起点是 ' + hint : ''}（切之前先 context_inspect 的 range/search 看清当前表面）`)
    }
    if (cuts[plan.toIdx + 1] !== true) {
      const hint = cutHint(nodes, cuts, plan.toIdx + 1, 'to')
      throw new Error(`context_edit: ${where}到 seq ${plan.to} 切开会把一次工具调用和它的结果分到两边，换个终点${hint ? '——最近的合法终点是 ' + hint : ''}（切之前先 context_inspect 的 range/search 看清当前表面）`)
    }
  }
  assertNoCompaction(session)

  // 整理室的起点不能动：动了它 closeRoom 就找不到边界，整段收不成，这次改动等于白改。
  // 现在拒绝比等到 end 才报「收不成」早，也能指到是哪一处碰了它。
  const roomStart = openRooms.get(String(session.id ?? ''))
  if (roomStart !== undefined) {
    for (const [index, plan] of plans.entries()) {
      if (plan.shadowedSeqs.includes(roomStart)) {
        const where = plans.length === 1 ? '' : `第 ${index + 1} 处（seq ${plan.from}..${plan.to}）：`
        throw new Error(`context_edit: ${where}区间里有整理室的起点（seq ${roomStart}）。换掉它整理室就收不了尾了——先 end 或 cancel，或者避开它再改。`)
      }
    }
  }

  const meter = typeof ctx.get === 'function' ? ctx.get('tokenMeter') : undefined
  const measured = callMeter(meter, 'measure', session)
  for (const plan of plans) {
    plan.beforeTokens = measured.ok ? coveredTokens(measured.value, plan.shadowedSeqs) : undefined
  }
  const totalShadowed = plans.flatMap((plan) => plan.shadowedSeqs)
  const totalBefore = measured.ok ? coveredTokens(measured.value, totalShadowed) : undefined

  if (!wantDryRun && typeof session.append !== 'function') {
    throw new Error('context_edit: 这个会话写不进事件（append 不可用），改不了')
  }
  // One batch, not a loop: the host validates every candidate before it commits
  // any of them, so a refused range leaves the context untouched instead of
  // half-rewritten. Ordered tail-first so each span's surface positions still
  // refer to the same nodes when the batch is folded.
  const ordered = [...plans].sort((a, b) => b.fromIdx - a.fromIdx)
  const inputs = ordered.map((plan) => {
    const message = userMessage(plan.text, {
      kind: EDIT_SOURCE_KIND,
      range: { startSeq: plan.from, endSeq: plan.to },
    })
    plan.message = message
    return [
      'user/message',
      message,
      {
        surfaceOp: { op: 'replace', startSeq: plan.from, endSeq: plan.to },
        sourceEventSeqs: plan.shadowedSeqs,
      },
    ]
  })
  // 改后表面总量（估算）：被替换的节点不在下一次请求里，换进去的文本在。
  const readNodeText = (seq) => {
    const event = eventAt(session, seq)
    const message = event ? messageOf(event) : undefined
    return message ? textOf(message) : ''
  }
  let surfaceChars = 0
  for (const seq of nodes) surfaceChars += readNodeText(seq).length
  let removedChars = 0
  for (const seq of totalShadowed) removedChars += readNodeText(seq).length
  const addedChars = plans.reduce((sum, plan) => sum + plan.text.length, 0)
  const surfaceAfterChars = surfaceChars - removedChars + addedChars

  // 试运行：校验与估算都已完成，只差不写。
  if (wantDryRun) {
    for (const plan of plans) {
      const priced = callMeter(meter, 'estimateMessage', plan.message)
      plan.afterTokens = priced.ok && typeof priced.value === 'number' ? priced.value : undefined
    }
    const totalAfter = plans.every((plan) => plan.afterTokens !== undefined)
      ? plans.reduce((sum, plan) => sum + plan.afterTokens, 0)
      : undefined
    const fault = measured.ok ? '' : measured.reason
    return { text: editReport(plans, totalBefore, totalAfter, fault, surfaceAfterChars, true) }
  }

  try {
    session.append(inputs)
  } catch (error) {
    throw new Error(`context_edit: 整次没写——${errorText(error)}。上下文没有改动，原文也在`)
  }

  for (const plan of plans) {
    const priced = callMeter(meter, 'estimateMessage', plan.message)
    plan.afterTokens = priced.ok && typeof priced.value === 'number' ? priced.value : undefined
  }
  const totalAfter = plans.every((plan) => plan.afterTokens !== undefined)
    ? plans.reduce((sum, plan) => sum + plan.afterTokens, 0)
    : undefined
  const fault = measured.ok ? '' : measured.reason
  return { text: editReport(plans, totalBefore, totalAfter, fault, surfaceAfterChars) }
}

/**
 * What moved and both sizes per span. Spans are named by surface position —
 * the same numbering `view=range` prints — because seq values are not in
 * surface order once a replace has happened. No verdict; whether the trade
 * was worth it is the caller's to judge.
 */
function editReport(plans, before, after, fault, surfaceAfterChars, dry = false) {
  const ordered = [...plans].sort((a, b) => a.inputIndex - b.inputIndex)
  const lines = []
  const verb = dry ? '若执行：会改' : '已改'
  const tailNote = dry ? '试运行不写' : 'view=past 读得回'
  if (dry) lines.push('（试运行：以下都是预估，上下文没有改动）')
  if (ordered.length === 1) {
    const plan = ordered[0]
    lines.push(`${verb}表面第 ${plan.fromIdx + 1}..${plan.toIdx + 1} 条（${plan.shadowedSeqs.length} 个节点）`)
    // The numeric span, not the surface position: `past` filters by seq value,
    // and the two are not the same numbering once a replace has happened. This
    // is what a pointer in the replacement text would have to cite, so it is
    // handed back whether or not the caller decides to write one.
    lines.push(`原文在 seq ${seqSpan(plan.shadowedSeqs)} · ${tailNote}`)
    lines.push(`tokens：${sizeText(plan.beforeTokens, plan.afterTokens, fault)}`)
  } else {
    const count = ordered.reduce((sum, plan) => sum + plan.shadowedSeqs.length, 0)
    lines.push(`${verb} ${ordered.length} 处（共 ${count} 个节点，按你给的顺序）`)
    for (const plan of ordered) {
      lines.push(`  第 ${plan.inputIndex + 1} 处（原文 seq ${seqSpan(plan.shadowedSeqs)}）· 表面第 ${plan.fromIdx + 1}..${plan.toIdx + 1} 条（${plan.shadowedSeqs.length} 个节点）：${sizeText(plan.beforeTokens, plan.afterTokens, fault)}${dry ? ' · 试运行不写' : ''}`)
    }
    lines.push(`合计：${sizeText(before, after, fault)}`)
  }
  if (Number.isFinite(surfaceAfterChars)) lines.push(`${dry ? '若执行，' : ''}改后表面约 ${charText(surfaceAfterChars)}（估算）`)
  return lines.join('\n')
}

/**
 * 字符数：一万以上按「万」报，免得一行全是数字。
 */
function charText(chars) {
  if (chars >= 10000) return (chars / 10000).toFixed(1) + ' 万字符'
  return Math.round(chars) + ' 字符'
}

/**
 * One span's "before → after" text. A missing size says so and says why,
 * instead of printing an empty number that reads like zero.
 */
function sizeText(before, after, fault) {
  if (before !== undefined && after !== undefined) {
    const delta = after - before
    return `${numberText(before)} → ${numberText(after)}（${delta >= 0 ? '+' : ''}${numberText(delta)}）`
  }
  if (before !== undefined) {
    return `原来 ${numberText(before)}，新的这段量不出来${fault === '' ? '' : `（${fault}）`}`
  }
  return `量不出来${fault === '' ? '' : `（${fault}）`}`
}

/**
 * The last settled call's usage, scanned backwards only so far: the newest
 * assistant/message is normally a few events back, and a session with none
 * should not pay for a full-log walk.
 */
function lastUsage(session) {
  const latest = typeof session.seq === 'number' ? session.seq : 0
  const floor = Math.max(0, latest - 500)
  for (let seq = latest - 1; seq >= floor; seq -= 1) {
    const event = eventAt(session, seq)
    if (!event || event.type !== 'assistant/message') continue
    const usage = event.data && typeof event.data === 'object' ? event.data.usage : undefined
    if (usage && typeof usage === 'object') return usage
  }
  return undefined
}

/** 上一次请求的输入总量（新增 + 缓存读 + 缓存写），用来和这一次比。 */
function settledInputOf(session) {
  const usage = lastUsage(session)
  if (!usage || typeof usage !== 'object') return undefined
  const total = numberOrZero(usage.inputTokens) + numberOrZero(usage.cacheReadTokens) + numberOrZero(usage.cacheWriteTokens)
  return total > 0 ? total : undefined
}

function numberOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * Total measured tokens of those seqs, or undefined unless every one is priced.
 * A partial sum would understate the range and make the before/after wrong.
 */
function coveredTokens(measurement, seqs) {
  const prices = tokenMap(measurement)
  let total = 0
  for (const seq of seqs) {
    const price = prices.get(seq)
    if (!Number.isFinite(price)) return undefined
    total += price
  }
  return total
}

/**
 * Balance of every cut across the current surface: entry i is the cut before
 * node i, and the final entry is the cut after the tail. A cut is balanced when
 * no tool call crosses it without its result.
 *
 * This mirrors the host's own pairing rule (dsh-compaction `tool-pairing.ts`):
 * count each assistant message's tool-call blocks up and each tool result down;
 * a cut is safe exactly where the running count is zero.
 */
function balanceCuts(session, nodes) {
  const cuts = [true]
  let inProgress = 0
  for (const seq of nodes) {
    const event = eventAt(session, seq)
    if (event && event.type === 'assistant/message') {
      const message = event.data ? event.data.message : undefined
      const content = message && Array.isArray(message.content) ? message.content : []
      for (const block of content) {
        if (block && block.type === 'tool-call') inProgress += 1
      }
    } else if (event && event.type === 'tool/result') {
      inProgress -= 1
      if (inProgress < 0) {
        throw new Error(`context_edit: seq ${seq} 的工具结果找不到对应的调用，这份上下文已经不一致了`)
      }
    }
    cuts.push(inProgress === 0)
  }
  return cuts
}

/** 最近的合法切点（表面索引 j 表示「节点 j 之前」；nodes.length 表示末尾）。 */
function nearestCutIndex(cuts, idx) {
  for (let d = 1; d <= cuts.length; d += 1) {
    const back = idx - d
    const fwd = idx + d
    if (back >= 0 && cuts[back] === true) return { index: back }
    if (fwd < cuts.length && cuts[fwd] === true) return { index: fwd }
  }
  return undefined
}

/** 把非法切点转换成可读提示：最近的合法切点在哪。
 * side='from'：起点取切点处节点；side='to'：终点取切点前一条（切点表示「节点 j 之前」）。 */
function cutHint(nodes, cuts, idx, side) {
  const near = nearestCutIndex(cuts, idx)
  if (!near) return ''
  if (side === 'to') {
    const lastIdx = near.index - 1
    if (lastIdx < 0) return ''
    return `seq ${nodes[lastIdx]}（表面第 ${lastIdx + 1} 条）`
  }
  if (near.index >= nodes.length) return ''
  return `seq ${nodes[near.index]}（表面第 ${near.index + 1} 条）`
}

/**
 * Refuse while a compaction bracket is open: writing into a session the host is
 * mid-compaction on would interleave two rewrites of the same surface.
 */
function assertNoCompaction(session) {
  // Walk the newest window, not the oldest: an open bracket is the last thing
  // written, so a forward window over the first MAX_SCAN_EVENTS events would
  // miss it on exactly the long sessions where compaction is most likely.
  const latest = typeof session.seq === 'number' ? session.seq : 0
  const from = Math.max(0, latest - MAX_SCAN_EVENTS)
  let lastStart = -1
  let lastEnd = -1
  let lastSeed = -1
  for (let seq = from; seq < latest; seq += 1) {
    const event = eventAt(session, seq)
    if (!event) continue
    if (event.type === 'compaction/start') lastStart = seq
    else if (event.type === 'compaction/end') lastEnd = seq
    else if (event.type === 'session/end-seed') lastSeed = seq
  }
  // An unmatched start before the latest lifecycle boundary belongs to a finished
  // lifecycle whose close never arrived — the host's own rule
  // (dsh-compaction-basic/src/region.ts): `latestEndSeedSeq > unmatchedStart.seq`
  // means stale, not running. Without this, a session forked from an interrupted
  // compaction would refuse every edit forever.
  if (lastStart > lastEnd && lastStart > lastSeed) {
    throw new Error('context_edit: 这个会话正在压缩，等它结束再来')
  }
}

/** A fresh message id in the shape the host puts on its own messages. */
function newMessageId() {
  const source = globalThis.crypto
  if (source && typeof source.randomUUID === 'function') return source.randomUUID()
  return `ctx-edit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** One appended user message — the shape every writer shares (room note, edit, …). */
function userMessage(text, source) {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    source,
    id: newMessageId(),
  }
}

/**
 * Surface nodes whose text is the same, grouped.
 *
 * Repetition is the cheapest thing to cut and the easiest to miss: a resumed
 * session can carry the same system prompt twice, and both copies are paid for
 * on every request while each looks like an ordinary part of the context. A
 * model reading "系统提示词 2 条" has no reason to suspect they are identical.
 * Short nodes are skipped — two "ok" replies are not a finding.
 * @param session - session supplying event text.
 * @param nodes - current surface seqs.
 * @param tokens - seq → measured token price.
 * @returns groups of two or more, largest waste first.
 */
function repeatedNodes(session, nodes, tokens) {
  const seen = new Map()
  for (const seq of nodes) {
    const event = eventAt(session, seq)
    const text = textOf(messageOf(event))
    if (text.length < 80) continue
    // Compare the whole text, not a prefix: two runtime-context snapshots share
    // the same opening paragraph and length while differing later on, and a
    // prefix key reports them as duplicates that would be wrong to compact.
    const key = `${event ? event.type : '?'}|${text}`
    const group = seen.get(key)
    if (group === undefined) seen.set(key, { seqs: [seq] })
    else group.seqs.push(seq)
  }
  const found = []
  for (const group of seen.values()) {
    if (group.seqs.length < 2) continue
    let extra = 0
    // The first copy is the original; the rest are the waste.
    for (let index = 1; index < group.seqs.length; index += 1) {
      const price = tokens.get(group.seqs[index])
      if (Number.isFinite(price)) extra += price
    }
    found.push({ seqs: group.seqs, extraTokens: extra })
  }
  return found.sort((left, right) => right.extraTokens - left.extraTokens)
}

/**
 * Normalized tool arguments, so key order alone never splits one run in two.
 * Non-JSON arguments compare literally: a malformed argument list is still a
 * useful identity when it is malformed the same way twice.
 */
function canonicalToolArgs(raw) {
  if (typeof raw !== 'string') return ''
  try {
    const value = JSON.parse(raw)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return raw
    const ordered = {}
    for (const key of Object.keys(value).sort()) ordered[key] = value[key]
    return JSON.stringify(ordered)
  } catch (_notJson) {
    return raw
  }
}

/**
 * Tool calls that repeat the same tool with the same arguments.
 *
 * Re-reading one file or re-running one command leaves an older copy in the
 * surface whose only job was to feed a step that already finished; the newest
 * run still holds the answer. This is the safest compaction target there is,
 * because it needs no judgment about value — only about identity, which the
 * registry can prove by comparing names and arguments.
 * @returns the groups, the superseded seqs, and their combined price.
 */
function repeatedToolRuns(session, nodes, tokens) {
  const runs = new Map()
  for (const seq of nodes) {
    const event = eventAt(session, seq)
    if (!event || event.type !== 'assistant/message') continue
    const message = messageOf(event)
    const content = message && Array.isArray(message.content) ? message.content : []
    for (const block of content) {
      if (!block || block.type !== 'tool-call') continue
      if (typeof block.id !== 'string' || typeof block.name !== 'string') continue
      const key = `${block.name}\u0000${canonicalToolArgs(block.arguments)}`
      const run = runs.get(key) ?? { name: block.name, calls: [] }
      run.calls.push({ id: block.id, callSeq: seq })
      runs.set(key, run)
    }
  }
  const resultSeqOf = new Map()
  for (const seq of nodes) {
    const event = eventAt(session, seq)
    if (!event || event.type !== 'tool/result') continue
    const message = messageOf(event)
    if (message && typeof message.toolCallId === 'string') resultSeqOf.set(message.toolCallId, seq)
  }
  const groups = []
  const stale = new Map()
  let staleTokens = 0
  for (const run of runs.values()) {
    if (run.calls.length < 2) continue
    const newestCall = run.calls.at(-1)
    const newest = { callSeq: newestCall.callSeq, resultSeq: resultSeqOf.get(newestCall.id) }
    const older = run.calls.slice(0, -1)
      .map(call => ({ ...call, resultSeq: resultSeqOf.get(call.id) }))
      .filter(call => call.resultSeq !== undefined)
    if (older.length === 0) continue
    let price = 0
    for (const call of older) {
      price += (tokens.get(call.callSeq) ?? 0) + (tokens.get(call.resultSeq) ?? 0)
      stale.set(call.callSeq, newest.callSeq)
      stale.set(call.resultSeq, newest.resultSeq ?? newest.callSeq)
    }
    staleTokens += price
    groups.push({ name: run.name, count: run.calls.length, older, tokens: price })
  }
  groups.sort((left, right) => right.tokens - left.tokens)
  return { groups, stale, staleTokens }
}

/**
 * The prompt side of one provider usage sample: every token the model read.
 * Output is excluded on purpose — it is what the model wrote, not what the
 * context contained, and adding it is how a reply passes for context.
 */
function promptSideOf(usage) {
  if (!isRecord(usage) || typeof usage.inputTokens !== 'number') return undefined
  return usage.inputTokens + numberOrZero(usage.cacheReadTokens) + numberOrZero(usage.cacheWriteTokens)
}

/**
 * The tool schemas the latest request header carried, priced with the meter's own
 * fixed heuristic. Undefined when no header is readable, so a missing number
 * never prints as zero.
 */
function headerToolsPrice(session) {
  let header
  try {
    header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
  } catch (_noHeader) {
    return undefined
  }
  const tools = header && header.tools
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return { count: tools.length, tokens: Math.ceil(JSON.stringify(tools).length / 4) + 4 }
}


/** `structure` — deliberately a handful of lines. */
/** 按用途归类（和 dsh-context 的口径对齐）：看的是"这一块在请求里起什么作用"，不是事件类型。 */
const KIND_LABELS = {
  system: '系统提示词',
  tools: '工具增删通知',
  user: '用户',
  inject: '注入',
  skill: '技能',
  reasoning: '推理',
  answer: '回答',
  'tool-call': '工具调用',
  'tool-result': '工具结果',
  room: '整理痕迹',
  unknown: '未知',
}

/** One surface event → the purpose it serves in the request. */
function kindOf(event) {
  if (!event || typeof event.type !== 'string') return 'unknown'
  if (event.type === 'system/message') return 'system'
  if (event.type === 'developer/message') return 'tools'
  if (event.type === 'tool/result') return 'tool-result'
  if (event.type === 'assistant/message') return 'assistant'
  if (event.type !== 'user/message') return 'unknown'
  const source = sourceOf(event.data)
  if (source === 'user') return 'user'
  if (source === 'ctx-manager-edit' || source === 'ctx-manager-room') return 'room'
  if (source === 'skill-catalog') return 'skill'
  return 'inject'
}

/** 段类型：kindOf 给大类；assistant 再看内容块（推理 / 工具调用 / 回答）。 */
function segmentKind(event) {
  const kind = kindOf(event)
  if (kind !== 'assistant') return KIND_LABELS[kind] ?? kind
  const message = event.data ? event.data.message : undefined
  const content = message && Array.isArray(message.content) ? message.content : []
  const types = new Set(content.map((block) => (block && block.type) || 'text'))
  if (types.has('reasoning')) return '推理'
  if (types.has('tool-call')) return '工具调用'
  return '回答'
}

/** 可压分段：跳过首条系统消息；段界只能落在可切点（不拆工具调用对）；按大小取前几段。 */
function compressibleSegments(session, nodes, headIsSystem, limit = 5) {
  const cuts = balanceCuts(session, nodes)
  const start = headIsSystem ? 1 : 0
  const segments = []
  let cur = null
  const push = () => {
    if (cur) {
      segments.push(cur)
      cur = null
    }
  }
  for (let i = start; i < nodes.length; i += 1) {
    if (cur && cuts[i] === true) push()
    const seq = nodes[i]
    const event = eventAt(session, seq)
    const message = event ? messageOf(event) : undefined
    const text = message ? textOf(message) : ''
    const kind = segmentKind(event)
    if (!cur) cur = { fromIdx: i, toIdx: i, tokens: 0, kind, first: String(text).slice(0, 20).replace(/\s+/g, ' ') }
    cur.toIdx = i
    cur.tokens += displayTokens(text)
    if (kind !== cur.kind) cur.kind = '混合'
  }
  push()
  const totalCount = segments.length
  const totalTokens = segments.reduce((sum, seg) => sum + seg.tokens, 0)
  return { segments: segments.sort((a, b) => b.tokens - a.tokens).slice(0, limit), totalCount, totalTokens }
}

/** Characters the fixed heuristic prices far too cheaply: CJK, fullwidth forms, CJK punctuation. */
const CJK_PATTERN = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/

/** How much more a CJK character costs than the heuristic assumes (0.9 vs 0.25 per character). */
const CJK_EXTRA_PER_CHAR = 0.65

/** 分词口径（换模型时校准这三个数就是全部）：4 字符 1 token、每条消息的结构开销 8t（BLOCK_OVERHEAD 4 + ROLE_OVERHEAD 4）、中文每字额外 0.65t。 */
const TOKEN_CHARS_PER = 4
const MESSAGE_OVERHEAD_TOKENS = 8

/** 同一套显示口径：有测量价用测量价，没有就按 4 字符 1 token + 消息开销估，再加中文修正。 */
function displayTokens(text, price) {
  const body = String(text)
  const base = Number.isFinite(price) ? price : Math.ceil(body.length / TOKEN_CHARS_PER) + MESSAGE_OVERHEAD_TOKENS
  return Math.round(base + cjkCount(body) * CJK_EXTRA_PER_CHAR)
}

/** Count CJK characters in one text, for the density correction. */
function cjkCount(text) {
  let count = 0
  for (const character of text) {
    if (CJK_PATTERN.test(character)) count += 1
  }
  return count
}

/** Split one message's visible text into CJK and non-CJK character counts. */
function charSplitOf(message) {
  let cjk = 0
  let other = 0
  const content = message && Array.isArray(message.content) ? message.content : []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const text = block.type === 'text' || block.type === 'reasoning'
      ? (typeof block.text === 'string' ? block.text : '')
      : block.type === 'tool-call'
        ? `${typeof block.name === 'string' ? block.name : ''}${typeof block.arguments === 'string' ? block.arguments : ''}`
        : JSON.stringify(block)
    cjk += cjkCount(text)
    other += text.length - cjkCount(text)
  }
  return { cjk, other }
}

/** Per-block text lengths inside one assistant message, for splitting its tokens. */
function assistantChunks(message) {
  const content = message && Array.isArray(message.content) ? message.content : []
  const chunks = { reasoning: { chars: 0, cjk: 0 }, answer: { chars: 0, cjk: 0 }, 'tool-call': { chars: 0, cjk: 0 } }
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const text =
      typeof block.text === 'string' ? block.text
        : typeof block.arguments === 'string' ? block.arguments
          : typeof block.name === 'string' ? block.name : ''
    const part = block.type === 'reasoning' ? 'reasoning'
      : block.type === 'text' ? 'answer'
        : block.type === 'tool-call' ? 'tool-call' : undefined
    if (part === undefined) continue
    chunks[part].chars += text.length
    chunks[part].cjk += cjkCount(text)
  }
  return chunks
}

function renderStructure(session, surface, meter, state) {
  const { adviceLine } = state
  const nodes = surface.nodes
  const measured = callMeter(meter, 'measure', session)
  const pressured = callMeter(meter, 'contextPressure', session)
  const measurement = measured.ok ? measured.value : undefined
  const pressure = pressured.ok ? pressured.value : undefined
  const tokens = tokenMap(measurement)
  const byKind = new Map()
  const bump = (kind, count, price, cjk) => {
    const stat = byKind.get(kind) ?? { count: 0, tokens: 0, cjk: 0, unpriced: 0 }
    stat.count += count
    if (Number.isFinite(price)) stat.tokens += price
    else stat.unpriced += count
    if (Number.isFinite(cjk)) stat.cjk += cjk
    byKind.set(kind, stat)
  }
  // The head node is the one compaction never touches; everything else is fair game.
  const headEvent = nodes.length > 0 ? eventAt(session, nodes[0]) : undefined
  const headIsSystem = headEvent !== undefined && headEvent.type === 'system/message'
  const headPrice = headIsSystem ? tokens.get(nodes[0]) : undefined
  let surfaceCjk = 0
  for (const seq of nodes) {
    const event = eventAt(session, seq)
    const kind = kindOf(event)
    const price = tokens.get(seq)
    if (kind !== 'assistant') {
      const cjk = charSplitOf(messageOf(event)).cjk
      surfaceCjk += cjk
      bump(kind, 1, price, cjk)
      continue
    }
    const chunks = assistantChunks(messageOf(event))
    const sum = chunks.reasoning.chars + chunks.answer.chars + chunks['tool-call'].chars
    if (sum <= 0 || !Number.isFinite(price)) {
      surfaceCjk += chunks.answer.cjk
      bump('answer', 1, price, chunks.answer.cjk)
      continue
    }
    // Each block counts once; one message can land in several categories.
    for (const [part, chunk] of Object.entries(chunks)) {
      if (chunk.chars <= 0) continue
      surfaceCjk += chunk.cjk
      bump(part, 1, (price * chunk.chars) / sum, chunk.cjk)
    }
  }

  const lines = []
  if (measurement) {
    const surfaceTokens = measurement.surfaceTokens
    const baseline = measurement.baseline
    const usage = baseline && baseline.kind === 'usage' ? baseline.usage : undefined
    const tools = headerToolsPrice(session)
    // Prefer the same source the meter line uses, so the two numbers agree: the
    // meter reads `contextPressure().pressureTokens`, the provider-reported size
    // of the most recent request. `measure().baseline.usage` is an anchor and can
    // lag a request behind, which is why the two used to disagree.
    const prompt = pressure && typeof pressure.pressureTokens === 'number' && pressure.pressureTokens > 0
      ? Math.round(pressure.pressureTokens)
      : promptSideOf(usage)
    const headEstimate = Number.isFinite(headPrice) ? headPrice : 0
    const compressible = Math.max(0, surfaceTokens - headEstimate)
    const headCjk = headIsSystem ? charSplitOf(messageOf(headEvent)).cjk : 0
    const compressibleCjk = Math.max(0, surfaceCjk - headCjk)
    const withCjk = (estimate, cjk) => Math.round(estimate + cjk * CJK_EXTRA_PER_CHAR)

    if (prompt === undefined) {
      lines.push(baseline && baseline.kind === 'estimated'
        ? '实测 · 无（这次用量没高过锚点，或 header 变了，只能回到估算基线）'
        : '实测 · 无（服务商还没有报过用量）')
    } else {
      const cacheRead = usage ? numberOrZero(usage.cacheReadTokens) : 0
      const cacheWrite = usage ? numberOrZero(usage.cacheWriteTokens) : 0
      const detail = usage
        ? [
            cacheRead === 0 ? '' : '缓存读 ' + numberText(cacheRead),
            '新增 ' + numberText(numberOrZero(usage.inputTokens)),
            cacheWrite === 0 ? '' : '缓存写 ' + numberText(cacheWrite),
          ].filter(part => part !== '').join(' + ')
        : ''
      const reply = usage && typeof usage.outputTokens === 'number' ? ` · 回复 ${numberText(usage.outputTokens)}` : ''
      // usage 缺失时没有拆分可报，别输出空括号，也别再称「最近一次请求」。
      lines.push(detail === ''
        ? `实测 · 最近一次请求压力 ${numberText(prompt)}（拆分未报）`
        : `实测 · 最近一次请求：输入 ${numberText(prompt)}（${detail}）${reply}`)
    }

    lines.push(`表面 · ${numberText(surfaceTokens)}（${nodes.length} 个节点，4 字符 1 token 估算）`)
    if (headIsSystem) {
      lines.push(`  不可压 · 首条系统提示词 ${Number.isFinite(headPrice) ? numberText(headPrice) : '量不出来'}（压缩永远不碰；之后追加的系统消息算可压）`)
    }
    if (headIsSystem && !Number.isFinite(headPrice)) {
      lines.push('  可压   · 量不出来（首条系统提示词没有价格，分不出可压的那部分）')
    } else {
      lines.push(`  可压   · 其余 ${Math.max(0, nodes.length - (headIsSystem ? 1 : 0))} 个节点 ${numberText(compressible)}（估算）→ 约 ${numberText(withCjk(compressible, compressibleCjk))}（中文按 0.9 token/字修正，真实测量会再高一些）`)
      const result = compressibleSegments(session, nodes, headIsSystem, 5)
      if (result.segments.length > 0) {
        lines.push('  可压段（按大小，最多 5 段；段界都在工具调用对的边界上）：')
        for (const seg of result.segments) {
          lines.push(`    表面第 ${seg.fromIdx + 1}..${seg.toIdx + 1} 条（seq ${nodes[seg.fromIdx]}..${nodes[seg.toIdx]}）· 约 ${numberText(seg.tokens)} t · ${seg.kind} · 「${seg.first}」`)
        }
        const listed = result.segments.reduce((sum, seg) => sum + seg.tokens, 0)
        lines.push(`    列出的 ${result.segments.length} 段合计约 ${numberText(listed)} t（共 ${result.totalCount} 段，全部约 ${numberText(result.totalTokens)} t）`)
      }
    }
    if (tools !== undefined) {
      lines.push(`表面外 · 工具清单 ${numberText(tools.tokens)}（${tools.count} 个，每次请求都带，压表面压不掉）`)
    }
    // The next request carries the current surface plus the tool schemas; both are estimates.
    const projected = surfaceTokens + (tools === undefined ? 0 : tools.tokens)
    const projectedAdjusted = withCjk(surfaceTokens, surfaceCjk) + (tools === undefined ? 0 : tools.tokens)
    lines.push(`预计 · 下一次请求约 ${numberText(projected)}（估算，4 字符 1 token）→ 约 ${numberText(projectedAdjusted)}（中文密度修正，真实测量会再高一些）`)
  } else {
    lines.push(`上下文：${nodes.length} 个表面节点（没有 token 统计：${measured.reason}）`)
  }
  const window = pressure && typeof pressure.contextWindow === 'number' ? pressure.contextWindow : undefined
  const press = pressure && typeof pressure.pressureTokens === 'number' ? pressure.pressureTokens : undefined
  if (window !== undefined) {
    lines.push(`窗口 ${numberText(window)} tokens${press === undefined ? '' : ` · 最近一次请求压力 ${numberText(press)} tokens`}`)
    lines.push(`仪表盘的分母 ${numberText(adviceLine)} 是建议线（到这个量就该考虑压缩），不是窗口；兜底线按窗口的 ${Math.round(FALLBACK_RATIO * 100)}% 算约 ${numberText(Math.round(window * FALLBACK_RATIO))}，两者都不是模型限制。仪表盘报的是 prompt 侧（不含回复）。`)
  } else if (press !== undefined) {
    lines.push(`最近一次请求压力 ${numberText(press)} tokens`)
  } else if (!pressured.ok) {
    lines.push(`压力读数不可用：${pressured.reason}`)
  }
  if (typeof session.eventAt !== 'function') {
    lines.push('读不到单条事件：session.eventAt 不可用，下面按类型的明细全部记为 unknown。')
  }
  const kindParts = [...byKind.entries()]
    .sort((a, b) => b[1].tokens - a[1].tokens || b[1].count - a[1].count)
    .map(([kind, stat]) => {
      const label = KIND_LABELS[kind] ?? kind
      if (!measurement) return `${label} ${stat.count}条`
      const adjusted = stat.cjk > 0 ? `（约${numberText(stat.tokens + stat.cjk * CJK_EXTRA_PER_CHAR)}t）` : ''
      const size = stat.tokens === 0 && stat.unpriced > 0
        ? '?t'
        : `${numberText(stat.tokens)}t${stat.unpriced > 0 ? `（${stat.unpriced} 个缺价）` : ''}`
      return `${label} ${stat.count}条/${size}${adjusted}`
    })
  lines.push(`按用途：${kindParts.length === 0 ? '(空)' : kindParts.join(' · ')}`)
  lines.push('（assistant 消息按内容比例拆成推理/回答/工具调用；一条消息在它出现的每个类别里各计一条。斜杠前是「4 字符 1 token」的估算，括号里是按中文密度修正的估值；两者都不能和"实测"那一行相减。）')
  const repeated = repeatedNodes(session, nodes, tokens)
  const runs = repeatedToolRuns(session, nodes, tokens)
  if (repeated.length > 0 || runs.groups.length > 0) {
    // 两个检测器会看到同一批旧节点（同文与同工具同参数可重叠），所以分开报，不合计。
    const parts = []
    if (repeated.length > 0) {
      const extra = repeated.reduce((sum, group) => sum + group.extraTokens, 0)
      parts.push(`同文 ${repeated.length} 组约 ${numberText(extra)}t`)
    }
    if (runs.groups.length > 0) {
      parts.push(`同工具同参数 ${runs.groups.length} 组约 ${numberText(runs.staleTokens)}t（可能和同文重叠）`)
    }
    lines.push(`另有重复：${parts.join('、')}——位置用 range 看；值不值得动，按任务判断。`)
  }
  const replaces = typeof surface.replaceGeneration === 'number' ? surface.replaceGeneration : 0
  lines.push(`位置替换 ${replaces} 次${replaces > 0 ? '（谁改的、被遮蔽了多少、原文在哪，用 past 看）' : ''}`)
  const meterFaultText = faultOf(state, String(session.id ?? ''))
  if (meterFaultText !== '') lines.push(`仪表盘最近一次失败：${meterFaultText}`)
  return lines.join('\n')
}

/** `range` — surface nodes inside an inclusive seq range. */
/**
 * `range` — the span of surface nodes between two named nodes, inclusive.
 *
 * `from` / `to` name *nodes*, and the span runs by surface position, exactly as
 * `context_edit` reads the same two arguments. Filtering by seq value would be a
 * different span: a replace event is spliced back at the position it shadowed
 * but carries the largest seq in the log, so surface order is not numeric order.
 * One session showed the cost — `range 1..5` listed #1 #4 #5 while
 * `edit 1..5` replaced #1 #6 #4 #5, silently taking a node never shown.
 */
function renderRange(session, surface, meter, from, to, lines) {
  const nodes = surface.nodes
  const limit = typeof lines === 'number' && Number.isFinite(lines)
    ? Math.max(1, Math.min(Math.floor(lines), MAX_RANGE_ROWS))
    : Math.min(DEFAULT_RANGE_ROWS, Math.max(nodes.length, 1))
  const measured = callMeter(meter, 'measure', session)
  const tokens = tokenMap(measured.ok ? measured.value : undefined)
  if (nodes.length === 0) return '表面是空的。'
  if (typeof to === 'number' && to < 0) {
    return 'to 不能是负数；只有 from 支持从尾部数（-1 是最后一条）。'
  }
  // 负数 from 越界时夹到第一条，并说明夹过。
  const tail = typeof from === 'number' && from < 0
  const clamped = tail && nodes.length + from < 0
  const startIdx = from === undefined
    ? 0
    : (tail ? Math.max(0, nodes.length + from) : nodes.indexOf(from))
  const endIdx = to === undefined ? nodes.length - 1 : nodes.indexOf(to)
  if (from !== undefined && startIdx === -1) return missingNodeText(session, nodes, from)
  if (to !== undefined && endIdx === -1) return missingNodeText(session, nodes, to)
  if (startIdx > endIdx) {
    const fromLabel = tail ? `from ${from}（从尾部数，表面第 ${startIdx + 1} 条）` : `seq ${from}`
    return `${fromLabel} 排在表面第 ${endIdx + 1} 条的后一条，seq ${to} 排在第 ${endIdx + 1} 条，区间反了。`
  }
  const span = nodes.slice(startIdx, endIdx + 1)
  const callNames = toolCallNames(session, nodes)
  const staleOf = repeatedToolRuns(session, nodes, tokens).stale
  const rows = []
  for (const seq of span) {
    if (rows.length >= limit) break
    const event = eventAt(session, seq)
    if (!event) {
      rows.push(`#${seq} （这条事件读不到，内容未知）`)
      continue
    }
    const message = messageOf(event)
    const type = event && typeof event.type === 'string' ? event.type : 'unknown'
    const price = tokens.get(seq)
    const body = String(textOf(message))
    // One number per node: the flat heuristic plus the CJK correction, so the
    // row reads at roughly the cost the provider actually charges.
    const size = Number.isFinite(price) ? displayTokens(body, price) : undefined
    const staleNote = staleOf.has(seq) ? `（旧副本，后面 #${staleOf.get(seq)} 重做过）` : ''
    rows.push(`#${seq} ${type}${toolTagOf(event, message, callNames)}${staleNote} · ${sourceLabel(message)} · ${Number.isFinite(size) ? `${numberText(size)}t` : '?t'} · ${snippet(body)}`)
  }
  const header = `surface 节点 ${span.length} 个（表面第 ${startIdx + 1}..${endIdx + 1} 条${clamped ? `，from=${from} 超出表面长度、已夹到第一条` : ''}，显示 ${rows.length} 条${span.length > rows.length ? `，截断了 ${span.length - rows.length} 条（用 from 从断处续，或把 lines 调大，最多 ${MAX_RANGE_ROWS}）` : ''}；大小按 4 字符 1 token 估算、中文按 0.9 token/字修正）`
  return [header, ...rows].join('\n')
}

/**
 * Tool names indexed by call id across the whole surface. A `tool/result` node
 * carries only the id, and "which tool produced this" is the first thing a
 * reader needs to decide whether the result can be thrown away; a surface-wide
 * scan also finds the call even when the range shown starts past it.
 */
function toolCallNames(session, nodes) {
  const names = new Map()
  for (const seq of nodes) {
    const event = eventAt(session, seq)
    if (!event || event.type !== 'assistant/message') continue
    const message = messageOf(event)
    const content = message && Array.isArray(message.content) ? message.content : []
    for (const block of content) {
      if (!block || block.type !== 'tool-call') continue
      if (typeof block.id !== 'string' || typeof block.name !== 'string') continue
      names.set(block.id, block.name)
    }
  }
  return names
}

/** The tool a result answers, or the tools an assistant message called; '' when neither. */
function toolTagOf(event, message, names) {
  if (!message || !event) return ''
  if (event.type === 'tool/result') {
    const name = names.get(message.toolCallId)
    return name === undefined ? '' : ` · ${name}`
  }
  if (event.type !== 'assistant/message' || !Array.isArray(message.content)) return ''
  const called = [...new Set(message.content
    .filter(block => block && block.type === 'tool-call' && typeof block.name === 'string')
    .map(block => block.name))]
  return called.length === 0 ? '' : ` · 调用 ${called.join('/')}`
}

function nearestSurface(nodes, seq, count = 3) {
  if (nodes.length === 0) return '（表面是空的）'
  const marks = nodes.map((s) => ({ seq: s, d: Math.abs(s - seq) }))
  marks.sort((a, b) => a.d - b.d)
  return marks.slice(0, count).map((m) => m.seq).join('、')
}

/**
 * Why one named seq is not a surface node.
 *
 * Three cases, spoken apart on purpose: taken away by a replace (readable
 * through `past`), never in the log at all, and in the log but never on the
 * surface (step/start, tool/call, and other events that carry no message).
 */
function missingNodeText(session, nodes, seq) {
  if (typeof session.eventAt !== 'function') {
    return '读不到会话日志：session.eventAt 不可用，说不清这个 seq 为什么不在表面上。'
  }
  const scan = collectReplacements(session)
  const event = eventAt(session, seq)
  const holders = []
  for (const replacement of scan.list) {
    if (replacement.seqs.includes(seq)) holders.push(`replace @ ${replacement.seq}`)
  }
  if (holders.length > 0) {
    // A cited marker (`compaction/start`, a summary event) is "taken" but holds
    // nothing to read. Promising `past` for it would send the caller to a reply
    // with no body, so say which of the two it is.
    if (!event) return `seq ${seq} 被 ${holders.join('、')} 拿走，但它已经读不到了。`
    const text = textOf(messageOf(event))
    if (text === '') {
      return `seq ${seq} 被 ${holders.join('、')} 拿走了，但它自己是 ${event.type}，没有正文——past 读不出内容。`
    }
    return `seq ${seq} 不在表面上——它被 ${holders.join('、')} 遮蔽了，原文用 view=past 读（带上 from/to 就是全文）。${scan.truncated ? '注意：只翻了最近的那一段日志，更早的替换没查，所以也可能还有一个更早的遮蔽者。' : ''}（切之前先 context_inspect 的 range/search 看清当前表面）`
  }
  if (!event) {
    const latest = typeof session.seq === 'number' ? `这个会话的 seq 只到 ${session.seq}。` : ''
    return `seq ${seq} 不在表面上，日志里也没有这条事件。${latest}最近的表面节点：${nearestSurface(nodes, seq)}。`
  }
  // Say so when the replace scan did not cover the whole log: the node may be a
  // surface node the scan window never reached, not one that was always hidden.
  const tail = scan.truncated
    ? `\n注意：只翻了 seq ${numberText(scan.scannedFrom)}..${numberText(scan.scannedTo)}，更早的替换没查，所以它也可能是被更早的替换拿走的。`
    : ''
  return `seq ${seq} 在日志里是 ${event.type}，但从来不是表面节点——只有带消息的事件（user / assistant / tool-result / system）才落在表面上。当前表面 ${nodes.length} 个节点；最近的表面节点：${nearestSurface(nodes, seq)}。${tail}`
}

/**
 * `search` — case-insensitive substring over everything this session still
 * holds, not only what is currently visible.
 *
 * The context is not the whole record. A `replace` takes a range off the
 * surface but leaves those events in the log, so searching only the surface
 * would let a cut range be retrieved by seq but never by content — the model
 * would have to remember that something was cut, and roughly where. Content
 * search is the half of retrieval that needs no catalogue number (设计文档五：grep).
 */
function renderSearch(session, surface, q) {
  const needle = q.toLowerCase()
  const rows = []
  let visible = 0
  let hidden = 0
  let truncated = false
  const unreadable = []

  /**
   * Record one hit; returns whether that event's text matched.
   *
   * A missing event is NOT "no match": it means the scan did not cover what it
   * claimed to. Collect those and say so — "not found" and "never looked" must
   * never arrive as the same answer.
   */
  const emit = (seq, label) => {
    const event = eventAt(session, seq)
    if (!event) {
      unreadable.push(seq)
      return false
    }
    const text = textOf(messageOf(event))
    if (text === '') return false
    const index = text.toLowerCase().indexOf(needle)
    if (index === -1) return false
    if (rows.length >= MAX_SEARCH_HITS) {
      truncated = true
      return true
    }
    const start = Math.max(0, index - SEARCH_BEFORE)
    const end = Math.min(text.length, index + q.length + SEARCH_AFTER)
    const type = event && typeof event.type === 'string' ? event.type : 'unknown'
    rows.push(`#${seq} ${type} · ${label} · ${start > 0 ? '…' : ''}${compact(text.slice(start, end))}${end < text.length ? '…' : ''}`)
    return true
  }

  for (const seq of surface.nodes) {
    if (emit(seq, '表面')) visible += 1
  }

  // A seq can be shadowed more than once (a later replace may cover an earlier
  // replacement's own message), so claim each seq once and search it once.
  let replacements = 0
  let hiddenScanned = 0
  const claimed = new Set(surface.nodes)
  const scan = collectReplacements(session)
  for (const replacement of scan.list) {
    replacements += 1
    const label = `${ORIGIN_LABELS[replacement.by] ?? '已改掉'}（原 ${replacement.start}..${replacement.end}）`
    for (const seq of replacement.seqs) {
      if (claimed.has(seq)) continue
      claimed.add(seq)
      hiddenScanned += 1
      if (emit(seq, label)) hidden += 1
    }
  }

  const lines = []
  if (typeof session.eventAt !== 'function') {
    lines.push('读不到单条事件：session.eventAt 不可用，这次什么都没扫到。')
    return lines.join('\n')
  }
  // Always state the scope, matched or not. Without it "found nothing here"
  // and "never looked here" print the same thing, which is exactly how a
  // skipped region passes for an empty one.
  const scope = replacements === 0
    ? '没有替换记录'
    : `${replacements} 次替换里的 ${hiddenScanned} 个被遮蔽 seq（${writerCounts(scan.list)}）`
  const total = visible + hidden
  if (total === 0) {
    lines.push(`没找到 "${q}"——搜过表面 ${surface.nodes.length} 个节点，${scope}。`)
  } else {
    const tail = truncated ? `，只显示前 ${rows.length} 条` : ''
    lines.push(`命中 ${total} 处（表面 ${visible}、被遮蔽 ${hidden}；${scope}${tail}）`)
    lines.push(...rows)
  }
  if (unreadable.length > 0) {
    const shown = unreadable.slice(0, 8).join(', ')
    lines.push(`注意：有 ${unreadable.length} 个节点没读到（seq ${shown}${unreadable.length > 8 ? '…' : ''}），它们没被搜到。`)
  }
  if (scan.truncated) {
    lines.push(`注意：只翻了 seq ${numberText(scan.scannedFrom)}..${numberText(scan.scannedTo)} 这 ${numberText(MAX_SCAN_EVENTS)} 个事件，更早的替换没扫到。`)
  }
  return lines.join('\n')
}

/**
 * `past` — original text shadowed by a surface replace, read from the log.
 *
 * Two modes, decided by whether a range was given. Without one this is a
 * catalogue: every replacement, a snippet per node. With one it is a read: those
 * nodes come out in full, because "original text" that stops at 80 characters is
 * not the original text — the whole promise of `replace` is that the range can
 * still be read back. Both modes state what they left out.
 */
function renderPast(session, from, to, surface) {
  // `collectReplacements` reads through `eventAt`, so a missing reader yields an
  // empty list. Saying "no replace yet" there would print "did not look" as
  // "there is nothing" — the confusion `search` already guards against.
  if (typeof session.eventAt !== 'function') {
    return '读不到会话日志：session.eventAt 不可用，past 什么都没扫到——不是没有替换，是查不了。'
  }
  // past filters numerically while range filters by position, so a descending
  // pair means an empty numeric range here, not a reversed span. Say so instead
  // of printing "nothing in there", which would read as "nothing was shadowed".
  if (from !== undefined && to !== undefined && from > to) {
    return `from (${from}) 比 to (${to}) 大：past 按 seq 数值过滤，这个范围是空的。要看表面位置跨的那一段，用 view=range。`
  }
  const scan = collectReplacements(session)
  const replacements = scan.list
  if (replacements.length === 0) {
    return scan.truncated
      ? `没扫到 replace——只翻了 seq ${numberText(scan.scannedFrom)}..${numberText(scan.scannedTo)}，更早的没查。`
      : '这个会话还没有 replace 操作（没有内容被遮蔽）。'
  }
  // A node still on the surface was never shadowed. The seq union below reaches it
  // whenever a replace nested inside another one, so drop it here instead of
  // listing current text as "original text".
  const onSurface = new Set(surface && Array.isArray(surface.nodes) ? surface.nodes : [])

  const full = from !== undefined || to !== undefined
  // Writer groups, model's own first, newest first inside a group. Automatic
  // pruning can outnumber real edits many times over; ordering by recency alone
  // would let one compaction bury every cut the model itself made.
  const ordered = byWriter(replacements)
  const lines = []
  let shownReplacements = 0
  let skippedReplacements = 0
  let shadowedShown = 0
  let shadowedTotal = 0
  let cutByCount = 0
  let cutByChars = 0
  let chars = 0
  let unreadable = 0
  let contentless = 0
  for (const replacement of ordered) {
    const shadowed = []
    for (const seq of replacement.seqs) {
      if (onSurface.has(seq)) continue
      if (from !== undefined && seq < from) continue
      if (to !== undefined && seq > to) continue
      const event = eventAt(session, seq)
      if (!event) {
        unreadable += 1
        continue
      }
      const message = messageOf(event)
      const text = textOf(message)
      // Empty content is not "the original text". `compaction/start`, `step/end`
      // and friends sit inside the span but carry nothing to read; counting them
      // would inflate the total, and letting them through the display quota would
      // push real text out of the list.
      if (text === '') {
        contentless += 1
        continue
      }
      shadowed.push({ seq, event, message, text })
    }
    if (shadowed.length === 0) continue
    shadowedTotal += shadowed.length
    if (shownReplacements >= MAX_PAST_REPLACEMENTS) {
      skippedReplacements += 1
      continue
    }
    shownReplacements += 1
    const head = eventAt(session, replacement.seq)
    lines.push(`replace @ seq ${replacement.seq} · ${ORIGIN_LABELS[replacement.by] ?? '别的'} · 遮蔽 ${replacement.start}..${replacement.end}，新内容：${snippet(textOf(messageOf(head)))}`)
    for (const item of shadowed) {
      if (shadowedShown >= MAX_PAST_SHADOWED) {
        cutByCount += 1
        continue
      }
      shadowedShown += 1
      const type = typeof item.event.type === 'string' ? item.event.type : 'unknown'
      const text = item.text
      if (!full) {
        lines.push(`  #${item.seq} ${type} · ${sourceOf(item.message)} · ${snippet(text)}`)
        continue
      }
      if (text.length > PAST_FULL_CHARS) {
        // One node larger than the whole budget. "Shrink from/to" cannot help —
        // the node *is* the range — so give its beginning instead of nothing and
        // say where it stops. Charge the budget so later nodes cannot stack up.
        lines.push(`  #${item.seq} ${type} · ${sourceOf(item.message)} · ${numberText(text.length)} 字符，超过上限，以下是开头 ${numberText(PAST_FULL_CHARS)} 字符`)
        lines.push(text.slice(0, PAST_FULL_CHARS))
        chars += PAST_FULL_CHARS
        cutByChars += 1
        continue
      }
      if (chars + text.length > PAST_FULL_CHARS) {
        cutByChars += 1
        continue
      }
      chars += text.length
      lines.push(`  #${item.seq} ${type} · ${sourceOf(item.message)} · ${numberText(text.length)} 字符`)
      lines.push(text)
    }
  }
  if (lines.length === 0) {
    const why = []
    if (contentless > 0) why.push(`范围内有 ${contentless} 个被遮蔽的事件，但都没有正文（step/end、compaction 标记这一类）`)
    if (unreadable > 0) why.push(`${unreadable} 个 seq 读不到`)
    if (scan.truncated) why.push(`只翻了 seq ${numberText(scan.scannedFrom)}..${numberText(scan.scannedTo)}，更早的替换没查——所以这可能是「没扫到」而不是「没有」`)
    return `范围 ${rangeLabel(from, to)} 内没有可读的被遮蔽节点${why.length === 0 ? '' : '：' + why.join('；')}。`
  }
  const mode = full ? `全文，上限 ${numberText(PAST_FULL_CHARS)} 字符` : '每节点只给预览，带上 from/to 读全文'
  const notes = []
  if (skippedReplacements > 0) notes.push(`还有 ${skippedReplacements} 次替换没列出（最多列 ${MAX_PAST_REPLACEMENTS} 次）`)
  if (cutByCount > 0) notes.push(`还有 ${cutByCount} 个节点没列出（一次最多列 ${MAX_PAST_SHADOWED} 个）`)
  if (cutByChars > 0) notes.push(`还有 ${cutByChars} 个节点的全文没给出（单个或累计超过 ${numberText(PAST_FULL_CHARS)} 字符上限）`)
  if (scan.truncated) notes.push(`注意：只翻了 seq ${numberText(scan.scannedFrom)}..${numberText(scan.scannedTo)} 这 ${numberText(MAX_SCAN_EVENTS)} 个事件，更早的替换没扫到——所以「这里没有」不等于「没有」。`)
  return [`replace ${replacements.length} 次（${writerCounts(replacements)}），命中被遮蔽节点 ${shadowedTotal} 个（${mode}）`, ...lines, ...notes].join('\n')
}

// ── shared readers ───────────────────────────────────────────────────────────

/**
 * Read one committed event by seq.
 * `Session.eventAt()` is marked deprecated but remains the documented synchronous
 * reader in this release (the token meter itself calls it), so it is used here
 * instead of scanning `snapshotEvents()` for every node.
 */
function eventAt(session, seq) {
  return typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
}

/** Whether one seq is a system message the host injected (only the head is protected). */
function isSystemMessage(session, seq) {
  const event = eventAt(session, seq)
  return Boolean(event && event.type === 'system/message')
}

/** Report order of the writers: the model's own cuts first, the automatic ones last. */
const ORIGIN_ORDER = { edit: 0, room: 1, other: 2, compaction: 3, prune: 4 }

/** How each writer is named in output. */
const ORIGIN_LABELS = {
  edit: '我改的',
  room: '整理室',
  prune: '自动剪裁',
  compaction: '兜底压缩',
  other: '别的插件',
}

/**
 * Who performed one surface replace.
 *
 * Four writers rewrite this surface and they are not interchangeable: a range I
 * cut, a room closing, a tool result pruned to head+tail, and a compaction
 * summary. Every one of them lands as `{ op: 'replace' }`, so `past` and
 * `search` used to print all four as "已改掉" — which reads as "someone edited
 * this on purpose". After the first compaction most of those are the pruner's,
 * and a count the model cannot attribute is worse than no count: it makes the
 * model doubt its own memory of editing things it never touched.
 *
 * The event carries the answer, so no extra bookkeeping is needed:
 *   - a replacement that lands as `tool/result` is the pruner — it must keep the
 *     event type (dsh-session `assertToolResultRewrite`), so this is exact;
 *   - a `user/message` sourced `compact-checkpoint` is the fallback compaction;
 *   - `ctx-manager-edit` / `ctx-manager-room` are this plugin's own writers;
 *   - anything else is another plugin, said so instead of guessed.
 * @param event - the replacement event itself (not the shadowed range).
 * @returns one of the ORIGIN_LABELS keys.
 */
function replacementOrigin(event) {
  if (!event || typeof event !== 'object') return 'other'
  if (event.type === 'tool/result') return 'prune'
  const message = messageOf(event)
  const source = message && typeof message === 'object' ? message.source : undefined
  const kind = source && typeof source === 'object' ? source.kind : undefined
  if (kind === 'ctx-manager-edit') return 'edit'
  if (kind === 'ctx-manager-room') return 'room'
  if (kind === 'compact-checkpoint') return 'compaction'
  return 'other'
}

/** Replacement events grouped by writer, model's own first, newest first within a group. */
function byWriter(replacements) {
  const rank = (item) => ORIGIN_ORDER[item.by] ?? 9
  return [...replacements].sort((left, right) => {
    const gap = rank(left) - rank(right)
    return gap !== 0 ? gap : right.seq - left.seq
  })
}

/** One-line count per writer, in report order. */
function writerCounts(replacements) {
  const counts = new Map()
  for (const item of replacements) counts.set(item.by, (counts.get(item.by) ?? 0) + 1)
  return [...counts.entries()]
    .sort((left, right) => (ORIGIN_ORDER[left[0]] ?? 9) - (ORIGIN_ORDER[right[0]] ?? 9))
    .map(([by, count]) => `${ORIGIN_LABELS[by] ?? by} ${count}`)
    .join(' · ')
}

/** The numeric seq span a shadowed set covers, for handing back to `past`. */
function seqSpan(seqs) {
  let low = Number.POSITIVE_INFINITY
  let high = Number.NEGATIVE_INFINITY
  for (const seq of seqs) {
    if (seq < low) low = seq
    if (seq > high) high = seq
  }
  return Number.isFinite(low) ? `${low}..${high}` : '?'
}

/**
 * Every surface replace this session recorded, in event order, each with the
 * events it actually took.
 *
 * A replace records two things and neither is the answer:
 *   `sourceEventSeqs` is what the writer cited — the host's compaction puts
 *     `compaction/start` and `compaction/summary` in there alongside the shadowed
 *     nodes;
 *   `startSeq`/`endSeq` name a surface-POSITION span, so their numeric values can
 *     descend and say nothing about which events lay between.
 *
 * So the taken set is rebuilt: the cited entries that carry a message are the
 * shadowed nodes; every event numerically between their ends belongs to the same
 * stretch of the log (`tool/call` and friends, which never appear as nodes); and
 * whatever an earlier replace already took is not this one's — otherwise a nested
 * replace would claim its predecessor's text and `range` would report two owners
 * for one seq.
 */
function collectReplacements(session) {
  const latest = typeof session.seq === 'number' ? session.seq : 0
  // Scan backwards from the end, not forwards from zero. The recent replaces are
  // the ones worth finding, and a forward window would report "no replace yet"
  // on a long session that has plenty — turning "did not look there" into "there
  // is nothing there", the exact confusion this plugin keeps fixing.
  const from = Math.max(0, latest - MAX_SCAN_EVENTS)
  const raw = []
  for (let seq = from; seq < latest; seq += 1) {
    const event = eventAt(session, seq)
    if (!event || typeof event !== 'object') continue
    const op = event.surfaceOp
    if (!op || typeof op !== 'object' || op.op !== 'replace') continue
    raw.push({ seq, op, event })
  }

  const taken = new Set()
  const found = []
  // A node that can be a surface message is only credited when the writer cited
  // it: the numeric window cannot tell "this replace took it" from "a later
  // replace took it", and guessing breaks the later one's record. Events that
  // never become surface nodes (`tool/call`, `step/*`, `compaction/*`) are safe
  // to fill in — their arguments are still text `search` must see.
  const SURFACE_EVENT_TYPES = new Set([
    'user/message',
    'assistant/message',
    'tool/result',
    'system/message',
    'developer/message',
  ])
  for (const item of raw) {
    const cited = []
    if (Array.isArray(item.event.sourceEventSeqs)) {
      for (const value of item.event.sourceEventSeqs) {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) continue
        const event = eventAt(session, value)
        if (!event || messageOf(event) === undefined) continue
        cited.push(value)
      }
    }
    if (cited.length === 0) {
      // Nothing citable: fall back to the position span. Only the two ends are
      // known, so this is a coarser answer, not a wrong-shaped one.
      const start = typeof item.op.startSeq === 'number' ? item.op.startSeq : undefined
      const end = typeof item.op.endSeq === 'number' ? item.op.endSeq : undefined
      if (start === undefined || end === undefined) continue
      cited.push(start, end)
    }
    let low = Number.POSITIVE_INFINITY
    let high = Number.NEGATIVE_INFINITY
    for (const value of cited) {
      if (value < low) low = value
      if (value > high) high = value
    }
    if (!Number.isFinite(low) || !Number.isFinite(high) || high < low) continue
    const seen = new Set()
    const seqs = []
    for (let value = low; value <= high && seqs.length < MAX_SCAN_EVENTS; value += 1) {
      if (taken.has(value) || seen.has(value)) continue
      // Only events that can never be a surface node; anything that can be is
      // credited solely through `cited`.
      const event = eventAt(session, value)
      if (event && SURFACE_EVENT_TYPES.has(event.type)) continue
      seen.add(value)
      seqs.push(value)
    }
    for (const value of cited) {
      if (taken.has(value) || seen.has(value)) continue
      seen.add(value)
      seqs.push(value)
    }
    if (seqs.length === 0) continue
    for (const value of seqs) taken.add(value)
    found.push({ seq: item.seq, start: low, end: high, seqs, by: replacementOrigin(item.event) })
  }
  return { list: found, scannedFrom: from, scannedTo: latest, truncated: from > 0 }
}

/** The message carried by one surface event, or undefined. */
function messageOf(event) {
  if (!event || typeof event !== 'object') return undefined
  switch (event.type) {
    case 'user/message':
      return event.data
    case 'system/message':
    case 'developer/message':
    case 'assistant/message':
    case 'tool/result':
      return event.data && typeof event.data === 'object' ? event.data.message : undefined
    // A tool call is not a message, but its name and arguments ARE model-visible
    // content — the model wrote them. Rendering them as a synthetic message keeps
    // `search` and `past` honest about text that exists but lives in `data`.
    case 'tool/call': {
      const data = event.data
      if (!data || typeof data !== 'object') return undefined
      return {
        content: [{ type: 'text', text: `${String(data.name ?? '?')} ${String(data.arguments ?? '')}` }],
        source: { kind: 'tool-call' },
      }
    }
    default:
      return undefined
  }
}

/** Flatten message content into readable text. */
function textOf(message) {
  if (!message || !Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'reasoning' && typeof block.text === 'string') parts.push(`[reasoning] ${block.text}`)
    else if (block.type === 'tool-call') parts.push(`[tool-call ${String(block.name ?? '?')} ${String(block.arguments ?? '')}]`)
    else if (block.type === 'image') parts.push('[image]')
    else if (block.type === 'file') parts.push('[file]')
  }
  return parts.join('\n')
}

/** Short provenance label for one message. */
function sourceOf(message) {
  const source = message && typeof message === 'object' ? message.source : undefined
  if (!source || typeof source !== 'object') return '?'
  if (source.kind === 'model') {
    const provider = typeof source.provider === 'string' ? source.provider : '?'
    const model = typeof source.model === 'string' ? source.model : '?'
    return `model:${provider}/${model}`
  }
  return typeof source.kind === 'string' ? source.kind : '?'
}

/**
 * `sourceOf` plus the shadowed range, when the writer left one.
 *
 * The pointer belongs in what the reader looks at, not in the text itself.
 * Writing "改写自 seq 12..15" into the replacement would turn every cut into a
 * note, and a note that appears everywhere stops being information — the exact
 * failure the design already named as half-done compression. Printing it in the
 * listing costs nothing and lands where the question "where did this come from"
 * actually gets asked.
 * @param message - the message projected from a surface node.
 * @returns the source kind, with `@start..end` when it replaced a range.
 */
function sourceLabel(message) {
  const base = sourceOf(message)
  const source = message && typeof message === 'object' ? message.source : undefined
  const range = source && typeof source === 'object' ? source.range : undefined
  if (range && typeof range === 'object'
    && Number.isFinite(range.startSeq) && Number.isFinite(range.endSeq)) {
    return `${base}@${range.startSeq}..${range.endSeq}`
  }
  return base
}

/**
 * Call a tokenMeter method, keeping the failure reason.
 * Returns `{ ok: true, value }` or `{ ok: false, reason }` — never a bare
 * undefined, because a silent fallback makes a broken meter look like an empty
 * context, and the two need very different reactions.
 */
function callMeter(meter, method, session) {
  if (!meter || typeof meter[method] !== 'function') {
    return { ok: false, reason: `tokenMeter.${method} 不存在` }
  }
  try {
    return { ok: true, value: meter[method](session) }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/** seq → measured token price, from a measurement snapshot. */
function tokenMap(measurement) {
  const map = new Map()
  if (!measurement || !Array.isArray(measurement.nodes)) return map
  for (const node of measurement.nodes) {
    if (node && typeof node.seq === 'number') map.set(node.seq, node.tokens)
  }
  return map
}

// ── formatting helpers ───────────────────────────────────────────────────────

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optionalSeq(value, label, allowNegative = false) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} 要是一个数（收到了 ${JSON.stringify(value)}）`)
  }
  // Refuse rather than truncate: `from: 12.9` silently becoming 12 is the tool
  // deciding which node the caller meant, and the report would never say so.
  if (!Number.isInteger(value)) {
    throw new Error(`${label} 要是一个整数 seq，收到的是 ${value}`)
  }
  if (!allowNegative && value < 0) throw new Error(`${label} 不能是负数`)
  return value
}

/** A seq argument that must be present. */
function requiredSeq(value, label) {
  const seq = optionalSeq(value, label)
  if (seq === undefined) throw new Error(`context_edit: ${label} 是必填的（缺了它就没法定位区间）`)
  return seq
}

/** A replacement text that must be present and non-blank. */
function requiredText(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`context_edit: ${label} 不能是空的`)
  }
  return value
}

function compact(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

function snippet(text, max = SNIPPET_CHARS) {
  const flat = compact(text)
  if (flat.length === 0) return '(empty)'
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`
}

function numberText(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '?'
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function rangeLabel(from, to) {
  if (from !== undefined && to !== undefined) return `seq ${from}..${to}`
  if (from !== undefined) return `seq ≥ ${from}`
  if (to !== undefined) return `seq ≤ ${to}`
  return '全部 seq'
}
