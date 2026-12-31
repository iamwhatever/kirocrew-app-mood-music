/**
 * Mood Music clients, over the host's permission-scoped `AppApi`: the app's own
 * storage routes, and the one chat slot the page uses to talk to its DJ agent.
 *
 * The backend opens the slot through `ctx.chat_slots` (`backend/buddy.py`), so
 * it carries this app's name: the host's live browser view, its media buttons
 * and the approved `browserSites` all key off that name. It is opened hidden
 * (`permissions.hiddenSessions`), out of Kiro Crew's session lists, and every
 * turn goes through the backend too. A host too old to open a hidden chat for an
 * app answers `old_host`, and the page says to update Kiro Crew; the chat is
 * never opened visible instead.
 */
import type { AppApi, AppApiError } from '@kirocrew/app-sdk'
import { isPickSource, replySource, type Evidence, type NewPick, type PickArc, type PickSource, type PickTier } from './replyParse'
import type { ExploreLevel } from './request.prompt'

const BASE = '/api/apps/mood-music'
export const DJ_AGENT = 'mood-music-dj'
/** The buddy's chat, opened by the backend (`backend/buddy.py` `BUDDY_KEY`). */
export const SLOT_NAME = 'mood-music-dj'

/** Why the backend could not open the buddy's chat: too old a host, or the host refused to hide it. */
export type BuddyRefusal = 'old_host' | 'hidden_refused'

/** The backend's refusal code in a failed buddy call, or null for any other failure. */
export function buddyRefusal(e: unknown): BuddyRefusal | null {
  const err = e as Partial<AppApiError> | null
  if (!err || typeof err.body !== 'string') return null
  try {
    const code = (JSON.parse(err.body) as { code?: unknown }).code
    return code === 'old_host' || code === 'hidden_refused' ? code : null
  } catch {
    return null
  }
}

/** Rethrow a buddy refusal as its bare code, which the page shows in plain words. */
function plainRefusal(e: unknown): never {
  const code = buddyRefusal(e)
  throw code ? new Error(code) : e
}

export type Verdict = 'liked' | 'skipped' | ''

export interface Moment {
  id: string
  mood: string
  note: string
  tags: string[]
  songs: { title: string; artist: string }[]
  at: number
}

export interface QueuedPick {
  id: string
  title: string
  artist: string
  why: string
  tags: string[]
  source: PickSource
  video_id?: string
  url?: string
  tier?: PickTier
  arc?: PickArc
  listen_for?: string
  evidence?: Evidence
  unverified?: boolean
  feedback: Verdict
}

export interface FeedbackEntry {
  pick_id: string
  title: string
  artist: string
  tags: string[]
  verdict: Exclude<Verdict, ''>
  at: number
}

export type MemoryKind = 'note' | 'liked' | 'skipped' | 'known' | 'mood' | 'dislike'

/** One thing the buddy knows about the person (design §2). */
export interface MemoryItem {
  id: string
  kind: MemoryKind
  origin: 'user' | 'app'
  pinned: boolean
  /** Worked out by the backend: an app item unused for 90 days, or replaced. */
  stale: boolean
  created_at: number
  last_used_at: number
  text?: string
  title?: string
  artist?: string
  /** Implicit feedback: played to the end (liked) or changed early (skipped), not a press. */
  soft?: boolean
  /** Worked out by the backend: 0 to 1, how close this item's mood is to the one asked now. */
  near?: number
}

export type NewMemory =
  | { kind: 'note' | 'mood'; text: string; origin?: 'user' | 'app' }
  | { kind: 'liked' | 'skipped' | 'known'; title: string; artist?: string; origin?: 'user' | 'app' }
  /** A dislike is a song (title, artist) or a few words (text). */
  | { kind: 'dislike'; text: string; origin?: 'user' | 'app' }
  | { kind: 'dislike'; title: string; artist?: string; origin?: 'user' | 'app' }

/** One line of the taste profile, with the songs (or words) it came from. */
export interface ProfileLine {
  id: string
  text: string
  /** `user` once the person edited it: no later fold replaces it. */
  origin: 'user' | 'app'
  sources: { id: string; title: string; artist: string }[]
}

/** The taste profile the backend folds from liked, skipped and disliked items (`backend/taste.py`). */
export interface TasteProfile {
  likes: ProfileLine[]
  dislikes: ProfileLine[]
  updated_at: number
  /** How many items the last fold read, and how many app songs it then removed. */
  folded: number
  pruned: number
}

