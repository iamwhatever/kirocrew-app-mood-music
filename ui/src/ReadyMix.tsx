/**
 * The ready mix (design-mm 3.2, plan-review-3 L11): a short list the DJ Bot
 * made ahead of time, at the top of the Listen tab. Play is the one filled
 * button; "Skip this one" puts it away; a change chip asks the Bot for one more
 * list with this one as the earlier conversation. Three songs show at first
 * and the why lines are folded, so the card stays shorter than the screen.
 */
import { useState } from 'react'
import { Bot, Play, X } from 'lucide-react'
import { Btn } from '@kirocrew/app-sdk/ui'
import { activeLocale } from '@kirocrew/app-sdk'
import { t } from './i18n'
import { CARD_STYLE } from './cardStyle'
import type { ReadyMix as Mix } from './api'

/** Songs shown before "Show all". */
export const MIX_FIRST = 3

export type MixChange = 'calmer' | 'upbeat' | 'new_artists' | 'known'
export const MIX_CHANGES: readonly MixChange[] = ['calmer', 'upbeat', 'new_artists', 'known']

function locale(): string {
  try { return activeLocale() || 'en' } catch { return 'en' }
}

/** "7:02 PM" today, "Tue 7:02 PM" on another day, in the person's language. */
export function readySince(madeAt: number, now = Date.now()): string {
  const made = new Date(madeAt * 1000)
  const today = new Date(now).toDateString() === made.toDateString()
  try {
    return new Intl.DateTimeFormat(locale(), today
      ? { hour: 'numeric', minute: '2-digit' }
      : { weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(made)
  } catch {
    return made.toLocaleTimeString()
  }
}

export default function ReadyMix({ mix, botName, busy, changing = false, onPlay, onSkip, onChange }: {
  mix: Mix
  botName: string
  /** A turn is out: the chips wait, Play and Skip still work. */
  busy: boolean
  /** A change chip's turn on this mix is out. */
  changing?: boolean
  onPlay: () => void
  onSkip: () => void
  onChange: (change: MixChange) => void
}) {
  const [all, setAll] = useState(false)
  const [why, setWhy] = useState(false)
  const shown = all ? mix.songs : mix.songs.slice(0, MIX_FIRST)
  const hasWhy = mix.songs.some(s => s.why)
  return (
    <section
      className="rounded-2xl border border-[var(--accent)] p-3"
      style={CARD_STYLE}
      aria-labelledby="mood-mix-title"
      data-testid="mood-ready-mix"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <h2 id="mood-mix-title" className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text)]">
          <Bot size={14} aria-hidden="true" />
          {t('mix.title')}
        </h2>
        <span className="text-xs text-[var(--muted)]" data-testid="mood-mix-since">
          {mix.made_at ? t('mix.ready_since', { time: readySince(mix.made_at) }) : botName}
        </span>
      </header>
      {mix.note && <p className="mt-1 text-sm text-[var(--text)]" data-testid="mood-mix-note">{mix.note}</p>}
      {mix.mood_tags.length > 0 && (
        <p className="mt-1.5 flex flex-wrap gap-1">
          {mix.mood_tags.map(tag => (
            <span key={tag} className="rounded-full border border-[var(--border)] px-2 py-0.5 text-[11px] text-[var(--muted)]">{tag}</span>
          ))}
        </p>
      )}
      <ol className="mt-2 flex flex-col gap-1" data-testid="mood-mix-songs">
        {shown.map((s, i) => (
          <li key={`${s.title}|${s.artist}|${i}`} className="text-sm text-[var(--text)]" data-testid="mood-mix-song">
            <span className="mr-1.5 text-xs text-[var(--muted)]">{i + 1}.</span>
            <span className="font-semibold">{s.title}</span>
            {s.artist && <span className="text-[var(--muted)]"> · {s.artist}</span>}
            {why && s.why && <span className="mt-0.5 block pl-4 text-xs text-[var(--muted)]" data-testid="mood-mix-why">{s.why}</span>}
          </li>
        ))}
      </ol>
      <div className="mt-1 flex flex-wrap gap-x-3">
        {mix.songs.length > MIX_FIRST && (
          <button type="button" className="text-xs text-[var(--accent)] hover:underline" onClick={() => setAll(a => !a)} aria-expanded={all}>
            {all ? t('mix.show_less') : t('mix.show_all', { count: mix.songs.length })}
          </button>
        )}
        {hasWhy && (
          <button type="button" className="text-xs text-[var(--accent)] hover:underline" onClick={() => setWhy(w => !w)} aria-expanded={why}>
            {why ? t('mix.why_hide') : t('mix.why_show')}
          </button>
        )}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <Btn primary onClick={onPlay} data-testid="mood-mix-play">
          <Play size={13} aria-hidden="true" />
          {t('mix.play')}
        </Btn>
        <Btn onClick={onSkip} data-testid="mood-mix-skip">
          <X size={13} aria-hidden="true" />
          {t('mix.skip')}
        </Btn>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5" role="group" aria-label={t('mix.change')}>
        <span className="text-xs text-[var(--muted)]">{t('mix.change')}</span>
        {MIX_CHANGES.map(c => (
          <button
            key={c}
            type="button"
            disabled={busy}
            onClick={() => onChange(c)}
            className="mm-press rounded-full border border-[var(--border)] px-3 py-1 text-xs text-[var(--text)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            {t(`mix.${c}`)}
          </button>
        ))}
      </div>
      {changing && <p role="status" className="mt-2 text-xs text-[var(--muted)]" data-testid="mood-mix-changing">{t('mix.changing')}</p>}
    </section>
  )
}
