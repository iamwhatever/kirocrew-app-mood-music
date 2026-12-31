/**
 * The ready-mix schedule (design-mm 3.3, plan-review-3 L2-L4): one switch,
 * Times (up to 3), Days and the bell note. The time zone is a plain line, set
 * from the browser when the switch goes on. "Make one now" runs one mix at
 * once, at most 5 a day, and greys out while one runs. The page polls while a
 * run is going; this panel only shows what the schedule says.
 */
import { useState } from 'react'
import { Plus, Sparkles, X } from 'lucide-react'
import { Btn } from '@kirocrew/app-sdk/ui'
import { activeLocale } from '@kirocrew/app-sdk'
import { t } from './i18n'
import { MAKE_NOW_CAP, MAX_TIMES, PRESET_TIMES, type LastRun, type MixRefusal, type Schedule, type ScheduleDays } from './api'

function locale(): string {
  try { return activeLocale() || 'en' } catch { return 'en' }
}

/** The browser's own zone, sent when the switch goes on. */
export function browserZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch { return 'UTC' }
}

/** "19:00" as the person's language writes a clock time ("7:00 PM"). */
export function clockLabel(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number)
  try {
    return new Intl.DateTimeFormat(locale(), { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })
      .format(new Date(Date.UTC(2000, 0, 1, h, m)))
  } catch {
    return hhmm
  }
}

/** A zone's everyday name ("Pacific Time"), or the zone id when the browser has none. */
export function zoneLabel(zone: string): string {
  try {
    const part = new Intl.DateTimeFormat(locale(), { timeZone: zone, timeZoneName: 'longGeneric' })
      .formatToParts(new Date()).find(p => p.type === 'timeZoneName')
    return part?.value || zone
  } catch {
    return zone
  }
}

/** The week line (L11): credits only when the host reported them. */
export function weekLine(week: Schedule['week']): string {
  if (!week.mixes) return t('schedule.week_none')
  const mixes = week.mixes === 1 ? t('schedule.mixes_one') : t('schedule.mixes_many', { count: week.mixes })
  if (week.credits === null) return t('schedule.week_no_credits', { mixes, played: week.played })
  const n = week.credits >= 1 ? Math.round(week.credits) : Math.round(week.credits * 10) / 10
  const credits = n === 1 ? t('schedule.credits_one') : t('schedule.credits_many', { count: n })
  return t('schedule.week', { mixes, played: week.played, credits })
}

const DAYS: ScheduleDays[] = ['every', 'weekdays', 'weekends']

/** Reasons the page has its own words for (mm2-contract.md `last.reason`). */
const REASONS = ['not_signed_in', 'timeout', 'no_bot', 'no_picks', 'bad_reply', 'busy'] as const

/** What to do about a failed run, in plain words; a general line for a reason the page does not know. */
export function reasonHint(reason: string | null): string {
  const code = reason && /sign/i.test(reason) ? 'not_signed_in' : reason
  return t(`schedule.why_${(REASONS as readonly string[]).includes(code ?? '') ? code : 'other'}`)
}

/** A failed or stopped run shows this long. */
export const LAST_SHOWN_MS = 24 * 3600_000

/**
 * The line about the newest run when it did not make a mix (check-mm2 MED-1):
 * what happened and what to do. Null when it worked, is older than a day, or
 * a run is going now.
 */
export function lastNote(last: LastRun | null, running: boolean, now = Date.now()): string | null {
  if (!last || running || last.outcome === 'made' || now - last.at > LAST_SHOWN_MS) return null
  const head = last.outcome === 'stopped' ? t('schedule.last_stopped')
    : last.kind === 'now' ? t('schedule.last_failed_now') : t('schedule.last_failed_scheduled')
  return last.outcome === 'stopped' ? head : `${head} ${reasonHint(last.reason)}`
}