/** Per kind: items held, the cap, and how many are the person's own or pinned (never evicted). */
export type MemoryRoom = Partial<Record<MemoryKind, { count: number; cap: number; own: number }>>

/** Where the next fold stands. */
export interface TasteStatus {
  /** New liked / skipped / dislike items since the last fold, and how many start one. */
  pending: number
  every: number
  running: boolean
  /** Why the last fold kept nothing: `bad_output` or `no_model`; '' when it worked. */
  error: string
}

export interface MoodState {
  moments: Moment[]
  queue: QueuedPick[]
  feedback: FeedbackEntry[]
  last_source: string
  /** Bumped each time the queue is replaced by a new list. Absent on an older backend. */
  queue_gen?: number
  memory: MemoryItem[]
  settings: Settings
  /** Per site, the steps that last played a song in Kiro Crew's browser. Absent on an older backend. */
  play_steps?: Partial<Record<PickSource, { steps: string[]; updated_at: number }>>
  /** The song in the buddy's tab, as the page or the backend last started it. Absent on an older backend. */
  playback?: Playback
  /** The taste profile; null before the first fold. Absent on an older backend. */
  profile?: TasteProfile | null
  memory_room?: MemoryRoom
  taste_status?: TasteStatus
  /** Songs played lately that the queue no longer lists, newest first. Absent on an older backend. */
  played?: { title: string; artist: string }[]
  /** How well the picks fit (counters since `since`, and rates); absent on an older backend. */
  stats?: Record<string, number | null>
}

/** Shared with the backend, so one song's end wakes the buddy once, page open or closed. */
export interface Playback {
  pick_id: string
  /** The song whose ending already woke the buddy. */
  ended_for: string
  paused: boolean
}

export interface Settings {
  explore: ExploreLevel
  record_open: boolean
  /** When a song ends, the buddy plays the next one. */
  continuous?: boolean
  /** The buddy's live browser box in the player column is open. Absent on an older backend. */
  view_open?: boolean
  /** Picks stay with the feeling instead of turning and lifting it. Absent until the person sets it. */
  stay_only?: boolean
}

export interface SlotMessage {
  role?: string
  type?: string
  content?: string
  /** On a `permission` row: the approval's id, and `resolved` once it is answered.
   *  On a `tool` row: `input`, the call's arguments (JSON text).
   *  On a `user` row put into a running turn: `steer`, and `steerState` (what became of it). */
  meta?: {
    approval_id?: unknown; resolved?: unknown; tool_name?: unknown; tool_input?: unknown; input?: unknown; kind?: unknown
    steer?: unknown; steerState?: unknown
  }
}

export interface SlotData {
  running?: boolean
  messages?: SlotMessage[]
}

/** The cause a 403 `session_approval_not_granted` names (App Kit api-reference). */
export type GrantCause = 'not_declared' | 'consent_pending' | 'disabled' | 'unavailable'

/** The grant cause in a refused approval, or null when it was refused for another reason. */
export function grantCause(e: unknown): GrantCause | 'other' | null {
  const err = e as { status?: unknown; body?: unknown }
  if (err?.status !== 403 || typeof err.body !== 'string') return null
  try {
    const body = JSON.parse(err.body) as { code?: unknown; cause?: unknown }
    if (body.code !== 'session_approval_not_granted') return null
    const cause = body.cause
    return cause === 'not_declared' || cause === 'consent_pending' || cause === 'disabled' || cause === 'unavailable' ? cause : 'other'
  } catch {
    return null
  }
}

/**
 * The DJ Bot (`backend/bot.py`): `not_approved` while the app has no Bot grant
 * (`ctx.members` is null: approve it on the app's page), `old_host` on a Kiro Crew
 * that cannot make one, `none` before the person makes it, `ready` once made.
 */
export type BotState = 'not_approved' | 'old_host' | 'none' | 'ready' | 'error'

/** One finished Bot pick turn, for the record: `after`, how many chat rows came before it. */
export interface BotTurn {
  id: string
  after: number
  request: string
  reply: string
  at: number
}

export interface BotInfo {
  state: BotState
  member_id?: string
  name?: string
  turns: BotTurn[]
}

