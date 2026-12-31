// The ready-mix schedule (design-mm 3.3, plan-review-3 L2-L4): one switch,
// Times up to 3, Days, the bell note, the zone as a plain line, and "Make one
// now" at most 5 a day that greys out while one runs. On the page it lives
// behind "Schedule" in the Bot card, and only once there is a Bot.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '../src/i18n'
import { mixRefusal, readLast, readSchedule, type BotInfo, type LastRun, type MoodState, type Schedule } from '../src/api'
import SchedulePanel, { LAST_SHOWN_MS, browserZone, clockLabel, lastNote, reasonHint, weekLine, zoneLabel } from '../src/SchedulePanel'

const mock = vi.hoisted(() => ({
  api: {
    state: vi.fn(), addMoment: vi.fn(), setQueue: vi.fn(), feedback: vi.fn(), verifyPicks: vi.fn(),
    addMemory: vi.fn(), updateMemory: vi.fn(), deleteMemory: vi.fn(), clearStale: vi.fn(), markUsed: vi.fn(), near: vi.fn(),
    openSlot: vi.fn(), getSlot: vi.fn(), bot: vi.fn(), botAsk: vi.fn(), botTurn: vi.fn(), botStop: vi.fn(), makeBot: vi.fn(), ask: vi.fn(), approve: vi.fn(), stop: vi.fn(), setSettings: vi.fn(),
    setPlaySteps: vi.fn(), forgetPlaySteps: vi.fn(), setPlayback: vi.fn(), claimEnded: vi.fn(),
    schedule: vi.fn(), setSchedule: vi.fn(), readyMix: vi.fn(), mixSeen: vi.fn(), mixDismiss: vi.fn(), runMix: vi.fn(),
  },
}))
vi.mock('../src/api', async orig => {
  const real = await orig<typeof import('../src/api')>()
  return { ...real, createMoodApi: () => mock.api }
})

import MoodMusicPage, { INVITE_KEY, MIX_POLL_MS } from '../src/MoodMusicPage'
import { resetStubMedia, stubMedia } from './stubs/app-sdk'

const api = mock.api
const OFF: Schedule = readSchedule({ zone: 'America/Los_Angeles' })
const ON: Schedule = { ...OFF, on: true }

function panel(schedule: Schedule, hasMix = false) {
  const save = vi.fn(async (_patch: unknown) => undefined)
  const makeNow = vi.fn(async (): Promise<null | 'running' | 'cap' | 'no_bot'> => null)
  const view = render(<SchedulePanel schedule={schedule} hasMix={hasMix} save={save} makeNow={makeNow} />)
  return { save, makeNow, view }
}
const flushReal = () => act(async () => { await Promise.resolve() })

