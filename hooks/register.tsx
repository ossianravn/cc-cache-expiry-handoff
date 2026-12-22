import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren, Timer } from 'claude-code'

import type { CacheExperiment, CacheLogEntry, CacheLogKind, CacheMode, CacheRun, CacheSettings, CacheSnapshot, CacheTtlChoice } from '../types'
import {
  DEFAULT_SETTINGS,
  EMPTY_EXP,
  EMPTY_REGION,
  EMPTY_SNAP,
  IDLE_RUN,
  MIN,
  MODES,
  PING_PROMPT,
  coldMultiple,
  decide,
  effectiveSkill,
  experimentRow,
  explicitTtl,
  fmtAgo,
  isMissedExpiry,
  isPersonBack,
  isWaitingOnPerson,
  PERSON_TOOLS,
  fmtClock,
  fmtDuration,
  fmtSpan,
  fmtTokens,
  fmtTtl,
  fmtTtlShort,
  hitRate,
  inferTtl,
  leadMs,
  liveRecord,
  nextAction,
  normalizeSettings,
  prefixTokens,
  pushLog,
  readExperiment,
  regionAfterFault,
  regionKey,
  remainingMs,
  rowNotes,
  senderOf,
  ttlMs,
  ttlSource,
} from './logic'
import type { ExplicitTtl } from './logic'

type $ = EngineInterface

const PANE = 'cache'

/** The Action control: keep-warm's follow-up is its own choice, so three short options fit one row. */
const ACTIONS: readonly { value: CacheMode; label: string }[] = [
  { value: 'notify', label: 'Notify' },
  { value: 'warm', label: 'Keep warm' },
  { value: 'handoff', label: 'Hand off' },
]
const THEN: readonly { value: CacheMode; label: string }[] = [
  { value: 'warm', label: 'Notify' },
  { value: 'warm-handoff', label: 'Hand off' },
]
const COMMAND = 'cache-expiry'

const settingsA = atom({ plugin: 'cache-expiry-handoff', key: 'settings' } as const, DEFAULT_SETTINGS, {
  shape: 'settings-1',
})
const snapA = atom({ plugin: 'cache-expiry-handoff', key: 'snap' } as const, EMPTY_SNAP, { shape: 'snap-1' })
const runA = atom({ plugin: 'cache-expiry-handoff', key: 'run' } as const, IDLE_RUN, { shape: 'run-1' })
const logA = atom({ plugin: 'cache-expiry-handoff', key: 'log' } as const, [], { shape: 'log-1' })
const nowA = atom({ plugin: 'cache-expiry-handoff', key: 'now' } as const, 0)
const skillsA = atom({ plugin: 'cache-expiry-handoff', key: 'skills' } as const, [])
const expA = atom({ plugin: 'cache-expiry-handoff', key: 'exp' } as const, EMPTY_EXP)
const regionA = atom({ plugin: 'cache-expiry-handoff', key: 'region' } as const, EMPTY_REGION)
// On graphical surfaces any redraw of the band rebuilds the settings pane too, which drops the focus of
// a text field and redraws an open dropdown. So the per-second countdown holds while the person uses the
// pane: while it has the keyboard (`$.ui.panes`), and for a minute after focus or typing reaches one of
// its controls, in case a surface doesn't report the pane's focus.
const editUntilA = atom({ plugin: 'cache-expiry-handoff', key: 'editUntil' } as const, 0)
const EDIT_HOLD_MS = 60_000
const holdPane = async ($: $) => {
  const now = await $.clock.now()
  await update($, editUntilA, () => now + EDIT_HOLD_MS)
}

/** What the band and pane show that changes with time: the minute, and whether the lead or expiry passed. */
function clockStep(now: number, s: CacheSettings, snap: CacheSnapshot): string {
  const left = remainingMs(now, s, snap)
  return `${Math.floor(now / MIN)}|${left <= leadMs(s, ttlMs(s, snap))}|${left <= 0}`
}

async function isPaneInUse($: $, now: number): Promise<boolean> {
  if (now < (await read($, editUntilA))) return true
  try {
    return (await $.ui.panes()).some(p => p.id === PANE && p.isShown && p.isFocused)
  } catch {
    return false
  }
}

// ---------- state helpers ----------

const patchRun = ($: $, patch: Partial<CacheRun>) => update($, runA, r => ({ ...r, ...patch }))

async function log($: $, kind: CacheLogKind, text: string, at?: number) {
  const when = at ?? (await $.clock.now())
  await update($, logA, list => pushLog(list, { at: when, kind, text }))
}

// The snapshot is also kept in the store under the session id, so a reload or a
// resumed session starts from the last request instead of an empty band.
let sessionId = ''

async function setSnap($: $, change: (v: CacheSnapshot) => CacheSnapshot) {
  const next = await update($, snapA, change)
  if (!sessionId) return
  const saved = await $.store.get('snaps')
  const all: Record<string, CacheSnapshot> =
    saved !== null && typeof saved === 'object' ? { ...(saved as Record<string, CacheSnapshot>) } : {}
  if (next.lastAt === 0) delete all[sessionId]
  else all[sessionId] = next
  const kept = Object.entries(all)
    .sort((a, b) => b[1].lastAt - a[1].lastAt)
    .slice(0, 30)
  await $.store.set('snaps', Object.fromEntries(kept))
}

async function restoreSnap($: $): Promise<boolean> {
  const cur = await read($, snapA)
  if (cur.lastAt > 0 || !sessionId) return cur.lastAt > 0
  const saved = await $.store.get('snaps')
  const one = saved !== null && typeof saved === 'object' ? (saved as Record<string, unknown>)[sessionId] : undefined
  if (one === null || typeof one !== 'object') return false
  const snap = { ...EMPTY_SNAP, ...(one as Partial<CacheSnapshot>) }
  if (typeof snap.lastAt !== 'number' || snap.lastAt <= 0) return false
  await update($, snapA, () => snap)
  return true
}

