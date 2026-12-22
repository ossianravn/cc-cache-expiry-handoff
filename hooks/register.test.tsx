import type { PromptOrigin } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'

import {
  DEFAULT_SETTINGS,
  EMPTY_REGION,
  EMPTY_SNAP,
  IDLE_RUN,
  MIN,
  TTL_1H,
  TTL_5M,
  BUNDLED_SKILL,
  decide,
  effectiveSkill,
  experimentRow,
  fmtModel,
  inferTtl,
  isMissedExpiry,
  leadMs,
  liveRecord,
  nextAction,
  normalizeSettings,
  readExperiment,
  regionAfterFault,
  rowNotes,
  schedule,
} from './logic'

const NOW = 10_000_000

const snap = (over = {}) => ({ ...EMPTY_SNAP, lastAt: NOW, read: 150_000, wrote: 2_000, fresh: 300, model: 'm', ...over })
const run = (over = {}) => ({ ...IDLE_RUN, armed: true, activeSince: NOW, ...over })

describe('handoff skill', () => {
  test('the default /handoff falls back to the bundled skill only when the session has none', async () => {
    expect(effectiveSkill('handoff', ['handoff', BUNDLED_SKILL])).toBe('handoff')
    expect(effectiveSkill('handoff', [BUNDLED_SKILL, 'review'])).toBe(BUNDLED_SKILL)
    // A skill the person chose stays theirs, found or not; with no list yet, nothing changes.
    expect(effectiveSkill('wrap-up', [BUNDLED_SKILL])).toBe('wrap-up')
    expect(effectiveSkill('handoff', [])).toBe('handoff')
  })
})

describe('companion status', () => {
  test('names the next action and when it runs', async () => {
    const s = { ...DEFAULT_SETTINGS, mode: 'warm-handoff' as const, warmTimes: 1, leadSec: 120 }
    expect(nextAction(s, snap(), run())).toEqual({ kind: 'warm', at: NOW + TTL_5M - 2 * MIN })
    expect(nextAction(s, snap(), run({ awayPings: 1 }))).toEqual({ kind: 'handoff', at: NOW + TTL_5M - 2 * MIN })
    expect(nextAction({ ...s, mode: 'handoff' }, snap({ read: 5_000 }), run())?.kind).toBe('notify')
  })

  test('has no next action mid-turn, paused or once acted', async () => {
    expect(nextAction(DEFAULT_SETTINGS, snap(), run({ isWorking: true }))).toBe(null)
    expect(nextAction(DEFAULT_SETTINGS, snap(), run({ paused: true }))).toBe(null)
    expect(nextAction(DEFAULT_SETTINGS, snap(), run({ armed: false }))).toBe(null)
  })

  test('reports expiry, tokens and where the session runs', async () => {
    const live = liveRecord(DEFAULT_SETTINGS, snap({ autoTtlMs: TTL_1H, autoTtlSource: 'subscription' }), run(), {
      sessionId: 'abc',
      cwd: 'C:/p',
      orcaPane: 'tab:pane',
      entrypoint: 'cli',
    })
    expect(live.expiresAt).toBe(NOW + TTL_1H)
    expect(live.tokens).toBe(152_300)
    expect(live.ttlSource).toBe('subscription')
    expect(live.orcaPane).toBe('tab:pane')
    expect(liveRecord(DEFAULT_SETTINGS, EMPTY_SNAP, IDLE_RUN, { sessionId: 'x', cwd: '', orcaPane: '', entrypoint: '' }).expiresAt).toBe(0)
  })
})