/** A pick turn on the Bot: `failed` (timed out, refused, gone) means the page asks the chat. */
export interface BotTurnRead {
  id: string
  status: 'running' | 'done' | 'failed' | 'cancelled'
  reply?: string
  reason?: string
  /** On a turn the backend lost (`gone`): its request, which the page then asks of the chat. */
  message?: string
}

/** A line of the conversation sent along with a Bot turn, which starts fresh. */
export interface BeforeLine {
  who: 'you' | 'buddy'
  text: string
}

/** A song in a saved playlist: what it takes to show and to play it (`backend/playlists.py`). */
export interface PlaylistSong {
  id: string
  title: string
  artist: string
  why?: string
  tags: string[]
  source: PickSource
  video_id?: string
  url?: string
}

export interface Playlist {
  id: string
  name: string
  created_at: number
  songs: PlaylistSong[]
}

export interface Playlists {
  lists: Playlist[]
  /** The list now playing, and the index of its next part. */
  active: { id: string; next: number } | null
  /** Once a playing list runs out, ask the buddy for more. Off by default. */
  then_buddy: boolean
  limits: { lists: number; songs: number }
}

/** A song to save: a queued pick, or a liked song with the site it plays on. */
export type NewPlaylistSong = Omit<PlaylistSong, 'id'>

/** Which days the ready mixes run on. */
export type ScheduleDays = 'every' | 'weekdays' | 'weekends'

/** Why the backend turned the schedule off itself: no mix opened 3 days in a row, or 3 failed runs. */
export type SchedulePaused = '' | 'unopened' | 'failed'

/**
 * The ready-mix schedule (`GET /schedule`; contract in
 * mood-shopper-plan/mm2-contract.md). Clock times are `HH:MM` in `zone`.
 */
export interface Schedule {
  on: boolean
  times: string[]
  days: ScheduleDays
  bell: boolean
  zone: string
  paused: SchedulePaused
  /** The last 7 days; `credits` null when the host reported no usage. */
  week: { mixes: number; played: number; credits: number | null }
  /** Make one now: a run is going, and how many are left today. */
  now: { running: boolean; left: number }
  /** The newest mix run once it ended (check-mm2 MED-1); null before the first, or on an older backend. */
  last: LastRun | null
}

/** How the newest mix run ended. `reason` is the backend's code (see mm2-contract.md), or null. */
export interface LastRun {
  kind: 'now' | 'scheduled'
  outcome: 'made' | 'failed' | 'stopped'
  reason: string | null
  /** Milliseconds since the epoch, read from the ISO time. */
  at: number
}

/** The last run, or null when any part of it cannot be read. */
export function readLast(raw: unknown): LastRun | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const at = typeof r.at === 'string' ? Date.parse(r.at) : NaN
  if ((r.kind !== 'now' && r.kind !== 'scheduled') || !Number.isFinite(at)) return null
  if (r.outcome !== 'made' && r.outcome !== 'failed' && r.outcome !== 'stopped') return null
  return { kind: r.kind, outcome: r.outcome, reason: typeof r.reason === 'string' && r.reason ? r.reason.slice(0, 80) : null, at }
}

/** At most this many times a day (the backend's hard cap too). */
export const MAX_TIMES = 3
/** Make one now, at most this many a day. */
export const MAKE_NOW_CAP = 5
/** The times the panel offers as chips; one more of the person's own fits beside them. */
export const PRESET_TIMES = ['08:00', '12:30', '19:00'] as const

/** A list the Bot made ahead of time (`GET /mixes/ready`). */
export interface ReadyMix {
  id: string
  /** Unix seconds. */
  made_at: number
  note: string
  mood_tags: string[]
  songs: NewPick[]
  seen: boolean
}

export type MixRefusal = 'running' | 'cap' | 'no_bot'

const isClock = (v: unknown): v is string => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v)
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

/** A schedule read field by field: anything missing reads as off, empty or unknown. */
export function readSchedule(raw: unknown): Schedule {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const week = (r.week && typeof r.week === 'object' ? r.week : {}) as Record<string, unknown>
  const now = (r.now && typeof r.now === 'object' ? r.now : {}) as Record<string, unknown>
  const times = Array.isArray(r.times) ? r.times.filter(isClock).slice(0, MAX_TIMES) : []
  return {
    on: r.on === true,
    times: times.length ? times : ['19:00'],
    days: r.days === 'weekdays' || r.days === 'weekends' ? r.days : 'every',
    bell: r.bell !== false,
    zone: typeof r.zone === 'string' ? r.zone : '',
    paused: r.paused === 'unopened' || r.paused === 'failed' ? r.paused : '',
    week: {
      mixes: num(week.mixes),
      played: num(week.played),
      credits: typeof week.credits === 'number' && Number.isFinite(week.credits) ? week.credits : null,
    },
    now: { running: now.running === true, left: Math.max(0, Math.min(MAKE_NOW_CAP, num(now.left, MAKE_NOW_CAP))) },
    last: readLast(r.last),
  }
}

