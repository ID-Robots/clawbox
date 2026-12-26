import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { TelegramCallbackQuery } from "@/lib/email-approval-telegram";
import { pushPendingAction } from "@/lib/pending-actions";

export class PowerApprovalConflict extends Error {}

export type PowerAction = "restart" | "shutdown" | "update" | "coding_handoff";
/** The owner's answer to a held hand-off (TASK-3660): approve with "cloud" or "local", or deny ("No"). */
export type HandoffChoice = "cloud" | "local";
export interface PowerApproval {
  id: string;
  action: PowerAction;
  reason: string;
  expiresAt: number;
  messages: { chatId: string; messageId: number }[];
  /** A held hand-off's request (src/lib/local-handoff.ts), started only by the owner's answer. Never shown or sent anywhere. */
  handoff?: unknown;
}
const key: unique symbol = Symbol.for("clawbox.power-approval");
const runtime = globalThis as typeof globalThis & {
  [key]?: {
    pending: PowerApproval | null; deniedAt?: number; expiry?: ReturnType<typeof setTimeout>;
    /** A held coding hand-off's own slot, cooldown and timer: it never holds up or cools down a power request. */
    handoff?: PowerApproval | null; handoffDeniedAt?: number; handoffExpiry?: ReturnType<typeof setTimeout>;
  };
};
const state = runtime[key] ??= { pending: null };
/** Where a request is kept (round 7): a held coding hand-off beside a power request, never in its place. */
const SLOTS = {
  power: { pending: "pending", deniedAt: "deniedAt", expiry: "expiry" },
  handoff: { pending: "handoff", deniedAt: "handoffDeniedAt", expiry: "handoffExpiry" },
} as const;
const slotOf = (action: PowerAction) => SLOTS[action === "coding_handoff" ? "handoff" : "power"];
const DENIAL_COOLDOWN_MS = 60_000;
/**
 * How long after its `expiresAt` the expiry timer looks. A timer is not a
 * promise about the WALL clock the expiry is judged by (`Date.now()`), and one
 * that fired a millisecond early would find the request still live and have to
 * come back; a quarter of a second late it never has to, unless the clock has
 * actually been stepped back.
 */
const EXPIRY_SLACK_MS = 250;
/**
 * The longest the expiry timer waits before it looks again. `expiresAt` is a
 * WALL-clock time and the timer runs on the monotonic one, so the gap between
 * them is whatever the box's clock has done since the request was made — and a
 * clock stepped back by more than ~24.8 days (a date set by hand far ahead and
 * then corrected by NTP — the box has no RTC to hold a sane one) makes that gap
 * larger than a timer can hold: Node then logs a `TimeoutOverflowWarning` and
 * fires after 1 ms, the request is still live by the wall-clock test, the timer
 * is armed again at once, and the web server spins on 1 ms timers and floods
 * the journal until the clock catches up. Capped, a request that is still live
 * is simply looked at once a minute. A normal request is looked at twice (one
 * minute in, then at its two-minute expiry), which costs nothing; a clock
 * stepped FORWARD is noticed within a minute rather than at the old deadline.
 */
const EXPIRY_LOOK_MAX_MS = 60_000;

/**
 * Tell every open desktop that the question changed — asked, answered (here,
 * on another desktop or from Telegram) or run out — through the owner-notice
 * ring the desktops already read every 2 s (src/lib/pending-actions.ts). The
 * prompt used to ask the approval route every 5 s, around the clock, on every
 * owner desktop, for a request that almost never exists; it now asks when the
 * ring says there is something to ask about (src/components/PowerApprovalPrompt.tsx).
 *
 * The notice carries no part of the request: the ring is a file the MCP bearer
 * can read and the agent can write, so the prompt's content still comes only
 * from the owner-gated route, and a forged notice can do no more than make a
 * desktop ask it. One id per request and phase, so a desktop that sees the same
 * notice on two polls acts on it once.
 *
 * Never awaited and never thrown: a decision must not wait on — or fail over —
 * a write that only saves the desktops a few seconds (their slow safety poll
 * catches up without it).
 */
function announce(prompt: PowerApproval, phase: "asked" | "settled"): void {
  try {
    void pushPendingAction({ type: "power_approval" }, `power-approval:${prompt.id}:${phase}`).catch(() => undefined);
  } catch { /* The safety poll still brings the desktops up to date. */ }
}