describe('decide', () => {
  test('tells an expiry missed while Claude Code was not running from a late one', async () => {
    const due = NOW + TTL_1H
    expect(isMissedExpiry(due + 500, due, due - 500)).toBe(false) // seen on time
    expect(isMissedExpiry(due + 80 * MIN, due, 0)).toBe(true) // first tick after a restart
    expect(isMissedExpiry(due + 80 * MIN, due, due - 30 * MIN)).toBe(true) // ticker paused by sleep
    expect(isMissedExpiry(due + 80 * MIN, due, due + 80 * MIN - 1000)).toBe(false) // a turn waited on the person
  })

  test('mid-turn acts only between requests: keep-warm always, notice and handoff while a question waits', async () => {
    const due = NOW + TTL_5M - 1000
    const warm = { ...DEFAULT_SETTINGS, mode: 'warm-handoff' as const, warmTimes: 1 }
    const tool = run({ isWorking: true, toolsOut: 1 })
    const question = run({ isWorking: true, toolsOut: 1, questionsOut: 1 })
    expect(decide(due, warm, snap(), run({ isWorking: true })).kind).toBe('none') // a request is out
    expect(decide(due, warm, snap(), tool).kind).toBe('warm')
    expect(decide(due, warm, snap(), { ...tool, awayPings: 1 }).kind).toBe('none') // no handoff while a tool runs
    expect(decide(due, warm, snap(), { ...question, awayPings: 1 }).kind).toBe('handoff')
    expect(decide(due, DEFAULT_SETTINGS, snap(), question).kind).toBe('notify')
    expect(decide(NOW + TTL_5M + 1000, warm, snap(), tool).kind).toBe('expired')
    // A declined question re-arms, but sends no request: nothing to keep warm until one comes.
    expect(decide(due, warm, snap(), run({ activeSince: NOW + 1000 })).kind).toBe('none')
  })

  test('a waiting question counts down like an idle session', async () => {
    const question = run({ isWorking: true, toolsOut: 1, questionsOut: 1 })
    expect(nextAction(DEFAULT_SETTINGS, snap(), question)).not.toBe(null)
    expect(nextAction(DEFAULT_SETTINGS, snap(), run({ isWorking: true, toolsOut: 1 }))).toBe(null)
    expect(liveRecord(DEFAULT_SETTINGS, snap(), question, { sessionId: 'x', cwd: '', orcaPane: '', entrypoint: '' }).working).toBe(false)
  })

  test('does nothing until the lead time', async () => {
    expect(decide(NOW + 2 * MIN, DEFAULT_SETTINGS, snap(), run()).kind).toBe('none')
  })

  test('notifies once inside the lead time, then waits for the person', async () => {
    const at = NOW + TTL_5M - 50_000
    expect(decide(at, DEFAULT_SETTINGS, snap(), run()).kind).toBe('notify')
    expect(decide(at, DEFAULT_SETTINGS, snap(), run({ armed: false })).kind).toBe('none')
  })

  test('keeps warm as many times as Repeat says, then hands off', async () => {
    const s = { ...DEFAULT_SETTINGS, mode: 'warm-handoff' as const, warmTimes: 2 }
    const at = NOW + TTL_5M - 50_000
    expect(decide(at, s, snap(), run({ awayPings: 1 })).kind).toBe('warm')
    expect(decide(at, s, snap(), run({ awayPings: 2 })).kind).toBe('handoff')
  })

  test('only notifies for a small context', async () => {
    const s = { ...DEFAULT_SETTINGS, mode: 'handoff' as const }
    expect(decide(NOW + TTL_5M - 50_000, s, snap({ read: 5_000 }), run()).kind).toBe('notify')
  })

  test('reports an expiry once and never acts while a turn runs', async () => {
    const at = NOW + TTL_5M + 1
    expect(decide(at, DEFAULT_SETTINGS, snap(), run()).kind).toBe('expired')
    expect(decide(at, DEFAULT_SETTINGS, snap(), run({ expiredFor: NOW })).kind).toBe('none')
    expect(decide(NOW + TTL_5M - 50_000, DEFAULT_SETTINGS, snap(), run({ isWorking: true })).kind).toBe('none')
  })

  test('keeps the lead inside the lifetime', async () => {
    expect(leadMs({ ...DEFAULT_SETTINGS, leadSec: 600 }, TTL_5M)).toBe(TTL_5M - 30_000)
  })
})