describe('the schedule panel', () => {
  afterEach(() => cleanup())

  it('starts off, says what it does, and shows no times', () => {
    panel(OFF)
    expect(screen.getByRole('switch', { name: t('schedule.switch') })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByText(t('schedule.off_body'))).toBeInTheDocument()
    expect(screen.queryByTestId('mood-schedule-times')).toBeNull()
  })

  it('turning it on sends the browser zone with it', async () => {
    const { save } = panel(OFF)
    fireEvent.click(screen.getByRole('switch'))
    await flushReal()
    expect(save).toHaveBeenCalledWith({ on: true, zone: browserZone() })
  })

  it('turning it off sends only the switch', async () => {
    const { save } = panel(ON)
    fireEvent.click(screen.getByRole('switch'))
    await flushReal()
    expect(save).toHaveBeenCalledWith({ on: false })
  })

  it('offers three time chips; adds a picked one in order', async () => {
    const { save } = panel(ON)
    const times = within(screen.getByTestId('mood-schedule-times')).getAllByRole('button')
    expect(times.map(b => b.textContent)).toEqual(['08:00', '12:30', '19:00'].map(clockLabel))
    expect(times[2]).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(times[0])
    await flushReal()
    expect(save).toHaveBeenCalledWith({ times: ['08:00', '19:00'] })
  })

  it('never removes the last time', () => {
    const { save } = panel(ON)
    const last = screen.getByRole('button', { name: clockLabel('19:00') })
    expect(last).toBeDisabled()
    fireEvent.click(last)
    expect(save).not.toHaveBeenCalled()
  })

  it('holds at 3 times: the rest grey out, no own time box, and it says why', () => {
    panel({ ...ON, times: ['07:15', '12:30', '19:00'] })
    expect(screen.getByRole('button', { name: clockLabel('08:00') })).toBeDisabled()
    expect(screen.queryByLabelText(t('schedule.own_time'))).toBeNull()
    expect(screen.getByTestId('mood-schedule-full')).toHaveTextContent(t('schedule.times_hint'))
    // The person's own time shows with a way to remove it.
    expect(screen.getByRole('button', { name: t('schedule.remove_time', { time: clockLabel('07:15') }) })).toBeEnabled()
  })

  it('adds an own time', async () => {
    const { save } = panel(ON)
    fireEvent.change(screen.getByLabelText(t('schedule.own_time')), { target: { value: '21:45' } })
    fireEvent.click(screen.getByRole('button', { name: t('schedule.add_time') }))
    await flushReal()
    expect(save).toHaveBeenCalledWith({ times: ['19:00', '21:45'] })
  })

  it('changes the days and the bell note', async () => {
    const { save } = panel(ON)
    fireEvent.click(screen.getByRole('radio', { name: t('schedule.days_weekdays') }))
    await flushReal()
    expect(save).toHaveBeenLastCalledWith({ days: 'weekdays' })
    fireEvent.click(screen.getByRole('checkbox', { name: t('schedule.bell') }))
    await flushReal()
    expect(save).toHaveBeenLastCalledWith({ bell: false })
  })

  it('shows the time zone as a plain line, with no control', () => {
    panel(ON)
    expect(screen.getByTestId('mood-schedule-zone')).toHaveTextContent(t('schedule.zone', { zone: zoneLabel('America/Los_Angeles') }))
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('has no mixes-a-day control (the cap of 3 stays in code)', () => {
    panel(ON)
    expect(screen.queryByText(/a day/i)).toBeNull()
  })

  it('says when no mix is ready, unless one is', () => {
    panel(ON)
    expect(screen.getByTestId('mood-schedule-no-mix')).toHaveTextContent(t('schedule.no_mix'))
    cleanup()
    panel(ON, true)
    expect(screen.queryByTestId('mood-schedule-no-mix')).toBeNull()
  })

  it('says a failed change in plain words', async () => {
    const { save } = panel(ON)
    save.mockRejectedValueOnce(new Error('API 400'))
    fireEvent.click(screen.getByRole('radio', { name: t('schedule.days_weekends') }))
    await flushReal()
    await flushReal()
    expect(screen.getByRole('alert')).toHaveTextContent(t('schedule.failed'))
  })

  it('says why it paused itself, and turns back on from there', async () => {
    const { save } = panel({ ...OFF, paused: 'unopened' })
    expect(screen.getByTestId('mood-schedule-paused')).toHaveTextContent(t('schedule.paused_unopened'))
    fireEvent.click(screen.getByRole('button', { name: t('schedule.resume') }))
    await flushReal()
    expect(save).toHaveBeenCalledWith({ on: true, zone: browserZone() })
    cleanup()
    panel({ ...OFF, paused: 'failed' })
    expect(screen.getByTestId('mood-schedule-paused')).toHaveTextContent(t('schedule.paused_failed'))
  })
})

describe('Make one now', () => {
  afterEach(() => cleanup())

  it('runs one mix and says how many are left today', async () => {
    const { makeNow } = panel(OFF)
    expect(screen.getByTestId('mood-schedule-left')).toHaveTextContent(t('schedule.left', { count: 5 }))
    fireEvent.click(screen.getByTestId('mood-schedule-make-now'))
    fireEvent.click(screen.getByTestId('mood-schedule-make-now'))
    await flushReal()
    expect(makeNow).toHaveBeenCalledTimes(1)
  })

  it('greys out while one runs', () => {
    const { makeNow } = panel({ ...OFF, now: { running: true, left: 3 } })
    const button = screen.getByTestId('mood-schedule-make-now')
    expect(button).toBeDisabled()
    expect(button).toHaveTextContent(t('schedule.making'))
    fireEvent.click(button)
    expect(makeNow).not.toHaveBeenCalled()
  })

  it('stops at 5 a day', () => {
    panel({ ...OFF, now: { running: false, left: 0 } })
    expect(screen.getByTestId('mood-schedule-make-now')).toBeDisabled()
    expect(screen.getByTestId('mood-schedule-left')).toHaveTextContent(t('schedule.cap', { count: 5 }))
  })

  it('says to make a Bot when the backend has none', async () => {
    const { makeNow } = panel(OFF)
    makeNow.mockResolvedValueOnce('no_bot')
    fireEvent.click(screen.getByTestId('mood-schedule-make-now'))
    await flushReal()
    await flushReal()
    expect(screen.getByTestId('mood-schedule-left')).toHaveTextContent(t('schedule.refused_no_bot'))
  })
})

describe('the week line (L11)', () => {
  it('reads as a sentence, drops credits when unknown, and has an empty state', () => {
    expect(weekLine({ mixes: 0, played: 0, credits: null })).toBe(t('schedule.week_none'))
    expect(weekLine({ mixes: 5, played: 2, credits: 1.8 })).toBe('This week: 5 mixes, 2 played, about 2 credits')
    expect(weekLine({ mixes: 5, played: 2, credits: null })).toBe('This week: 5 mixes, 2 played')
    expect(weekLine({ mixes: 1, played: 1, credits: 0.6 })).toBe('This week: 1 mix, 1 played, about 0.6 credits')
    expect(weekLine({ mixes: 1, played: 0, credits: 1.2 })).toBe('This week: 1 mix, 0 played, about 1 credit')
  })
})

describe('the last run (check-mm2 MED-1)', () => {
  const at = Date.UTC(2026, 11, 30, 6, 0)
  const run = (over: Partial<LastRun> = {}): LastRun => ({ kind: 'now', outcome: 'failed', reason: 'not_signed_in', at, ...over })
  afterEach(() => cleanup())

  it('reads last field by field, and ignores one it cannot read', () => {
    expect(readLast({ kind: 'now', outcome: 'failed', reason: 'AcpError', at: '2026-12-30T06:00:00Z' }))
      .toEqual({ kind: 'now', outcome: 'failed', reason: 'AcpError', at })
    expect(readLast({ kind: 'scheduled', outcome: 'made', reason: null, at: '2026-12-30T06:00:00Z' })?.reason).toBeNull()
    expect(readLast(null)).toBeNull()
    expect(readLast({ kind: 'later', outcome: 'failed', at: '2026-12-30T06:00:00Z' })).toBeNull()
    expect(readLast({ kind: 'now', outcome: 'odd', at: '2026-12-30T06:00:00Z' })).toBeNull()
    expect(readLast({ kind: 'now', outcome: 'failed', at: 'soon' })).toBeNull()
    expect(readSchedule({ last: { kind: 'now', outcome: 'failed', reason: null, at: '2026-12-30T06:00:00Z' } }).last?.outcome).toBe('failed')
  })

  it('says a failed run did not work, and what to do', () => {
    expect(lastNote(run(), false, at)).toBe(`${t('schedule.last_failed_now')} ${t('schedule.why_not_signed_in')}`)
    expect(lastNote(run({ kind: 'scheduled', reason: 'timeout' }), false, at)).toBe(`${t('schedule.last_failed_scheduled')} ${t('schedule.why_timeout')}`)
    expect(lastNote(run({ outcome: 'stopped' }), false, at)).toBe(t('schedule.last_stopped'))
  })

  it('reads a sign-in error as one, and has a general line for any other reason', () => {
    expect(reasonHint('AcpError: Not signed in to Kiro')).toBe(t('schedule.why_not_signed_in'))
    expect(reasonHint('AcpError')).toBe(t('schedule.why_other'))
    expect(reasonHint(null)).toBe(t('schedule.why_other'))
    expect(t('schedule.why_other')).toMatch(/signed in/)
  })

  it('says nothing for a run that worked, one going now, or one over a day old', () => {
    expect(lastNote(run({ outcome: 'made' }), false, at)).toBeNull()
    expect(lastNote(run(), true, at)).toBeNull()
    expect(lastNote(run(), false, at + LAST_SHOWN_MS + 1)).toBeNull()
    expect(lastNote(null, false, at)).toBeNull()
  })

  it('shows the failed run in the panel, by Make one now', () => {
    panel({ ...ON, last: run({ at: Date.now() }) })
    expect(screen.getByTestId('mood-schedule-last')).toHaveTextContent(t('schedule.why_not_signed_in'))
  })

  it('gives the reason when 3 failed tries paused it', () => {
    panel({ ...OFF, paused: 'failed', last: run({ kind: 'scheduled', at: Date.now() }) })
    const box = screen.getByTestId('mood-schedule-paused')
    expect(box).toHaveTextContent(t('schedule.paused_failed'))
    expect(box).toHaveTextContent(t('schedule.why_not_signed_in'))
    // One line about it, not two.
    expect(screen.queryByTestId('mood-schedule-last')).toBeNull()
  })
})

describe('copy (check-mm2 LOW-4)', () => {
  afterEach(() => cleanup())

  it('the paused lines ask nothing the button does not answer', () => {
    for (const key of ['schedule.paused_unopened', 'schedule.paused_failed']) {
      expect(t(key)).not.toMatch(/them/)
      expect(t(key)).not.toMatch(/\?$/)
    }
    expect(t('schedule.resume')).toBe('Turn it back on')
  })

  it('says why the one time left cannot be removed', () => {
    panel(ON)
    expect(screen.getByTestId('mood-schedule-one-time')).toHaveTextContent(t('schedule.one_time_hint'))
    cleanup()
    panel({ ...ON, times: ['08:00', '19:00'] })
    expect(screen.queryByTestId('mood-schedule-one-time')).toBeNull()
  })
})

describe('reading the schedule from the backend', () => {
  it('reads missing fields as off, one evening time, every day, bell on, 5 left', () => {
    expect(readSchedule(null)).toEqual({
      on: false, times: ['19:00'], days: 'every', bell: true, zone: '', paused: '',
      week: { mixes: 0, played: 0, credits: null }, now: { running: false, left: 5 }, last: null,
    })
  })

  it('keeps at most 3 well-formed times and clamps what is left today', () => {
    const s = readSchedule({ on: true, times: ['08:00', '25:00', 'x', '12:30', '19:00', '21:00'], now: { left: 9 } })
    expect(s.times).toEqual(['08:00', '12:30', '19:00'])
    expect(s.now.left).toBe(5)
  })

  it('reads the Make one now refusals', () => {
    const err = (code: string) => Object.assign(new Error('API 409'), { status: 409, body: JSON.stringify({ code }) })
    expect(mixRefusal(err('running'))).toBe('running')
    expect(mixRefusal(err('cap'))).toBe('cap')
    expect(mixRefusal(err('no_bot'))).toBe('no_bot')
    expect(mixRefusal(err('other'))).toBeNull()
    expect(mixRefusal(new Error('x'))).toBeNull()
  })
})

describe('the schedule on the page', () => {
  const BASE: MoodState = {
    moments: [], queue: [], feedback: [], last_source: '', memory: [],
    settings: { explore: 'balanced', record_open: false, continuous: true, view_open: true },
  }
  const READY: BotInfo = { state: 'ready', member_id: 'm1', name: 'Mood Music Bot', turns: [] }
  async function flush(ms = 0) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  }
  async function open() {
    render(<MoodMusicPage />)
    await flush()
    await flush()
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    window.localStorage.clear()
    resetStubMedia()
    stubMedia.error = 'no_tab'
    api.state.mockResolvedValue(BASE)
    api.bot.mockResolvedValue(READY)
    api.schedule.mockResolvedValue(OFF)
    api.readyMix.mockResolvedValue(null)
    api.openSlot.mockResolvedValue({ key: 'k' })
    api.getSlot.mockResolvedValue({ running: false, messages: [] })
    api.setSettings.mockResolvedValue({})
  })
  afterEach(() => {
    cleanup()
    window.localStorage.clear()
    vi.useRealTimers()
  })

  it('is behind "Schedule" in the Bot card', async () => {
    await open()
    const card = screen.getByTestId('mood-bot-ready')
    expect(within(card).queryByTestId('mood-schedule-panel')).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: t('schedule.open') }))
    expect(within(card).getByTestId('mood-schedule-panel')).toBeInTheDocument()
  })

  it('is a button that says whether the schedule is on', async () => {
    await open()
    expect(screen.getByTestId('mood-schedule-toggle').tagName).toBe('BUTTON')
    expect(screen.getByTestId('mood-schedule-toggle')).toHaveTextContent(t('schedule.open'))
    expect(screen.getByTestId('mood-schedule-state')).toHaveTextContent(t('schedule.state_off'))
    cleanup()
    api.schedule.mockResolvedValue(ON)
    await open()
    expect(screen.getByTestId('mood-schedule-state')).toHaveTextContent(t('schedule.state_on'))
  })

  it('says a failed scheduled run in the Bot card with the panel closed', async () => {
    api.schedule.mockResolvedValue({ ...ON, last: { kind: 'scheduled', outcome: 'failed', reason: 'not_signed_in', at: Date.now() } })
    await open()
    expect(screen.getByTestId('mood-schedule-last-line')).toHaveTextContent(t('schedule.last_failed_scheduled'))
    fireEvent.click(screen.getByTestId('mood-schedule-toggle'))
    expect(screen.queryByTestId('mood-schedule-last-line')).toBeNull()
    expect(screen.getByTestId('mood-schedule-last')).toBeInTheDocument()
  })

  it('a failed Make one now says so once the run ends', async () => {
    api.runMix.mockResolvedValue({ schedule: { ...ON, now: { running: true, left: 4 } }, refused: null })
    await open()
    fireEvent.click(screen.getByTestId('mood-schedule-toggle'))
    fireEvent.click(screen.getByTestId('mood-schedule-make-now'))
    await flush()
    expect(screen.queryByTestId('mood-schedule-last')).toBeNull()
    api.schedule.mockResolvedValue({ ...ON, now: { running: false, left: 4 }, last: { kind: 'now', outcome: 'failed', reason: 'not_signed_in', at: Date.now() } })
    await flush(MIX_POLL_MS)
    await flush()
    expect(screen.getByTestId('mood-schedule-last')).toHaveTextContent(`${t('schedule.last_failed_now')} ${t('schedule.why_not_signed_in')}`)
  })

  it('is not there without a Bot, or on a backend with no schedule', async () => {
    api.bot.mockResolvedValue({ state: 'none', turns: [] })
    await open()
    expect(screen.queryByTestId('mood-schedule-toggle')).toBeNull()
    cleanup()
    api.bot.mockResolvedValue(READY)
    api.schedule.mockResolvedValue(null)
    await open()
    expect(screen.queryByTestId('mood-schedule-toggle')).toBeNull()
  })

  it('offers a schedule only after a played list, and "No thanks" hides it for good', async () => {
    await open()
    expect(screen.queryByTestId('mood-schedule-invite')).toBeNull()
    cleanup()
    api.state.mockResolvedValue({ ...BASE, played: [{ title: 'A', artist: 'B' }] })
    await open()
    expect(screen.getByTestId('mood-schedule-invite')).toHaveTextContent(t('schedule.invite'))
    fireEvent.click(screen.getByRole('button', { name: t('schedule.invite_no') }))
    expect(screen.queryByTestId('mood-schedule-invite')).toBeNull()
    expect(window.localStorage.getItem(INVITE_KEY)).toBe('no')
    cleanup()
    await open()
    expect(screen.queryByTestId('mood-schedule-invite')).toBeNull()
  })

  it('"Turn on a schedule" opens the panel', async () => {
    api.state.mockResolvedValue({ ...BASE, played: [{ title: 'A', artist: 'B' }] })
    await open()
    fireEvent.click(screen.getByRole('button', { name: t('schedule.invite_yes') }))
    expect(screen.getByTestId('mood-schedule-panel')).toBeInTheDocument()
  })

  it('says it paused itself even with the panel closed', async () => {
    api.schedule.mockResolvedValue({ ...OFF, paused: 'unopened' })
    await open()
    expect(screen.getByTestId('mood-schedule-paused-line')).toHaveTextContent(t('schedule.paused_unopened'))
    expect(screen.getByTestId('mood-schedule-paused-line')).not.toHaveTextContent(t('schedule.why_other'))
    cleanup()
    api.schedule.mockResolvedValue({ ...OFF, paused: 'failed', last: { kind: 'scheduled', outcome: 'failed', reason: 'not_signed_in', at: Date.now() } })
    await open()
    expect(screen.getByTestId('mood-schedule-paused-line')).toHaveTextContent(t('schedule.why_not_signed_in'))
  })

  it('Make one now waits for the run, then shows the new mix', async () => {
    api.runMix.mockResolvedValue({ schedule: { ...OFF, now: { running: true, left: 4 } }, refused: null })
    await open()
    fireEvent.click(screen.getByTestId('mood-schedule-toggle'))
    fireEvent.click(screen.getByTestId('mood-schedule-make-now'))
    await flush()
    expect(api.runMix).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('mood-schedule-make-now')).toBeDisabled()
    api.schedule.mockResolvedValue({ ...OFF, now: { running: false, left: 4 } })
    api.readyMix.mockResolvedValue({ id: 'n'.repeat(32), made_at: 0, note: '', mood_tags: [], seen: false, songs: [{ title: 'New', artist: 'A', why: '', tags: [], source: 'youtube' }] })
    api.mixSeen.mockResolvedValue(true)
    await flush(MIX_POLL_MS)
    await flush()
    expect(screen.getByTestId('mood-ready-mix')).toHaveTextContent('New')
    expect(screen.getByTestId('mood-schedule-make-now')).toBeEnabled()
  })

  it('a change saves through the backend and shows what it answered', async () => {
    api.setSchedule.mockResolvedValue(ON)
    await open()
    fireEvent.click(screen.getByTestId('mood-schedule-toggle'))
    fireEvent.click(screen.getByRole('switch'))
    await flush()
    expect(api.setSchedule).toHaveBeenCalledWith({ on: true, zone: browserZone() })
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('mood-schedule-times')).toBeInTheDocument()
  })
})
