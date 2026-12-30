// A chat whose connection dropped comes back by itself (TASK-3965): when it
// tries again, what makes it try at once, and which failure was the connection's.
// Shared by both chats, so the popup and the full page cannot drift.

import { canResendUnacknowledged, isGatewayRestartingRefusal } from "@/lib/chat-gateway-starting";
import { HarnessError } from "@/lib/harness/transport";

/**
 * A turn a chat lost its connection to: `ended` once the box has said that it is
 * over. `unread`: taken up as running because its read failed, so every read is
 * asked about it until one says that it has ended.
 */
export interface CutOffRun { runId: string; key: string; ended?: boolean; unread?: boolean }

/** What the Hermes adapter says of a stream that ended without its answer. */
export const CUT_OFF_REPLY = "The reply was cut off before it finished.";

const RECONNECT_MIN_DELAY_MS = 3_000;
const RECONNECT_MAX_DELAY_MS = 15_000;

/**
 * The wait before the next try of a chat that was connected once, after `tries`
 * failed ones: 3 s at first, a restart being ten to twenty seconds, then slowly
 * up to 15 s. There is no last try — a gateway start has taken eight minutes,
 * and a chat that gave up after five waited for a click instead.
 */
export function reconnectDelayMs(tries: number): number {
  return Math.min(RECONNECT_MAX_DELAY_MS, Math.max(RECONNECT_MIN_DELAY_MS, tries * 500));
}

/**
 * When the gateway closes the socket with an auth rejection (it rate-limits a
 * client after too many failed auth attempts), retrying on the ordinary cadence
 * just re-trips the limiter and the lockout never clears. Back off hard so the
 * cooldown can expire, then the next attempt succeeds without a reload.
 */
export const AUTH_BACKOFF_DELAY = 30_000;

/** The gateway closed the socket over the sign-in: trying again quickly only trips its rate limit. */
export function isRefusedSignInClose(event: { code?: number; reason?: string } | null | undefined): boolean {
  return event?.code === 1008 || /unauthor|rate.?limit|too many/i.test(event?.reason ?? "");
}

/**
 * Did this request fail because the connection went away, rather than because
 * the gateway refused it? Such a turn is held and sent again under its own key.
 *
 * Matched whole: these are the chats' own words for the socket (`failPending`,
 * `wsRequest`), and a gateway refusal that merely mentions something "not
 * connected" is an answer, not a drop.
 */
export function isConnectionDrop(err: unknown): boolean {
  if (!(err instanceof HarnessError) || err.code !== "not-connected") return false;
  return /^(?:not connected|connection restarted)$/i.test(err.message);
}

/** How often one message goes out again before it is given back as not delivered. */
export const MAX_RESENDS = 5;

/** What a chat says of messages it gives back as not delivered. */
export function undeliveredText(count: number): string {
  return `Could not deliver ${count} queued message${count === 1 ? "" : "s"} — gateway is unreachable.`;
}

/** Longer than any restart: a gateway that refuses as restarting and never does is asked again after it. */
export const RESTART_WAIT_MS = 10 * 60_000;

/**
 * What is held and sent again under its key once the chat is back: a send the
 * connection dropped under (`drop`: it may have arrived), and one the gateway
 * refused because it is going down for a restart (`refused`: it did not, and
 * nothing more goes out on that socket). A typed command on a gateway goes out
 * once only (`canResendUnacknowledged`); Hermes knows a command it has done.
 */
export function heldAfter(err: unknown, text: string, liveConnection: boolean, attachments: readonly unknown[] = []): "drop" | "refused" | null {
  if (liveConnection && !canResendUnacknowledged(text, attachments)) return null;
  if (isConnectionDrop(err)) return "drop";
  return liveConnection && isGatewayRestartingRefusal(err) ? "refused" : null;
}

/**
 * Run `onReturn` when a wait for the next try should end now: the person looks
 * at the page again, or the network is back (`networkBack`, which also outdates
 * an attempt still open on the old network).
 */
export function watchForReturn(onReturn: (networkBack: boolean) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const looking = () => { if (document.visibilityState !== "hidden") onReturn(false); };
  const online = () => onReturn(true);
  window.addEventListener("focus", looking);
  document.addEventListener("visibilitychange", looking);
  window.addEventListener("online", online);
  return () => {
    window.removeEventListener("focus", looking);
    document.removeEventListener("visibilitychange", looking);
    window.removeEventListener("online", online);
  };
}