describe('inferTtl', () => {
  const usage = { read: 150_000, wrote: 500, fresh: 100, model: 'm' }

  test('a hit after a long gap proves a 1-hour cache', async () => {
    expect(inferTtl(snap(), usage, NOW + 20 * MIN, undefined, []).source).toBe('observed')
    expect(inferTtl(snap(), usage, NOW + 20 * MIN, undefined, []).ms).toBe(TTL_1H)
  })

  test('a subscription or Claude sign-in reads as 1 hour, an API key as 5 minutes', async () => {
    expect(inferTtl(snap(), usage, NOW + MIN, undefined, ['five_hour']).ms).toBe(TTL_1H)
    expect(inferTtl(snap(), usage, NOW + MIN, undefined, [], true).ms).toBe(TTL_5M)
    expect(inferTtl(snap(), usage, NOW + MIN, undefined, []).ms).toBe(TTL_1H)
  })

  test('an explicit setting wins', async () => {
    const explicit = { ms: TTL_5M, source: 'FORCE_PROMPT_CACHING_5M' }
    expect(inferTtl(snap(), usage, NOW + 20 * MIN, explicit, ['five_hour']).ms).toBe(TTL_5M)
  })
})

const BAND = {
  plugin: 'cache-expiry-handoff',
  component: 'AbovePrompt',
  requestId: 'band',
  props: {
    hasSurvey: false,
    isWorking: false,
    isCollapsed: false,
    maxRows: 10,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const STORED: Record<string, unknown> = {
  snap: { shape: 'snap-1', value: snap({ autoTtlMs: TTL_5M, autoTtlSource: 'API default' }) },
  run: { shape: 'run-1', value: run() },
  settings: { shape: 'settings-1', value: DEFAULT_SETTINGS },
  now: NOW + 2 * MIN,
  exp: { state: 'active', id: '34e0aa11ff', model: 'claude-opus-5-5', updatedAt: NOW, firstSeenAt: NOW },
}

describe('experiment', () => {
  const slot = (over: Record<string, unknown>) => ({ model: 'claude-opus-5-5', org: 'o1', entrypoint: 'cli', at: 1, data: {}, ...over })
  const config = (...slots: Record<string, unknown>[]) => ({
    oauthAccount: { organizationUuid: 'o1' },
    clientDataCacheSlots: Object.fromEntries(slots.map((s, i) => [`k${i}`, s])),
  })

  test('takes the newest slot of the model and org, with its full ID', async () => {
    const c = config(
      slot({ at: 5, data: { atis: '34e0aa11ff' } }),
      slot({ at: 9, data: { atis: 'eab0bb22ee' } }),
      slot({ at: 99, org: 'other', data: { atis: '763' } }),
      slot({ at: 99, model: 'claude-haiku-5-5', data: { atis: 'dba' } }),
    )
    expect(readExperiment(c, 'claude-opus-5-5[1m]', 'cli')).toEqual({
      state: 'active',
      id: 'eab0bb22ee',
      model: 'claude-opus-5-5',
      updatedAt: 9,
      firstSeenAt: 0,
    })
  })

  test("prefers the session's own entrypoint, and a slot without an ID is no experiment", async () => {
    const c = config(slot({ at: 9, data: { atis: '34e000' } }), slot({ at: 5, entrypoint: 'claude-desktop' }))
    expect(readExperiment(c, 'claude-opus-5-5', 'claude-desktop').state).toBe('none')
    expect(readExperiment(c, 'claude-opus-5-5', 'sdk-ts').id).toBe('34e000')
  })

  test('no slot, or no config, is unknown', async () => {
    expect(readExperiment(config(), 'claude-opus-5-5', 'cli').state).toBe('unknown')
    expect(readExperiment(null, 'claude-opus-5-5').state).toBe('unknown')
  })

  test('the row names the model and when it was seen', async () => {
    expect(fmtModel('claude-opus-5-5')).toBe('Opus 5.5')
    expect(fmtModel('claude-fable-5-2')).toBe('Fable 5.2')
    expect(experimentRow(NOW + 3 * TTL_1H, { state: 'none', id: '', model: 'claude-opus-5-5', updatedAt: NOW, firstSeenAt: 0 })).toEqual({
      value: 'None',
      note: 'none for Opus 5.5 · updated 3h 0m ago',
    })
    expect(experimentRow(NOW, { state: 'unknown', id: '', model: '', updatedAt: 0, firstSeenAt: 0 }).value).toBe('Unknown')
    expect(experimentRow(NOW, { state: 'none', id: '', model: 'claude-opus-5-5', updatedAt: 0, firstSeenAt: 0 }).note).toBe('none for Opus 5.5')
  })
})

test('the band counts down the seconds in its own region on terminal and desktop', async ($, on) => {
  on('state.get', (_, e) => {
    const key = (e as { key: string }).key
    return key in STORED ? { value: { value: STORED[key], version: 1 } } : { value: { value: undefined, version: 0 } }
  })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /^3:00$/, in: 'countdown' }))?.text).toBe('3:00')
    await ui.advance(5000)
    expect((await ui.find({ type: 'Text', text: /^2:55$/, in: 'countdown' }))?.text).toBe('2:55')
    expect(await ui.find({ type: 'Text', text: /notifies at 2:00/ })).toBeDefined()
    await ui.unmount()
  }
})

