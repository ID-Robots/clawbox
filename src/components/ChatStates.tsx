'use client'

import React, { useMemo } from 'react'

import { suggestionsFor } from '@/lib/chat-suggestions'
import { useT } from '@/lib/i18n'
import { useTr } from '@/lib/i18n-floor'

// ── What both chats draw around a conversation ──
//
// The mascot popup and the full page each had their own spinner, their own
// error panel and their own empty state, and they had drifted. One of each
// here; the look is app/chat.css, the reasons docs/design/chat.md.

/** The chat's one sign of work: an orange ring that turns; still under reduced motion (chat.css). */
export function ChatSpinner({ size = 12 }: { size?: number }) {
  return <span className="chat-spinner" aria-hidden="true" style={{ width: size, height: size }} />
}

/** One quiet line of what is going on now. `clock` ticks outside the live text. */
export function ChatStatusLine({ children, clock, testId, icon, tone }: {
  children: React.ReactNode
  clock?: React.ReactNode
  testId?: string
  /** A symbol in place of the ring, for a line that reports rather than works. */
  icon?: string
  tone?: 'wait'
}) {
  return (
    <div className="chat-status" data-testid={testId} data-tone={tone} role="status">
      {icon ? <span className="material-symbols-rounded" aria-hidden="true">{icon}</span> : <ChatSpinner />}
      {/* Only words that say work is going on shimmer (chat.css): the text stands still, so nothing is announced twice. */}
      <span className={icon || tone ? undefined : 'chat-shimmer'}>{children}</span>
      {clock}
    </div>
  )
}

/** The top of a conversation that goes on before what is shown: loads more, and says when that was all of it. */
export function ChatOlderMessages({ older }: { older: { place: 'more' | 'start' | null; loading: boolean; load: () => Promise<void> } }) {
  const tr = useTr()
  if (older.place === null) return null
  if (older.place === 'start') return <div className="chat-whisper" data-testid="chat-older-start" role="status"><span>{tr('chat.olderStart', 'This is the start of the conversation')}</span></div>
  return (
    <div className="chat-older">
      <button type="button" className="chat-button" data-testid="chat-older" aria-busy={older.loading} onClick={() => { void older.load() }}>
        {older.loading && <ChatSpinner />}
        {older.loading ? tr('chat.olderLoading', 'Loading older messages…') : tr('chat.olderLoad', 'Load older messages')}
      </button>
    </div>
  )
}

export function ChatConnectingState({ children }: { children: React.ReactNode }) {
  return (
    <div className="chat-state" role="status" aria-live="polite">
      <ChatSpinner size={24} />
      <span>{children}</span>
    </div>
  )
}

/** The conversation is being read. Faded in late (chat.css), so a read that answers at once shows nothing. */
export function ChatReadingState({ testId, label }: { testId: string; label: string }) {
  return (
    <div className="chat-state chat-reading" data-testid={testId} role="status" aria-label={label}>
      <ChatSpinner size={24} />
    </div>
  )
}

export function ChatErrorState({ message, retryLabel, onRetry }: { message: string; retryLabel: string; onRetry?: () => void }) {
  return (
    <div className="chat-state" role="alert">
      <span className="chat-state-icon" aria-hidden="true"><span className="material-symbols-rounded">cloud_off</span></span>
      <span style={{ maxWidth: 380 }}>{message}</span>
      {onRetry && <button type="button" className="chat-button" onClick={onRetry}>{retryLabel}</button>}
    </div>
  )
}

/** The same, under a conversation: a line over the composer, in sight wherever the reader has scrolled. */
export function ChatErrorStrip({ message, retryLabel, onRetry }: { message: string; retryLabel: string; onRetry?: () => void }) {
  return (
    <div className="chat-strip" data-tone="bad" data-testid="chat-connection-error" role="alert">
      <span className="material-symbols-rounded" aria-hidden="true">cloud_off</span>
      <span style={{ flex: 1, minWidth: 0 }}>{message}</span>
      {onRetry && <button type="button" className="chat-link-button" onClick={onRetry}>{retryLabel}</button>}
    </div>
  )
}

/**
 * An empty conversation. A press on a suggestion sends it at once
 * (chat-suggestions.ts has the list and says which four it is).
 */
export function ChatEmptyState({ chat, user, hermes, owner, onSuggest, children }: {
  /** The conversation on screen: its four stay the same until it has begun. */
  chat: string
  /** Whose chat it is; null is the owner's. */
  user: string | null
  hermes: boolean
  /** The box said the owner is signed in; anything less gets what everyone may ask. */
  owner: boolean
  /** None while it is not known who is signed in: nothing is offered. */
  onSuggest?: (text: string, keyboard: boolean) => void
  children?: React.ReactNode
}) {
  const { t } = useT()
  const tr = useTr()
  const offers = onSuggest !== undefined
  const offered = useMemo(() => (offers ? suggestionsFor(chat, { user, owner, hermes }) : []), [offers, chat, user, owner, hermes])
  return (
    <div className="chat-state">
      <img src={hermes ? '/hermes-agent.png' : '/clawbox-crab.png'} alt="" style={{ width: 52, height: 52, objectFit: 'contain' }} />
      <p className="chat-state-title">{t('chat.saySomething')}</p>
      {onSuggest && (
        <div className="chat-suggestions" role="group" aria-label={tr('chat.suggest.label', 'Ideas to start with')}>
          {offered.map(s => {
            const text = tr(`chat.suggest.${s.id}`, s.fallback)
            return (
              <button key={s.id} type="button" className="chat-suggestion" data-testid="chat-suggestion" onClick={(e) => onSuggest(text, e.detail === 0)}>
                <span className="material-symbols-rounded" aria-hidden="true">{s.icon}</span>
                <span>{text}</span>
              </button>
            )
          })}
        </div>
      )}
      {children}
    </div>
  )
}

/** Runs whose cards left on their own after a clean finish: the way back to them. */
export const ChatRestoreRunsChip = React.forwardRef<HTMLButtonElement, { label: string; onClick: () => void }>(
  function ChatRestoreRunsChip({ label, onClick }, ref) {
    return (
      <div data-testid="coding-agent-restore-row" style={{ position: 'sticky', bottom: 0, display: 'flex', justifyContent: 'flex-end', zIndex: 1, pointerEvents: 'none' }}>
        <button ref={ref} type="button" data-testid="coding-agent-restore" className="chat-restore-chip" onClick={onClick} title={label} aria-label={label}>
          <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 21 }}>smart_toy</span>
        </button>
      </div>
    )
  },
)