// ---------- status for companions ----------

// While `<Claude config dir>/cache-expiry-handoff/sessions` exists (the Orca plugin
// creates it), each session writes its status there: on every change, and once a
// minute so a companion can tell the session still runs. Nothing is written otherwise.
const HEARTBEAT_MS = 60_000
let liveDir = ''
let liveDirCheckedAt = 0
let liveMeta = { cwd: '', orcaPane: '', entrypoint: '' }
let lastLive = ''
let lastLiveAt = 0
let liveChain: Promise<void> = Promise.resolve()

async function findLiveDir($: $): Promise<string> {
  const config = await $.env.get('CLAUDE_CONFIG_DIR')
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  const base = (config || (home ? `${home.replace(/[\\/]+$/, '')}/.claude` : '')).replace(/[\\/]+$/, '')
  if (!base) return ''
  const dir = `${base}/cache-expiry-handoff/sessions`
  return (await $.fs.exists(dir)) ? dir : ''
}

/** Writes this session's status when it changed or a minute has passed; `endedAt` marks it ended. */
function publish($: $, endedAt = 0): Promise<void> {
  liveChain = liveChain.then(() => writeLive($, endedAt)).catch(() => undefined)
  return liveChain
}

async function writeLive($: $, endedAt: number) {
  const now = await $.clock.now()
  if (!liveDir && now - liveDirCheckedAt >= HEARTBEAT_MS) {
    liveDirCheckedAt = now
    liveDir = await findLiveDir($)
  }
  if (!liveDir || !sessionId) return
  const [s, snap, run] = await Promise.all([readSettings($), read($, snapA), read($, runA)])
  if (snap.lastAt === 0 && !lastLive) return
  const body = JSON.stringify(liveRecord(s, snap, run, { sessionId, ...liveMeta }))
  if (!endedAt && body === lastLive && now - lastLiveAt < HEARTBEAT_MS) return
  const record = { ...JSON.parse(body), updatedAt: now, endedAt }
  await $.fs.write(`${liveDir}/${sessionId}.json`, JSON.stringify(record))
  lastLive = endedAt ? '' : body
  lastLiveAt = now
}

/** The saved settings, with the skill a handoff would actually run (see effectiveSkill). */
async function readSettings($: $): Promise<CacheSettings> {
  const [s, skills] = await Promise.all([read($, settingsA), read($, skillsA)])
  const skill = effectiveSkill(s.skill, skills)
  return skill === s.skill ? s : { ...s, skill }
}

async function setSettings($: $, patch: Partial<CacheSettings>) {
  let next = DEFAULT_SETTINGS
  await update($, settingsA, s => (next = normalizeSettings({ ...s, ...patch })))
  await $.store.set('settings', next)
}

async function alert($: $, s: CacheSettings, text: string) {
  if (s.toast) $.ui.toast(text)
  if (s.systemNotify) void $.ui.notify(text, { title: 'Prompt cache' }).catch(() => undefined)
}

async function refreshSkills($: $) {
  const list = await $.command.list()
  const names = list
    .filter(c => c.source === 'user' || c.source === 'plugin')
    .map(c => c.name)
    .filter(n => n !== COMMAND)
  const rank = (n: string) => (/hand-?off/i.test(n) ? 0 : 1)
  const sorted = [...new Set(names)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).slice(0, 300)
  await update($, skillsA, () => sorted)
}

/**
 * Reads the experiment ID Claude Code cached for the session's model from its
 * global config (CLAUDE_CONFIG_DIR, else the home folder), and remembers when
 * each ID was first seen.
 */