test('a countdown region that failed gives way to plain text, then comes back under a new key', async ($, on) => {
  let now = NOW + 2 * MIN
  let region = regionAfterFault(now, EMPTY_REGION, 'countdown')
  on('state.get', (_, e) => {
    const key = (e as { key: string }).key
    const value = key === 'now' ? now : key === 'region' ? region : STORED[key]
    return { value: { value, version: value === undefined ? 0 : 1 } }
  })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Client' })).toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /^3 min$/ })).toBeDefined()

  now += MIN
  await ui.redraw()
  expect((await ui.find({ type: 'Text', text: /^2:00$/, in: 'countdown-1' }))?.text).toBe('2:00')

  // A late report about the old region changes nothing; the next failure pauses for a minute longer.
  expect(regionAfterFault(now, region, 'countdown')).toBe(region)
  region = regionAfterFault(now, region, 'countdown-1')
  expect(region).toEqual({ faults: 2, holdUntil: now + 2 * MIN })
  await ui.unmount()
})

test('the band stays out of the way before the first reply', async ($, on) => {
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /engine/ }))?.text).toBe('engine')
  await ui.unmount()
})

const PANE = {
  plugin: 'cache-expiry-handoff',
  component: 'Pane',
  requestId: 'cache',
  props: {
    title: 'Prompt cache',
    isFocused: true,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

test('the settings pane draws every mode on terminal and desktop', async ($, on) => {
  let mode = 'notify'
  on('state.get', (_, e) => {
    const key = (e as { key: string }).key
    if (key === 'settings') return { value: { value: { shape: 'settings-1', value: { ...DEFAULT_SETTINGS, mode } }, version: 1 } }
    if (key === 'skills') return { value: { value: ['handoff', 'smart-handoff', ...Array.from({ length: 120 }, (_, i) => `skill-${i}`)], version: 1 } }
    return key in STORED ? { value: { value: STORED[key], version: 1 } } : { value: { value: undefined, version: 0 } }
  })
  for (const m of ['notify', 'warm', 'handoff', 'warm-handoff']) {
    mode = m
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...PANE, surface })
      expect(await ui.find({ type: 'Text', text: /Before it expires/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /^Warm$/ })).toBeDefined()
      if (m !== 'notify') expect(await ui.find({ key: 'min' })).toBeDefined()
      if (m === 'handoff') expect(await ui.find({ key: 'skill' })).toBeDefined()
      if (m === 'warm') expect(await ui.find({ type: 'Text', text: /^Keeps warm in 1 min\.$/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /^34e0aa11ff$/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /^Experiment: active for Opus 5\.5 · first seen / })).toBeDefined()
      await ui.unmount()
    }
  }
})

