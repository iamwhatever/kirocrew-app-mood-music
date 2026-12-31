// The ready mix (design-mm T2, plan-review-3 L11): a list the DJ Bot made ahead
// of time, at the top of the Listen tab. Play puts it in Up next, "Skip this
// one" puts it away for good, a change chip asks the Bot again with the mix as
// the earlier conversation, and with no Bot or no mix there is no card.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '../src/i18n'
import { readMix, type BotInfo, type MoodState, type ReadyMix as Mix } from '../src/api'
import ReadyMix, { MIX_FIRST, readySince } from '../src/ReadyMix'

const mock = vi.hoisted(() => ({
  api: {
    state: vi.fn(), addMoment: vi.fn(), setQueue: vi.fn(), feedback: vi.fn(), verifyPicks: vi.fn(),
    addMemory: vi.fn(), updateMemory: vi.fn(), deleteMemory: vi.fn(), clearStale: vi.fn(), markUsed: vi.fn(), near: vi.fn(),
    openSlot: vi.fn(), getSlot: vi.fn(), bot: vi.fn(), botAsk: vi.fn(async (..._args: unknown[]): Promise<unknown> => null), botTurn: vi.fn(), botStop: vi.fn(), makeBot: vi.fn(), ask: vi.fn(), approve: vi.fn(), stop: vi.fn(), setSettings: vi.fn(),
    setPlaySteps: vi.fn(), forgetPlaySteps: vi.fn(), setPlayback: vi.fn(), claimEnded: vi.fn(),
    schedule: vi.fn(), setSchedule: vi.fn(), readyMix: vi.fn(), mixSeen: vi.fn(), mixDismiss: vi.fn(), runMix: vi.fn(),
  },
}))
vi.mock('../src/api', async orig => {
  const real = await orig<typeof import('../src/api')>()
  return { ...real, createMoodApi: () => mock.api }
})

import MoodMusicPage, { MIX_DONE_KEY, MIX_REFRESH_MS, POLL_MS } from '../src/MoodMusicPage'
import { resetStubMedia, stubMedia } from './stubs/app-sdk'

const api = mock.api
const KEY = 'dashboard:mood-music-dj'
const TURN = 'a'.repeat(32)
const MIX_ID = 'f'.repeat(32)
const song = (n: number) => ({ title: `Song ${n}`, artist: `Artist ${n}`, why: `Why ${n}`, tags: [], source: 'youtube' as const, video_id: `vid${n}xxxxxx` })
const MIX: Mix = {
  id: MIX_ID, made_at: Math.floor(Date.now() / 1000) - 60, note: 'Last few evenings you went for quiet piano.',
  mood_tags: ['calm', 'piano'], songs: [1, 2, 3, 4, 5].map(song), seen: false,
}
const BASE: MoodState = {
  moments: [], queue: [], feedback: [], last_source: '', memory: [],
  settings: { explore: 'balanced', record_open: false, continuous: true, view_open: true },
}
const MIX_BEFORE = { who: 'buddy', text: t('mix.before', { songs: MIX.songs.map(s => `${s.title} - ${s.artist}`).join('; ') }) }
const READY: BotInfo = { state: 'ready', member_id: 'm1', name: 'Mood Music Bot', turns: [] }
const SCHEDULE = {
  on: false, times: ['19:00'], days: 'every', bell: true, zone: 'UTC', paused: '',
  week: { mixes: 0, played: 0, credits: null }, now: { running: false, left: 5 }, last: null,
}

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
  api.schedule.mockResolvedValue(SCHEDULE)
  api.readyMix.mockResolvedValue(MIX)
  api.mixSeen.mockResolvedValue(true)
  api.mixDismiss.mockResolvedValue({ ok: true })
  api.openSlot.mockResolvedValue({ key: KEY })
  api.getSlot.mockResolvedValue({ running: false, messages: [] })
  api.ask.mockResolvedValue(KEY)
  api.near.mockResolvedValue(null)
  api.verifyPicks.mockImplementation(async (picks: unknown[]) => ({ picks, dropped: {} }))
  api.setQueue.mockResolvedValue({ queue: [{ ...song(1), id: '1'.repeat(32), feedback: '' }] })
  api.setSettings.mockResolvedValue({})
  api.markUsed.mockResolvedValue({ marked: 0 })
  api.addMoment.mockResolvedValue({ id: 'm'.repeat(32), mood: 'x', note: '', tags: [], songs: [], at: 1 })
  api.state.mockResolvedValue(BASE)
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.useRealTimers()
})

