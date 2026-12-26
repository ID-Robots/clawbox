"use client";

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
      <div
        role="alert"
        data-testid="chat-connection-error"
        style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, fontSize: 12.5, lineHeight: 1.4, color: "rgba(255,255,255,0.75)" }}
      >
        <span style={{ flex: "1 1 180px", minWidth: 0, overflowWrap: "anywhere" }}>{error}</span>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            style={{
              background: "rgba(249,115,22,0.2)", border: "1px solid rgba(249,115,22,0.3)", color: "#f97316",
              borderRadius: 8, padding: "6px 14px", cursor: "pointer", fontSize: 13, fontWeight: 500,
            }}
          >{t("chat.retry")}</button>
        )}
      </div>
    );
  }
  if (!away) return null;
  return (
    <div role="status" data-testid="chat-away" style={{ fontSize: 12, lineHeight: 1.4, color: "rgba(255,255,255,0.55)" }}>
      {t("chat.away")}
    </div>
  );
}