async function refreshExperiment($: $) {
  try {
    const snap = await read($, snapA)
    const model = snap.model || (await $.session.model())
    const dir = (await $.env.get('CLAUDE_CONFIG_DIR')) || (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
    if (!dir) return
    const text = await $.fs.read(`${dir.replace(/[\\/]+$/, '')}/.claude.json`)
    const exp = readExperiment(JSON.parse(text), model, await $.env.get('CLAUDE_CODE_ENTRYPOINT'))
    if (exp.state === 'active') {
      const saved = await $.store.get('experiments')
      const seen: Record<string, number> = saved !== null && typeof saved === 'object' ? { ...(saved as Record<string, number>) } : {}
      const key = `${exp.model}:${exp.id}`
      let first = seen[key] ?? 0
      if (!(first > 0)) {
        first = seen[key] = await $.clock.now()
        const kept = Object.entries(seen).sort((a, b) => b[1] - a[1]).slice(0, 20)
        await $.store.set('experiments', Object.fromEntries(kept))
      }
      exp.firstSeenAt = first
    }
    await update($, expA, () => exp)
  } catch {
    await update($, expA, (v): CacheExperiment => ({ ...v, state: 'unknown' }))
  }
}

// ---------- actions ----------

async function warmNow($: $, s: CacheSettings, isManual = false) {
  await patchRun($, { isActing: true })
  try {
    const r = await $.model.fork({ prompt: PING_PROMPT })
    const at = await $.clock.now()
    // The read is what keeps the cache warm, text or not: mid-turn the fork may answer with a (denied) tool call.
    const usage = r.isAnswered || r.reason === 'empty-reply' ? r.usage : undefined
    const readTokens = usage?.cache_read_input_tokens ?? 0
    if (usage && readTokens > 0) {
      await setSnap($, v => ({ ...v, lastAt: at }))
      // A manual keep-warm doesn't use up the ones Repeat allows while the person is away.
      await update($, runA, (v): CacheRun => ({
        ...v,
        pings: v.pings + 1,
        awayPings: (v.awayPings ?? 0) + (isManual ? 0 : 1),
        pingRead: v.pingRead + readTokens,
        phase: 'warming',
      }))
      const wrote = usage.cache_creation_input_tokens
      await log($, 'warm', `Kept warm · read ${fmtTokens(readTokens)}${wrote > 1000 ? ` · wrote ${fmtTokens(wrote)}` : ''}`)
      if (isManual) $.ui.toast(`Cache kept warm: ${fmtTokens(readTokens)} tokens, timer reset`)
      return true
    }
    const why = usage ? 'the cache had already lapsed' : r.isAnswered ? '' : r.reason.replace(/-/g, ' ')
    await log($, 'error', `Keep-warm failed: ${why}`)
    await patchRun($, { armed: false, phase: 'stopped' })
    await alert($, s, `Couldn't keep the prompt cache warm (${why}).`)
    return false
  } finally {
    await patchRun($, { isActing: false })
  }
}

async function handOffNow($: $, s: CacheSettings) {
  const wasWaiting = isWaitingOnPerson(await read($, runA))
  await patchRun($, { isActing: true, armed: false })
  try {
    if (s.toast) $.ui.toast(`Cache expires soon: running /${s.skill}`)
    // A question waiting on the person holds the turn, and the skill runs only once the session is idle:
    // end that turn first. The question stays in the transcript, so the handoff can carry it.
    if (wasWaiting && mainTurnId) {
      await $.turn.abort({ turnId: mainTurnId })
      await log($, 'handoff', 'Ended the turn that waited on your answer')
      for (let i = 0; i < 20 && (await read($, runA)).isWorking; i++) await $.clock.sleep(500)
    }
    await patchRun($, { handoffPending: true })
    await $.command.run({ command: s.skill, args: s.skillArgs })
    await patchRun($, { phase: 'handed-off' })
    await log($, 'handoff', `Ran /${s.skill}`)
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    await log($, 'error', `/${s.skill} did not run: ${why.slice(0, 120)}`)
    await patchRun($, { phase: 'notified', handoffPending: false })
    await alert($, s, `Couldn't run /${s.skill}. The prompt cache expires soon: send a message to keep it.`)
  } finally {
    await patchRun($, { isActing: false })
  }
}

/** Once the handoff skill's turn has finished, clear the session if the person asked for it. */
async function afterHandoffTurn($: $, isAborted: boolean) {
  const [s, run] = await Promise.all([readSettings($), read($, runA)])
  if (!run.handoffPending) return
  await patchRun($, { handoffPending: false })
  if (s.afterHandoff !== 'clear') return
  if (isAborted) {
    await log($, 'handoff', `/${s.skill} was interrupted; session kept`)
    return
  }
  // Run outside the turn.complete dispatch: a command can't start inside a hook the turn waits on.
  $.clock.after(1500, () => {
    void (async () => {
      try {
        await $.command.run({ command: 'clear' })
        if (s.toast) $.ui.toast(`Handoff done: session cleared`)
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err)
        await log($, 'error', `/clear did not run: ${why.slice(0, 120)}`)
      }
    })()
  })
}

/** When the ticker last ran; 0 until it runs in this process. */
let lastTickAt = 0

async function tick($: $) {
  const [s, snap, run] = await Promise.all([readSettings($), read($, snapA), read($, runA)])
  void publish($)
  const now = await $.clock.now()
  const prevTickAt = lastTickAt
  lastTickAt = now
  // The band's seconds tick in its countdown region (countdown.tsx); the hooks module redraws only when a
  // minute turns or the band changes colour. While a turn runs the band reads "in use", and while the pane
  // is in use it holds (see `editUntilA`): either way, skip even those.
  if (snap.lastAt > 0 && (!run.isWorking || isWaitingOnPerson(run)) && !(await isPaneInUse($, now))) {
    const drawn = await read($, nowA)
    if (clockStep(now, s, snap) !== clockStep(drawn, s, snap)) await update($, nowA, () => now)
  }
  const action = decide(now, s, snap, run)
  const tokens = fmtTokens(prefixTokens(snap))
  switch (action.kind) {
    case 'none':
      return
    case 'expired': {
      await patchRun($, { expiredFor: snap.lastAt, armed: false, phase: run.phase === 'handed-off' ? 'handed-off' : 'idle' })
      // Expired while Claude Code wasn't running, no action could run: say so, at the real time.
      const expiredAt = snap.lastAt + ttlMs(s, snap)
      const isMissed = isMissedExpiry(now, expiredAt, prevTickAt)
      if (isMissed) {
        await log($, 'expired', `Cache expired while Claude Code wasn't running · ${tokens} tokens`, expiredAt)
      } else {
        await log($, 'expired', `Cache expired · ${tokens} tokens`)
      }
      if (s.toast && run.phase !== 'handed-off') {
        $.ui.toast(
          isMissed
            ? `Prompt cache expired ${fmtAgo(now - expiredAt)}, while Claude Code wasn't running: the next message rewrites ${tokens} tokens`
            : `Prompt cache expired: the next message rewrites ${tokens} tokens`,
        )
      }
      return
    }
    case 'notify': {
      await patchRun($, { armed: false, phase: 'notified' })
      const left = fmtClock(remainingMs(now, s, snap))
      const why =
        action.reason === 'budget' ? ` Kept warm ${s.warmTimes === 1 ? 'once' : `${s.warmTimes} times`}.` : ''
      await log($, 'notify', `Notified · ${left} left${why ? ' · keep-warm budget used' : ''}`)
      // While a question waits, answering it is what sends the next request.
      const keep = isWaitingOnPerson(run) ? "answer Claude's question" : 'send a message'
      await alert($, s, `Prompt cache expires in ${left}: ${keep} to keep ${tokens} tokens cached.${why}`)
      return
    }
    case 'warm':
      await warmNow($, s)
      return
    case 'handoff':
      await handOffNow($, s)
      return
  }
}