describe('the ready-mix card', () => {
  const renderCard = (over: Partial<Mix> = {}, busy = false) => {
    const on = { onPlay: vi.fn(), onSkip: vi.fn(), onChange: vi.fn() }
    render(<ReadyMix mix={{ ...MIX, ...over }} botName="Bot" busy={busy} {...on} />)
    return on
  }

  it('shows three songs first, and all five on "Show all 5"', () => {
    renderCard()
    expect(screen.getAllByTestId('mood-mix-song')).toHaveLength(MIX_FIRST)
    fireEvent.click(screen.getByRole('button', { name: t('mix.show_all', { count: 5 }) }))
    expect(screen.getAllByTestId('mood-mix-song')).toHaveLength(5)
    fireEvent.click(screen.getByRole('button', { name: t('mix.show_less') }))
    expect(screen.getAllByTestId('mood-mix-song')).toHaveLength(MIX_FIRST)
  })

  it('folds the why lines until asked', () => {
    renderCard()
    expect(screen.queryByTestId('mood-mix-why')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t('mix.why_show') }))
    expect(screen.getAllByTestId('mood-mix-why')[0]).toHaveTextContent('Why 1')
  })

  it('has no "Show all" with three songs or fewer, and no why toggle without why lines', () => {
    renderCard({ songs: [1, 2, 3].map(n => ({ ...song(n), why: '' })) })
    expect(screen.queryByRole('button', { name: /Show all/ })).toBeNull()
    expect(screen.queryByRole('button', { name: t('mix.why_show') })).toBeNull()
  })

  it('says when it was ready in plain words, the Bot note, and the mood tags', () => {
    renderCard()
    expect(screen.getByTestId('mood-mix-since')).toHaveTextContent(t('mix.ready_since', { time: readySince(MIX.made_at) }))
    expect(screen.getByTestId('mood-mix-since').textContent).not.toMatch(/Made/)
    expect(screen.getByTestId('mood-mix-note')).toHaveTextContent('quiet piano')
    expect(screen.getByText('piano')).toBeInTheDocument()
  })

  it('names the day for a mix made on another day', () => {
    const now = Date.UTC(2026, 11, 30, 12, 0)
    expect(readySince(now / 1000 - 3 * 86400, now)).not.toBe(readySince(now / 1000 - 60, now))
  })

  it('has Play, "Skip this one" and four change chips; chips wait while a turn is out', () => {
    const on = renderCard({}, true)
    fireEvent.click(screen.getByTestId('mood-mix-play'))
    fireEvent.click(screen.getByRole('button', { name: t('mix.skip') }))
    expect(on.onPlay).toHaveBeenCalledTimes(1)
    expect(on.onSkip).toHaveBeenCalledTimes(1)
    const chips = within(screen.getByRole('group', { name: t('mix.change') })).getAllByRole('button')
    expect(chips.map(c => c.textContent)).toEqual([t('mix.calmer'), t('mix.upbeat'), t('mix.new_artists'), t('mix.known')])
    expect(chips.every(c => (c as HTMLButtonElement).disabled)).toBe(true)
  })
})

