'use client'

import { useTr } from '@/lib/i18n-floor'
import { saysMoreThanLabel, type ReplySuggestion } from '@/lib/chat-reply-suggestions'

/**
 * The end of a conversation that is offered replies (TASK-3847).
 *
 * One room for both things that stand under the newest answer: the line that
 * says the assistant is working, and then the suggested replies. It keeps its
 * height while empty, so the answer stays where it is when they arrive.
 *
 * A reply has the owner's own shape, unfilled, on the owner's side: words not
 * said yet. The bubble says them at once; the pencil puts them in the composer
 * to be changed first. Neither does anything but write to the assistant. What
 * is sent is always there to be read: under the label, when it says more.
 */
export function ChatNextReplies({ enabled, suggestions, onSend, onEdit, onPress, children }: {
  /** The chat has a source. Without one this adds nothing to the page. */
  enabled: boolean
  suggestions: readonly ReplySuggestion[]
  /** `keyboard`: pressed from the keyboard, whose place goes with the bubble. */
  onSend: (suggestion: ReplySuggestion, keyboard: boolean) => void
  onEdit: (suggestion: ReplySuggestion) => void
  /** Before the press lands: where a phone keeps its keyboard as it is. */
  onPress?: (e: React.MouseEvent) => void
  children?: React.ReactNode
}) {
  const tr = useTr()
  const label = tr('chat.reply.label', 'Suggested replies')
  const edit = tr('chat.reply.edit', 'Edit before sending')
  if (!enabled) return <>{children}</>
  return (
    <div className="chat-next" data-testid="chat-next">
      {children}
      {suggestions.length > 0 && (
        <div className="chat-replies" role="group" aria-label={label} data-testid="chat-replies" onMouseDown={onPress}>
          {suggestions.map((s) => (
            <div key={s.send} className="chat-reply">
              <button type="button" className="chat-reply-send" data-testid="chat-reply-send" onClick={(e) => onSend(s, e.detail === 0)}>
                <span className="chat-reply-label">{s.label}</span>
                {saysMoreThanLabel(s) && <> <span className="chat-reply-full">{s.send}</span></>}
              </button>
              <button
                type="button"
                className="chat-reply-edit"
                data-testid="chat-reply-edit"
                title={edit}
                aria-label={`${edit}: ${s.label}`}
                onClick={() => onEdit(s)}
              >
                <span className="material-symbols-rounded" aria-hidden="true">edit</span>
              </button>
            </div>
          ))}
        </div>
      )}
      <span className="sr-only" role="status" data-testid="chat-replies-status">
        {suggestions.length > 0 ? `${label}: ${suggestions.length}` : ''}
      </span>
    </div>
  )
}
