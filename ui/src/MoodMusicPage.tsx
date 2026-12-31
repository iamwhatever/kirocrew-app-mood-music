/**
 * MoodMusicPage — talk to your music buddy, hear songs with the same feeling.
 *
 * The Listen tab is a conversation with the buddy (design §1.6). Its left
 * column is the buddy's record, always open: the person's words, every step
 * the buddy takes in plain words (searched, read a page, opened, clicked) and
 * the notes it writes on the way, its one or two sentences, and its picks as
 * song cards, newest at the bottom, with a status line that never names a
 * tool. Under it is the one box: a feeling ("this one makes me cry") and a
 * command ("next", "play Suzhou River") go in the same box and the same
 * conversation, and the buddy reads which it is. A command comes back as an
 * `action` the page runs with the player's own code. The player, the live view
 * and the queue sit beside it, and their buttons drive the browser tab directly,
 * never through the box. Moments and Memory are the other tabs.
 *
 * The page talks to the buddy through one app-owned chat slot (`api.ts`). The
 * App SDK gives an app bundle no slot push of its own (only `ChatEmbed` reads
 * it), so this page polls the slot while a turn runs. A finished reply's
 * `mood-music` block is read (`replyParse.ts`), every pick is looked up by the
 * backend (`/verify-picks`), and only what passed is queued and drawn.
 *
 * Songs play only in Kiro Crew's browser (`crewBrowser.ts`). A play goes to
 * the buddy as one request: it finds the song on its site in Kiro Crew's
 * browser and reports the steps that worked, which the app keeps per site and
 * sends back next time. A song picked while a turn runs is steered into that
 * turn (`api.ts` `steer`), so the buddy switches at once instead of after it.
 * Words typed in the box while a turn runs are steered in the same way and
 * marked "cut in"; words the turn did not take are never queued (`steerIn`).
 * Pause, seek and volume go straight to the tab. With
 * continuous play on, a song's end (read by this page's poll) wakes the buddy
 * once for the next song, and asks for more when the queue runs low. The
 * backend hears endings too, with the page closed (`backend/playback.py`): each
 * ending is claimed once through `/playback/ended`, so only one side wakes the
 * buddy, and the page follows a song the backend started. A host
 * without the seam, sites the owner has not approved, or a policy that turns the
 * browser off, show a note with what to do, and the play button stays off.
 *
 * Anything that needs the person shows here with a button (design §1.8): a
 * tool approval (allow once / don't), a missing chat-control grant, a failed
 * turn, a turn that went quiet, a lost connection, and a reply with nothing
 * playable left.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type UIEvent } from 'react'
import { ArrowDown, Bot, CalendarClock, CornerDownRight, ExternalLink, Headphones, MessageCircleQuestion, Play, Send, ShieldCheck, Square, TriangleAlert, Volume2, Waves, WifiOff } from 'lucide-react'
import { useAppApi, useChatLauncher, useNavigate } from '@kirocrew/app-sdk'
import { Btn, EmptyState, ErrorNotice, PageHeader, SegmentedControl } from '@kirocrew/app-sdk/ui'
import { t } from './i18n'
import { createMoodApi, grantCause, latestReply, replyMark, sameReply, type BeforeLine, type BotInfo, type GrantCause, type MoodState, type QueuedPick, type ReadyMix as Mix, type Schedule, type Verdict } from './api'
import ReadyMix, { type MixChange } from './ReadyMix'
import SchedulePanel, { lastNote, reasonHint } from './SchedulePanel'
import Banner from './Banner'
import BrowserControls from './BrowserControls'
import BrowserView from './BrowserView'
import BuddySteps from './BuddySteps'
import { APPROVE_PATH, endedBetween, hostBrowserView, readiness, stillEnded, useCrewBrowser } from './crewBrowser'
import type { BrowserMedia, BrowserMediaState } from '@kirocrew/app-sdk'
import MemoryTab from './MemoryTab'
import MomentsTab from './MomentsTab'
import MoodBackdrop from './MoodBackdrop'
import { MOOD_KEYS, moodLookFor, presetScene, type MoodKey, type MoodLook, type Scene } from './moods'
import NowPlaying from './NowPlaying'
import PlaylistsTab, { SaveQueueButton } from './PlaylistsTab'
import { REFILL_AT, REFILL_COUNT, buildMoreRequest, buildPlayRequest, buildRequest, memorySummary, type ExploreLevel, type Refill } from './request.prompt'
import { parseDjReply, replySource, type DjReply, type ReplyAction } from './replyParse'
import { usePrefersReducedMotion } from './reducedMotion'
import { CARD_STYLE } from './cardStyle'
import SitesTab from './SitesTab'
import { promptSites, useSites } from './sites'
import { PLAY_RECIPE, gateOf, hintFor, hostRunRecipe, playByRecipe, probeRecipes, SETTLE_MS, type RecipeGate, type RecipeTry } from './recipes'
import type { PickSource } from './replyParse'
import SongCard from './SongCard'
import { activityKey, beforeLines, buddyStatus, conversation, liveSteps, pendingApproval, steerRequeued, turnError, withBotTurns, type BuddyStatus } from './turnState'
import { loadView, saveView, type PageView, type SavedPending, type Tab } from './pageMemory'

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : typeof e === 'string' ? e : '')

type Kind = 'say' | 'answer' | 'more' | 'follow'

/** Poll cadence while a ready mix is being made (Make one now). */
export const MIX_POLL_MS = 3000
/** While the page is visible, read the ready mix and the schedule again this often (check-mm2 LOW-2). */
export const MIX_REFRESH_MS = 60_000
/** This browser's memory of the ready mix already played or changed, and of "No thanks" to the schedule line. */
export const MIX_DONE_KEY = 'mood-music:mix-done'
export const INVITE_KEY = 'mood-music:schedule-invite'

const readLocal = (key: string): string => { try { return window.localStorage.getItem(key) ?? '' } catch { return '' } }
const writeLocal = (key: string, value: string) => { try { window.localStorage.setItem(key, value) } catch { /* private mode */ } }

/** Poll cadence while the buddy works. */
export const POLL_MS = 1000
/** How many state reads the page makes, one per POLL_MS, waiting for a song the backend started. */
export const FOLLOW_READS = 120
/** No new activity for this long: the page says the buddy may be stuck (design §1.8). */
export const STUCK_MS = 2 * 60_000
/** How many times the page tries to tell the backend which song plays. */
export const PLAYBACK_TRIES = 3
/** Readings of the tab playing after the person's pause, this long after it, mean they played it on the site. */
export const RESUME_GRACE_MS = 3000
/** Failed reads for this long: the page says it cannot reach Kiro Crew. */
export const OFFLINE_MS = 10_000

/** A turn out to the buddy. `memoryIds`: memory items the request carried, marked used if its picks land. */
type Pending = SavedPending

const MOOD_LABELS = {
  calm: 'page.mood_calm',
  sad: 'page.mood_sad',
  happy: 'page.mood_happy',
  missing: 'page.mood_missing',
  fired: 'page.mood_fired',
} as const satisfies Record<MoodKey, string>

const moodLabel = (key: MoodKey) => t(MOOD_LABELS[key])

/**
 * The Listen tab uses the page's whole width. Wide enough, it is two columns:
 * the chat on the left, and on the right the buddy's browser on top with the
 * player and the queue under it. The page itself does not scroll: on the left
 * the record scrolls, on the right only the queue does (never the column around
 * it, so the queue's last row is never pushed below the window). On a wide right
 * column the player and the queue sit side by side. A window too short for all
 * of it, and a narrow page (one column), scroll as one with no inner queue
 * scroll. Container queries, so the layout follows the page's own size (the
 * Crew sidebar takes part of the window), not the window's.
 */
export const SPLIT_CSS = `
.mm-root { container: mm-page / inline-size; }
.mm-listen { display: grid; gap: 1.25rem; grid-template-columns: minmax(0, 1fr); align-items: start; width: 100%; max-width: 1760px; margin: 0 auto; }
.mm-player { container-type: inline-size; }
.mm-deck { display: grid; gap: 1rem; grid-template-columns: minmax(0, 1fr); align-items: start; }
/* The live view: tall enough to watch, short enough to leave the player and queue in view. */
.mm-view-body { display: flex; flex-direction: column; height: clamp(14rem, 42vh, 30rem); }
.mm-view-body > * { flex: 1; min-height: 0; }
/* The queue: rows that wrap rather than cut off. One column: the page scrolls, the queue does not. */
.mm-queue-list { padding-right: 0.25rem; }
.mm-queue-num { flex: none; width: 1.25rem; padding-top: 0.125rem; display: inline-flex; justify-content: center; }
.mm-clamp2 { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere; }
/* The buddy's record scrolls on its own. No scroll anchoring: the page itself follows new rows. */
.mm-record { overflow-y: auto; overscroll-behavior: contain; overflow-anchor: none; min-height: 14rem; max-height: min(60vh, 36rem); }
/* A new row rises in; a press gives at once. Transform and opacity only. */
@keyframes mm-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
.mm-row, .mm-step { animation: mm-in 220ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }
.mm-press { transition: transform 100ms ease-out, background-color 150ms ease-out; }
.mm-press:active { transform: scale(0.97); }
/* A turn's folded steps: the chevron turns as the row opens. */
.mm-chevron { transition: transform 150ms ease-out; }
.mm-chevron[data-open="true"] { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) {
  .mm-row, .mm-step { animation: none; }
  .mm-press, .mm-press:active { transition: none; transform: none; }
  .mm-chevron { transition: none; }
}
/* The Sites tab: the list, then adding and how it works; side by side when wide. */
.mm-sites { display: grid; gap: 1rem; grid-template-columns: minmax(0, 1fr); align-items: start; }
@container mm-page (min-width: 860px) {
  .mm-sites { grid-template-columns: minmax(0, 7fr) minmax(280px, 5fr); }
  div.mm-scroll.mm-split { overflow: hidden; display: flex; flex-direction: column; padding-bottom: 0; }
  .mm-split > .mm-listen { flex: 1; min-height: 0; grid-template-columns: minmax(320px, 5fr) minmax(0, 7fr); align-items: stretch; }
  /* The left column holds still: the record fills it and scrolls, the box stays at its foot. */
  .mm-col { min-height: 0; overflow: hidden; padding-bottom: 1.5rem; }
  .mm-record-card { flex: 1; }
  .mm-record { flex: 1; min-height: 0; max-height: none; }
  /* The right column holds still and fills the height. Only the queue scrolls: the
     player keeps its own height, the live view gives way first, the queue takes the rest. */
  .mm-split > .mm-listen { grid-template-rows: minmax(0, 1fr); container: mm-cols / size; }
  .mm-player { min-height: 0; overflow: hidden; padding-bottom: 1.5rem; }
  .mm-view { flex: 0 1 auto; min-height: 0; }
  .mm-view-open { min-height: 9rem; }
  .mm-view .mm-view-body { height: auto; flex: 0 1 clamp(14rem, 42vh, 30rem); min-height: 0; }
  .mm-deck { flex: 1 1 0; grid-template-rows: auto minmax(0, 1fr); align-items: stretch; }
  .mm-deck > :first-child { align-self: start; }
  .mm-upnext { min-height: 0; }
  /* contain: size keeps the rows from stretching the column; the list fills what is left. */
  .mm-queue-list { flex: 1 1 0; min-height: 10rem; overflow-y: auto; overscroll-behavior: contain; contain: size; }
}
/* Columns too short to hold the player, a 10rem queue and (when open) the smallest
   live view: the right column scrolls as one and the queue shows every row, so
   there is still one scroll. Hiding the live view lowers the bar.
   shortcut: 48rem / 42rem assume a now-playing card of about 24rem; raise them if
   that card grows. */
@container mm-cols (max-height: 48rem) {
  .mm-player.mm-player-view { overflow-y: auto; overflow-anchor: none; }
  .mm-player-view .mm-view, .mm-player-view .mm-deck { flex: none; }
  .mm-player-view .mm-view .mm-view-body { flex: none; height: clamp(14rem, 42vh, 30rem); }
  .mm-player-view .mm-queue-list { flex: none; min-height: 0; overflow: visible; contain: none; }
}
@container mm-cols (max-height: 42rem) {
  .mm-player { overflow-y: auto; overflow-anchor: none; }
  .mm-view, .mm-deck { flex: none; }
  .mm-queue-list { flex: none; min-height: 0; overflow: visible; contain: none; }
}
@container (min-width: 720px) {
  .mm-deck { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); }
}
`