test('/cache-expiry handoff starts the skill once the command itself has answered', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const started: string[] = []
  on('command.run', { command: 'handoff' }, (_, e) => {
    started.push(e.args)
    return { text: '' }
  })

  // Claude Code refuses a command started inside another command's hook, so none may start before the answer.
  const answer = await $.command.run({
    command: 'cache-expiry',
    args: 'handoff',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })
  expect(started).toEqual([])
  expect(answer.text).toBe('Running /handoff.')

  await clock.advance(1000)
  expect(started).toEqual([DEFAULT_SETTINGS.skillArgs])
})

test('a stretch away gets one round of keep-warms and one handoff, whatever reports in meanwhile', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  mock.store(on, { settings: { ...DEFAULT_SETTINGS, mode: 'warm-handoff', warmTimes: 2, ttl: '5m' } })
  mock.env(on, {})
  const ran: string[] = []
  const usage = { input_tokens: 300, output_tokens: 1, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 0, model: 'm' }
  on('session.id', () => ({ value: 'abc' }))
  on('session.cwd', () => ({ value: 'C:/p' }))
  on('session.model', () => ({ value: 'm' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: {}, rateLimits: [{ kind: 'five_hour' }] } }) as never)
  on('settings.read', () => ({ value: {} }))
  on('command.list', () => ({ value: [] }))
  on('command.register', () => ({ value: undefined }) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.exists', () => ({ value: false }))
  on('model.fork', () => {
    ran.push('warm')
    return { value: { isAnswered: true, text: 'warm', usage } } as never
  })
  on('command.run', { command: 'handoff' }, () => {
    ran.push('handoff')
    return { text: '' }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage } as never
  })

  let turns = 0
  /** Messages arrive and Claude answers each; then nothing happens for longer than a round takes. */
  const thenAway = async (...messages: { kind: PromptOrigin['kind']; isMeta?: true }[]) => {
    ran.length = 0
    for (const { kind, isMeta } of messages) {
      const turnId = `t${++turns}`
      await $.prompt.submit({ text: 'hi', origin: { kind } as PromptOrigin, isMeta, wait: false })
      await $.turn.start({ text: 'hi', turnId })
      for await (const _ of $.turn.step({ turnId, index: 0, model: 'm', messageCount: 1 }));
      await $.turn.complete({ answer: 'ok', turnId, reason: 'answer', isAborted: false, durationMs: 1 })
    }
    await clock.advance(10 * MIN)
    return ran.join(' ')
  }

  await $.session.start({ cwd: 'C:/p', surface: 'desktop', isInteractive: true })
  // Before anyone has typed, a message from the program that runs the session is all there is to go by.
  expect(await thenAway({ kind: 'sdk' })).toBe('warm warm handoff')
  expect(await thenAway({ kind: 'composer' })).toBe('warm warm handoff')
  // A subagent's report, a finished background task, two kinds of scheduled message, the desktop app's own note.
  const reports = [{ kind: 'peer' }, { kind: 'task-notification' }, { kind: 'scheduled-trigger' }, { kind: 'unclassified', isMeta: true }, { kind: 'sdk' }] as const
  expect(await thenAway(...reports)).toBe('')
  expect(await thenAway({ kind: 'composer' })).toBe('warm warm handoff')
})

test('settings keep a valid Afterwards choice and drop a bad one', async () => {
  expect(normalizeSettings({ afterHandoff: 'clear' }).afterHandoff).toBe('clear')
  expect(normalizeSettings({ afterHandoff: 'nuke' }).afterHandoff).toBe('stay')
})