// ---------- the module ----------

let ticker: Timer | undefined
/** The main loop's running turn, as its `turn.start` named it; '' between turns. */
let mainTurnId = ''
let explicit: ExplicitTtl
let usesApiBilling = false

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    sessionId = await $.session.id()
    await restoreSnap($)
    // A reload mid-turn or mid-action must not leave actions blocked.
    await patchRun($, { isWorking: false, isActing: false, toolsOut: 0, questionsOut: 0 })
    const stored = await $.store.get('settings')
    await update($, settingsA, () => normalizeSettings(stored))
    // Known before the first handoff, so a missing /handoff falls back to the bundled skill.
    await refreshSkills($).catch(() => undefined)
    explicit = explicitTtl({
      force5m: await $.env.get('FORCE_PROMPT_CACHING_5M'),
      enable1h: await $.env.get('ENABLE_PROMPT_CACHING_1H'),
      ttlVar: await $.env.get('CLAUDE_CODE_PROMPT_CACHE_TTL'),
      setting: await $.settings.read({ key: 'promptCacheTtl' }),
    })
    const billing = [
      await $.env.get('ANTHROPIC_API_KEY'),
      await $.env.get('CLAUDE_CODE_USE_BEDROCK'),
      await $.env.get('CLAUDE_CODE_USE_VERTEX'),
      await $.env.get('CLAUDE_CODE_USE_FOUNDRY'),
    ]
    usesApiBilling = billing.some(v => v !== undefined && v !== '' && v !== '0')
    await $.command.register({
      name: COMMAND,
      description: 'Prompt cache: countdown, before-expiry action and settings',
      argumentHint: '[warm | handoff | pause | resume | mode <notify|warm|handoff|warm-handoff>]',
    })
    liveMeta = {
      cwd: await $.session.cwd(),
      orcaPane: (await $.env.get('ORCA_PANE_KEY')) ?? '',
      entrypoint: (await $.env.get('CLAUDE_CODE_ENTRYPOINT')) ?? '',
    }
    liveDirCheckedAt = 0
    ticker?.cancel()
    ticker = $.clock.every(1000, () => void tick($).catch(() => undefined))
    void refreshExperiment($)
    return next(e)
  })

  // `/clear` starts a new session with fresh state but no `session.start`: load the saved settings again.
  on('classic.SessionStart', async ($, e, next) => {
    if (e.source === 'clear') {
      sessionId = await $.session.id()
      const stored = await $.store.get('settings')
      await update($, settingsA, () => normalizeSettings(stored))
    }
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await publish($, await $.clock.now())
    if (e.reason === 'clear') {
      await setSnap($, () => EMPTY_SNAP)
      await update($, runA, r => ({ ...IDLE_RUN, paused: r.paused, hasPerson: r.hasPerson }))
      await update($, logA, () => [])
    }
    return next(e)
  })

  // Every model request of the main thread reads or writes the cache: record it.
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    const u = result.usage
    if (e.agentId === undefined && u) {
      const now = await $.clock.now()
      const prev = await read($, snapA)
      const { rateLimits } = await $.session.usage()
      const usage = {
        read: u.cache_read_input_tokens,
        wrote: u.cache_creation_input_tokens,
        fresh: u.input_tokens,
        model: u.model,
      }
      const ttl = inferTtl(prev, usage, now, explicit, rateLimits.map(r => r.kind), usesApiBilling)
      if (prev.lastAt > 0 && (ttl.ms !== prev.autoTtlMs || ttl.source !== prev.autoTtlSource)) {
        await log($, 'ttl', `Cache lifetime: ${fmtTtl(ttl.ms)} (${ttl.source})`)
      }
      await setSnap($, () => ({ lastAt: now, ...usage, autoTtlMs: ttl.ms, autoTtlSource: ttl.source }))
      await update($, nowA, () => now)
    }
    return result
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      mainTurnId = e.turnId
      await patchRun($, { isWorking: true, toolsOut: 0, questionsOut: 0 })
    }
    return next(e)
  })

  // A main-thread tool call in flight means no request is out: the cache counts down from the last one,
  // and a keep-warm can run. A question or plan waiting on the person also lets the band count down.
  on('tool.call', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const isQuestion = PERSON_TOOLS.includes(e.tool)
    await update($, runA, (v): CacheRun => ({
      ...v,
      toolsOut: (v.toolsOut ?? 0) + 1,
      questionsOut: (v.questionsOut ?? 0) + (isQuestion ? 1 : 0),
    }))
    try {
      return await next(e)
    } finally {
      const now = await $.clock.now()
      await update($, runA, (v): CacheRun => {
        const out = { ...v, toolsOut: Math.max(0, (v.toolsOut ?? 0) - 1), questionsOut: Math.max(0, (v.questionsOut ?? 0) - (isQuestion ? 1 : 0)) }
        // An answer is the person back, as a message is (unless the handoff ended the question).
        return isQuestion && !v.isActing && !v.handoffPending ? { ...out, armed: true, activeSince: now, awayPings: 0, phase: 'idle' } : out
      })
    }
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      mainTurnId = ''
      await patchRun($, { isWorking: false, toolsOut: 0, questionsOut: 0 })
      await afterHandoffTurn($, e.isAborted)
      void refreshExperiment($)
    }
    return next(e)
  })

  // A person's message arms the before-expiry action; the optional guard asks before a cold send.
  // Anything else that reaches the session, such as a subagent's report, restarts the cache's timer (see
  // `turn.step`) but isn't the person back: after a handoff it must not lead to another.
  on('prompt.submit', async ($, e, next) => {
    const origin = e.origin as { kind: string; name?: string; asUser?: true } | undefined
    if (origin?.kind === 'plugin' && origin.name === $.plugin.name) return next(e)
    const sender = senderOf(origin, e.isMeta)
    if (!isPersonBack(sender, await read($, runA))) return next(e)
    const now = await $.clock.now()
    const [s, snap] = await Promise.all([readSettings($), read($, snapA)])
    const tokens = prefixTokens(snap)
    const isCold = snap.lastAt > 0 && remainingMs(now, s, snap) <= 0
    if (s.guard && isCold && e.command === undefined && tokens >= Math.max(s.minTokens, 1)) {
      const ttl = ttlMs(s, snap)
      const answer = await $.ui.ask(
        `The prompt cache expired ${fmtAgo(now - snap.lastAt - ttl)}. This message rewrites ${fmtTokens(tokens)} tokens, about ${coldMultiple(ttl)}× what reading them from a warm cache costs.`,
        { header: 'Cache', options: ['Send anyway', "Don't send"] },
      )
      if (answer === "Don't send") {
        await log($, 'guard', `Held a cold send of ${fmtTokens(tokens)} tokens`)
        return { drop: 'Not sent: the prompt cache had expired. /compact or /clear first makes the rewrite smaller.' }
      }
    }
    await patchRun($, { armed: true, activeSince: now, awayPings: 0, phase: 'idle', handoffPending: false })
    if (sender === 'person') await patchRun($, { hasPerson: true })
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: COMMAND }, async ($, e) => {
    const [sub = '', arg = ''] = e.args.trim().split(/\s+/)
    const s = await readSettings($)
    switch (sub.toLowerCase()) {
      case '':
      case 'settings':
        await openPane($)
        return { text: await statusText($) }
      case 'warm':
        return { text: (await warmNow($, s, true)) ? 'Kept the prompt cache warm.' : 'Keep-warm failed; see /cache-expiry.' }
      case 'handoff':
        // Run once this command has answered: a command can't start inside another command's hook.
        // Disarmed until then, so the automatic handoff doesn't run as well.
        await patchRun($, { armed: false })
        $.clock.after(500, () => void handOffNow($, s))
        return { text: `Running /${s.skill}.` }
      case 'pause':
        await patchRun($, { paused: true })
        return { text: 'Cache actions paused for this session.' }
      case 'resume':
        await patchRun($, { paused: false })
        return { text: 'Cache actions resumed.' }
      case 'mode': {
        const mode = MODES.find(m => m.value === arg)
        if (!mode) return { text: `Modes: ${MODES.map(m => m.value).join(', ')}` }
        await setSettings($, { mode: mode.value })
        return { text: `Before expiry: ${mode.label}.` }
      }
      case 'status':
        return { text: await statusText($) }
      default:
        return { text: 'Usage: /cache-expiry [warm | handoff | pause | resume | status | mode <notify|warm|handoff|warm-handoff>]' }
    }
  })

  // ---------- the band above the prompt ----------

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const snap = await read($, snapA)
    if (snap.lastAt === 0) return next(e)
    const [s, run, tickNow, region] = await Promise.all([readSettings($), read($, runA), read($, nowA), read($, regionA)])
    const now = Math.max(tickNow, snap.lastAt)
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui

    const ttl = ttlMs(s, snap)
    const left = remainingMs(now, s, snap)
    const lead = leadMs(s, ttl)
    // A question waiting on the person counts down as an idle session does.
    const isLive = (e.props.isWorking || run.isWorking) && !isWaitingOnPerson(run)
    const isCold = !isLive && left <= 0
    const tone = run.paused ? 'subtle' : isCold ? 'error' : !isLive && left <= lead ? 'warning' : 'success'
    const fill = isLive ? 1 : Math.max(0, Math.min(1, left / ttl))
    const hit = Math.round(hitRate(snap) * 100)
    const tokens = fmtTokens(prefixTokens(snap))

    // Where the surface draws regions, the seconds tick there; elsewhere, and for a while after a region
    // failed, the time moves a minute at a time.
    const time =
      'Client' in ui && now >= region.holdUntil ? (
        <ui.Client
          key={regionKey(region)}
          module="./countdown.tsx"
          props={{ now, expiresAt: snap.lastAt + ttl, isLive }}
        />
      ) : (
        <Text tabular color={isCold ? 'error' : undefined} wrap="truncate-end">
          {isLive ? 'in use' : isCold ? `expired ${fmtAgo(-left)}` : fmtSpan(left)}
        </Text>
      )
    const meta = isCold
      ? `next message rewrites ${tokens} tokens`
      : `${fmtTtlShort(ttl)} · ${hit}% hit · ${tokens} cached`
    const plan = planText(s, snap, run, lead)

    const bar =
      e.surface === 'desktop' && 'Svg' in ui ? (
        <ui.Svg source={barSvg(fill, tone)} alt={`${Math.round(fill * 100)}% of the cache lifetime left`} width={88} height={6} />
      ) : (
        <Text>
          <Text color={tone}>{'█'.repeat(Math.round(fill * 12))}</Text>
          <Text dimColor>{'░'.repeat(12 - Math.round(fill * 12))}</Text>
        </Text>
      )

    // The label, bar and time keep their size; only the details shrink, then truncate.
    return (
      <Box flexDirection="row" gap={1} alignItems="center">
        <Box flexDirection="row" gap={1} flexShrink={0} alignItems="center">
          <Text color={tone}>●</Text>
          <Text weight="semibold">Cache</Text>
          <Box flexShrink={0} width={e.surface === 'terminal' ? 12 : undefined}>
            {bar}
          </Box>
          {time}
        </Box>
        <Box flexGrow={1} flexShrink={1} minWidth={0}>
          <Text dimColor wrap="truncate-end">
            {meta}
            {plan ? ` · ${plan}` : ''}
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Button key="open" label="Settings" dimColor onPress={() => openPane($)} />
        </Box>
      </Box>
    )
  })

  on('ui.fault', async ($, e, next) => {
    const now = await $.clock.now()
    await update($, regionA, r => regionAfterFault(now, r, e.element))
    $.ui.log(`Countdown region failed on ${e.surface} (${e.phase}): ${e.reason}`, { to: 'debug' })
    return next(e)
  })

  // ---------- the settings pane ----------

  // Focus reaching one of the pane's controls holds the countdown (see `editUntilA`).
  on('ui.focus', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    if (e.plugin === 'cache-expiry-handoff') await holdPane($)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const [s, snap, run, logs, tickNow, skills, exp] = await Promise.all([
      readSettings($),
      read($, snapA),
      read($, runA),
      read($, logA),
      read($, nowA),
      read($, skillsA),
      read($, expA),
    ])
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    const Select = 'Select' in ui ? ui.Select : undefined
    const Input = 'Input' in ui ? ui.Input : undefined
    const now = Math.max(tickNow, snap.lastAt)
    const width = Math.min(e.props.bodyColumns, 72)
    const ttl = ttlMs(s, snap)
    const lead = leadMs(s, ttl)
    const left = remainingMs(now, s, snap)
    const isLive = run.isWorking && !isWaitingOnPerson(run)
    const hasData = snap.lastAt > 0

    const isTerminal = e.surface === 'terminal'
    // Below this width a row's control no longer fits beside its label, so the label goes on top.
    const isNarrow = width < 52
    // Terminal rows sit tight so the pane fits inline above the prompt; graphical surfaces get air.
    const rowGap = isTerminal ? 0 : 1

    const segmented = <T extends string>(key: string, options: readonly { value: T; label: string }[], value: T, pick: (v: T) => void) => (
      <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
        {options.map(o => (
          <Button key={`${key}:${o.value}`} label={o.label} variant={o.value === value ? 'primary' : 'secondary'} onPress={() => pick(o.value)} />
        ))}
      </Box>
    )
    const onOff = (key: string, value: boolean, field: 'toast' | 'systemNotify') =>
      segmented(key, [{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }] as const, value ? 'on' : 'off', v =>
        void setSettings($, { [field]: v === 'on' }),
      )
    const select = (key: string, options: { value: string; label: string }[], value: string, pick: (v: string) => void) =>
      Select ? (
        <Box width={Math.max(...options.map(o => o.label.length)) + 6} flexShrink={0}>
          <Select key={key} options={options} value={value} onSelect={pick} />
        </Box>
      ) : (
        <Text>{options.find(o => o.value === value)?.label ?? value}</Text>
      )

    // A settings row: a fixed label column with the control right beside it; on a narrow pane the control sits under it.
    // A text field (`fill`) takes the rest of the line and its label aligns with its first line.
    const labelWidth = isTerminal ? 16 : 13
    const row = (label: string, control: RenderChildren, fill = false) =>
      isNarrow ? (
        <Box flexDirection="column">
          <Text>{label}</Text>
          <Box flexDirection={fill ? 'column' : 'row'} alignItems={fill ? 'stretch' : undefined} minWidth={0}>
            {control}
          </Box>
        </Box>
      ) : (
        <Box flexDirection="row" alignItems={fill ? 'flex-start' : 'center'} gap={2}>
          <Box width={labelWidth} flexShrink={0}>
            <Text>{label}</Text>
          </Box>
          <Box
            flexDirection={fill ? 'column' : 'row'}
            alignItems={fill ? 'stretch' : undefined}
            flexGrow={fill ? 1 : 0}
            flexShrink={1}
            minWidth={0}
          >
            {control}
          </Box>
        </Box>
      )
    // A group: its title, its rows, then what the rows mean in plain sentences, one per line.
    const sentence = (t: string) => (/[.!?]$/.test(t) ? t : `${t}.`)
    // On graphical surfaces a group's rows sit on a shaded panel; a translucent grey reads in light and dark.
    const panel = (rows: RenderChildren[]) =>
      isTerminal ? (
        rows.filter(Boolean)
      ) : (
        <Box
          flexDirection="column"
          gap={rowGap}
          backgroundColor="#8080801a"
          borderStyle="round"
          borderColor="#80808033"
          paddingX={2}
          paddingY={1}
        >
          {rows.filter(Boolean)}
        </Box>
      )
    const group = (title: string, rows: RenderChildren[], notes: (string | undefined)[]) => (
      <Box flexDirection="column" gap={rowGap}>
        <Text weight="semibold">{title}</Text>
        {panel(rows)}
        {notes.some(Boolean) ? (
          <Box flexDirection="column">
            {notes
              .filter((n): n is string => !!n)
              .map(n => (
                <Text dimColor size="footnote">
                  {sentence(n)}
                </Text>
              ))}
          </Box>
        ) : null}
      </Box>
    )

    const isWarm = s.mode === 'warm' || s.mode === 'warm-handoff'
    const isHandoff = s.mode === 'handoff' || s.mode === 'warm-handoff'

    // A saved value that isn't one of the presets takes its place in order.
    const byValue = (a: { value: string }, b: { value: string }) => Number(a.value) - Number(b.value)
    const leadOptions = [120, 180, 300, 600, 900].map(v => ({ value: String(v), label: `${fmtDuration(v)} before` }))
    if (!leadOptions.some(o => o.value === String(s.leadSec))) leadOptions.push({ value: String(s.leadSec), label: `${fmtDuration(s.leadSec)} before` })
    leadOptions.sort(byValue)
    const times = (n: number) => (n === 1 ? 'Once' : n === 2 ? 'Twice' : `${n} times`)
    const repeatOptions = [1, 2, 3, 5, 10, 20].map(v => ({ value: String(v), label: times(v) }))
    if (!repeatOptions.some(o => o.value === String(s.warmTimes))) repeatOptions.push({ value: String(s.warmTimes), label: times(s.warmTimes) })
    repeatOptions.sort(byValue)
    const minOptions = [0, 10_000, 20_000, 50_000, 100_000].map(v => ({ value: String(v), label: v === 0 ? 'Off' : `${fmtTokens(v)} tokens` }))
    if (!minOptions.some(o => o.value === String(s.minTokens))) minOptions.push({ value: String(s.minTokens), label: `${fmtTokens(s.minTokens)} tokens` })
    minOptions.sort(byValue)
    // A Select takes at most 64 options: handoff-like skills rank first, and the chosen one always stays.
    const shown = skills.slice(0, 64)
    const skillNames = shown.includes(s.skill) ? shown : [s.skill, ...shown.slice(0, 63)]
    const skillOptions = skillNames.map(n => ({
      value: n,
      label: `/${n}${skills.length > 0 && !skills.includes(n) ? ' (not found)' : ''}`,
    }))
    const isSkillMissing = skills.length > 0 && !skills.includes(s.skill)
    const notes = rowNotes(now, s, snap, run)
    // The tick only runs once there is a reply; the clock covers the pane before that.
    const expRow = experimentRow(hasData ? now : await $.clock.now(), exp)

    const ttlOptions: { value: CacheTtlChoice; label: string }[] = [
      { value: 'auto', label: 'Auto' },
      { value: '5m', label: '5 min' },
      { value: '1h', label: '1 hour' },
    ]

    const status = !hasData
      ? 'Waiting for the first reply'
      : isLive
        ? 'In use'
        : left <= 0
          ? `Expired ${fmtAgo(-left)}`
          : 'Warm'
    const tone = !hasData ? 'subtle' : isLive ? 'success' : left <= 0 ? 'error' : left <= lead ? 'warning' : 'success'
    const warmLabel = run.isActing ? 'Working…' : 'Warm now'
    // As wide as the longest time shown, so `7h 28m ago` stays on one line.
    const agoWidth = Math.max(9, ...logs.slice(0, 3).map(l => fmtAgo(now - l.at).length))

    return (
      <Box flexDirection="column" gap={isTerminal ? 1 : 2} width={width}>
        <Box flexDirection="column" gap={rowGap}>
          <Box flexDirection="column">
            <Box flexDirection="row" gap={1} alignItems="center">
              <Text color={tone}>●</Text>
              <Text size="heading" weight="semibold" tabular>
                {status}
              </Text>
            </Box>
            {hasData ? (
              <Text dimColor wrap="truncate-end">
                {fmtTtl(ttl)} cache ({ttlSource(s, snap)}) · {Math.round(hitRate(snap) * 100)}% hit · {fmtTokens(prefixTokens(snap))} tokens
              </Text>
            ) : null}
            {hasData ? (
              <Text dimColor wrap="truncate-end">
                Last reply {fmtAgo(now - snap.lastAt)} · {planText(s, snap, run, lead) || 'nothing scheduled'}
              </Text>
            ) : null}
          </Box>
          <Box flexDirection="row" flexWrap="wrap" gap={1}>
            {hasData && left > 0 ? <Button key="warm-now" label={warmLabel} onPress={() => void warmNow($, s, true)} /> : null}
            <Button key="handoff-now" label={`Run /${s.skill}`} onPress={() => void handOffNow($, s)} />
            <Button key="pause" label={run.paused ? 'Resume' : 'Pause'} onPress={() => void patchRun($, { paused: !run.paused })} />
          </Box>
          {logs.length > 0 || run.pings > 0 ? (
            <Box flexDirection="column">
              {logs.slice(0, 3).map((l: CacheLogEntry, i: number) => (
                <Box flexDirection="row" gap={2}>
                  <Box width={agoWidth} flexShrink={0}>
                    <Text dimColor tabular size="footnote">
                      {fmtAgo(now - l.at)}
                    </Text>
                  </Box>
                  <Text color={l.kind === 'error' ? 'error' : undefined} dimColor={i > 0} size="footnote" wrap="truncate-end">
                    {l.text}
                  </Text>
                </Box>
              ))}
              {run.pings > 0 ? (
                <Text dimColor size="footnote" wrap="truncate-end">
                  Kept warm {run.pings}× · read {fmtTokens(run.pingRead)} cached tokens ≈ {fmtTokens(Math.round(run.pingRead / 10))} at the normal input price
                </Text>
              ) : null}
            </Box>
          ) : null}
        </Box>

        {group(
          'Before it expires',
          [
            row(
              'Action',
              segmented('mode', ACTIONS, isWarm ? 'warm' : s.mode, (v: CacheMode) =>
                void setSettings($, { mode: v === 'warm' && s.mode === 'warm-handoff' ? 'warm-handoff' : v }),
              ),
            ),
            row('When', select('lead', leadOptions, String(s.leadSec), v => void setSettings($, { leadSec: Number(v) }))),
            isWarm ? row('Repeat', select('repeat', repeatOptions, String(s.warmTimes), v => void setSettings($, { warmTimes: Number(v) }))) : null,
            isWarm ? row('After that', segmented('then', THEN, s.mode, (v: CacheMode) => void setSettings($, { mode: v }))) : null,
            s.mode !== 'notify' ? row('Skip below', select('min', minOptions, String(s.minTokens), v => void setSettings($, { minTokens: Number(v) }))) : null,
          ],
          [notes.when, notes.away, notes.then, notes.skip],
        )}

        {isHandoff
          ? group(
              'Handoff',
              [
                row('Skill', select('skill', skillOptions, s.skill, v => void setSettings($, { skill: v }))),
                row(
                  'Afterwards',
                  segmented('after', [{ value: 'stay', label: 'Keep session' }, { value: 'clear', label: 'Clear session' }] as const, s.afterHandoff, v =>
                    void setSettings($, { afterHandoff: v }),
                  ),
                ),
                Input
                  ? row(
                      'Instructions',
                      <Input
                        key="args"
                        value={s.skillArgs}
                        placeholder={`What /${s.skill} should do`}
                        rows={5}
                        submitLabel="Save"
                        onInput={() => void holdPane($)}
                        onSubmit={v => void setSettings($, { skillArgs: v })}
                      />,
                      true,
                    )
                  : null,
              ],
              [isSkillMissing ? `No /${s.skill} in this session` : undefined, notes.afterHandoff],
            )
          : null}

        {group(
          'Cache',
          [
            row('Lifetime', segmented('ttl', ttlOptions, s.ttl, (v: CacheTtlChoice) => void setSettings($, { ttl: v }))),
            row(
              'After expiry',
              segmented('guard', [{ value: 'send', label: 'Just send' }, { value: 'ask', label: 'Ask first' }] as const, s.guard ? 'ask' : 'send', v =>
                void setSettings($, { guard: v === 'ask' }),
              ),
            ),
            row('Toasts', onOff('toast', s.toast, 'toast')),
            row('System alerts', onOff('system', s.systemNotify, 'systemNotify')),
            row(
              'Experiment',
              <Text key="exp" tabular dimColor={expRow.value === 'Unknown'}>
                {expRow.value}
              </Text>,
            ),
          ],
          [
            s.ttl === 'auto' ? `Detected: ${fmtTtl(snap.autoTtlMs)} (${snap.autoTtlSource})` : undefined,
            notes.cold,
            `Experiment: ${expRow.note}`,
          ],
        )}
      </Box>
    )
  })
}

