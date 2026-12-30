// The DJ Bot (`backend/bot.py`): made only on the person's click, its picks go
// through the same check and queue as the chat's, a Bot that cannot answer hands
// the same request to the chat, and with no Bot the page is as before.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '../src/i18n'
import type { BotInfo, MoodState, QueuedPick } from '../src/api'

const mock = vi.hoisted(() => ({
  api: {
    state: vi.fn(), addMoment: vi.fn(), setQueue: vi.fn(), feedback: vi.fn(), verifyPicks: vi.fn(),
    addMemory: vi.fn(), updateMemory: vi.fn(), deleteMemory: vi.fn(), clearStale: vi.fn(), markUsed: vi.fn(), near: vi.fn(),
    openSlot: vi.fn(), getSlot: vi.fn(), bot: vi.fn(async (): Promise<unknown> => null), botAsk: vi.fn(async (..._args: unknown[]): Promise<unknown> => null), botTurn: vi.fn(), botStop: vi.fn(), makeBot: vi.fn(), ask: vi.fn(), approve: vi.fn(), stop: vi.fn(), setSettings: vi.fn(),
    setPlaySteps: vi.fn(), forgetPlaySteps: vi.fn(), setPlayback: vi.fn(), claimEnded: vi.fn(),
    schedule: vi.fn(async (): Promise<unknown> => null), readyMix: vi.fn(async (): Promise<unknown> => null),
  },
}))
vi.mock('../src/api', async orig => {
  const real = await orig<typeof import('../src/api')>()
  return { ...real, createMoodApi: () => mock.api }
})

import MoodMusicPage, { POLL_MS } from '../src/MoodMusicPage'
import { beforeLines, conversation, withBotTurns } from '../src/turnState'
import { PAGE_KEY } from '../src/pageMemory'
import { resetStubMedia, stubMedia } from './stubs/app-sdk'

const api = mock.api
const KEY = 'dashboard:mood-music-dj'
const TURN = 'a'.repeat(32)

function pick(n: number): QueuedPick {
  return { id: String(n).repeat(32), title: `Song ${n}`, artist: `Artist ${n}`, why: '', tags: [], source: 'youtube', feedback: '' }
}
const QUEUE = [pick(1), pick(2)]
const MOMENT = { id: 'm'.repeat(32), mood: 'x', note: '', tags: [], songs: [], at: 1 }
const BASE: MoodState = {
  moments: [], queue: [], feedback: [], last_source: '', memory: [],
  settings: { explore: 'balanced', record_open: false, continuous: true, view_open: true },
}
const REPLY = '下雨天的安静。\n```mood-music\n' +
  JSON.stringify({ mood_tags: ['安静'], picks: QUEUE.map(p => ({ title: p.title, artist: p.artist, source: 'youtube' })) }) + '\n```'
const READY: BotInfo = { state: 'ready', member_id: 'm1', name: 'Mood Music Bot', turns: [] }

async function flush(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}
async function open() {
  render(<MoodMusicPage />)
  await flush()
  await flush()
}
async function type(words: string) {
  fireEvent.change(screen.getByLabelText(t('page.mood_label')), { target: { value: words } })
  fireEvent.click(screen.getByRole('button', { name: t('chat.send') }))
  await flush()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  resetStubMedia()
  stubMedia.error = 'no_tab'
  api.state.mockResolvedValue(BASE)
  api.openSlot.mockResolvedValue({ key: KEY })
  api.getSlot.mockResolvedValue({ running: false, messages: [] })
  api.ask.mockResolvedValue(KEY)
  api.near.mockResolvedValue(null)
  api.addMoment.mockResolvedValue(MOMENT)
  api.verifyPicks.mockImplementation(async (picks: unknown[]) => ({ picks, dropped: {} }))
  api.setQueue.mockResolvedValue({ queue: QUEUE })
  api.setSettings.mockResolvedValue({})
  api.markUsed.mockResolvedValue({ marked: 0 })
})

afterEach(() => {
  cleanup()
  window.sessionStorage.clear()
  vi.useRealTimers()
})

describe('the DJ Bot card', () => {
  it('says to approve Bots on the app page while the app has no grant', async () => {
    api.bot.mockResolvedValue({ state: 'not_approved', turns: [] })
    await open()
    expect(screen.getByTestId('mood-bot-not_approved')).toHaveTextContent(t('bot.approve'))
    expect(api.makeBot).not.toHaveBeenCalled()
  })

  it('makes the Bot only when the person presses Make a Bot', async () => {
    api.bot.mockResolvedValue({ state: 'none', turns: [] })
    api.makeBot.mockResolvedValue(READY)
    await open()
    expect(api.makeBot).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('mood-bot-make-button'))
    await flush()
    expect(api.makeBot).toHaveBeenCalledTimes(1)
    // Its card says to use it here, and never points at its own chat.
    const card = screen.getByTestId('mood-bot-ready')
    expect(card).toHaveTextContent('Mood Music Bot')
    expect(card.textContent).toBe(t('bot.ready', { name: 'Mood Music Bot' }))
  })

  it('shows nothing on an older Kiro Crew', async () => {
    api.bot.mockResolvedValue({ state: 'old_host', turns: [] })
    await open()
    expect(screen.queryByTestId(/^mood-bot-/)).toBeNull()
  })
})

