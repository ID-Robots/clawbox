'use client'

import React from 'react'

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

const SUGGESTIONS: { id: string; icon: string; fallback: string; owner?: boolean }[] = [
  { id: 'abilities', icon: 'explore', fallback: 'What can you do on this box?' },
  { id: 'mail', icon: 'mail', fallback: 'Summarise my unread email', owner: true },
  { id: 'app', icon: 'widgets', fallback: 'Build me a small app', owner: true },
  { id: 'health', icon: 'monitor_heart', fallback: 'Is this box healthy?', owner: true },
]

/**
 * An empty conversation. A suggestion goes into the composer, unsent: the owner
 * finishes the sentence, and nothing runs on a stray click. `owner` ones ask for
 * things only the owner's chat can do.
 */
export function ChatEmptyState({ hermes, owner, onSuggest, children }: {
  hermes: boolean
  owner: boolean
  onSuggest?: (text: string) => void
  children?: React.ReactNode
}) {
  const { t } = useT()
  const tr = useTr()
  const offered = SUGGESTIONS.filter(s => owner || !s.owner)
  return (
    <div className="chat-state">
      <img src={hermes ? '/hermes-agent.png' : '/clawbox-crab.png'} alt="" style={{ width: 52, height: 52, objectFit: 'contain' }} />
      <p className="chat-state-title">{t('chat.saySomething')}</p>
      {onSuggest && (
        <div className="chat-suggestions" role="group" aria-label={tr('chat.suggest.label', 'Ideas to start with')}>
          {offered.map(s => {
            const text = tr(`chat.suggest.${s.id}`, s.fallback)
            return (
              <button key={s.id} type="button" className="chat-suggestion" data-testid="chat-suggestion" onClick={() => onSuggest(text)}>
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