/** The ready mix, or null when there is none or it cannot be read. */
export function readMix(raw: unknown): ReadyMix | null {
  const m = (raw as { mix?: unknown } | null)?.mix as Record<string, unknown> | null | undefined
  if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id) return null
  const songs = Array.isArray(m.songs)
    ? (m.songs as NewPick[]).filter(s => s && typeof s.title === 'string' && s.title && isPickSource(s.source))
    : []
  if (!songs.length) return null
  return {
    id: m.id,
    made_at: num(m.made_at),
    note: typeof m.note === 'string' ? m.note : '',
    mood_tags: strs(m.mood_tags),
    songs: songs.map(s => ({ ...s, artist: s.artist ?? '', why: s.why ?? '', tags: strs(s.tags) })),
    seen: m.seen === true,
  }
}

/** The refusal code in a failed Make one now, or null for another failure. */
export function mixRefusal(e: unknown): MixRefusal | null {
  const err = e as Partial<AppApiError> | null
  if (!err || typeof err.body !== 'string') return null
  try {
    const code = (JSON.parse(err.body) as { code?: unknown }).code
    return code === 'running' || code === 'cap' || code === 'no_bot' ? code : null
  } catch {
    return null
  }
}

export type MoodApi = ReturnType<typeof createMoodApi>

