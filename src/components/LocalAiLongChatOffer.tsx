"use client";

import { localModelsEn } from "@/lib/edition-translations/en-local-models";
import { useTr } from "@/lib/i18n-floor";
import { LOCAL_COMPACTION_DEADLINE_MS, shortTokenCount } from "@/lib/chat-local-fit";

/**
 * The choice a long conversation gets when its chat is on Local AI (TASK-2127):
 * "This conversation is too long for the local model" — start a new chat with
 * Local AI (recommended: one click, and a message the owner already sent goes
 * with it) or shorten this one first.
 *
 * Without it, switching a ~100k-token chat to Gemma and asking one line meant
 * minutes of OpenClaw summarizing the history with the 2B model while the
 * status line said the model was loading. Two shapes:
 *  - `fit`: the conversation is larger than the local model's window — both
 *    choices, and the × to carry on as it is;
 *  - `timeout`: a local turn or a "shorten first" was still summarizing after
 *    LOCAL_COMPACTION_DEADLINE_MS and was stopped — the new chat alone.
 */
export interface LocalAiLongChatOfferProps {
  kind: "fit" | "timeout" | "failed";
  /** The conversation's size and the local window, for the `fit` sentence. */
  tokens?: number | null;
  window?: number | null;
  /** The message the owner sent, waiting for the choice. */
  pendingText?: string | null;
  /** A shorten is running: its button is spent. */
  shortening?: boolean;
  /** Absent where no new chat can be opened (a chat tab in a window of its own). */
  onNewChat?: () => void;
  onShorten?: () => void;
  onDismiss: () => void;
}

/** The waiting message as the card quotes it: one line, at most 120 characters. */
function quoted(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

export default function LocalAiLongChatOffer({
  kind, tokens, window, pendingText, shortening, onNewChat, onShorten, onDismiss,
}: LocalAiLongChatOfferProps) {
  const tr = useTr();
  const t = (key: string, params?: Record<string, string | number>) => tr(key, localModelsEn[key], params);
  const title = kind === "timeout"
    ? t("localModels.longChat.timeoutTitle", { seconds: Math.round(LOCAL_COMPACTION_DEADLINE_MS / 1000) })
    : t("localModels.longChat.title");
  const body = kind === "timeout"
    ? t("localModels.longChat.timeoutBody")
    : kind === "failed"
      ? t("localModels.longChat.failed")
      : t("localModels.longChat.body", {
        tokens: shortTokenCount(tokens ?? 0),
        window: shortTokenCount(window ?? 0),
      });
  return (
    <div
      role="alert"
      data-testid="chat-local-ai-long-chat"
      data-kind={kind}
      className="chat-ask"
    >
      <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
        <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 19, color: "var(--chat-wait-ink)", marginTop: 1, flexShrink: 0 }}>
          {kind === "fit" ? "history" : "timer_off"}
        </span>
        <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
          <strong style={{ color: "var(--chat-ink)", fontWeight: 600, fontSize: 14 }}>{title}</strong>
          <span style={{ color: "var(--chat-ink-2)", fontSize: 13.5, lineHeight: 1.5 }}>{body}</span>
          {pendingText && (
            <span data-testid="chat-local-ai-long-chat-pending" className="chat-ask-note">
              <q style={{ fontStyle: "italic", color: "var(--chat-ink-2)" }}>{quoted(pendingText)}</q>{" "}
              {t("localModels.longChat.pending")}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label={t("localModels.chatBannerDismiss")}
          data-testid="chat-local-ai-long-chat-dismiss"
          className="chat-icon-button"
          style={{ margin: "-4px -6px 0 0" }}
        >
          <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 17 }}>close</span>
        </button>
      </div>
      <div className="chat-ask-actions">
        {onNewChat && (
        <button
          type="button"
          onClick={onNewChat}
          data-testid="chat-local-ai-long-chat-new"
          className="chat-button"
          data-kind="primary"
        >
          <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 16 }}>add_comment</span>
          {t("localModels.longChat.newChat")}
          <span
            style={{
              marginLeft: 2, padding: "1px 6px", borderRadius: 999, fontSize: 10.5, fontWeight: 600,
              background: "rgba(26,14,5,0.16)",
            }}
          >
            {t("localModels.longChat.recommended")}
          </span>
        </button>
        )}
        {kind === "fit" && onShorten && (
          <button
            type="button"
            onClick={onShorten}
            disabled={shortening}
            data-testid="chat-local-ai-long-chat-shorten"
            className="chat-button"
          >
            {t("localModels.longChat.shorten")}
          </button>
        )}
      </div>
    </div>
  );
}