/**
 * Expire `prompt` when its time is up even if nobody asks. Expiry used to be
 * noticed only by the next reader, and the 5 s desktop poll was always the next
 * reader; with that poll gone, a request nobody answered would otherwise stay
 * on every desktop until the slow safety poll. Judged by the same wall-clock
 * test as always (`pendingPowerApproval`): if the box's clock has been stepped
 * back since the request was made, the request is still live by that test and
 * the timer simply looks again — never more than `EXPIRY_LOOK_MAX_MS` later,
 * which is what keeps a large step from overflowing the timer (see there).
 */
function armExpiry(prompt: PowerApproval): void {
  const slot = slotOf(prompt.action);
  clearExpiry(prompt.action);
  const untilExpiry = Math.max(0, prompt.expiresAt - Date.now());
  const timer = setTimeout(() => {
    if (state[slot.expiry] === timer) state[slot.expiry] = undefined;
    if (state[slot.pending] !== prompt) return;
    // Expires it (and tells the desktops) when its time is up, by the same
    // wall-clock rule as every reader; still live means look again.
    pendingPowerApproval();
    if (state[slot.pending] === prompt) armExpiry(prompt);
  }, Math.min(untilExpiry, EXPIRY_LOOK_MAX_MS) + EXPIRY_SLACK_MS);
  // Never what keeps a process alive.
  timer.unref?.();
  state[slot.expiry] = timer;
}

function clearExpiry(action: PowerAction): void {
  const slot = slotOf(action);
  const timer = state[slot.expiry];
  if (timer) clearTimeout(timer);
  state[slot.expiry] = undefined;
}

// Share lazy imports across cleanup and simultaneous chat decisions. These
// modules participate in the approval poller's cycle, so keep them lazy.
let approvalModule: Promise<typeof import("@/lib/email-approval")> | undefined;
let telegramModule: Promise<typeof import("@/lib/email-approval-telegram")> | undefined;
const approvals = () => approvalModule ??= import("@/lib/email-approval");
const telegram = () => telegramModule ??= import("@/lib/email-approval-telegram");
const execFileAsync = promisify(execFile);
const POWER_ACTIONS = { restart: "reboot", shutdown: "poweroff" } as const;

/** The two actions /setup-api/system/power takes. */
export function isPowerAction(action: unknown): action is "restart" | "shutdown" {
  return action === "restart" || action === "shutdown";
}

/** Every action the owner can confirm: power, a software update asked for in chat, and a held coding hand-off. */
export function isApprovalAction(action: unknown): action is PowerAction {
  return isPowerAction(action) || action === "update" || action === "coding_handoff";
}

export function isHandoffChoice(choice: unknown): choice is HandoffChoice {
  return choice === "cloud" || choice === "local";
}

const QUESTION: Record<PowerAction, { ask: string; yes: string; failed: string }> = {
  restart: { ask: "Restart this ClawBox?", yes: "Restart", failed: "The power command failed." },
  shutdown: { ask: "Shut down this ClawBox?", yes: "Shut down", failed: "The power command failed." },
  update: { ask: "Install the ClawBox software update now? The desktop and chat go offline for a few minutes while it installs.", yes: "Update", failed: "The update could not be started." },
  coding_handoff: { ask: "Send this coding task and its folder's files to a cloud model?", yes: "Send to the cloud", failed: "The coding run could not be started." },
};

/**
 * How long a question stands. A held coding hand-off waits longer than a power
 * request: nothing is running meanwhile, and the owner may be away from the desk.
 */
const APPROVAL_TTL_MS: Record<PowerAction, number> = { restart: 120_000, shutdown: 120_000, update: 120_000, coding_handoff: 10 * 60_000 };

/** Pending requests deliberately expire across a server restart; they never execute unattended. */
export function pendingPowerApproval(): PowerApproval | null {
  for (const slot of [SLOTS.power, SLOTS.handoff]) {
    const expired = state[slot.pending];
    if (!expired || expired.expiresAt > Date.now()) continue;
    state[slot.pending] = null;
    clearExpiry(expired.action);
    retirePowerKeyboards(expired);
    announce(expired, "settled");
    void dropHeldFolder(expired);
  }
  // A power request is the one the owner sees while a held coding card waits behind it (round 7).
  return state.pending ?? state.handoff ?? null;
}

export function powerKeyboardPending(): boolean {
  return (pendingPowerApproval()?.messages.length ?? 0) > 0;
}