describe('picks from the DJ Bot', () => {
  it('sends a feeling to the Bot, then checks and queues its picks like the chat', async () => {
    api.bot.mockResolvedValue(READY)
    api.botAsk.mockResolvedValue(TURN)
    api.botTurn.mockResolvedValue({ id: TURN, status: 'running' })
    await open()
    await type('下雨的晚上')
    expect(api.ask).not.toHaveBeenCalled()
    const [message, before, after] = api.botAsk.mock.calls[0] as [string, unknown[], number]
    expect(message).toContain('Message: 下雨的晚上')
    expect(before).toEqual([])
    expect(after).toBe(0)
    await flush(POLL_MS)
    expect(screen.getByTestId('mood-status')).toHaveTextContent(t('bot.picking'))
    // The box takes nothing into a Bot turn.
    expect(screen.getByRole('button', { name: t('chat.send') })).toBeDisabled()

    api.bot.mockResolvedValue({ ...READY, turns: [{ id: TURN, after: 0, request: '[Mood Music]\nMessage: 下雨的晚上', reply: REPLY, at: 1 }] })
    api.botTurn.mockResolvedValue({ id: TURN, status: 'done', reply: REPLY })
    await flush(POLL_MS)
    await flush()
    expect(api.verifyPicks).toHaveBeenCalledWith(expect.any(Array), '下雨的晚上', true)
    expect(api.setQueue).toHaveBeenCalledTimes(1)
    expect(api.addMoment).toHaveBeenCalledWith('下雨的晚上')
    const record = screen.getByTestId('mood-record')
    expect(within(record).getByText('下雨的晚上')).toBeInTheDocument()
    expect(within(record).getByTestId('mood-bot-mark')).toBeInTheDocument()
    expect(api.ask).not.toHaveBeenCalled()
  })

  it('hands the same request to the chat when the Bot turn fails', async () => {
    api.bot.mockResolvedValue(READY)
    api.botAsk.mockResolvedValue(TURN)
    api.botTurn.mockResolvedValue({ id: TURN, status: 'failed', reason: 'timeout' })
    await open()
    await type('下雨的晚上')
    await flush(POLL_MS)
    await flush()
    expect(api.ask).toHaveBeenCalledTimes(1)
    expect(api.ask.mock.calls[0][0]).toBe(api.botAsk.mock.calls[0][0])
  })

  it('asks the chat with the kept request when a Bot turn was lost across a reload', async () => {
    const asked = '[Mood Music]\nMessage: 下雨的晚上\n\nExplore level: balanced'
    window.sessionStorage.setItem(PAGE_KEY, JSON.stringify({
      tab: 'listen', slotKey: KEY,
      pending: { momentId: '', baseline: '', memoryIds: [], text: '下雨的晚上', say: true, bot: TURN },
    }))
    api.bot.mockResolvedValue(READY)
    api.botTurn.mockResolvedValue({ id: TURN, status: 'failed', reason: 'gone', message: asked })
    await open()
    await flush(POLL_MS)
    await flush()
    expect(api.botTurn).toHaveBeenCalledWith(TURN)
    expect(api.ask).toHaveBeenCalledTimes(1)
    expect(api.ask.mock.calls[0][0]).toBe(asked)
  })

  it('asks the chat at once when the Bot cannot take the turn', async () => {
    api.bot.mockResolvedValue(READY)
    api.botAsk.mockResolvedValue(null)
    await open()
    await type('下雨的晚上')
    expect(api.botAsk).toHaveBeenCalledTimes(1)
    expect(api.ask).toHaveBeenCalledTimes(1)
  })

  it('stops a Bot turn with Stop', async () => {
    api.bot.mockResolvedValue(READY)
    api.botAsk.mockResolvedValue(TURN)
    api.botTurn.mockResolvedValue({ id: TURN, status: 'running' })
    api.botStop.mockResolvedValue({ stopped: true })
    await open()
    await type('下雨的晚上')
    fireEvent.click(screen.getByRole('button', { name: t('chat.stop') }))
    expect(api.botStop).toHaveBeenCalledWith(TURN)
    api.botTurn.mockResolvedValue({ id: TURN, status: 'cancelled', reason: 'stopped' })
    await flush(POLL_MS)
    await flush()
    expect(api.ask).not.toHaveBeenCalled()
    expect(api.setQueue).not.toHaveBeenCalled()
  })

  it('goes to the chat as before when there is no Bot', async () => {
    api.bot.mockResolvedValue({ state: 'none', turns: [] })
    await open()
    await type('下雨的晚上')
    expect(api.botAsk).not.toHaveBeenCalled()
    expect(api.ask).toHaveBeenCalledTimes(1)
  })
})

describe('the conversation a Bot turn carries', () => {
  it('puts Bot turns among the chat rows where they happened, and sends the question it asked', () => {
    const asked = '[Mood Music]\nMessage: sad'
    const reply = 'Hm.\n```mood-music\n{"question": "Lonely or tired?", "picks": []}\n```'
    const slot = { running: false, messages: [{ role: 'user', content: '[Mood Music]\nPlay in Crew Browser: "Song 1"' }, { role: 'assistant', content: 'Playing.' }] }
    const lines = conversation(withBotTurns(slot, [{ id: TURN, after: 2, request: asked, reply, at: 1 }]))
    expect(lines.map(l => [l.who, l.text, !!l.bot])).toEqual([
      ['you', '"Song 1"', false], ['buddy', 'Playing.', false], ['you', 'sad', false], ['buddy', 'Hm.', true],
    ])
    expect(beforeLines(lines).slice(-1)).toEqual([{ who: 'buddy', text: 'Hm. Question: Lonely or tired?' }])
  })
})
