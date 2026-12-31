import { extractText } from "@/lib/harness/openclaw-gateway-adapter";
import { speechTextFor } from "@/lib/speech-text";
import type { CallEngineId } from "./engine";

/** What a finished call leaves in the chat: the "Call ended" card and what was said. */

export interface CallLine {
  role: "user" | "assistant";
  text: string;
  at: number;
}

export interface EndedCall {
  sessionKey: string;
  engine: CallEngineId;
  /** The provider's id of a live call; its transcript rows are filed under it. Null after a pause: more than one session. */
  voiceSessionId: string | null;
  startedAt: number;
  durationMs: number;
  /** Nobody continued it after a pause. */
  pausedOut?: boolean;
  /** What the page heard while it was up: the transcript until, or unless, the history has it. */
  lines: CallLine[];
}

const SUMMARY_CHARS = 120;

/** One line about the call, off its last answer. No model is asked. */
export function callSummary(lines: readonly CallLine[]): string {
  const last = [...lines].reverse().find((line) => line.role === "assistant" && line.text.trim());
  if (!last) return "";
  const text = speechTextFor(last.text).replace(/\s+/g, " ").trim();
  return text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS).trimEnd()}…` : text;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** The gateway files the last sentences a moment after the call is over. */
const FILED_LATE_MS = 60_000;

/**
 * The call's own rows out of a `chat.history` page: spoken rows only, and of
 * this call — by the id they are filed under, or, for rows that carry no call's
 * id, by when they were said. Shown as the history holds them: a sentence in
 * another language stays as the provider wrote it down.
 */
export function callLinesFromHistory(payload: unknown, call: Pick<EndedCall, "voiceSessionId" | "startedAt" | "durationMs">): CallLine[] {
  const page = record(payload);
  const rows = Array.isArray(page?.messages) ? page.messages : Array.isArray(payload) ? payload : [];
  const prefix = call.voiceSessionId ? `voice:${call.voiceSessionId}:` : null;
  const spoken = rows.map(record).filter((row): row is Record<string, unknown> =>
    row !== null && record(row.provenance)?.kind === "realtime_voice" && (row.role === "user" || row.role === "assistant"));
  const idsOf = (row: Record<string, unknown>) => [row.id, row.messageId, row.idempotencyKey, row.entryId, record(row.__openclaw)?.id];
  const isFiledUnder = (row: Record<string, unknown>, start: string) => idsOf(row).some((id) => typeof id === "string" && id.startsWith(start));
  const filed = prefix ? spoken.filter((row) => isFiledUnder(row, prefix)) : [];
  const from = call.startedAt;
  const until = call.startedAt + call.durationMs + FILED_LATE_MS;
  const mine = filed.length ? filed : spoken.filter((row) => !isFiledUnder(row, "voice:") && typeof row.timestamp === "number" && row.timestamp >= from && row.timestamp <= until);
  return mine
    .map((row) => ({ role: row.role as CallLine["role"], text: extractText(row).trim(), at: Number(row.timestamp) || 0 }))
    .filter((line) => line.text);
}