/**
 * An update already in flight is no question to ask and nothing to start: the
 * conflict says so, and the routes answer it as 409 with this sentence. It
 * includes a server the update restarted that has not yet asked about it,
 * which `startUpdate` alone would not refuse.
 */
const UPDATE_ALREADY_RUNNING = "An update is already running; the desktop shows how it ends.";

async function refuseUpdateInFlight(): Promise<void> {
  // Lazy: the updater is a large module the power path never needs.
  const { startWouldOverlapUpdate } = await import("@/lib/updater");
  if (await startWouldOverlapUpdate()) throw new PowerApprovalConflict(UPDATE_ALREADY_RUNNING);
}

export async function dispatchPowerAction(action: PowerAction): Promise<void> {
  // A held hand-off is started with its request and the owner's choice (resolvePowerApproval), never from here.
  if (action === "coding_handoff") throw new Error("A coding hand-off is started from its own approval");
  if (action === "update") {
    await refuseUpdateInFlight();
    const { startUpdate, UPDATE_ALREADY_IN_PROGRESS } = await import("@/lib/updater");
    const result = startUpdate();
    if (!result.started) {
      // One that claimed the box since the check above, told by the refusal
      // itself: a second look could miss an owner that came and went.
      if (result.error === UPDATE_ALREADY_IN_PROGRESS) throw new PowerApprovalConflict(UPDATE_ALREADY_RUNNING);
      throw new Error(result.error ?? "The update did not start");
    }
    const { prefetchUpdateWhatsNew } = await import("@/lib/update-whats-new-server");
    void prefetchUpdateWhatsNew();
    return;
  }
  const { osUpdateInstalling, OS_UPDATE_INSTALLING } = await import("@/lib/os-updates");
  if (osUpdateInstalling()) throw new PowerApprovalConflict(OS_UPDATE_INSTALLING);
  const systemctlAction = POWER_ACTIONS[action];
  await execFileAsync("/usr/bin/sudo", ["/usr/bin/systemctl", systemctlAction], { timeout: 10_000 });
}

/** One bounded question, not an agent-controlled stream of confirmation popups. */
export async function requestPowerApproval(action: PowerAction, reason: string, handoff?: unknown): Promise<PowerApproval> {
  if (action === "update") await refuseUpdateInFlight();
  const slot = slotOf(action);
  pendingPowerApproval();
  const existing = state[slot.pending];
  if (existing) {
    // A second hand-off is another request, never folded into the one on screen.
    if (existing.action !== action || action === "coding_handoff") throw new PowerApprovalConflict("Another power request is already awaiting confirmation");
    return existing;
  }
  const deniedAt = state[slot.deniedAt];
  if (deniedAt !== undefined && Date.now() - deniedAt < DENIAL_COOLDOWN_MS) {
    throw new PowerApprovalConflict("The owner declined a power request. Wait before asking again.");
  }
  const prompt: PowerApproval = {
    id: crypto.randomBytes(16).toString("hex"), action, reason: reason.slice(0, 200),
    expiresAt: Date.now() + APPROVAL_TTL_MS[action], messages: [],
    ...(handoff !== undefined ? { handoff } : {}),
  };
  state[slot.pending] = prompt;
  armExpiry(prompt);
  // Before the Telegram round trips below: the desktop is where the owner
  // most likely is, and it should not wait on a chat delivery to see this.
  announce(prompt, "asked");
  // A held hand-off is asked on the desktop only: its question names a task the
  // owner wanted kept on the box, which a chat message would carry off it (TASK-3660).
  if (action === "coding_handoff") return prompt;
  // Use the existing dedicated approvals bot, never a second consumer of the
  // harness's main Telegram bot. No configured bot simply means desktop-only.
  try {
    const { approvalBotToken, chatApprovalEnabled, ownerChatIds, startApprovalPoller } = await approvals();
    const { sendApprovalMessage } = await telegram();
    const token = await approvalBotToken();
    if (token && await chatApprovalEnabled()) {
      for (const chatId of (await ownerChatIds()).slice(0, 5)) {
        try {
        const messageId = await sendApprovalMessage(token, chatId,
          `${QUESTION[action].ask}\n\nRequested reason: ${prompt.reason}\n\nExpires in 2 minutes.`, [
            { text: QUESTION[action].yes, callback_data: `pa:${prompt.id}` },
            { text: "Cancel", callback_data: `pd:${prompt.id}` },
          ]);
        prompt.messages.push({ chatId, messageId });
        // Delivery may finish after a desktop decision or expiry.
        if (state.pending !== prompt || prompt.expiresAt <= Date.now()) retirePowerKeyboards(prompt);
        } catch { /* One unavailable chat must not disable already-delivered buttons. */ }
      }
      if (prompt.messages.length) startApprovalPoller();
    }
  } catch { /* The owner can still confirm on the desktop. */ }
  return prompt;
}