export function createMoodApi(api: AppApi) {
  const openSlot = () => api.post<{ key: string }>(`${BASE}/buddy`).catch(plainRefusal)
  return {
    state: () => api.get<MoodState>(`${BASE}/state`),
    addMoment: (mood: string) => api.post<Moment>(`${BASE}/moments`, { mood }),
    setQueue: (body: { source: string; moment_id?: string; mood_tags: string[]; picks: NewPick[]; append?: boolean; based_on?: number }) =>
      api.post<{ queue: QueuedPick[] }>(`${BASE}/queue`, body),
    /**
     * Look each pick up on YouTube / bilibili; only confirmed picks come back.
     * A song played or queued lately is dropped (`dropped.recent`), unless
     * *asked*, the person's own words, names it. *bot*: the picks came from the
     * DJ Bot, whose turn the backend already counted.
     */
    verifyPicks: (picks: NewPick[], asked?: string, bot?: boolean) =>
      api.post<{ picks: NewPick[]; dropped: Record<string, number> }>(
        `${BASE}/verify-picks`, { picks, ...(asked ? { asked: asked.slice(0, 1000) } : {}), ...(bot ? { bot: true } : {}) }),
    feedback: (pickId: string, verdict: Verdict) =>
      api.put<QueuedPick>(`${BASE}/queue/${encodeURIComponent(pickId)}/feedback`, { verdict }),
    setSettings: (patch: Partial<Settings>) => api.put<Settings>(`${BASE}/settings`, patch),
    /** Keep the steps that just played a song on *site*. */
    setPlaySteps: (site: PickSource, steps: string[]) =>
      api.put<{ site: PickSource; steps: string[] }>(`${BASE}/play-steps/${site}`, { steps }),
    /** Forget *site*'s steps after they failed, so the buddy finds the way again. */
    forgetPlaySteps: (site: PickSource) =>
      api.del<{ site: PickSource; forgotten: boolean }>(`${BASE}/play-steps/${site}`),
    /** A song (re)started in the tab, or the person's pause / play. */
    setPlayback: (patch: { pick_id?: string; paused?: boolean }) => api.put<Playback>(`${BASE}/playback`, patch),
    /**
     * Claim the ending of *pickId*: only the first claim, the page's or the
     * backend's, wakes the buddy. A failed request answers true, so the page
     * keeps playing as it did before the backend could hear endings.
     */
    claimEnded: (pickId: string) =>
      api.post<{ claimed: boolean }>(`${BASE}/playback/ended`, { pick_id: pickId }).then(r => r.claimed !== false, () => true),
    addMemory: (item: NewMemory) => api.post<MemoryItem>(`${BASE}/memory`, item),
    updateMemory: (id: string, patch: { text?: string; pinned?: boolean }) =>
      api.put<MemoryItem>(`${BASE}/memory/${encodeURIComponent(id)}`, patch),
    deleteMemory: (id: string) => api.del<{ deleted: string }>(`${BASE}/memory/${encodeURIComponent(id)}`),
    clearStale: () => api.post<{ removed: number }>(`${BASE}/memory/clear-stale`),
    markUsed: (ids: string[]) => api.post<{ marked: number }>(`${BASE}/memory/used`, { ids }),
    /**
     * Order the liked / skipped examples by closeness to *mood* (the backend's
     * embedder), and answer the state after it. Null when it failed or took
     * longer than *waitMs*: the request then goes with the state the page has.
     */
    near: (mood: string, waitMs = 3500) =>
      Promise.race([
        api.post<MoodState>(`${BASE}/near`, { mood: mood.slice(0, 200) }).catch(() => null),
        new Promise<null>(resolve => setTimeout(() => resolve(null), waitMs)),
      ]),
    /** The person's own words for one profile line: theirs now, never folded over. */
    editProfileLine: (id: string, text: string) =>
      api.put<ProfileLine>(`${BASE}/profile/lines/${encodeURIComponent(id)}`, { text }),
    deleteProfileLine: (id: string) => api.del<{ deleted: string }>(`${BASE}/profile/lines/${encodeURIComponent(id)}`),
    deleteProfile: () => api.del<{ deleted: boolean }>(`${BASE}/profile`),
    /** Fold the profile again now, in the background. */
    runProfile: () => api.post<{ started: boolean }>(`${BASE}/profile/run`),
    playlists: () => api.get<Playlists>(`${BASE}/playlists`),
    createPlaylist: (name: string, songs: NewPlaylistSong[]) => api.post<Playlist>(`${BASE}/playlists`, { name, songs }),
    renamePlaylist: (id: string, name: string) => api.put<Playlist>(`${BASE}/playlists/${encodeURIComponent(id)}`, { name }),
    deletePlaylist: (id: string) => api.del<{ deleted: string }>(`${BASE}/playlists/${encodeURIComponent(id)}`),
    removePlaylistSong: (id: string, songId: string) =>
      api.del<Playlist>(`${BASE}/playlists/${encodeURIComponent(id)}/songs/${encodeURIComponent(songId)}`),
    /** Replace the queue with the list's first part. */
    playPlaylist: (id: string) => api.post<{ queue: QueuedPick[] }>(`${BASE}/playlists/${encodeURIComponent(id)}/play`),
    /**
     * Before asking the buddy for more: a playing list adds its next part after
     * *pickId* instead. `active` false: no list plays, refill as before.
     */
    playlistNext: (pickId: string) =>
      api.post<{ active: boolean; added: number; ask_buddy: boolean }>(`${BASE}/playlists-next`, { pick_id: pickId }),
    setPlaylistThenBuddy: (on: boolean) => api.put<{ then_buddy: boolean }>(`${BASE}/playlists-settings`, { then_buddy: on }),
    openSlot,
    getSlot: (key: string) => api.get<SlotData>(`/api/chat/slots/${encodeURIComponent(key)}`),
    /** Answer one tool approval once: never Trust, which would approve every later call too. */
    approve: (key: string, requestId: string, action: 'approved' | 'rejected') =>
      api.post(`/api/chat/slots/${encodeURIComponent(key)}/approve`, { action, request_id: requestId }),
    stop: (key: string) => api.post(`/api/chat/slots/${encodeURIComponent(key)}/stop`),
    /**
     * Put *message* into the buddy's RUNNING turn, so it changes course now.
     * The page sends as the person, through the dashboard's own send route
     * (`POST /api/chat` with `steer`, App Kit "Host Sessions"); an app's backend
     * cannot steer. `steered` when the gateway put it in. Otherwise it went as a
     * turn of its own: `queued` behind the running one (`queueId` set when it can
     * still be taken back with {@link cancelQueued}), or, the turn having just
     * ended, started at once.
     */
    steer: (key: string, message: string) =>
      api.post<{ steered?: unknown; queued?: unknown; queue_id?: unknown }>('/api/chat?ws=1', { message, slot: key, steer: true })
        .then(r => ({
          steered: r?.steered === true,
          queued: r?.queued === true,
          queueId: typeof r?.queue_id === 'string' ? r.queue_id : '',
        })),
    /** Take a queued message back before it runs. False when it could not be (it already ran, or the call failed). */
    cancelQueued: (key: string, queueId: string) =>
      api.del(`/api/chat/slots/${encodeURIComponent(key)}/queue/${encodeURIComponent(queueId)}`).then(() => true, () => false),
    /** The DJ Bot's state, and its finished turns for the record. Null when the backend cannot say. */
    bot: () => api.get<BotInfo>(`${BASE}/bot`).catch(() => null),
    /** Make the DJ Bot: only ever on the person's own click. */
    makeBot: () => api.post<BotInfo>(`${BASE}/bot`),
    /**
     * Start one pick turn on the Bot. The turn's id, or null when the Bot cannot
     * take it (none, no grant, a refusal): the page then asks the chat.
     */
    botAsk: (message: string, before: BeforeLine[], after: number) =>
      api.post<{ turn_id: string }>(`${BASE}/bot/ask`, { message, before, after })
        .then(r => (typeof r?.turn_id === 'string' ? r.turn_id : null), () => null),
    botTurn: (id: string) => api.get<BotTurnRead>(`${BASE}/bot/turns/${encodeURIComponent(id)}`),
    botStop: (id: string) => api.del<{ stopped: boolean }>(`${BASE}/bot/turns/${encodeURIComponent(id)}`),
    /** The ready-mix schedule; null when the backend has none (an older app backend). */
    schedule: () => api.get<unknown>(`${BASE}/schedule`).then(readSchedule, () => null),
    /** Change the schedule; the whole schedule after it. Turning it on sends the browser's zone. */
    setSchedule: (patch: Partial<Pick<Schedule, 'on' | 'times' | 'days' | 'bell' | 'zone'>>) =>
      api.put<unknown>(`${BASE}/schedule`, patch).then(readSchedule),
    /** The one ready mix, or null. */
    readyMix: () => api.get<unknown>(`${BASE}/mixes/ready`).then(readMix, () => null),
    /** The card was on screen (opened), or, *played*, the person pressed Play. */
    mixSeen: (id: string, played = false) =>
      api.post(`${BASE}/mixes/${encodeURIComponent(id)}/seen`, played ? { played: true } : undefined).then(() => true, () => false),
    /** Skip this one. */
    mixDismiss: (id: string) => api.post(`${BASE}/mixes/${encodeURIComponent(id)}/dismiss`),
    /** Make one now: the schedule with the run going, or the backend's refusal. */
    runMix: () =>
      api.post<unknown>(`${BASE}/mixes/run`).then(
        r => ({ schedule: readSchedule(r), refused: null as MixRefusal | null }),
        e => {
          const refused = mixRefusal(e)
          if (!refused) throw e
          return { schedule: null as Schedule | null, refused }
        }),
    /** Send one turn through the backend; a refusal rejects. Returns the slot key the turn went to. */
    ask: async (message: string): Promise<string> => {
      const receipt = await api.post<{ key: string }>(`${BASE}/buddy/send`, { message }).catch(plainRefusal)
      return receipt.key
    },
  }
}

/**
 * Which reply is the slot's newest: how many replies the slot holds and the
 * newest one's text, or '' with none. A new reply word for word like the last
 * one still changes it, because the count grows. The slot read carries the
 * whole history (no `limit`), so the count only grows.
 */
export function replyMark(slot: SlotData | undefined): string {
  let n = 0
  for (const m of slot?.messages ?? []) {
    if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) n++
  }
  return n ? `${n}:${replySource(latestReply(slot))}` : ''
}

/** Whether the slot's newest reply is still the one *baseline* named when the turn went out. */
export function sameReply(baseline: string, slot: SlotData | undefined): boolean {
  // A page saved by 0.2.6 named the reply by its text alone.
  if (baseline && !baseline.includes(':')) return replySource(latestReply(slot)) === baseline
  return replyMark(slot) === baseline
}

/** The newest assistant reply in a slot, or ''. */
export function latestReply(slot: SlotData | undefined): string {
  const msgs = slot?.messages ?? []
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) return m.content
  }
  return ''
}