describe('the ready mix on the page', () => {
  it('sits at the top of the Listen tab and counts as opened once', async () => {
    await open()
    const column = screen.getByTestId('mood-chat-column')
    expect(column.firstElementChild).toBe(screen.getByTestId('mood-ready-mix'))
    expect(api.mixSeen).toHaveBeenCalledTimes(1)
    expect(api.mixSeen).toHaveBeenCalledWith(MIX_ID)
  })

  it('Play puts its songs in Up next and says it was played', async () => {
    await open()
    fireEvent.click(screen.getByTestId('mood-mix-play'))
    await flush()
    expect(api.mixSeen).toHaveBeenCalledWith(MIX_ID, true)
    expect(api.setQueue).toHaveBeenCalledWith({ source: `ready-mix:${MIX_ID}`, mood_tags: ['calm', 'piano'], picks: MIX.songs })
    expect(screen.queryByTestId('mood-ready-mix')).toBeNull()
  })

  it('"Skip this one" puts it away, also after a reload', async () => {
    await open()
    fireEvent.click(screen.getByRole('button', { name: t('mix.skip') }))
    await flush()
    expect(api.mixDismiss).toHaveBeenCalledWith(MIX_ID)
    expect(screen.queryByTestId('mood-ready-mix')).toBeNull()
    expect(window.localStorage.getItem(MIX_DONE_KEY)).toBe(MIX_ID)
    cleanup()
    await open()
    expect(screen.queryByTestId('mood-ready-mix')).toBeNull()
  })

  it('a change chip asks the Bot again, with the mix as the earlier conversation', async () => {
    api.botAsk.mockResolvedValue(TURN)
    api.botTurn.mockResolvedValue({ id: TURN, status: 'running' })
    await open()
    fireEvent.click(screen.getByRole('button', { name: t('mix.calmer') }))
    await flush()
    const [message, before] = api.botAsk.mock.calls[0] as [string, { who: string; text: string }[]]
    expect(message).toContain(t('mix.ask_calmer'))
    expect(before.at(-1)).toEqual(MIX_BEFORE)
    // The card stays while the turn is out (check-mm2 MED-2).
    expect(screen.getByTestId('mood-mix-changing')).toHaveTextContent(t('mix.changing'))
    expect(screen.getByTestId('mood-status')).toHaveTextContent(t('bot.picking'))
    expect(window.localStorage.getItem(MIX_DONE_KEY)).toBeNull()
  })

  it('puts the mix away only once the changed list lands', async () => {
    api.botAsk.mockResolvedValue(TURN)
    api.botTurn.mockResolvedValue({ id: TURN, status: 'running' })
    await open()
    fireEvent.click(screen.getByRole('button', { name: t('mix.calmer') }))
    await flush()
    const reply = 'Calmer.\n```mood-music\n' + JSON.stringify({ mood_tags: ['calm'], picks: [{ title: 'Quiet', artist: 'A', source: 'youtube' }] }) + '\n```'
    api.botTurn.mockResolvedValue({ id: TURN, status: 'done', reply })
    await flush(POLL_MS)
    await flush()
    expect(api.setQueue).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('mood-ready-mix')).toBeNull()
    expect(window.localStorage.getItem(MIX_DONE_KEY)).toBe(MIX_ID)
    // The backend hears it too, as on Play, so another browser shows it no more (check-mm2b LOW-2).
    expect(api.mixSeen).toHaveBeenCalledWith(MIX_ID, true)
    expect(api.mixDismiss).not.toHaveBeenCalled()
  })

  it('a changed list that lands from the chat also tells the backend (check-mm2b LOW-2)', async () => {
    // No Bot turn taken: the change goes to the chat with the mix in the message.
    api.botAsk.mockResolvedValue(null)
    await open()
    fireEvent.click(screen.getByRole('button', { name: t('mix.calmer') }))
    await flush()
    expect(api.ask).toHaveBeenCalledTimes(1)
    expect(api.ask.mock.calls[0][0]).toContain(MIX_BEFORE.text)
    const reply = 'Calmer.\n```mood-music\n' + JSON.stringify({ mood_tags: ['calm'], picks: [{ title: 'Quiet', artist: 'A', source: 'youtube' }] }) + '\n```'
    api.getSlot.mockResolvedValue({ running: false, messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: reply }] })
    await flush(POLL_MS)
    await flush()
    await flush()
    expect(api.setQueue).toHaveBeenCalledTimes(1)
    expect(window.localStorage.getItem(MIX_DONE_KEY)).toBe(MIX_ID)
    expect(api.mixSeen).toHaveBeenCalledWith(MIX_ID, true)
  })

  it('"Ask again" after a failed change carries the mix exactly once per request (check-mm2b LOW-1)', async () => {
    const count = (s: string) => s.split(MIX_BEFORE.text).length - 1
    api.botAsk.mockResolvedValue(TURN)
    api.botTurn.mockResolvedValue({ id: TURN, status: 'failed', reason: 'timeout' })
    api.getSlot.mockResolvedValue({ running: false, messages: [{ role: 'user', content: 'x' }, { role: 'error', content: 'Not signed in to Kiro' }] })
    await open()
    // Each round: the Bot turn fails, its chat fallback fails, then "Ask again".
    fireEvent.click(screen.getByRole('button', { name: t('mix.calmer') }))
    for (let round = 0; round < 3; round++) {
      await flush()
      await flush(POLL_MS)
      await flush()
      await flush(POLL_MS)
      await flush()
      expect(screen.getByRole('button', { name: t('page.retry') })).toBeInTheDocument()
      if (round < 2) fireEvent.click(screen.getByRole('button', { name: t('page.retry') }))
    }
    const bots = (api.botAsk.mock.calls as unknown as [string, { text: string }[]][])
      .map(([message, before]) => ({ message, before: before.map(l => l.text).join('\n') }))
    const chats = (api.ask.mock.calls as unknown as [string][]).map(([message]) => ({ message, before: '' }))
    expect(bots).toHaveLength(3)
    expect(chats).toHaveLength(3)
    for (const r of [...bots, ...chats]) expect(count(r.message) + count(r.before)).toBe(1)
    // Every resend is the same request as the first.
    expect(new Set(bots.map(b => b.message)).size).toBe(1)
    expect(new Set(chats.map(c => c.message)).size).toBe(1)
  })

  it('keeps the mix when the change turn fails, and "Ask again" sends it along again', async () => {
    api.botAsk.mockResolvedValue(TURN)
    api.botTurn.mockResolvedValue({ id: TURN, status: 'failed', reason: 'timeout' })
    await open()
    fireEvent.click(screen.getByRole('button', { name: t('mix.calmer') }))
    await flush()
    // The chat, which the failed Bot turn falls back to, fails too (not signed in).
    api.getSlot.mockResolvedValue({ running: false, messages: [{ role: 'user', content: 'x' }, { role: 'error', content: 'Not signed in to Kiro' }] })
    await flush(POLL_MS)
    await flush()
    await flush(POLL_MS)
    await flush()
    // The chat fallback gets the mix in its message, since it takes no `before`.
    expect(api.ask).toHaveBeenCalledTimes(1)
    expect(api.ask.mock.calls[0][0]).toContain(MIX_BEFORE.text)
    expect(screen.getByTestId('mood-ready-mix')).toBeInTheDocument()
    expect(screen.queryByTestId('mood-mix-changing')).toBeNull()
    expect(window.localStorage.getItem(MIX_DONE_KEY)).toBeNull()

    api.botAsk.mockClear()
    fireEvent.click(screen.getByRole('button', { name: t('page.retry') }))
    await flush()
    expect(api.botAsk).toHaveBeenCalledTimes(1)
    const [, before] = api.botAsk.mock.calls[0] as [string, { who: string; text: string }[]]
    expect(before.at(-1)).toEqual(MIX_BEFORE)
  })

  it('reads the week line again after Play (check-mm2 LOW-1)', async () => {
    await open()
    const reads = api.schedule.mock.calls.length
    api.schedule.mockResolvedValue({ ...SCHEDULE, week: { mixes: 1, played: 1, credits: null } })
    fireEvent.click(screen.getByTestId('mood-mix-play'))
    await flush()
    await flush()
    expect(api.schedule.mock.calls.length).toBe(reads + 1)
    fireEvent.click(screen.getByTestId('mood-schedule-toggle'))
    expect(screen.getByTestId('mood-schedule-week')).toHaveTextContent('This week: 1 mix, 1 played')
  })

  it('shows a mix made while the page is open, on a timer and on coming back (check-mm2 LOW-2)', async () => {
    api.readyMix.mockResolvedValue(null)
    await open()
    expect(screen.queryByTestId('mood-ready-mix')).toBeNull()
    api.readyMix.mockResolvedValue(MIX)
    await flush(MIX_REFRESH_MS)
    expect(screen.getByTestId('mood-ready-mix')).toBeInTheDocument()

    cleanup()
    api.readyMix.mockResolvedValue(null)
    await open()
    api.readyMix.mockResolvedValue(MIX)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await flush()
    expect(screen.getByTestId('mood-ready-mix')).toBeInTheDocument()
  })

  it('does not read again while the page is hidden', async () => {
    await open()
    const reads = api.readyMix.mock.calls.length
    const seen = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    await flush(MIX_REFRESH_MS)
    expect(api.readyMix.mock.calls.length).toBe(reads)
    seen.mockRestore()
  })

  it('a newer mix shows again after one was skipped', async () => {
    window.localStorage.setItem(MIX_DONE_KEY, 'e'.repeat(32))
    await open()
    expect(screen.getByTestId('mood-ready-mix')).toBeInTheDocument()
  })

  it('shows no card when no mix is ready', async () => {
    api.readyMix.mockResolvedValue(null)
    await open()
    expect(screen.queryByTestId('mood-ready-mix')).toBeNull()
    expect(api.mixSeen).not.toHaveBeenCalled()
  })

  it('reads no mix and shows no card without a Bot', async () => {
    api.bot.mockResolvedValue({ state: 'none', turns: [] })
    await open()
    expect(api.readyMix).not.toHaveBeenCalled()
    expect(api.schedule).not.toHaveBeenCalled()
    expect(screen.queryByTestId('mood-ready-mix')).toBeNull()
  })
})

describe('reading a mix from the backend', () => {
  it('keeps only songs it can play, and drops a mix with none', () => {
    expect(readMix({ mix: null })).toBeNull()
    expect(readMix({})).toBeNull()
    expect(readMix({ mix: { id: 'x', songs: [{ title: 'A', source: 'nowhere' }] } })).toBeNull()
    const m = readMix({ mix: { id: 'x', made_at: 5, songs: [{ title: 'A', source: 'youtube' }, { title: '', source: 'youtube' }] } })
    expect(m).toEqual({ id: 'x', made_at: 5, note: '', mood_tags: [], seen: false, songs: [{ title: 'A', artist: '', why: '', tags: [], source: 'youtube' }] })
  })
})