/** Whether the tab still has a song on (playing or paused mid-way); unknown until a reading says otherwise. */
const songOn = (b: BrowserMedia) => (b.media ? !stillEnded(b.media) : b.error !== 'no_tab' && b.error !== 'no_media')

/** A refill that keeps fewer new songs than this, after its repeats were dropped, asks once for more. */
export const MIN_NEW = 2

/** How many picks to ask for in place of a refill's repeats; 0 for none (`needs_more` in the backend). */
export function needsMore(kept: number, dropped: Record<string, number>): number {
  return dropped.recent && kept < MIN_NEW ? REFILL_COUNT - kept : 0
}

/** What a refill request lists: the queue (its last arc is where it holds) and the songs played lately. */
const refillOf = (queue: QueuedPick[], state: MoodState | undefined): Refill => ({
  moodTags: state?.moments?.[0]?.tags ?? [],
  queued: queue.map(p => ({ title: p.title, artist: p.artist, arc: p.arc })),
  played: state?.played ?? [],
})

const songKey = (title = '', artist = '') => `${title.trim().toLowerCase()}|${artist.trim().toLowerCase()}`

function statusText(s: BuddyStatus): string {
  switch (s.phase) {
    case 'searching': return t('chat.status_searching', { count: s.searches })
    case 'reading': return t('chat.status_reading', { count: s.pages })
    case 'writing': return t('chat.status_writing')
    case 'checking': return t('chat.status_checking')
    case 'playing': return t('chat.status_playing')
    default: return t('chat.status_thinking')
  }
}

const GRANT_STEPS: Record<GrantCause | 'other', string> = {
  not_declared: 'chat.grant_not_declared',
  consent_pending: 'chat.grant_consent',
  disabled: 'chat.grant_disabled',
  unavailable: 'chat.grant_unavailable',
  other: 'chat.grant_consent',
}

