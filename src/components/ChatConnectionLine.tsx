"use client";

import { ChatMark } from "./ChatStates";

/**
 * What the chat says about its connection, right above the message box and
 * never over the conversation (TASK-3965): one calm line while it reconnects
 * by itself, or the reason and Retry when the connection was refused.
 */
export function ChatConnectionLine({ away, error, onRetry, t }: {
  away: boolean;
  error: string | null;
  /** Absent where a retry could do nothing: a signed-out page is leaving for /login. */
  onRetry?: () => void;
  t: (key: string) => string;
}) {
  if (error) {
    return (
      <div role="alert" data-testid="chat-connection-error" className="chat-strip" data-tone="bad">
        <span className="material-symbols-rounded" aria-hidden="true">cloud_off</span>
        <span style={{ flex: "1 1 180px", minWidth: 0, overflowWrap: "anywhere" }}>{error}</span>
        {onRetry && <button type="button" className="chat-link-button" onClick={onRetry}>{t("chat.retry")}</button>}
      </div>
    );
  }
  if (!away) return null;
  return <div data-testid="chat-away" role="status" className="chat-strip"><ChatMark working /><span>{t("chat.away")}</span></div>;
}