// ---------- shared view helpers ----------

async function openPane($: $) {
  const now = await $.clock.now()
  await Promise.all([refreshSkills($), refreshExperiment($), update($, editUntilA, () => 0), update($, nowA, () => now)])
  await $.ui.open({ id: PANE, title: 'Prompt cache', focus: true, closeOnEscape: true, rows: 34, columns: 64 })
}

function planText(s: CacheSettings, snap: CacheSnapshot, run: CacheRun, lead: number): string {
  if (run.paused) return 'paused'
  if (run.phase === 'handed-off') return `handed off to /${s.skill}`
  if (run.phase === 'notified') return 'you were notified'
  if (run.phase === 'stopped') return 'keep-warm stopped'
  const warmed = run.phase === 'warming' && run.pings > 0 ? `kept warm ×${run.pings}` : ''
  if (!run.armed) return warmed
  const at = fmtClock(lead)
  // Mid-turn there is no next action yet: name what the mode would do.
  const fallback = s.mode === 'notify' ? 'notify' : s.mode === 'handoff' ? 'handoff' : 'warm'
  const kind = nextAction(s, snap, run)?.kind ?? fallback
  const action = kind === 'notify' ? `notifies at ${at}` : kind === 'handoff' ? `/${s.skill} at ${at}` : `warms at ${at}`
  return warmed ? `${warmed} · ${action}` : action
}

