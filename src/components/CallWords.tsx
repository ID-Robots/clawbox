"use client";

import { useSyncExternalStore } from "react";
import type { LiveWords } from "@/lib/call/live-words";
import { renderText } from "@/lib/chat-markdown";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
function subscribeMotion(onChange: () => void): () => void {
  const query = window.matchMedia?.(REDUCED_MOTION);
  query?.addEventListener?.("change", onChange);
  return () => query?.removeEventListener?.("change", onChange);
}
const readMotion = () => window.matchMedia?.(REDUCED_MOTION)?.matches ?? false;

/**
 * What the assistant says in a call, in the chat as it says it: lit where its
 * voice is, paler where it has not been. Drawn as the answer it becomes, and
 * rendered by itself: the chat around it does not follow every word.
 */
export default function CallWords({ words, id }: { words: LiveWords; id: number }) {
  const row = useSyncExternalStore(words.subscribe, () => words.row(id), () => null);
  const still = useSyncExternalStore(subscribeMotion, readMotion, () => false);
  if (!row?.text) return null;
  const [from, to] = row.now ?? [row.said, row.said];
  return (
    <div className="chat-row" data-role="assistant" data-testid="call-words" data-live={row.endedAt === null}>
      <div className="chat-answer">
        {row.endedAt !== null ? renderText(row.text) : still ? <div>{row.text}</div> : (
          <div>
            {row.text.slice(0, from)}
            {from < to && <mark className="chat-said-now" data-testid="call-words-now">{row.text.slice(from, to)}</mark>}
            {to < row.text.length && <span className="chat-not-said" data-testid="call-words-ahead">{row.text.slice(to)}</span>}
          </div>
        )}
      </div>
    </div>
  );
}