export default function MoodMusicPage() {
  const reduceMotion = usePrefersReducedMotion()
  const appApi = useAppApi()
  const moodApi = useMemo(() => createMoodApi(appApi), [appApi])
  const { openChat } = useChatLauncher()
  const navigate = useNavigate()
  // Where the buddy may browse (Kiro Crew's list, level 13); null on an older host.
  const sites = useSites()
  // Where the person was when they last left the page (`pageMemory.ts`).
  const [saved] = useState(loadView)
  const [tab, setTab] = useState<Tab>(saved?.tab ?? 'listen')
  const [state, setState] = useState<MoodState | undefined>()
  // Kept in state so the full record repaints when the slot opens.
  const [slotKey, setSlotKey] = useState<string | null>(null)
  const [stayOnly, setStayOnly] = useState(saved?.stayOnly ?? false)
  const [slot, setSlot] = useState<import('./api').SlotData | undefined>()
  const [text, setText] = useState(saved?.text ?? '')
  const [chip, setChip] = useState<MoodKey | null>(saved?.chip ?? null)
  // A player command the buddy read from the box, run once the turn is over.
  const [action, setAction] = useState<{ kind: ReplyAction; pickId?: string } | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  // The backdrop scene: a chip's preset, or the one the buddy chose on a big mood shift.
  const [scene, setScene] = useState<Scene>(saved?.scene ?? presetScene('neutral'))
  const [currentId, setCurrentId] = useState<string | null>(saved?.currentId ?? null)
  const [motionPaused, setMotionPaused] = useState(false)
  const [pending, setPending] = useState<Pending | null>(null)
  const [checking, setChecking] = useState(false)
  const [stuck, setStuck] = useState(false)
  const [offline, setOffline] = useState(false)
  const [grant, setGrant] = useState<GrantCause | 'other' | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [turnFailed, setTurnFailed] = useState('')
  // The DJ Bot (`backend/bot.py`): null until read, or when the backend cannot say.
  const [botInfo, setBotInfo] = useState<BotInfo | null>(null)
  const botRef = useRef(botInfo)
  botRef.current = botInfo
  const [makingBot, setMakingBot] = useState(false)
  const [botError, setBotError] = useState('')
  // Ready mixes (design-mm T2): the schedule, the one ready mix, and whether the panel is open.
  const [schedule, setSchedule] = useState<Schedule | null>(null)
  const [mix, setMix] = useState<Mix | null>(null)
  const [mixDone, setMixDone] = useState(() => readLocal(MIX_DONE_KEY))
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [inviteHidden, setInviteHidden] = useState(() => readLocal(INVITE_KEY) === 'no')
  // The ready mix as the earlier conversation of a change chip's Bot turn.
  const extraBeforeRef = useRef<BeforeLine[]>([])
  // A change chip's turn out: the mix it changes, that mix as `before`, the bare
  // request, and the message last sent for it (the request, or in the chat the
  // request with the mix). The mix is done only once that turn's list lands
  // (check-mm2 MED-2). A resend starts from `message`, so the mix goes once (check-mm2b LOW-1).
  const mixChangeRef = useRef<{ id: string; before: BeforeLine[]; message: string; sent: string } | null>(null)
  const [changingMix, setChangingMix] = useState('')
  const [droppedAll, setDroppedAll] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  const [dismissedRemember, setDismissedRemember] = useState('')
  // The song the Crew Browser tab plays, and the one whose end already woke the buddy.
  const [browserPick, setBrowserPick] = useState<string | null>(saved?.browserPick ?? null)
  const [endedFor, setEndedFor] = useState<string | null>(saved?.endedFor ?? null)
  const endedForRef = useRef(endedFor)
  // The song still playing in the tab after the buddy replaced the list it came
  // from: it is in no queue now, so the page keeps it to show until it ends.
  const [held, setHeld] = useState<QueuedPick | null>(saved?.held ?? null)
  const browserPickRef = useRef(browserPick)
  browserPickRef.current = browserPick
  // Set by the person's pause: no song end wakes the buddy until they press play.
  const stoppedRef = useRef(false)
  // Set once the saved view is applied; nothing is saved before, so a page
  // still loading never writes its empty first frame over it.
  const [restored, setRestored] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const recordRef = useRef<HTMLDivElement>(null)
  const scrollTopRef = useRef(saved?.scroll ?? 0)
  const recordScrollRef = useRef(saved?.recordScroll ?? 0)
  // The record follows new rows while the person is at its bottom; scrolled up, it stays put.
  const stickRef = useRef(true)
  const [atBottom, setAtBottom] = useState(true)
  const slotRef = useRef<string | null>(null)
  const momentRef = useRef<string>('')
  // The last request sent, so a reply the page could not use can be asked again.
  const lastAskRef = useRef<string>('')
  const lastShownRef = useRef<string>('')
  // Whether that request was a pick request (the DJ Bot's, once made).
  const lastViaBotRef = useRef(false)
  // Memory ids behind the queue on screen; marked used once its picks land.
  const queueMemoryRef = useRef<string[]>([])
  const chipRef = useRef<MoodKey | null>(null)
  chipRef.current = chip

  const refresh = useCallback(async () => { setState(await moodApi.state()) }, [moodApi])

  useEffect(() => {
    let live = true
    void moodApi.bot().then(b => { if (live) setBotInfo(b) })
    moodApi.state().then(async s => {
      if (!live) return
      setState(s)
      // "Stay only" is kept with the backend, so a refill with the page closed
      // follows it. One set before it was kept there is handed over once.
      const stored = s.settings?.stay_only
      if (typeof stored === 'boolean') setStayOnly(stored)
      else if (saved?.stayOnly) void moodApi.setSettings({ stay_only: true }).catch(() => undefined)
      // Someone who talked to the buddy before sees that conversation again:
      // the slot holds it, so it is read back, not kept a second time.
      const out = saved?.pending
      if (s.last_source || s.moments.length || saved?.slotKey || out) {
        const { key } = await moodApi.openSlot()
        if (!live) return
        slotRef.current = key
        setSlotKey(key)
        const read = await moodApi.getSlot(key).catch(() => undefined)
        if (!live) return
        setSlot(read)
        // A turn still out when the person left: wait on it again, so its live
        // status shows and its reply is read. One whose reply the page already
        // queued, or that ended with nothing new, is over. One sent to another
        // chat (the listed one, before the move to the hidden chat) is not read here.
        if (out?.bot) {
          // A pick turn out on the DJ Bot: read it again (a lost one is asked of the chat).
          momentRef.current = out.momentId
          setPending(out)
        } else if (out && (!saved?.slotKey || saved.slotKey === key)) {
          const source = replySource(latestReply(read))
          if (!read || read.running || turnError(read) || (!sameReply(out.baseline, read) && source !== s.last_source)) {
            momentRef.current = out.momentId
            setPending(out)
          }
        }
      }
      setRestored(true)
    }).catch(e => { if (live) setError(errMessage(e) || 'load_failed') })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moodApi])

  const view: PageView = { tab, text, chip, stayOnly, scene, currentId, slotKey, scroll: 0, pending, browserPick, endedFor, held }
  const viewRef = useRef(view)
  viewRef.current = view
  const persist = useCallback(() => {
    if (restored) saveView({ ...viewRef.current, scroll: scrollTopRef.current, recordScroll: recordScrollRef.current })
  }, [restored])
  const onScrolled = (e: UIEvent<HTMLElement>) => {
    // Only the page's own scroll: the record's scroll events bubble up here too.
    if (e.target !== e.currentTarget) return
    scrollTopRef.current = e.currentTarget.scrollTop
    persist()
  }
  /** Whether *el* is scrolled to (near) its bottom. */
  const nearBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 32
  const onRecordScrolled = (e: UIEvent<HTMLElement>) => {
    const el = e.currentTarget
    // Moving up is the person reading back; reaching the bottom follows again.
    // A smooth scroll on its way down changes neither.
    if (nearBottom(el)) stickRef.current = true
    else if (el.scrollTop < recordScrollRef.current) stickRef.current = false
    recordScrollRef.current = el.scrollTop
    setAtBottom(stickRef.current)
    persist()
  }
  useEffect(persist, [persist, tab, text, chip, stayOnly, scene, currentId, slotKey, pending, browserPick, endedFor, held])

  // Back where they were on the page, once what it shows is drawn again.
  useEffect(() => {
    if (!restored) return
    if (scrollTopRef.current && scrollRef.current) scrollRef.current.scrollTop = scrollTopRef.current
    const record = recordRef.current
    if (record && recordScrollRef.current) {
      record.scrollTop = recordScrollRef.current
      stickRef.current = nearBottom(record)
      setAtBottom(stickRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restored])

  const queue = state?.queue ?? []
  const queueRef = useRef(queue)
  queueRef.current = queue
  // A new song in the tab ends the old list's song.
  useEffect(() => {
    if (held && browserPick !== held.id) setHeld(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browserPick])
  const explore: ExploreLevel = state?.settings?.explore ?? 'balanced'
  const viewOpen = state?.settings?.view_open ?? true
  // The host's live view of the buddy's tab (level 11); absent on an older host.
  // No `stayLive`: like a chat's browser card, the view folds to the host's done
  // card with a "Show the live page" button when the buddy's turn ends. Kept live,
  // the host reopens the stream once per turn and can hang on "Waiting for the
  // first picture" with no retry; one click on the button streams the tab again.
  const HostView = hostBrowserView()
  const continuous = state?.settings?.continuous ?? true
  // The Crew Browser player. Polled from the first play request on, so the page
  // sees the song in the tab even when the buddy's reply could not be read; read
  // once otherwise, which is how the page learns whether it can play here at all.
  const onEndedRef = useRef<() => void>(() => undefined)
  const crew = useCrewBrowser(slotKey ?? '', !!browserPick || !!pending?.play, () => onEndedRef.current())
  const crewMediaRef = useRef(crew.media)
  crewMediaRef.current = crew.media
  const crewRef = useRef(crew)
  crewRef.current = crew
  const browserReady = readiness(crew)
  // `unknown` (no answer about this chat yet) still lets a play go out: the buddy
  // then says what went wrong, so nothing waits in silence.
  const browserMode = browserReady === 'ready' || browserReady === 'unknown'
  // Browser recipes (level 15, `recipes.ts`): what the last answer said about them.
  // The ref is read by a play started in the same tick as the answer.
  const [recipeGate, setRecipeGate] = useState<RecipeGate>('unknown')
  const recipeGateRef = useRef(recipeGate)
  const noteRecipe = (tried: RecipeTry) => {
    if (tried.code === 'no_recipe') return
    const gate = gateOf(tried)
    if (gate === 'unknown') return
    recipeGateRef.current = gate
    setRecipeGate(gate)
  }
  /** The tab's media now, read fresh (not the last poll). */
  const readMedia = async (): Promise<BrowserMediaState | null> => {
    const key = slotRef.current
    if (!key) return null
    const answer = await appApi.get<{ ok?: boolean; media?: BrowserMediaState }>(`/api/browser/media?session_key=${encodeURIComponent(key)}`)
    return answer?.ok && answer.media ? answer.media : null
  }
  /**
   * Press play on the song in the tab: the site's play recipe first, checked by a
   * fresh read; the media route's own play when there is no recipe or it did not
   * work (what 0.2.20 did). True when the recipe started it.
   */
  const playInTab = async (source: PickSource | undefined): Promise<boolean> => {
    const media = crewRef.current
    if (hostRunRecipe(media) && source && PLAY_RECIPE[source]) {
      const tried = await playByRecipe(media, source, readMedia)
      noteRecipe(tried)
      if (tried.ok) {
        void media.refresh()
        return true
      }
    }
    await media.play()
    return false
  }
  const tabSource = (): PickSource | undefined =>
    (queueRef.current.find(p => p.id === browserPickRef.current) ?? (held?.id === browserPickRef.current ? held : null))?.source

  const saveSettings = (patch: Partial<NonNullable<MoodState['settings']>>) => {
    setState(s => (s ? { ...s, settings: { ...s.settings, ...patch } } : s))
    void moodApi.setSettings(patch).catch(e => setError(errMessage(e) || 'unknown'))
  }
  // The tab still plays a song from a list since replaced: it stays the one
  // playing, and no new pick is marked playing until it really starts.
  const playingOld = !!browserPick && !queue.some(p => p.id === browserPick) && songOn(crew)
  const heldNow = playingOld && held?.id === browserPick ? held : null
  const current = queue.find(p => p.id === currentId)
    ?? heldNow
    ?? (playingOld ? null : queue.find(p => p.feedback !== 'skipped') ?? null)
  const knownSongs = useMemo(
    () => new Set((state?.memory ?? []).filter(m => m.kind === 'known').map(m => songKey(m.title, m.artist))),
    [state?.memory],
  )

  /**
   * Send one turn to the buddy and start waiting for its reply. *viaBot*: a pick
   * request, which goes to the DJ Bot once the person made it; when the Bot cannot
   * take it, it goes to the chat as before.
   */
  const ask = useCallback(async (message: string, shown: string, memoryIds: string[], play?: Pending['play'], say?: boolean, more?: Pending['more'], viaBot?: boolean) => {
    lastViaBotRef.current = !!viaBot
    const bot = botRef.current
    if (viaBot && bot?.state === 'ready') {
      const read = slotRef.current ? await moodApi.getSlot(slotRef.current).catch(() => undefined) : undefined
      // A Bot turn starts fresh: it gets the newest lines of the conversation the page shows.
      const extra = extraBeforeRef.current
      const before = [...beforeLines(conversation(withBotTurns(read, bot.turns))), ...extra]
      // The mix stays in extraBeforeRef until the Bot took the turn: a turn it
      // refuses goes to the chat below, with the mix in the message.
      const id = await moodApi.botAsk(message, before, read?.messages?.length ?? 0)
        .catch((e: unknown) => { extraBeforeRef.current = []; throw e })
      if (id) {
        extraBeforeRef.current = []
        if (extra.length && mixChangeRef.current) mixChangeRef.current = { ...mixChangeRef.current, message, sent: message }
        lastAskRef.current = message
        lastShownRef.current = shown
        setPending({ momentId: momentRef.current, baseline: '', memoryIds, text: shown, ...(say ? { say } : {}), bot: id })
        stickRef.current = true
        setAtBottom(true)
        return
      }
    }
    if (extraBeforeRef.current.length) {
      // A change turn the Bot could not take goes to the chat, which takes no
      // `before`: the mix goes in the message instead.
      const extra = extraBeforeRef.current
      extraBeforeRef.current = []
      const bare = message
      message = `${message}\n\n${extra.map(l => l.text).join('\n')}`
      if (mixChangeRef.current) mixChangeRef.current = { ...mixChangeRef.current, message: bare, sent: message }
    }
    const known = slotRef.current ?? (await moodApi.openSlot()).key
    // The reply already in the slot, so the poll waits for a NEW one.
    const before = await moodApi.getSlot(known).catch(() => undefined)
    lastAskRef.current = message
    lastShownRef.current = shown
    const key = await moodApi.ask(message)
    slotRef.current = key
    setSlotKey(key)
    setPending({ momentId: momentRef.current, baseline: replyMark(before), memoryIds, text: shown, ...(play ? { play } : {}), ...(say ? { say } : {}), ...(more ? { more } : {}) })
    // What the person just sent shows at the bottom of the record.
    stickRef.current = true
    setAtBottom(true)
  }, [moodApi])
  const pendingRef = useRef(pending)
  pendingRef.current = pending

  /**
   * Wake the buddy to play *pick* in Kiro Crew's browser. Asks for more songs too
   * when at most {@link REFILL_AT} would be left after it. A turn already out wins:
   * nothing is sent, so two turns never share the chat.
   */
  const askPlay = async (pick: QueuedPick, why: 'start' | 'ended') => {
    if (pendingRef.current) return
    // Nothing in the tab yet: one cheap recipe call says whether recipes are on.
    if (recipeGateRef.current === 'unknown' && slotRef.current && crewRef.current.error === 'no_tab' && hostRunRecipe(crewRef.current)) {
      const gate = await probeRecipes(crewRef.current)
      if (gate !== 'unknown') {
        recipeGateRef.current = gate
        setRecipeGate(gate)
      }
      if (pendingRef.current) return
    }
    // Recipes worked here: the buddy only opens the song, and the page presses play.
    const pagePlays = recipeGateRef.current === 'ok' && !!PLAY_RECIPE[pick.source] && !!hostRunRecipe(crewRef.current)
    const playable = queue.filter(p => p.feedback !== 'skipped')
    const after = playable.slice(playable.findIndex(p => p.id === pick.id) + 1)
    let refill = after.length <= REFILL_AT
    if (refill) {
      // A saved playlist playing: its next part comes first, and the buddy is
      // asked for more only once it ran out and the person allowed it.
      const part = await (async () => moodApi.playlistNext(pick.id))().catch(() => null)
      if (part?.active) {
        refill = part.ask_buddy
        if (part.added) setState(await moodApi.state())
      }
    }
    const { ids } = memorySummary(state?.memory ?? [])
    const message = buildPlayRequest({
      song: pick,
      steps: state?.play_steps?.[pick.source]?.steps ?? [],
      why,
      refill: refill ? refillOf(queue, state) : null,
      state,
      explore,
      stayOnly,
      sites: promptSites(sites),
      pagePlays,
    })
    const queueGen = state?.queue_gen
    await ask(message, pick.artist ? `"${pick.title}" - ${pick.artist}` : `"${pick.title}"`, refill ? ids : [], {
      pickId: pick.id, site: pick.source, refill, ...(typeof queueGen === 'number' ? { queueGen } : {}),
      ...(pagePlays ? { pagePlays } : {}),
    })
  }
  const askPlayRef = useRef(askPlay)
  askPlayRef.current = askPlay

  const run = useCallback(async (work: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    setTurnFailed('')
    setNotice(null)
    setStuck(false)
    try {
      await work()
    } catch (e) {
      setError(errMessage(e) || 'unknown')
      setPending(null)
    } finally {
      setBusy(false)
    }
  }, [])

  /**
   * Send the person's words. While the buddy works they go INTO its running
   * turn (`steerIn`); otherwise as a turn of their own. `sent` runs once they
   * are in, so words that did not get in stay where they were typed.
   */
  const send = (kind: Kind, words: string, sent?: () => void) => {
    // A Bot turn takes no steer: words wait in the box until its picks are in.
    if (!words || pending?.bot) return
    if (pending) {
      void steerIn(kind, words).then(ok => { if (ok) sent?.() })
      return
    }
    if (busy) return
    sent?.()
    // A box message keeps its moment only once its picks land (a command is no moment).
    momentRef.current = ''
    void run(async () => {
      // Examples from the moods closest to these words; the state the page has when that fails.
      const fresh = kind === 'answer' ? null : await moodApi.near(words)
      if (fresh) setState(fresh)
      const asked = fresh ?? state
      const { ids } = memorySummary(asked?.memory ?? [], asked?.profile)
      const nowPlaying = current ? { title: current.title, artist: current.artist } : null
      await ask(buildRequest({ kind, text: words, state: asked, explore, stayOnly, nowPlaying }), words, ids, undefined, kind === 'say', undefined, true)
    })
  }

  /**
   * The one box. While the buddy's question is open, what is typed answers it;
   * otherwise it is a message the buddy reads as a feeling or a command. A
   * chip, or words that name a mood, set its scene now; other words keep it.
   */
  const submitBox = (e: FormEvent) => {
    e.preventDefault()
    const typed = text.trim()
    if (!typed || !canSend) return
    if (openQuestion) {
      send('answer', typed, () => setText(''))
    } else {
      const look: MoodLook = chip && typed.startsWith(moodLabel(chip)) ? chip : moodLookFor([typed])
      send('say', typed, () => {
        if (look !== 'neutral') setScene(presetScene(look))
        setText('')
      })
    }
  }

  /** A chip puts its mood at the start of the box, in place of another chip's, and leaves the rest typed. */
  const pickChip = (key: MoodKey) => {
    let rest = text.trim()
    for (const k of MOOD_KEYS) {
      const label = moodLabel(k)
      if (rest.startsWith(label)) { rest = rest.slice(label.length).replace(/^[\s:：,，]+/, ''); break }
    }
    setChip(key)
    setText(rest ? `${moodLabel(key)}: ${rest}` : moodLabel(key))
    inputRef.current?.focus()
  }

  const moreLike = (pick: QueuedPick) => send('more', pick.artist ? `"${pick.title}" - ${pick.artist}` : `"${pick.title}"`)

  const stop = () => {
    if (pending?.bot) {
      setPending(p => (p ? { ...p, stopped: true } : p))
      void moodApi.botStop(pending.bot).catch(() => undefined)
      return
    }
    const key = slotRef.current
    if (!key || !pending) return
    setPending(p => (p ? { ...p, stopped: true } : p))
    void moodApi.stop(key).catch(e => setError(errMessage(e) || 'stop_failed'))
  }

  const readNow = useCallback(async () => {
    const key = slotRef.current
    if (!key) return
    try {
      setSlot(await moodApi.getSlot(key))
      setOffline(false)
    } catch {
      setOffline(true)
    }
  }, [moodApi])

  // Poll the slot while a turn is out. A turn parked on an approval is waiting
  // on the person, not stuck; any other turn with no new activity for STUCK_MS
  // shows the stuck banner, and keeps being read in case it moves again.
  useEffect(() => {
    if (!pending) return
    let live = true
    let lastKey = ''
    let lastMove = Date.now()
    let failingSince = 0
    const timer = setInterval(async () => {
      if (pending.bot) {
        if (!live) return
        let turn
        try {
          turn = await moodApi.botTurn(pending.bot)
          failingSince = 0
          setOffline(false)
        } catch {
          if (!failingSince) failingSince = Date.now()
          if (Date.now() - failingSince > OFFLINE_MS) setOffline(true)
          return
        }
        if (!live || turn.status === 'running') return
        live = false
        setPending(null)
        setStuck(false)
        if (pending.stopped || turn.status === 'cancelled') { setNotice(t('chat.stopped')); return }
        if (turn.status !== 'done' || !turn.reply) {
          // Timed out, refused or lost: the same request goes to the chat, as without a Bot.
          // A turn lost across a reload or a restart: the backend kept its request.
          const asked = turn.message || lastAskRef.current
          if (!asked) { setError(turn.reason || 'unknown'); return }
          // A change chip's turn: the chat gets the bare request with the mix once.
          const change = mixChangeRef.current
          const changing = !!change && change.sent === asked
          if (changing && change) extraBeforeRef.current = change.before
          const again = changing && change ? change.message : asked
          void run(() => ask(again, pending.text, pending.memoryIds, undefined, pending.say))
          return
        }
        const fresh = await moodApi.bot()
        if (fresh) setBotInfo(fresh)
        await applyPicks(pending, parseDjReply(turn.reply), replySource(turn.reply))
        return
      }
      const key = slotRef.current
      if (!key || !live) return
      let read
      try {
        read = await moodApi.getSlot(key)
        failingSince = 0
        setOffline(false)
      } catch {
        if (!failingSince) failingSince = Date.now()
        if (Date.now() - failingSince > OFFLINE_MS) setOffline(true)
        return
      }
      if (!live) return
      setSlot(read)
      const moved = activityKey(read)
      if (moved !== lastKey || pendingApproval(read)) {
        lastKey = moved
        lastMove = Date.now()
        setStuck(false)
      } else if (Date.now() - lastMove > STUCK_MS) {
        setStuck(true)
      }
      if (read.running) return
      const reply = latestReply(read)
      const source = replySource(reply)
      const failed = turnError(read)
      // A NEW reply ends the turn, even one word for word like the last.
      const fresh = !!reply && !sameReply(pending.baseline, read)
      if (!failed && !fresh && !pending.stopped) return
      live = false
      // Steered words the turn ended without reading run as their own turn:
      // this reply is the turn's own, and the page waits on theirs next.
      const requeued = pending.steered && steerRequeued(read, pending.text)
      const turn: Pending = requeued ? { ...pending, say: undefined, steered: undefined } : pending
      // A song picked, or words sent, during this turn that ran as a turn of its own runs next: wait on that turn.
      const next = pending.stopped ? null
        : requeued ? { momentId: '', memoryIds: pending.memoryIds, text: pending.text, say: pending.say }
          : nextRef.current
      nextRef.current = null
      setPending(next ? { ...next, baseline: replyMark(read) } : null)
      setStuck(false)
      if (pending.stopped) { setNotice(t('chat.stopped')); return }
      if (failed && !fresh) { setTurnFailed(failed); return }
      const parsed = parseDjReply(reply)
      if (turn.play) {
        if (!turn.steered) { await afterPlay(turn.play, parsed, source, !next); return }
        // Words steered into a play: the play's own result is kept, then the reply is read like theirs.
        if (parsed?.play) await afterPlay(turn.play, { ...parsed, picks: [] }, source)
      }
      if (turn.more) {
        // Picks in place of a refill's repeats: added after the queue, and never asked for again.
        if (parsed?.picks.length) await addRefill(parsed, source, turn.more.queueGen)
        return
      }
      await applyPicks(turn, parsed, source)
    }, POLL_MS)
    return () => { live = false; clearInterval(timer) }
  }, [pending, moodApi])

  /**
   * A reply's picks, from the chat or the DJ Bot: its scene, a player command, or
   * picks checked and queued as the new list.
   */
  async function applyPicks(turn: Pending, parsed: DjReply | null, source: string) {
    if (!parsed) { setError('unreadable'); return }
    if (parsed.scene) {
      // The buddy marked a big mood shift: its scene replaces the current one.
      setScene(parsed.scene)
    } else {
      // No scene: keep the one on screen. Only the resting scene still follows the tags.
      const tagLook = moodLookFor(parsed.moodTags)
      if (!chipRef.current && tagLook !== 'neutral') setScene(s => (s.source === 'neutral' ? presetScene(tagLook) : s))
    }
    if (parsed.picks.length === 0) {
      // A player command from the box: the page runs it once this turn is over.
      if (parsed.action && parsed.action !== 'play') { setAction({ kind: parsed.action }); return }
      // A question, or the buddy saying it found nothing good enough (with
      // follow-ups), is an answer the conversation already shows.
      if (!parsed.question && !parsed.followUps.length) {
        if (parsed.dropped > 0) { setDroppedAll(parsed.dropped); setError('all_dropped') }
        else setError('unreadable')
      }
      return
    }
    setChecking(true)
    try {
      // A song the person named in their own words may come back, even one played lately.
      const checked = await moodApi.verifyPicks(parsed.picks, turn.say ? turn.text : undefined, !!turn.bot)
      const dropped = parsed.dropped + Object.values(checked.dropped).reduce((a, b) => a + b, 0)
      const recent = checked.dropped.recent ?? 0
      if (checked.picks.length === 0) { setDroppedAll(dropped); setError(recent === dropped ? 'all_recent' : 'all_dropped'); return }
      const notes = [
        ...(dropped > recent ? [t('page.dropped', { count: dropped - recent })] : []),
        ...(recent ? [t('page.dropped_recent', { count: recent })] : []),
      ]
      if (notes.length) setNotice(notes.join(' · '))
      // A box message that brought songs was a feeling worth keeping as a moment.
      const momentId = turn.say ? (await moodApi.addMoment(turn.text)).id : turn.momentId
      // The song in the tab plays on through a new list: it stays the current
      // one, kept aside, and its end moves on to the new list's first pick.
      const playing = browserPickRef.current
      const before = queueRef.current.find(p => p.id === playing)
      const playsOn = !!playing && (songOn(crewRef.current) || playing === turn.play?.pickId)
      const { queue: next } = await moodApi.setQueue({
        source, moment_id: momentId || undefined, mood_tags: parsed.moodTags, picks: checked.picks,
      })
      queueMemoryRef.current = turn.memoryIds
      // A change chip's list landed: the ready mix it changed is done now, here
      // and on the backend, as Play does, so no other browser shows it again (check-mm2b LOW-2).
      const change = mixChangeRef.current
      if (change && change.sent === lastAskRef.current) {
        mixChangeRef.current = null
        doneWithMix(change.id)
        void moodApi.mixSeen(change.id, true).then(() => moodApi.schedule()).then(s => { if (s) setSchedule(s) })
      }
      if (playsOn) setHeld(h => before ?? h)
      setState(await moodApi.state())
      setCurrentId(playsOn ? playing : next[0]?.id ?? null)
      // "Play this song now": the first pick goes straight to the browser.
      if (parsed.action === 'play' && next[0]) setAction({ kind: 'play', pickId: next[0].id })
    } catch (e) {
      setError(errMessage(e) || 'unknown')
    } finally {
      setChecking(false)
    }
  }

  /**
   * The buddy's answer to a play request. Played: the tab now plays that song,
   * and the steps that worked replace the site's old ones. Not played: the old
   * steps go, so the next play finds the way again. Picks in the same block (a
   * refill) are checked like any others and added after the queue.
   */
  async function afterPlay(play: NonNullable<Pending['play']>, parsed: DjReply | null, source: string, free = true) {
    const result = parsed?.play
    // No readable answer, but the tab now plays: the song is there all the same,
    // so the buttons reach it. Its steps are not known, so none are kept.
    const inTabNow = !result && !!crewMediaRef.current && !crewMediaRef.current.ended
    if (result?.played || inTabNow) {
      // Read at once by a reply in the same turn that replaces the list.
      browserPickRef.current = play.pickId
      setBrowserPick(play.pickId)
      // The backend learns which song plays, so it can play the next one with the page closed.
      void tellPlaying(play.pickId)
      // A song the buddy started counts as heard (design §0.6): not an explore pick again.
      const heard = queue.find(p => p.id === play.pickId)
      if (result?.played && heard && !knownSongs.has(songKey(heard.title, heard.artist))) {
        markKnown(heard, 'app')
        markUsed()
      }
      // A fresh start of a song lets its next ending wake the buddy again.
      if (endedForRef.current === play.pickId) { endedForRef.current = null; setEndedFor(null) }
      if (result?.steps.length) void moodApi.setPlaySteps(play.site, result.steps).then(refresh).catch(() => undefined)
      if (play.pagePlays && result?.played) void startInTab(play)
    } else {
      void moodApi.forgetPlaySteps(play.site).then(refresh).catch(() => undefined)
      setNotice(t('browser.not_played', { reason: result?.reason || t('browser.no_reason') }))
    }
    if (!parsed?.picks.length) return
    const count = await addRefill(parsed, source, play.queueGen)
    // Mostly repeats: ask once for songs in their place, unless another turn is next.
    if (count && free && !pendingRef.current?.more) {
      const fresh = await moodApi.state().catch(() => null)
      if (!fresh || (play.queueGen !== undefined && fresh.queue_gen !== play.queueGen)) return
      const message = buildMoreRequest({ count, refill: refillOf(fresh.queue, fresh), state: fresh, explore, stayOnly })
      await ask(message, t('page.more_songs', { count }), [], undefined, false,
        play.queueGen !== undefined ? { queueGen: play.queueGen } : {}).catch(e => setError(errMessage(e) || 'unknown'))
    }
  }

  /**
   * The buddy opened the song and left play to the page (`pagePlays`). A song that
   * already plays is left alone; else the site's play recipe, then the media
   * route's play. When neither starts it, the buddy is asked again with the play
   * request of 0.2.20, and presses play itself.
   */
  async function startInTab(play: NonNullable<Pending['play']>) {
    const read = () => readMedia().catch(() => null)
    await new Promise(resolve => setTimeout(resolve, SETTLE_MS))
    const now = await read()
    if (now && (!now.paused || now.ended)) return
    if (await playInTab(play.site)) return
    await new Promise(resolve => setTimeout(resolve, SETTLE_MS))
    const after = await read()
    if (after && (!after.paused || after.ended)) return
    if (stoppedRef.current || browserPickRef.current !== play.pickId) return
    // No recipe line in the request now, even when the answer said nothing (`browser_error`).
    recipeGateRef.current = 'failed'
    setRecipeGate('failed')
    const pick = queueRef.current.find(p => p.id === play.pickId)
    if (pick) await askPlayRef.current(pick, 'start').catch(e => setError(errMessage(e) || 'unknown'))
  }

  /**
   * Check a refill's picks and add those kept after the queue. Returns how many
   * picks to ask for in place of its repeats ({@link needsMore}).
   */
  async function addRefill(parsed: DjReply, source: string, queueGen: number | undefined): Promise<number> {
    setChecking(true)
    try {
      const checked = await moodApi.verifyPicks(parsed.picks)
      if (checked.picks.length) {
        // Asked on the list of `queueGen`: once the person's newer list replaced
        // it, the backend drops this refill instead of pushing that list out.
        const { queue: added } = await moodApi.setQueue({
          source, mood_tags: parsed.moodTags, picks: checked.picks, append: true,
          ...(queueGen !== undefined ? { based_on: queueGen } : {}),
        })
        setState(await moodApi.state())
        if (!added.length) return 0
      }
      return needsMore(checked.picks.length, checked.dropped)
    } catch (e) {
      setError(errMessage(e) || 'unknown')
      return 0
    } finally {
      setChecking(false)
    }
  }

  /**
   * Tell the backend which song now plays. Without it, every later claim for
   * this song's ending is refused, so continuous play stops: a failure is tried
   * again, and said on the page when it still fails.
   */
  const tellPlaying = async (pickId: string) => {
    for (let attempt = 1; ; attempt++) {
      try {
        await moodApi.setPlayback({ pick_id: pickId })
        return
      } catch {
        if (attempt >= PLAYBACK_TRIES) { setNotice(t('browser.playback_unsaved')); return }
        await new Promise(resolve => setTimeout(resolve, POLL_MS * attempt))
      }
    }
  }

  /** The memory behind this queue helped: keep it fresh (design §2.3). */
  const markUsed = useCallback(() => {
    const ids = queueMemoryRef.current
    queueMemoryRef.current = []
    if (ids.length) void moodApi.markUsed(ids).catch(() => undefined)
  }, [moodApi])

  /**
   * Like, unlike or skip a song. Never waits on the buddy and never marks the
   * page busy: the song plays while the buddy works, so the person can judge it
   * then. A skip goes on the way a click on the next song does (steered into a
   * running turn, or a turn of its own).
   */
  const giveFeedback = (pick: QueuedPick, verdict: Verdict) => {
    const failed = (e: unknown) => setError(errMessage(e) || 'unknown')
    // The old list's song is in no queue to mark: a like goes straight to
    // memory, and Skip just goes on to the new list.
    if (pick === heldNow) {
      if (verdict === 'skipped') {
        const first = queue.find(p => p.feedback !== 'skipped')
        if (first) playPick(first)
        return
      }
      setHeld(h => (h && h.id === pick.id ? { ...h, feedback: verdict } : h))
      const key = songKey(pick.title, pick.artist)
      const kept = (state?.memory ?? []).find(m => m.kind === 'liked' && m.origin === 'app' && songKey(m.title, m.artist) === key)
      const write = verdict === 'liked'
        ? (kept ? Promise.resolve() : moodApi.addMemory({ kind: 'liked', title: pick.title, artist: pick.artist, origin: 'app' }))
        : (kept ? moodApi.deleteMemory(kept.id) : Promise.resolve())
      void write.then(refresh).catch(failed)
      return
    }
    // Shown at once; the backend's answer then replaces it.
    setState(s => (s ? { ...s, queue: s.queue.map(p => (p.id === pick.id ? { ...p, feedback: verdict } : p)) } : s))
    if (verdict === 'skipped' && current?.id === pick.id) {
      const rest = queue.filter(p => p.id !== pick.id && p.feedback !== 'skipped')
      if (rest[0]) playPick(rest[0])
      else setCurrentId(null)
    }
    void moodApi.feedback(pick.id, verdict)
      .then(() => { if (verdict === 'liked') markUsed() })
      .then(refresh)
      .catch(e => { failed(e); void refresh().catch(() => undefined) })
  }

  /** Play a saved list: it replaces the queue, and its first song plays as a queued pick does. */
  const playList = async (id: string) => {
    const { queue: next } = await moodApi.playPlaylist(id)
    setState(await moodApi.state())
    setTab('listen')
    setCurrentId(next[0]?.id ?? null)
    if (next[0]) setAction({ kind: 'play', pickId: next[0].id })
  }

  const markKnown = (pick: QueuedPick, origin: 'user' | 'app') => {
    void moodApi.addMemory({ kind: 'known', title: pick.title, artist: pick.artist, origin })
      .then(refresh)
      .catch(e => setError(errMessage(e) || 'unknown'))
  }

  const playPick = (pick: QueuedPick) => {
    setCurrentId(pick.id)
    if (!browserMode) return
    // The DJ Bot is picking and the chat is free: the song plays once those picks are in.
    if (pending?.bot) { if (!pending.stopped) setAction({ kind: 'play', pickId: pick.id }); return }
    if (pending && !pending.stopped) { void switchTo(pick); return }
    if (!pending && !busy) {
      stoppedRef.current = false
      void run(() => askPlay(pick, 'start'))
    }
  }

  // A song picked, or words sent, while a turn ran, that the gateway ran as a
  // turn of its own instead of steering it in: once that turn is over, the page
  // waits on this one.
  const nextRef = useRef<Omit<Pending, 'baseline'> | null>(null)
  // A steer on its way: one at a time, so a double press sends nothing twice.
  const [steering, setSteering] = useState(false)

  /**
   * The person's words while the buddy works: they go INTO the running turn (a
   * steer), and the turn's reply is then read like a box message's (scene,
   * picks, moment, memory). Never queued: words the gateway queued behind a
   * turn still running are taken back, and the page says they did not get in.
   * Words it ran as a turn of their own because the turn had just ended (too
   * late to take back, or already started) are a normal message, waited on next.
   * True when the words went in.
   */
  const steerIn = async (kind: Kind, words: string): Promise<boolean> => {
    const key = slotRef.current
    if (!key || steering) return false
    setSteering(true)
    setNotice(null)
    const { ids } = memorySummary(state?.memory ?? [])
    const nowPlaying = current ? { title: current.title, artist: current.artist } : null
    const message = buildRequest({ kind, text: words, state, explore, stayOnly, nowPlaying })
    const say = kind === 'say' || undefined
    try {
      const r = await moodApi.steer(key, message)
      if (!r.steered && r.queued) {
        const read = await moodApi.getSlot(key).catch(() => undefined)
        // Still running: queued means after it, which is not what was asked.
        if ((!read || read.running) && r.queueId && (await moodApi.cancelQueued(key, r.queueId))) {
          setNotice(t('chat.steer_missed'))
          return false
        }
      }
      lastAskRef.current = message
      lastShownRef.current = words
      if (r.steered) {
        setPending(p => (p ? { ...p, text: words, say, steered: true, memoryIds: [...new Set([...p.memoryIds, ...ids])] } : p))
      } else {
        nextRef.current = { momentId: '', memoryIds: ids, text: words, say }
      }
      stickRef.current = true
      setAtBottom(true)
      return true
    } catch {
      setNotice(t('chat.steer_missed'))
      return false
    } finally {
      setSteering(false)
    }
  }

  /**
   * The person picked *pick* while the buddy works: the play request goes INTO
   * the running turn (a steer), so the buddy switches now instead of after it.
   * The turn the page waits on becomes this song's play.
   */
  const switchTo = async (pick: QueuedPick) => {
    const key = slotRef.current
    if (!key) return
    stoppedRef.current = false
    const message = buildPlayRequest({
      song: pick, steps: state?.play_steps?.[pick.source]?.steps ?? [], why: 'switch', state, explore, stayOnly,
      sites: promptSites(sites),
    })
    const shown = pick.artist ? `"${pick.title}" - ${pick.artist}` : `"${pick.title}"`
    const play = { pickId: pick.id, site: pick.source, refill: false }
    lastAskRef.current = message
    lastShownRef.current = shown
    try {
      if ((await moodApi.steer(key, message)).steered) {
        if (nextRef.current?.play) nextRef.current = null
        setPending(p => (p ? { ...p, play, text: shown, steered: undefined } : p))
      } else {
        nextRef.current = { momentId: '', memoryIds: [], text: shown, play }
      }
      stickRef.current = true
      setAtBottom(true)
    } catch (e) {
      setError(errMessage(e) || 'unknown')
    }
  }

  /**
   * A song in the Crew Browser tab ended (the host calls this once per ending).
   * With continuous play on and no pause from the person, the buddy is woken
   * once for the next song; `endedFor`, kept with the page view, makes a second
   * report of the same ending (a remount, a reload) wake nobody.
   */
  const onEnded = () => {
    const id = browserPick
    if (!browserMode || !continuous || stoppedRef.current || !id) return
    if (endedForRef.current === id) return
    // The host reports an ending once: with the buddy busy it is owed, not dropped.
    // So while the page checks and stores a reply's picks (`checking`): the
    // turn is over, but the queue is still the old list until they land.
    if (pendingRef.current || busy || checking) { setOwedEnd(id); return }
    endedForRef.current = id
    setEndedFor(id)
    // The next one not skipped after it; a song from a replaced list goes on to the new list's first.
    const at = queue.findIndex(p => p.id === id)
    const next = queue.slice(at + 1).find(p => p.feedback !== 'skipped')
    if (!next) return
    void run(async () => {
      // The backend hears endings too (a Kiro Crew with the hook): one claim
      // decides who wakes the buddy. Lost: the backend woke it; follow its song.
      if (!(await moodApi.claimEnded(id))) { setFollowFrom(id); return }
      setCurrentId(next.id)
      await askPlay(next, 'ended')
    })
  }
  onEndedRef.current = onEnded

  // An ending heard while the buddy was busy: once its turn is over, and if the
  // same song is still over in the tab, it wakes the buddy then.
  const [owedEnd, setOwedEnd] = useState<string | null>(null)
  useEffect(() => {
    if (!owedEnd || pending || busy || checking) return
    setOwedEnd(null)
    if (owedEnd === browserPick && stillEnded(crewMediaRef.current)) onEndedRef.current()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owedEnd, pending, busy, checking])

  // Readings of the tab: an ending no reading called `ended` (`endedBetween`),
  // and the person pressing play on the site itself after pausing here.
  const lastMediaRef = useRef(crew.media)
  const pausedAtRef = useRef(0)
  useEffect(() => {
    const prev = lastMediaRef.current
    const now = crew.media
    lastMediaRef.current = now
    if (endedBetween(prev, now)) onEndedRef.current()
    const pausedHere = stoppedRef.current || state?.playback?.paused === true
    if (pausedHere && now && !now.paused && !now.ended && Date.now() - pausedAtRef.current > RESUME_GRACE_MS) {
      stoppedRef.current = false
      setState(s => (s?.playback ? { ...s, playback: { ...s.playback, paused: false } } : s))
      tellPlayback({ paused: false })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [crew.media])

  // The backend woke the buddy for an ending: read the state until its song is in.
  const [followFrom, setFollowFrom] = useState<string | null>(null)
  useEffect(() => {
    if (!followFrom) return
    let left = FOLLOW_READS
    const timer = setInterval(() => {
      if (--left <= 0) setFollowFrom(null)
      void refresh().catch(() => undefined)
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [followFrom, refresh])
  // A song the backend started (the page closed, or quicker than the page) is the one playing.
  const playingId = state?.playback?.pick_id || null
  useEffect(() => {
    if (!playingId) return
    setFollowFrom(f => (f && f !== playingId ? null : f))
    if (playingId !== browserPick) {
      setBrowserPick(playingId)
      setCurrentId(playingId)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playingId])

  // The media route answers only for an open chat, so the page opens it: it can
  // then tell whether the sites are approved, before the first song.
  useEffect(() => {
    if (!restored || slotRef.current) return
    let live = true
    moodApi.openSlot().then(({ key }) => {
      if (!live || slotRef.current) return
      slotRef.current = key
      setSlotKey(key)
    }).catch(() => undefined)
    return () => { live = false }
  }, [restored, moodApi])

  // The pause is kept with the backend too, so it wakes nobody with the page closed.
  const tellPlayback = (patch: { pick_id?: string; paused?: boolean }) => {
    void moodApi.setPlayback(patch).catch(() => undefined)
  }
  const pauseBrowser = () => {
    stoppedRef.current = true
    pausedAtRef.current = Date.now()
    tellPlayback({ paused: true })
    void crew.pause()
  }
  const resumeBrowser = () => {
    stoppedRef.current = false
    tellPlayback({ paused: false })
    void playInTab(tabSource())
  }
  const replayBrowser = () => {
    stoppedRef.current = false
    // A fresh start of the song in the tab lets its next ending wake the buddy again.
    endedForRef.current = null
    setEndedFor(null)
    tellPlayback(browserPick ? { pick_id: browserPick } : { paused: false })
    void crew.seek(0).then(() => playInTab(tabSource()))
  }
  const setContinuous = (on: boolean) => {
    if (on) {
      stoppedRef.current = false
      tellPlayback({ paused: false })
    }
    saveSettings({ continuous: on })
  }
  const askPlayCurrent = () => {
    if (!current || pending || busy) return
    stoppedRef.current = false
    void run(() => askPlay(current, 'start'))
  }

  /** The next song after the current one that was not skipped. */
  const nextPick = () => {
    const playable = queue.filter(p => p.feedback !== 'skipped')
    const at = current ? playable.findIndex(p => p.id === current.id) : -1
    return playable[at + 1]
  }

  // A command the buddy read from the box runs here, once its turn is over, with
  // the same code as the player's own buttons.
  useEffect(() => {
    if (!action || pending || busy) return
    setAction(null)
    if (action.kind === 'pause') pauseBrowser()
    else if (action.kind === 'resume') resumeBrowser()
    else if (action.kind === 'replay') replayBrowser()
    else {
      const pick = action.kind === 'next' ? nextPick() : queue.find(p => p.id === action.pickId)
      if (pick) playPick(pick)
      else setNotice(t('chat.no_next'))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [action, pending, busy])

  const approve = (id: string, action: 'approved' | 'rejected') => {
    const key = slotRef.current
    if (!key) return
    void moodApi.approve(key, id, action).then(readNow).catch(e => {
      const cause = grantCause(e)
      if (cause) setGrant(cause)
      else setError(errMessage(e) || 'approve_failed')
    })
  }

  /** The person's "Make a Bot": the only way the DJ Bot is made. */
  const makeBot = () => {
    if (makingBot) return
    setMakingBot(true)
    setBotError('')
    moodApi.makeBot()
      .then(b => setBotInfo(b))
      .catch(e => {
        let code = 'unknown'
        try { code = String((JSON.parse(String((e as { body?: unknown }).body)) as { code?: unknown }).code || code) } catch { /* not JSON */ }
        setBotError(code)
      })
      .finally(() => setMakingBot(false))
  }

  // Ready mixes: read once the Bot is ready. Nothing on an older backend (null).
  const botReady = botInfo?.state === 'ready'
  useEffect(() => {
    if (!botReady) return
    let live = true
    void moodApi.schedule().then(s => { if (live) setSchedule(s) })
    void moodApi.readyMix().then(m => { if (live) setMix(m) })
    return () => { live = false }
  }, [botReady, moodApi])
  // A mix made while the page is open (a scheduled one): read again on focus, and
  // every MIX_REFRESH_MS while the page is visible.
  useEffect(() => {
    if (!botReady) return
    const reread = () => {
      if (document.visibilityState !== 'visible') return
      void moodApi.readyMix().then(setMix)
      void moodApi.schedule().then(s => { if (s) setSchedule(s) })
    }
    const id = setInterval(reread, MIX_REFRESH_MS)
    const onVisible = () => { if (document.visibilityState === 'visible') reread() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', reread)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', reread)
    }
  }, [botReady, moodApi])
  // While a mix is being made, read the schedule again; once it is done, the mix.
  const mixRunning = !!schedule?.now.running
  useEffect(() => {
    if (!mixRunning) return
    const id = setInterval(() => {
      void moodApi.schedule().then(s => {
        if (!s) return
        setSchedule(s)
        if (!s.now.running) void moodApi.readyMix().then(setMix)
      })
    }, MIX_POLL_MS)
    return () => clearInterval(id)
  }, [mixRunning, moodApi])
  const shownMix = botReady && mix && mix.id !== mixDone ? mix : null
  // On screen is opened (plan-review-3 L3 counts days with no mix opened).
  const shownMixId = tab === 'listen' && shownMix && !shownMix.seen ? shownMix.id : ''
  useEffect(() => {
    if (!shownMixId) return
    void moodApi.mixSeen(shownMixId)
    setMix(m => (m && m.id === shownMixId ? { ...m, seen: true } : m))
  }, [shownMixId, moodApi])
  const doneWithMix = (id: string) => { writeLocal(MIX_DONE_KEY, id); setMixDone(id) }

  /** Play this mix: it becomes Up next, and its first song plays as a queued pick does. */
  const playMix = () => {
    const m = shownMix
    if (!m || busy) return
    void run(async () => {
      // The week line counts it once the backend has it (check-mm2 LOW-1).
      void moodApi.mixSeen(m.id, true).then(() => moodApi.schedule()).then(s => { if (s) setSchedule(s) })
      const { queue: next } = await moodApi.setQueue({ source: `ready-mix:${m.id}`, mood_tags: m.mood_tags, picks: m.songs })
      doneWithMix(m.id)
      setState(await moodApi.state())
      setCurrentId(next[0]?.id ?? null)
      if (next[0]) setAction({ kind: 'play', pickId: next[0].id })
    })
  }
  const skipMix = () => {
    const m = shownMix
    if (!m) return
    doneWithMix(m.id)
    void moodApi.mixDismiss(m.id).catch(() => undefined)
  }
  /**
   * A change chip: one more Bot turn, with the mix as the earlier conversation.
   * Its list lands in Up next; only then is the mix done, so a failed turn
   * leaves the card, and "Ask again" sends the mix along again.
   */
  const changeMix = (change: MixChange) => {
    const m = shownMix
    if (!m || working) return
    const before: BeforeLine[] = [{ who: 'buddy', text: t('mix.before', { songs: m.songs.map(s => (s.artist ? `${s.title} - ${s.artist}` : s.title)).join('; ') }) }]
    extraBeforeRef.current = before
    mixChangeRef.current = { id: m.id, before, message: '', sent: '' }
    let sent = false
    send('say', t(`mix.ask_${change}`), () => { sent = true })
    if (!sent) { extraBeforeRef.current = []; mixChangeRef.current = null; return }
    setChangingMix(m.id)
  }
  const saveSchedule = async (patch: Parameters<typeof moodApi.setSchedule>[0]) => {
    setSchedule(await moodApi.setSchedule(patch))
  }
  const makeMixNow = async () => {
    const r = await moodApi.runMix()
    if (r.schedule) setSchedule(r.schedule)
    else if (r.refused === 'running') setSchedule(s => (s ? { ...s, now: { ...s.now, running: true } } : s))
    else if (r.refused === 'cap') setSchedule(s => (s ? { ...s, now: { ...s.now, left: 0 } } : s))
    return r.refused
  }
  const hideInvite = () => { writeLocal(INVITE_KEY, 'no'); setInviteHidden(true) }

  const openFullChat = () => { if (slotRef.current) openChat({ slotKey: slotRef.current }) }

  const retry = () => {
    const again = lastAskRef.current
    if (!again) return
    // Asking a change chip's turn again: the mix goes along as `before` again.
    const change = mixChangeRef.current
    const changing = !!change && change.sent === again
    if (changing && change) extraBeforeRef.current = change.before
    // A change turn goes to the Bot again, with the bare request and the mix as `before`.
    const viaBot = changing || lastViaBotRef.current
    const message = changing && change ? change.message : again
    void run(() => ask(message, lastShownRef.current, [], undefined, undefined, undefined, viaBot))
  }

  const stopAndRetry = () => {
    const key = slotRef.current
    const again = lastAskRef.current
    if (!key || !again) return
    setPending(null)
    void run(async () => {
      await moodApi.stop(key).catch(() => undefined)
      await ask(again, lastShownRef.current, [])
    })
  }

  const errorText = error === null ? null
    : error === 'unreadable' ? t('page.error_unreadable')
      : error === 'old_host' ? t('page.error_old_host')
      : error === 'hidden_refused' ? t('page.error_hidden_refused')
      : error === 'all_dropped' ? t('chat.all_dropped', { count: droppedAll })
      : error === 'all_recent' ? t('chat.all_recent', { count: droppedAll })
        : t('page.error_generic', { code: error })
  const working = busy || !!pending
  // On the person's words that went into a running turn.
  const steeredMark = (
    <span className="mr-1.5 inline-flex items-center gap-0.5 rounded-full border border-[var(--accent)] px-1.5 align-[1px] text-[10px] font-semibold leading-4 text-[var(--accent)]" data-testid="mood-steered">
      <CornerDownRight size={10} aria-hidden="true" />
      {t('chat.steered')}
    </span>
  )
  const moving = !reduceMotion && !motionPaused
  // A Bot turn shows no steps: only its reply comes back.
  const botTurn = !!pending?.bot && !checking
  const status = pending || checking
    ? (botTurn ? null : buddyStatus(slot, checking)) ?? { phase: 'thinking' as const, searches: 0, pages: 0 }
    : null
  const approval = pending && !pending.bot ? pendingApproval(slot) : null
  const lines = conversation(withBotTurns(slot, botInfo?.turns))
  const lastBuddy = [...lines].reverse().find(l => l.who === 'buddy')
  // A turn the page woke for a song does not close the buddy's last reply: its
  // question and follow-ups stay open, and an answer goes into that turn.
  // The person's own words (sent or steered) do close it.
  const replyOpen = !pending || (!!pending.play && !pending.steered)
  const lastParsed = replyOpen && lastBuddy?.reply ? parseDjReply(lastBuddy.reply) : null
  const showYou = pending && pending.text && !(lines.length && lines[lines.length - 1].who === 'you' && lines[lines.length - 1].text === pending.text)
  const remember = lastParsed?.remember && lastParsed.remember !== dismissedRemember ? lastParsed.remember : ''
  // The buddy's open question: the one box answers it.
  const openQuestion = lastParsed?.question ?? ''
  // While the buddy works the box still sends, into its turn; not while a send is
  // on its way, or once Stop was pressed.
  // Nothing goes into a Bot turn: it takes no steer, so the box waits for its picks.
  const canSend = !steering && (pending ? !pending.stopped && !pending.bot : !busy)

  // New rows in the record: follow them down, unless the person scrolled up.
  const recordKey = `${tab}|${lines.length}|${activityKey(slot)}|${status?.phase ?? ''}|${openQuestion}|${queue.length}|${!!approval}`
  const toEnd = (el: HTMLElement) => {
    if (typeof el.scrollTo === 'function') el.scrollTo({ top: el.scrollHeight, behavior: reduceMotion ? 'auto' : 'smooth' })
    else el.scrollTop = el.scrollHeight
  }
  useLayoutEffect(() => {
    const el = recordRef.current
    if (!el) return
    if (stickRef.current) toEnd(el)
    // Drawn again after another tab: back to where the person left it.
    else if (!el.scrollTop && recordScrollRef.current) el.scrollTop = recordScrollRef.current
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recordKey])
  // A buddy reply that lands while the person reads back marks the Latest button
  // until they are at the bottom again.
  const buddyCount = lines.filter(l => l.who === 'buddy').length
  const seenBuddyRef = useRef(buddyCount)
  const [unseen, setUnseen] = useState(false)
  useEffect(() => {
    if (buddyCount > seenBuddyRef.current && !stickRef.current) setUnseen(true)
    seenBuddyRef.current = buddyCount
  }, [buddyCount])
  useEffect(() => { if (atBottom) setUnseen(false) }, [atBottom])
  const toLatest = () => {
    stickRef.current = true
    setAtBottom(true)
    if (recordRef.current) toEnd(recordRef.current)
  }
  // The DJ Bot: what it takes to make it, or that it picks now. Nothing on an
  // older Kiro Crew, which goes on as before.
  const botState = botInfo?.state
  const botCard = botState === 'not_approved' || botState === 'none' || botState === 'ready' ? (
    <section className="rounded-2xl border border-[var(--border)] px-3 py-2" style={CARD_STYLE} aria-label={t('bot.title')} data-testid={`mood-bot-${botState}`}>
      <p className="flex items-start gap-1.5 text-xs text-[var(--muted)]">
        <Bot size={13} aria-hidden="true" className="mt-[1px] shrink-0" />
        <span>
          {botState === 'ready' ? t('bot.ready', { name: botInfo?.name || t('bot.title') })
            : botState === 'none' ? (botError ? t('bot.make_failed', { code: botError }) : t('bot.none'))
              : t('bot.approve')}
        </span>
      </p>
      {botState === 'none' && (
        <div className="mt-2"><Btn primary onClick={makeBot} disabled={makingBot} data-testid="mood-bot-make-button">{t('bot.make')}</Btn></div>
      )}
      {botState === 'not_approved' && (
        <div className="mt-2"><Btn onClick={() => navigate(APPROVE_PATH)}>{t('bot.approve_button')}</Btn></div>
      )}
      {botState === 'ready' && schedule && (
        <>
          {/* Paused by the backend: say why, wherever the panel is. */}
          {schedule.paused && !schedule.on && !scheduleOpen && (
            <p className="mt-1.5 text-xs text-[var(--text)]" data-testid="mood-schedule-paused-line">
              {t(`schedule.paused_${schedule.paused}`)}{' '}
              {schedule.paused === 'failed' && <>{reasonHint(schedule.last?.reason ?? null)}{' '}</>}
              <button type="button" className="text-[var(--accent)] hover:underline" onClick={() => setScheduleOpen(true)}>{t('schedule.resume')}</button>
            </p>
          )}
          {/* Offered once there was a played list, until "No thanks" (plan-review-3 L11). */}
          {!schedule.on && !schedule.paused && !scheduleOpen && !inviteHidden && (state?.played?.length ?? 0) > 0 && (
            <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--text)]" data-testid="mood-schedule-invite">
              <span>{t('schedule.invite')}</span>
              <button type="button" className="font-semibold text-[var(--accent)] hover:underline" onClick={() => setScheduleOpen(true)}>{t('schedule.invite_yes')}</button>
              <button type="button" className="text-[var(--muted)] hover:underline" onClick={hideInvite}>{t('schedule.invite_no')}</button>
            </p>
          )}
          {/* A run that did not make a mix, said here too while the panel is closed. */}
          {!scheduleOpen && !schedule.paused && lastNote(schedule.last, schedule.now.running) && (
            <p role="status" className="mt-1.5 text-xs text-[var(--text)]" data-testid="mood-schedule-last-line">{lastNote(schedule.last, schedule.now.running)}</p>
          )}
          {/* A button, not a link: it is the only way into the schedule (check-mm2 LOW-4). */}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Btn aria-expanded={scheduleOpen} onClick={() => setScheduleOpen(o => !o)} data-testid="mood-schedule-toggle">
              <CalendarClock size={13} aria-hidden="true" />
              {scheduleOpen ? t('schedule.close') : t('schedule.open')}
            </Btn>
            <span className="text-xs text-[var(--muted)]" data-testid="mood-schedule-state">{schedule.on ? t('schedule.state_on') : t('schedule.state_off')}</span>
          </div>
          {scheduleOpen && <SchedulePanel schedule={schedule} hasMix={!!shownMix} save={saveSchedule} makeNow={makeMixNow} />}
        </>
      )}
    </section>
  ) : null

  // Why songs cannot play here yet, with what to do; drawn in the player's place.
  const unready = browserMode ? null : (
    <Banner
      testId="mood-browser-unready"
      title={t('browser.unready_title')}
      body={t(`browser.unready_${browserReady}`)}
      icon={<ShieldCheck size={14} aria-hidden="true" />}
    >
      {browserReady === 'not_approved' && (
        <Btn primary onClick={() => navigate(APPROVE_PATH)}>{t('browser.approve')}</Btn>
      )}
    </Banner>
  )

  return (
    <div className="mm-root relative flex h-full flex-col overflow-hidden" data-testid="mood-music-page">
      <style>{SPLIT_CSS}</style>
      <MoodBackdrop scene={scene} playing={current?.arc} moving={moving} reduced={reduceMotion} />
      <div className="relative flex h-full flex-col">
        <PageHeader
          title={t('page.title')}
          subtitle={t('chat.subtitle')}
          actions={reduceMotion ? undefined : (
            <Btn onClick={() => setMotionPaused(p => !p)} data-testid="mood-motion-toggle">
              <Waves size={14} aria-hidden="true" />
              {motionPaused ? t('page.play_motion') : t('page.pause_motion')}
            </Btn>
          )}
        />
        <div className="px-4 pb-2">
          <SegmentedControl
            value={tab}
            onChange={v => setTab(v)}
            segments={[
              { key: 'listen', label: t('page.tab_listen') },
              { key: 'moments', label: t('page.tab_moments') },
              { key: 'memory', label: t('page.tab_memory') },
              { key: 'playlists', label: t('playlists.tab') },
              { key: 'sites', label: t('sites.tab') },
            ]}
          />
        </div>

        <div
          ref={scrollRef}
          onScroll={onScrolled}
          className={`mm-scroll flex-1 overflow-y-auto px-4 pb-6 ${tab === 'listen' ? 'mm-split' : ''}`}
          data-testid="mood-scroll"
        >
          {tab === 'sites' ? (
            <div className="mx-auto max-w-5xl">
              <SitesTab sites={sites} />
            </div>
          ) : tab === 'playlists' ? (
            <div className="mx-auto max-w-5xl">
              <PlaylistsTab api={moodApi} state={state} busy={working} onPlay={playList} />
            </div>
          ) : tab === 'memory' ? (
            <div className="mx-auto max-w-5xl">
              <MemoryTab memory={state?.memory ?? []} api={moodApi} onChanged={refresh} profile={state?.profile ?? null} room={state?.memory_room} taste={state?.taste_status} />
            </div>
          ) : tab === 'moments' ? <div className="mx-auto max-w-5xl"><MomentsTab moments={state?.moments ?? []} /></div> : (
            <div className="mm-listen" data-testid="mood-listen">
              <div className="mm-col flex min-w-0 flex-col gap-3" data-testid="mood-chat-column">
                {shownMix && (
                  <ReadyMix mix={shownMix} botName={botInfo?.name || t('bot.title')} busy={working} changing={!!pending && changingMix === shownMix.id} onPlay={playMix} onSkip={skipMix} onChange={changeMix} />
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-[var(--muted)]">{t('chat.explore')}</span>
                  <SegmentedControl<ExploreLevel>
                    ariaLabel={t('chat.explore')}
                    value={explore}
                    onChange={v => saveSettings({ explore: v })}
                    segments={[
                      { key: 'familiar', label: t('chat.explore_familiar') },
                      { key: 'balanced', label: t('chat.explore_balanced') },
                      { key: 'explore', label: t('chat.explore_more') },
                    ]}
                  />
                  <button
                    type="button"
                    aria-pressed={stayOnly}
                    onClick={() => { setStayOnly(!stayOnly); saveSettings({ stay_only: !stayOnly }) }}
                    className={`mm-press rounded-full border px-3 py-1 text-xs transition-colors ${stayOnly
                      ? 'border-[var(--accent)] bg-[var(--accent-subtle)] font-semibold text-[var(--accent)]'
                      : 'border-[var(--border)] text-[var(--text)] hover:bg-[var(--bg-hover)]'}`}
                  >
                    {t('chat.stay_only')}
                  </button>
                </div>

                {botCard}

                {/* The buddy's record: always open, newest at the bottom, its own scroll. */}
                <section
                  className="mm-record-card relative flex min-h-0 flex-col rounded-2xl border border-[var(--border)]"
                  style={CARD_STYLE}
                  aria-labelledby="mood-record-title"
                  data-testid="mood-record-card"
                >
                  <header className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-3 py-2">
                    <h2 id="mood-record-title" className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">{t('chat.record_title')}</h2>
                    {slotKey && (
                      <button
                        type="button"
                        onClick={openFullChat}
                        className="mm-press inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs text-[var(--muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                      >
                        <ExternalLink size={12} aria-hidden="true" />
                        {t('chat.open_full')}
                      </button>
                    )}
                  </header>
                  <div
                    ref={recordRef}
                    onScroll={onRecordScrolled}
                    className="mm-record flex flex-col gap-2 px-3 py-3"
                    data-testid="mood-record"
                    role="log"
                    aria-label={t('chat.conversation')}
                    tabIndex={0}
                  >
                    <section className="flex flex-col gap-2" data-testid="mood-chat">
                      {lines.length === 0 && !pending && (
                        <p className="text-sm text-[var(--muted)]">{t('chat.hello')}</p>
                      )}
                      {lines.slice(-30).map((line, i) => (
                        line.who === 'you' ? (
                          <p key={i} className="mm-row self-end max-w-[85%] rounded-2xl bg-[var(--accent-subtle)] px-3 py-1.5 text-sm text-[var(--text)]">
                            <span className="sr-only">{t('chat.you')}: </span>{line.steered && steeredMark}{line.text}
                          </p>
                        ) : (
                          <div key={i} className="mm-row max-w-[95%]">
                            <BuddySteps steps={line.steps ?? []} testId="mood-steps" />
                            <p className="mt-1.5 text-sm text-[var(--text)]">
                              <span className="mr-1 font-semibold text-[var(--accent)]">{t('chat.buddy')}</span>
                              {line.bot && (
                                <span className="mr-1.5 inline-flex items-center gap-0.5 rounded-full border border-[var(--border)] px-1.5 align-[1px] text-[10px] leading-4 text-[var(--muted)]" data-testid="mood-bot-mark">
                                  <Bot size={10} aria-hidden="true" />
                                  {t('bot.mark')}
                                </span>
                              )}
                              {line.text}
                            </p>
                            {line === lastBuddy && line.reply && replySource(line.reply) === state?.last_source && queue.length > 0 && (
                              <div className="mt-2 grid gap-2" data-testid="mood-cards">
                                {queue.map(p => (
                                  <SongCard
                                    key={p.id}
                                    pick={p}
                                    playing={current?.id === p.id}
                                    known={knownSongs.has(songKey(p.title, p.artist))}
                                    busy={working}
                                    onPlay={() => playPick(p)}
                                    onLike={() => giveFeedback(p, p.feedback === 'liked' ? '' : 'liked')}
                                    onSkip={() => giveFeedback(p, 'skipped')}
                                    onKnown={() => markKnown(p, 'user')}
                                  />
                                ))}
                              </div>
                            )}
                          </div>
                        )
                      ))}
                      {showYou && (
                        <p className="mm-row self-end max-w-[85%] rounded-2xl bg-[var(--accent-subtle)] px-3 py-1.5 text-sm text-[var(--text)]">{pending.steered && steeredMark}{pending.text}</p>
                      )}
                      {status && !botTurn && <BuddySteps steps={liveSteps(slot)} live testId="mood-live-steps" />}
                      {status && (
                        <p role="status" className="mm-row flex items-center gap-1.5 text-xs text-[var(--muted)]" data-testid="mood-status">
                          <Headphones size={13} aria-hidden="true" className={reduceMotion ? '' : 'animate-pulse'} />
                          {botTurn ? t('bot.picking') : statusText(status)}
                        </p>
                      )}
                      {openQuestion && (
                        <div className="mm-row rounded-2xl border border-[var(--accent)] px-3 py-2" data-testid="mood-question">
                          <p className="flex items-center gap-1.5 text-xs font-semibold text-[var(--accent)]">
                            <MessageCircleQuestion size={14} aria-hidden="true" />
                            {t('page.question_label')}
                          </p>
                          <p className="mt-1 text-sm text-[var(--text)]">{openQuestion}</p>
                        </div>
                      )}
                    </section>
                  </div>
                  {!atBottom && (
                    <button
                      type="button"
                      onClick={toLatest}
                      className="mm-press absolute bottom-2 left-1/2 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--bg-elevated)] px-3 py-1 text-xs text-[var(--text)] shadow-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                      data-testid="mood-record-latest"
                    >
                      {unseen && <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" aria-hidden="true" data-testid="mood-record-unseen" />}
                      <ArrowDown size={12} aria-hidden="true" />
                      {unseen ? t('chat.new_message') : t('chat.latest')}
                    </button>
                  )}
                </section>

                {approval && (
                  <Banner testId="mood-approval" title={approval.host ? t('chat.approval_host', { host: approval.host }) : t('chat.approval_tool')} icon={<ShieldCheck size={14} aria-hidden="true" />}>
                    <Btn primary onClick={() => approve(approval.id, 'approved')}>{t('chat.allow_once')}</Btn>
                    <Btn onClick={() => approve(approval.id, 'rejected')}>{t('chat.deny')}</Btn>
                  </Banner>
                )}
                {grant && (
                  <Banner testId="mood-grant" title={t('chat.grant_title')} body={t(GRANT_STEPS[grant])} icon={<ShieldCheck size={14} aria-hidden="true" />}>
                    <Btn primary onClick={openFullChat}>{t('chat.open_full')}</Btn>
                    <Btn onClick={() => setGrant(null)}>{t('chat.dismiss')}</Btn>
                  </Banner>
                )}
                {turnFailed && (
                  <Banner testId="mood-turn-error" title={t('chat.error_title')} body={turnFailed} icon={<TriangleAlert size={14} aria-hidden="true" />}>
                    <Btn primary onClick={retry}>{t('page.retry')}</Btn>
                    <Btn onClick={openFullChat}>{t('chat.open_full')}</Btn>
                  </Banner>
                )}
                {stuck && pending && (
                  <Banner testId="mood-stuck" title={t('chat.stuck_title')} icon={<TriangleAlert size={14} aria-hidden="true" />}>
                    <Btn primary onClick={stopAndRetry}>{t('chat.stop_restart')}</Btn>
                    <Btn onClick={() => setStuck(false)}>{t('chat.wait')}</Btn>
                    <Btn onClick={openFullChat}>{t('chat.open_full')}</Btn>
                  </Banner>
                )}
                {offline && (
                  <Banner testId="mood-offline" title={t('chat.offline_title')} icon={<WifiOff size={14} aria-hidden="true" />}>
                    <Btn primary onClick={() => void readNow()}>{t('chat.reconnect')}</Btn>
                  </Banner>
                )}

                {/* The one box: feelings and commands alike, into the same conversation. */}
                <form onSubmit={submitBox} className="mm-composer flex flex-col gap-2" data-testid="mood-composer">
                  {replyOpen && ((lastParsed?.followUps.length ?? 0) > 0 || remember) && (
                    <div role="group" aria-label={t('chat.follow_ups')} className="flex flex-wrap gap-2" data-testid="mood-follow-ups">
                      {lastParsed!.followUps.map(f => (
                        <Btn key={f} type="button" disabled={!canSend} onClick={() => send('follow', f)}>{f}</Btn>
                      ))}
                      {remember && (
                        <Btn
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setDismissedRemember(remember)
                            void moodApi.addMemory({ kind: 'note', text: remember, origin: 'user' }).then(refresh)
                              .then(() => setNotice(t('chat.remembered', { note: remember })))
                              .catch(e => setError(errMessage(e) || 'unknown'))
                          }}
                        >
                          {t('chat.remember', { note: remember })}
                        </Btn>
                      )}
                    </div>
                  )}
                  <div role="group" aria-label={t('page.mood_chips')} className="flex flex-wrap gap-2">
                    {MOOD_KEYS.map(key => (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={chip === key}
                        onClick={() => pickChip(key)}
                        className={`mm-press rounded-full border px-3 py-1 text-xs transition-colors ${chip === key
                          ? 'border-[var(--accent)] bg-[var(--accent-subtle)] font-semibold text-[var(--accent)]'
                          : 'border-[var(--border)] text-[var(--text)] hover:bg-[var(--bg-hover)]'}`}
                      >
                        {moodLabel(key)}
                      </button>
                    ))}
                  </div>
                  <label id="mood-input-label" htmlFor="mood-input" className="sr-only">{t('page.mood_label')}</label>
                  <div className="flex gap-2">
                    <input
                      ref={inputRef}
                      id="mood-input"
                      aria-labelledby="mood-input-label"
                      value={text}
                      onChange={e => setText(e.target.value)}
                      maxLength={200}
                      placeholder={openQuestion ? t('page.answer_placeholder') : pending ? t('chat.steer_placeholder') : t('chat.placeholder')}
                      className="min-w-0 flex-1 rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)] placeholder:text-[var(--muted)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                    />
                    <Btn type="submit" primary className="shrink-0 whitespace-nowrap" disabled={!canSend || !text.trim()}>
                      <Send size={14} aria-hidden="true" />
                      {t('chat.send')}
                    </Btn>
                    {pending && (
                      <Btn type="button" className="shrink-0 whitespace-nowrap" onClick={stop} disabled={pending.stopped}>
                        <Square size={14} aria-hidden="true" />
                        {t('chat.stop')}
                      </Btn>
                    )}
                  </div>
                  <ErrorNotice message={errorText} />
                  {(error === 'unreadable' || error === 'all_dropped' || error === 'all_recent') && lastAskRef.current && !working && (
                    <Btn type="button" onClick={retry}>{t('page.retry')}</Btn>
                  )}
                  {notice && <p role="status" className="text-xs text-[var(--muted)]" data-testid="mood-notice">{notice}</p>}
                </form>
              </div>

              <div className={`mm-player ${browserMode && slotKey && viewOpen && HostView ? 'mm-player-view ' : ''}flex min-w-0 flex-col gap-4`} data-testid="mood-player-column">
                {!current && unready}
                {browserMode && slotKey && (
                  <BrowserView
                    open={viewOpen}
                    onToggle={open => saveSettings({ view_open: open })}
                    operating={status?.phase === 'playing'}
                    live={HostView ? <HostView slot={slotKey} aria-label={t('view.title')} /> : null}
                  />
                )}
                <div className="mm-deck" data-testid="mood-deck">
                  {current ? (
                    <NowPlaying
                      pick={current}
                      stage={unready ?? (
                        <BrowserControls
                          media={crew}
                          waiting={working}
                          continuous={continuous}
                          onAskPlay={askPlayCurrent}
                          onPause={pauseBrowser}
                          onPlay={resumeBrowser}
                          onReplay={replayBrowser}
                          onContinuous={setContinuous}
                          recipeHint={hintFor(recipeGate)}
                          onApproveRecipes={() => navigate(APPROVE_PATH)}
                        />
                      )}
                      busy={working}
                      fromOldList={!!heldNow && current === heldNow}
                      onLike={() => giveFeedback(current, current.feedback === 'liked' ? '' : 'liked')}
                      onSkip={() => giveFeedback(current, 'skipped')}
                      onMore={() => moreLike(current)}
                    />
                  ) : (
                    <EmptyState icon={<Play size={28} />} title={t('page.empty_title')} subtitle={t('page.empty_body')} />
                  )}

                  {queue.length > 0 && (
                    <section aria-label={t('page.queue')} className="mm-upnext flex min-w-0 flex-col" data-testid="mood-queue-section">
                      <h3 className="mb-2 flex items-baseline gap-2 text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
                        {t('page.queue')}
                        <span className="font-normal tabular-nums" data-testid="mood-queue-count">{queue.length}</span>
                        <span className="ml-auto"><SaveQueueButton api={moodApi} queue={queue} moodTags={state?.moments?.[0]?.tags ?? []} /></span>
                      </h3>
                      <ul className="mm-queue-list flex flex-col gap-2" data-testid="mood-queue" tabIndex={0} aria-label={t('page.queue')}>
                        {queue.map((p, i) => {
                          const now = current?.id === p.id
                          return (
                            <li key={p.id}>
                              <button
                                type="button"
                                onClick={() => playPick(p)}
                                aria-current={now ? 'true' : undefined}
                                className={`flex w-full items-start gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors ${now
                                  ? 'border-[var(--accent)] bg-[var(--accent-subtle)]'
                                  : 'border-[var(--border)] hover:bg-[var(--bg-hover)]'} ${p.feedback === 'skipped' ? 'opacity-50' : ''}`}
                                style={now ? undefined : CARD_STYLE}
                                data-testid="mood-queue-row"
                              >
                                <span className={`mm-queue-num text-xs tabular-nums ${now ? 'text-[var(--accent)]' : 'text-[var(--muted)]'}`} aria-hidden="true">
                                  {now ? <Volume2 size={14} /> : i + 1}
                                </span>
                                <span className="min-w-0 flex-1">
                                  {now && (
                                    <span className="block text-[11px] font-semibold uppercase tracking-wide text-[var(--accent)]" data-testid="mood-queue-now">
                                      {t('page.now_playing')}
                                    </span>
                                  )}
                                  <span className="mm-clamp2 text-sm font-semibold leading-snug text-[var(--text)]">{p.title}</span>
                                  {p.artist && <span className="block text-xs text-[var(--muted)]">{p.artist}</span>}
                                  {p.why && (
                                    <span className="mm-clamp2 mt-1 text-xs leading-relaxed text-[var(--text)]" data-testid="mood-queue-why">
                                      <span className="sr-only">{t('page.why')}: </span>{p.why}
                                    </span>
                                  )}
                                </span>
                                <span className="shrink-0 rounded-full border border-[var(--border)] px-2 py-0.5 text-[10px] text-[var(--muted)]">
                                  {t(`page.source_${p.source}`)}
                                </span>
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    </section>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