const TONE_HEX: Record<string, string> = {
  success: '#34C759',
  warning: '#FF9F0A',
  error: '#FF3B30',
  subtle: '#8E8E93',
}

function barSvg(fill: number, tone: string): string {
  const w = 88
  const filled = Math.max(fill > 0 ? 3 : 0, Math.round(fill * w))
  const color = TONE_HEX[tone] ?? TONE_HEX.success
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="6" viewBox="0 0 ${w} 6"><rect width="${w}" height="6" rx="3" fill="#8E8E93" fill-opacity="0.28"/><rect width="${filled}" height="6" rx="3" fill="${color}"/></svg>`
}

async function statusText($: $): Promise<string> {
  const [s, snap, run, exp] = await Promise.all([readSettings($), read($, snapA), read($, runA), read($, expA)])
  if (snap.lastAt === 0) return 'Prompt cache: waiting for the first reply.'
  const experiment = exp.state === 'active' ? ` Experiment ${exp.id}.` : ''
  const now = await $.clock.now()
  const ttl = ttlMs(s, snap)
  const left = remainingMs(now, s, snap)
  const mode = MODES.find(m => m.value === s.mode)?.label ?? s.mode
  const when = left > 0 ? `${fmtClock(left)} left` : `expired ${fmtAgo(-left)}`
  return `Prompt cache: ${when} of ${fmtTtl(ttl)} (${ttlSource(s, snap)}), ${fmtTokens(prefixTokens(snap))} tokens, ${Math.round(hitRate(snap) * 100)}% hit. Before expiry: ${mode}, ${fmtDuration(Math.round(leadMs(s, ttl) / 1000))} before.${run.paused ? ' Paused.' : ''}${experiment}`
}