/**
 * A held hand-off answered No or run out: the folder its hand-off made goes by the run route's own rule
 * (dropHandoffFolder: only while still empty, never while a held run names it). Never a decision's error.
 */
async function dropHeldFolder(prompt: PowerApproval): Promise<void> {
  const made = prompt.action === "coding_handoff" ? (prompt.handoff as { madeFolder?: unknown } | undefined)?.madeFolder : undefined;
  if (typeof made !== "string") return;
  try {
    const { dropHandoffFolder } = await import("@/lib/local-handoff");
    await dropHandoffFolder(made);
  } catch { /* The folder stays; nothing was started in it. */ }
}

/** Cleanup must never delay power dispatch or turn a decision into an error. */
function retirePowerKeyboards(prompt: PowerApproval): void {
  void (async () => {
    const { approvalBotToken } = await approvals();
    const { clearApprovalKeyboard } = await telegram();
    const token = await approvalBotToken();
    if (token) await Promise.all(prompt.messages.map(m =>
      clearApprovalKeyboard(token, m.chatId, m.messageId).catch(() => undefined)));
  })().catch(() => undefined);
}

/**
 * Claim before dispatch: duplicate taps and competing desktop/chat decisions cannot run twice.
 * A held hand-off's yes names where it runs (`choice`); its "No" starts nothing.
 */
export async function resolvePowerApproval(id: string, action: PowerAction, approve: boolean, choice?: HandoffChoice): Promise<boolean> {
  const slot = slotOf(action);
  pendingPowerApproval();
  const prompt = state[slot.pending];
  if (!prompt || prompt.id !== id || prompt.action !== action) return false;
  if (action === "coding_handoff" && approve && !isHandoffChoice(choice)) return false;
  state[slot.pending] = null;
  clearExpiry(action);
  // A "No" cools down only its own slot: a declined coding card never holds back a power request.
  if (!approve) state[slot.deniedAt] = Date.now();
  retirePowerKeyboards(prompt);
  // Every other desktop takes the question down — this one did, or the owner
  // answered in Telegram — whichever way it went.
  announce(prompt, "settled");
  if (!approve) await dropHeldFolder(prompt);
  if (approve && prompt.action === "coding_handoff") {
    const { startHeldHandoff } = await import("@/lib/local-handoff");
    await startHeldHandoff(prompt.handoff, choice as HandoffChoice);
  } else if (approve) await dispatchPowerAction(prompt.action);
  return true;
}

/** Only Telegram's direct, owner-allowlisted callback can resolve the chat question. */
export async function applyPowerApprovalCallback(query: TelegramCallbackQuery): Promise<boolean> {
  const data = query.data ?? "";
  if (!/^(pa|pd):[a-f0-9]{32}$/.test(data)) return false;
  const { ownerChatIds, approvalBotToken } = await approvals();
  const { answerCallback, replyInChat } = await telegram();
  const token = await approvalBotToken();
  if (!token) return true;
  const say = (text: string) => answerCallback(token, query.id, text).catch(() => undefined);
  if (!(await ownerChatIds()).includes(String(query.from.id))) {
    await say("Only this ClawBox's owner can confirm.");
    return true;
  }
  const prompt = pendingPowerApproval();
  if (!prompt || prompt.id !== data.slice(3) || !prompt.messages.some(m =>
    m.chatId === String(query.message?.chat.id) && m.messageId === query.message?.message_id)) {
    await say("That request has expired or was already answered.");
    return true;
  }
  // Acknowledge before teardown so Telegram does not leave a spinning button.
  await say(data.startsWith("pa:") ? "Confirmed." : "Cancelled.");
  try { await resolvePowerApproval(prompt.id, prompt.action, data.startsWith("pa:")); }
  catch (err) {
    // An update already in flight is not a failure to retry: say what it is.
    const said = err instanceof PowerApprovalConflict
      ? err.message
      : `${QUESTION[prompt.action].failed} Please try again from the desktop.`;
    for (const m of prompt.messages) await replyInChat(token, m.chatId, said, m.messageId).catch(() => undefined);
  }
  return true;
}