export default function SchedulePanel({ schedule, hasMix, save, makeNow }: {
  schedule: Schedule
  /** A ready mix is on the page: no "No mix ready" line. */
  hasMix: boolean
  /** Change the schedule; rejects when the backend refused. */
  save: (patch: Partial<Pick<Schedule, 'on' | 'times' | 'days' | 'bell' | 'zone'>>) => Promise<void>
  /** Make one now; the refusal code, or null once it started. */
  makeNow: () => Promise<MixRefusal | null>
}) {
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const [own, setOwn] = useState('')
  const [refused, setRefused] = useState<MixRefusal | null>(null)
  const [starting, setStarting] = useState(false)
  const { on, times } = schedule
  const full = times.length >= MAX_TIMES

  const change = (patch: Parameters<typeof save>[0]) => {
    if (saving) return
    setSaving(true)
    setFailed(false)
    save(patch).catch(() => setFailed(true)).finally(() => setSaving(false))
  }
  const toggle = (next: boolean) => change(next ? { on: true, zone: browserZone() } : { on: false })
  const sorted = (list: string[]) => [...new Set(list)].sort()
  const flipTime = (hhmm: string) => {
    if (times.includes(hhmm)) {
      if (times.length > 1) change({ times: times.filter(x => x !== hhmm) })
    } else if (!full) {
      change({ times: sorted([...times, hhmm]) })
    }
  }
  const addOwn = () => {
    if (!/^\d\d:\d\d$/.test(own) || times.includes(own) || full) return
    change({ times: sorted([...times, own]) })
    setOwn('')
  }
  const run = () => {
    if (starting || schedule.now.running || schedule.now.left <= 0) return
    setStarting(true)
    setRefused(null)
    makeNow().then(r => setRefused(r), () => setFailed(true)).finally(() => setStarting(false))
  }
  const running = starting || schedule.now.running
  const note = lastNote(schedule.last, running)
  const capped = schedule.now.left <= 0
  const ownTimes = times.filter(x => !(PRESET_TIMES as readonly string[]).includes(x))

  const chip = (hhmm: string, removable = false) => {
    const picked = times.includes(hhmm)
    return (
      <button
        key={hhmm}
        type="button"
        aria-pressed={picked}
        aria-label={removable ? t('schedule.remove_time', { time: clockLabel(hhmm) }) : clockLabel(hhmm)}
        disabled={saving || (!picked && full) || (picked && times.length === 1)}
        onClick={() => flipTime(hhmm)}
        className={`mm-press inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs disabled:opacity-50 ${picked
          ? 'border-[var(--accent)] bg-[var(--accent-subtle)] font-semibold text-[var(--accent)]'
          : 'border-[var(--border)] text-[var(--text)] hover:bg-[var(--bg-hover)]'}`}
      >
        {clockLabel(hhmm)}
        {removable && <X size={11} aria-hidden="true" />}
      </button>
    )
  }

  return (
    <div className="mt-2 flex flex-col gap-3 border-t border-[var(--border)] pt-2" data-testid="mood-schedule-panel">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-semibold text-[var(--text)]">{t('schedule.switch')}</span>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label={t('schedule.switch')}
          disabled={saving}
          onClick={() => toggle(!on)}
          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-60 ${on ? 'bg-[var(--accent)]' : 'bg-[var(--border)]'}`}
          data-testid="mood-schedule-switch"
        >
          {/* Inline: the host stylesheet carries only the classes its own source uses. */}
          <span className="inline-block h-5 w-5 rounded-full bg-white shadow transition-transform" style={{ transform: `translateX(${on ? 22 : 2}px)` }} />
        </button>
      </div>

      {schedule.paused && !on && (
        <div role="status" className="rounded-xl border border-[var(--accent)] px-3 py-2 text-sm text-[var(--text)]" data-testid="mood-schedule-paused">
          <p>{t(`schedule.paused_${schedule.paused}`)}</p>
          {schedule.paused === 'failed' && <p className="mt-1 text-xs">{reasonHint(schedule.last?.reason ?? null)}</p>}
          <div className="mt-2"><Btn primary onClick={() => toggle(true)} disabled={saving}>{t('schedule.resume')}</Btn></div>
        </div>
      )}

      {!on && !schedule.paused && <p className="text-xs text-[var(--muted)]">{t('schedule.off_body')}</p>}

      {on && (
        <>
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1 text-xs font-semibold text-[var(--muted)]">{t('schedule.times')}</legend>
            <div className="flex flex-wrap items-center gap-1.5" data-testid="mood-schedule-times">
              {PRESET_TIMES.map(x => chip(x))}
              {ownTimes.map(x => chip(x, true))}
            </div>
            {times.length === 1 && (
              <p className="text-xs text-[var(--muted)]" data-testid="mood-schedule-one-time">{t('schedule.one_time_hint')}</p>
            )}
            {full ? (
              <p className="text-xs text-[var(--muted)]" data-testid="mood-schedule-full">{t('schedule.times_hint')}</p>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  type="time"
                  value={own}
                  onChange={e => setOwn(e.target.value)}
                  aria-label={t('schedule.own_time')}
                  className="rounded-lg border border-[var(--border)] bg-transparent px-2 py-1 text-xs text-[var(--text)]"
                />
                <Btn onClick={addOwn} disabled={saving || !own}>
                  <Plus size={12} aria-hidden="true" />
                  {t('schedule.add_time')}
                </Btn>
              </div>
            )}
          </fieldset>

          <fieldset>
            <legend className="mb-1 text-xs font-semibold text-[var(--muted)]">{t('schedule.days')}</legend>
            <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t('schedule.days')}>
              {DAYS.map(d => (
                <button
                  key={d}
                  type="button"
                  role="radio"
                  aria-checked={schedule.days === d}
                  disabled={saving}
                  onClick={() => schedule.days !== d && change({ days: d })}
                  className={`mm-press rounded-full border px-3 py-1 text-xs ${schedule.days === d
                    ? 'border-[var(--accent)] bg-[var(--accent-subtle)] font-semibold text-[var(--accent)]'
                    : 'border-[var(--border)] text-[var(--text)] hover:bg-[var(--bg-hover)]'}`}
                >
                  {t(`schedule.days_${d}`)}
                </button>
              ))}
            </div>
          </fieldset>

          <label className="flex items-center gap-2 text-sm text-[var(--text)]">
            <input type="checkbox" checked={schedule.bell} disabled={saving} onChange={e => change({ bell: e.target.checked })} />
            {t('schedule.bell')}
          </label>

          <p className="text-xs text-[var(--muted)]" data-testid="mood-schedule-zone">
            {t('schedule.zone', { zone: zoneLabel(schedule.zone || browserZone()) })}
          </p>
        </>
      )}

      {on && !hasMix && !schedule.now.running && (
        <p className="text-xs text-[var(--muted)]" data-testid="mood-schedule-no-mix">{t('schedule.no_mix')}</p>
      )}

      {note && !schedule.paused && (
        <p role="status" className="rounded-xl border border-[var(--accent)] px-3 py-2 text-sm text-[var(--text)]" data-testid="mood-schedule-last">{note}</p>
      )}

      <p className="text-xs text-[var(--muted)]" data-testid="mood-schedule-week">{weekLine(schedule.week)}</p>

      <div className="flex flex-wrap items-center gap-2">
        <Btn onClick={run} disabled={running || capped} data-testid="mood-schedule-make-now">
          <Sparkles size={13} aria-hidden="true" />
          {running ? t('schedule.making') : t('schedule.make_now')}
        </Btn>
        <span className="text-xs text-[var(--muted)]" data-testid="mood-schedule-left">
          {capped ? t('schedule.cap', { count: MAKE_NOW_CAP })
            : refused === 'no_bot' ? t('schedule.refused_no_bot')
              : running ? '' : t('schedule.left', { count: schedule.now.left })}
        </span>
      </div>

      {failed && <p role="alert" className="text-xs" style={{ color: 'var(--danger)' }}>{t('schedule.failed')}</p>}
    </div>
  )
}