test('a saved keep-warm time budget carries over as one keep-warm per started hour', async () => {
  expect(normalizeSettings({ warmForMin: 30 }).warmTimes).toBe(1)
  expect(normalizeSettings({ warmForMin: 480 }).warmTimes).toBe(8)
  expect(normalizeSettings({ warmForMin: 480, warmTimes: 3 }).warmTimes).toBe(3)
})

test('a saved lead under 2 minutes rises to 2 minutes', async () => {
  expect(normalizeSettings({ leadSec: 60 }).leadSec).toBe(120)
  expect(normalizeSettings({ leadSec: 300 }).leadSec).toBe(300)
})

describe('schedule and row notes', () => {
  const hour = { ...DEFAULT_SETTINGS, ttl: '1h' as const, mode: 'warm-handoff' as const, warmTimes: 1 }

  test('a 1-hour cache kept warm once: one keep-warm, then the handoff at 1 h 56 min', async () => {
    const plan = schedule(0, hour, EMPTY_SNAP, IDLE_RUN)
    expect(plan).toEqual({ isLive: false, firstIn: 58 * MIN, pings: 1, thenIn: 116 * MIN })
    const notes = rowNotes(0, hour, EMPTY_SNAP, IDLE_RUN)
    expect(notes.when).toBe('Keeps warm 58 min after each reply')
    expect(notes.then).toBe('Runs /handoff 1 h 56 min after each reply')
  })

  test('a 5-minute cache kept warm 20 times keeps it about an hour longer', async () => {
    expect(schedule(0, { ...hour, ttl: '5m', warmTimes: 20 }, EMPTY_SNAP, IDLE_RUN)).toEqual({ isLive: false, firstIn: 3 * MIN, pings: 20, thenIn: 63 * MIN })
    expect(rowNotes(0, { ...hour, ttl: '5m', warmTimes: 20 }, EMPTY_SNAP, IDLE_RUN).away).toBe('Keeps it warm 1 h longer.')
  })

  test('once a stretch away has used its keep-warms, After that runs next', async () => {
    const notes = rowNotes(NOW + 10 * MIN, hour, snap(), run({ awayPings: 1 }))
    expect(notes.away).toBe('Keep-warms used until your next message.')
    expect(notes.when).toBe('Runs /handoff in 48 min')
    expect(notes.then).toBeUndefined()
  })

  test('a live session counts from now and prices the keep-warms', async () => {
    const notes = rowNotes(NOW + 10 * MIN, hour, snap(), run())
    expect(notes.when).toBe('Keeps warm in 48 min')
    expect(notes.then).toBe('Runs /handoff in 1 h 46 min')
    expect(notes.away).toBe('Keeps it warm 58 min longer. Costs ≈ 15k tokens at the normal input price, against ≈ 305k to rewrite an expired cache.')
    expect(notes.skip).toBe('This session: 152k tokens')
    expect(notes.cold).toBe('Rewriting 152k tokens costs ≈ 20× a warm read.')
  })

  test('a small session only notifies, and a spent action waits for a message', async () => {
    expect(rowNotes(NOW, hour, snap({ read: 5_000, wrote: 0, fresh: 0 }), run()).when).toBe('Notifies you in 58 min')
    expect(rowNotes(NOW, hour, snap(), run({ armed: false })).when).toBe('Waits for your next message.')
    // Mid-turn the last request is older than the message: no countdown from it.
    const midTurn = rowNotes(NOW + 4 * TTL_1H, hour, snap(), run({ activeSince: NOW + 4 * TTL_1H, isWorking: true }))
    expect(midTurn.when).toBe('Keeps warm 58 min after each reply')
    expect(midTurn.away).toBe('Keeps it warm 58 min longer. Costs ≈ 15k tokens at the normal input price, against ≈ 305k to rewrite an expired cache.')
  })
})
