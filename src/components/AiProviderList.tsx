"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import AIProviderIcon from "./AIProviderIcon";
import AnthropicAccountsCard from "./AnthropicAccountsCard";
import ClawboxAiUsageCard from "./ClawboxAiUsageCard";
import { useInClawBoxApp } from "@/lib/use-in-clawbox-app";
import PluginRepairNotice from "./PluginRepairNotice";
import ProviderConnectionLabel from "./ProviderConnectionLabel";
import { Button, Icon, InKit, Loading, Note, Section, Switch, Tag } from "./kit";
import { useProviderStatus } from "@/hooks/useProviderStatus";
import { useProviderAuthTasks } from "@/hooks/useProviderAuthTasks";
import { notifyBackgroundTaskStarted, waitForBackgroundTaskEnd } from "@/lib/background-task-client";
import type { ProviderAuthTask } from "@/lib/provider-auth-task-client";
import { notifyProvidersChanged } from "@/lib/ui-events";
import type { ProviderStatusRow } from "@/lib/provider-status";

/**
 * The cloud providers the owner has connected, each row with its state,
 * whether it is the default, and a switch that takes it out of routing
 * without touching its credential. Providers without a sign-in are not
 * listed; connecting one is the panel below this list, and the on-device
 * engines have their own tab (Settings → Local AI).
 *
 * A SWITCH AND A SIGN-OUT, for two different asks. A disabled provider keeps
 * its key (or its OAuth grant) and simply stops being offered to the chat and
 * the fallback chain; "Sign out of <Provider>" removes the credential from the
 * box (`/setup-api/providers/sign-out`). Neither may re-route the chat behind
 * the owner's back, so on the DEFAULT row both are locked with the same "make
 * another provider the default first" hint — except ClawBox AI's sign-out,
 * which stays offered there (#1369: the box's own provider, the one a box with
 * nothing else has no other way out of; its row then reads "Sign in again").
 * The rules live in the routes; this component only reflects them.
 *
 * THE BOX'S WORK, NOT THE WINDOW'S (TASK-2148). A sign-out — and the box's
 * half of a sign-in — runs as a background task of the box
 * (src/lib/provider-auth-tasks.ts), which the desktop's corner card shows
 * too. This list follows the task by its id; closing Settings only stops the
 * following. Opened again (here, in another tab, on another device) it reads
 * the tasks the box is running (`useProviderAuthTasks`) and draws the change
 * in progress: a sign-out's row in hand with its spinner, followed to its end
 * exactly as if this window had started it; a provider being connected as a
 * row of its own with the same spinner. Every row's controls wait while any
 * change runs — the box runs one at a time.
 */

/** How long the armed "Sign out — tap again" waits for the second tap. */
const SIGN_OUT_CONFIRM_MS = 5_000;
/**
 * How long "Signed out of …" stays up once the box's answer shows the row
 * signed out. globals.css `provider-sign-out-note` folds it away over the last
 * quarter second of the same span — keep the two together.
 */
const SIGNED_OUT_NOTE_MS = 3_000;
/**
 * How long a row just signed out is held: the fold of one the box no longer
 * lists (`provider-row-leave`, 320 ms) or the brightening of one it still does
 * (`provider-row-settle`), and a little over.
 */
const SIGNED_OUT_ROW_MS = 600;
/**
 * The longest the request that STARTS a sign-out is waited for. The sign-out
 * itself is a task of the box, followed for as long as it runs; its request
 * answers at once, and one that never answers must not hold every row's
 * controls for good.
 */
export const SIGN_OUT_REQUEST_MS = 150_000;
/**
 * The longest a sign-out that landed waits on the box's re-read before it lets
 * the row go — for a read that never finishes at all. A read that finishes,
 * answered or failed, ends the wait itself; on a board one takes seconds.
 */
export const SIGN_OUT_SETTLE_MS = 30_000;

/** A row as it was when its sign-out was tapped, and where it stood in the list. */
interface HeldRow {
  row: ProviderStatusRow;
  index: number;
}

/**
 * A sign-out in flight: the box's task removing the sign-in (`request`), the
 * restart behind it (`restarting`, the task's own step), and the box's re-read
 * after it (`settling`, with the number of that read — `useProviderStatus`).
 */
interface SignOutFlow extends HeldRow {
  phase: "request" | "restarting" | "settling";
  read?: number;
  /** The box's task, once the route has named it. */
  taskId?: string;
}

/** A row for a provider the box is changing but no longer (or not yet) lists. */
function rowForTask(task: ProviderAuthTask): ProviderStatusRow {
  return { id: task.provider, label: task.label, state: "connected", isDefault: false, enabled: true, section: "ai" };
}

/** The class each sign-out state puts on its row (globals.css). */
const SIGN_OUT_ROW_CLASS = {
  pending: "provider-sign-out-pending",
  leaving: "provider-sign-out-leaving",
  settled: "provider-sign-out-settled",
} as const;

function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
}

interface AiProviderListProps {
  /**
   * A deep link asked to see the Anthropic accounts — the coding agent's
   * usage-limit notices do (`OPEN_ANTHROPIC_ACCOUNTS_SETTINGS`). While true,
   * the list opens the accounts disclosure and brings the Anthropic row into
   * view as soon as that row is on screen, then says so through
   * `onAnthropicAccountsShown`. Settings clears the ask there, so that coming
   * back to this page later — which remounts the list — is not taken for the
   * same notice again.
   */
  showAnthropicAccounts?: boolean;
  onAnthropicAccountsShown?: () => void;
  /** Opens the ClawBox AI plans; the row has the button only when somebody can answer it. */
  onPlan?: () => void;
}

export default function AiProviderList({ showAnthropicAccounts = false, onAnthropicAccountsShown, onPlan }: AiProviderListProps = {}) {
  const { t } = useT();
  const inApp = useInClawBoxApp();
  const { summary, loading, error, settingDefault, defaultError, defaultWarning, setDefault, refresh, readNonce, summaryNonce } = useProviderStatus();
  /** The provider change the box is running, whoever started it (TASK-2148). */
  const { running: providerChange } = useProviderAuthTasks();
  /** Sign-out tasks this list already follows (or has followed), so one is never taken up twice. */
  const followedSignOuts = useRef(new Set<string>());
  const [toggling, setToggling] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);
  /**
   * Whether the ClawBox AI allowances are open. COLLAPSED BY DEFAULT, and not
   * persisted: the card polls the portal every minute for as long as it is
   * mounted, so "open" is a thing the owner is doing right now and not a
   * setting that quietly keeps a minute-poll running on every future visit to
   * this page. Collapsed means UNMOUNTED, which is what stops the poll — there
   * is no hidden-but-rendered state here.
   */
  const [usageOpen, setUsageOpen] = useState(false);
  /**
   * Whether the Anthropic accounts are open — the same rule as the allowances
   * above: COLLAPSED BY DEFAULT, not persisted, and collapsed means unmounted,
   * which is what stops the card's own 30-second re-read of the pool. The one
   * thing that opens it without a click is a deep link asking for it.
   */
  const [accountsOpen, setAccountsOpen] = useState(false);
  /**
   * Bumped with `accountsOpen` by a deep link. The effect that scrolls only
   * READS it, so it runs once per ask, after the commit that put the panel in
   * the DOM — and never sets state of its own.
   */
  const [revealRequest, setRevealRequest] = useState(0);
  const anthropicRowRef = useRef<HTMLLIElement | null>(null);
  /**
   * Signing out of a provider (POST /setup-api/providers/sign-out): the first
   * tap arms THAT row's button for a few seconds and the second signs out,
   * the same two-tap shape as the coding agent's ChatGPT sign-out. One row is
   * armed at a time — arming another disarms the first — and one sign-out runs
   * at a time. The list then re-reads the box, and every other surface hears
   * it through `notifyProvidersChanged` — the row drops to its signed-out
   * state from the box's own answer, never an optimistic one.
   *
   * WHAT THE OWNER SEES MEANWHILE (TASK-2126). The second tap used to change
   * nothing on screen until the row finally did, which on a sign-out that
   * restarts the gateway is a minute of a page that looks as if the tap was
   * lost. Now the tapped row is visibly in hand from the second tap to the
   * box's own answer: its button is a spinner reading "Signing out…" (and
   * takes no second submit), the rest of the row dims under a slow sheen, and
   * that holds through the request, through the restart behind it when the
   * route says one is underway (`gatewayRestarting`, waited out against
   * /setup-api/gateway/health like the configure overlay does), and through
   * the re-read after it. Then a row the box no longer lists folds away, one
   * it still lists — ClawBox AI as the default, now "Needs sign-in" —
   * brightens into its new state, and "Signed out of …" stands above the list
   * for a few seconds. A refusal gives the row back as it was, with the box's
   * reason under its own button. Reduced motion keeps every state and every
   * word and drops the movement: no sheen, no fold, no fade.
   */
  const [signOutArmed, setSignOutArmed] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState<SignOutFlow | null>(null);
  /** The row just signed out, held for its fold or its brightening — never under reduced motion. */
  const [signedOutRow, setSignedOutRow] = useState<HeldRow | null>(null);
  /** A refused sign-out, said on the row that was tapped. */
  const [signOutError, setSignOutError] = useState<{ id: string; message: string } | null>(null);
  /**
   * The provider just signed out of, for the note above the list — said in
   * the reader's language at render, for SIGNED_OUT_NOTE_MS. Set only once the
   * box's own answer has landed, so it never runs ahead of the rows; cleared
   * early if a read made after the sign-out shows the provider connected (a
   * new sign-in). `read`: the number of the first such read — an older list,
   * still on screen when the re-read failed, says nothing about it.
   */
  const [signOutNote, setSignOutNote] = useState<{ id: string; label: string; read: number } | null>(null);
  const signOutTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Stops a sign-out request or gateway wait this list is no longer on screen for. */
  const signOutAbort = useRef<AbortController | null>(null);
  const disarmSignOut = useCallback(() => {
    if (signOutTimer.current) clearTimeout(signOutTimer.current);
    signOutTimer.current = null;
    setSignOutArmed(null);
  }, []);
  useEffect(() => () => {
    if (signOutTimer.current) clearTimeout(signOutTimer.current);
    signOutAbort.current?.abort();
  }, []);

  /**
   * Run a sign-out on this row: start it on the box (`adopt` absent) or take
   * up the one the box is already running (`adopt`, its task id), then follow
   * that task to its end, the row in hand throughout.
   */
  const runSignOut = useCallback(async (row: ProviderStatusRow, index: number, adopt?: string) => {
    disarmSignOut();
    signOutAbort.current?.abort();
    const abort = new AbortController();
    signOutAbort.current = abort;
    setSigningOut({ row, index, phase: "request", ...(adopt ? { taskId: adopt } : {}) });
    setToggleError(null);
    setSignOutError(null);
    setSignOutNote(null);
    const failed = t("settings.providers.signOutFailed", { name: row.label });
    let signedOut = false;
    let timedOut = false;
    try {
      let taskId = adopt ?? null;
      if (!taskId) {
        // Bounds the request that starts the sign-out, not the sign-out: the
        // box runs that as a task, followed below for as long as it runs.
        const requestTimer = setTimeout(() => {
          timedOut = true;
          abort.abort();
        }, SIGN_OUT_REQUEST_MS);
        try {
          const res = await fetch("/setup-api/providers/sign-out", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: row.id }),
            signal: abort.signal,
          });
          const data = (await res.json().catch(() => ({}))) as { error?: unknown; taskId?: unknown };
          if (timedOut) throw new Error(failed);
          if (!res.ok) {
            throw new Error(typeof data.error === "string" && data.error ? data.error : failed);
          }
          taskId = typeof data.taskId === "string" && data.taskId ? data.taskId : null;
        } finally {
          clearTimeout(requestTimer);
        }
        if (!taskId) throw new Error(failed);
        followedSignOuts.current.add(taskId);
        // The corner card asks at once rather than at its next poll.
        notifyBackgroundTaskStarted(taskId);
      }
      const id = taskId;
      // The row stays in hand through the whole task, its restart included:
      // read before the task has ended, the box would still be answering from
      // the old process.
      const ended = await waitForBackgroundTaskEnd(id, {
        signal: abort.signal,
        onUpdate: (task) => {
          const phase = task.state === "running" && task.steps.some((step) => step.id === "restart" && step.state === "running")
            ? "restarting"
            : "request";
          setSigningOut((flow) => (
            flow?.row.id === row.id && (flow.phase !== phase || flow.taskId !== id) && flow.phase !== "settling"
              ? { ...flow, phase, taskId: id }
              : flow
          ));
        },
      });
      if (abort.signal.aborted) throw new Error(failed);
      if (!ended) throw new Error(failed);
      if (ended.state !== "succeeded") throw new Error(ended.error || failed);
      signedOut = true;
    } catch (e) {
      // This list went away (or another sign-out took over): the box's task
      // goes on, and whichever list is on screen next follows it.
      if (abort.signal.aborted && !timedOut) return;
      // A request that never answered may still have signed out on the box:
      // say so, and let the re-read below show which.
      const message = timedOut
        ? t("settings.providers.signOutTimedOut", { name: row.label })
        : e instanceof Error && e.message ? e.message : failed;
      setSignOutError({ id: row.id, message });
    }
    // Re-read either way: a refusal can come after part of the sign-in was
    // removed, and the rows are the box's answer, not this click's. The
    // number of THIS read is what the row waits for below.
    const read = refresh();
    notifyProvidersChanged();
    // A sign-out that landed holds the row until that re-read has; a refused
    // one gives it back now, with the reason under its button.
    setSigningOut((flow) => (flow?.row.id !== row.id ? flow : signedOut ? { ...flow, phase: "settling", read } : null));
  }, [disarmSignOut, refresh, t]);

  const signOutOf = useCallback(
    (row: ProviderStatusRow, index: number) => runSignOut(row, index),
    [runSignOut],
  );

  const onSignOutClick = useCallback((row: ProviderStatusRow, index: number) => {
    // One sign-out at a time — one provider change at all, on the box. The
    // button in hand stays focusable (so a keyboard keeps its place through a
    // minute-long sign-out) and says it is disabled; this is what makes that
    // true.
    if (signingOut || providerChange) return;
    if (signOutArmed === row.id) {
      void signOutOf(row, index);
      return;
    }
    if (signOutTimer.current) clearTimeout(signOutTimer.current);
    signOutTimer.current = setTimeout(() => {
      signOutTimer.current = null;
      setSignOutArmed(null);
    }, SIGN_OUT_CONFIRM_MS);
    setSignOutArmed(row.id);
    setSignOutError(null);
  }, [signOutArmed, signingOut, providerChange, signOutOf]);

  /** The box has answered the re-read: let the row go, and say so. */
  const finishSignOut = useCallback((flow: SignOutFlow) => {
    setSigningOut((current) => (current === flow ? null : current));
    setSignOutNote({ id: flow.row.id, label: flow.row.label, read: flow.read ?? 0 });
    setSignedOutRow(prefersReducedMotion() ? null : { row: flow.row, index: flow.index });
  }, []);

  // The verdict is the re-read the sign-out asked for, by its number — never
  // an answer that was already on its way when the sign-out finished. Once it
  // has finished, answered or failed, the row is let go: answered, the list
  // is the box's word on it; failed, the list says it could not be read and is
  // the last known state, and the note still says what the sign-out did. The
  // timer is for a read that never finishes at all.
  // A LAYOUT effect: the answer that drops the row and the note that says why
  // are painted together, never a frame of a list with the row gone and
  // nothing said.
  const settling = signingOut?.phase === "settling" ? signingOut : null;
  useLayoutEffect(() => {
    // The box's re-read is external state this flow waits on.
    if (settling && readNonce >= (settling.read ?? 0)) finishSignOut(settling);
  }, [settling, readNonce, finishSignOut]);
  useEffect(() => {
    if (!settling) return;
    const timer = setTimeout(() => finishSignOut(settling), SIGN_OUT_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [settling, finishSignOut]);

  useEffect(() => {
    if (!signOutNote) return;
    const timer = setTimeout(() => setSignOutNote(null), SIGNED_OUT_NOTE_MS);
    return () => clearTimeout(timer);
  }, [signOutNote]);
  useEffect(() => {
    if (!signedOutRow) return;
    const timer = setTimeout(() => setSignedOutRow(null), SIGNED_OUT_ROW_MS);
    return () => clearTimeout(timer);
  }, [signedOutRow]);

  const setEnabled = useCallback(async (row: ProviderStatusRow, enabled: boolean) => {
    setToggling(row.id);
    setToggleError(null);
    try {
      const res = await fetch("/setup-api/providers/enabled", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: row.id, enabled }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: unknown };
      if (!res.ok) {
        throw new Error(typeof data.error === "string" && data.error ? data.error : `HTTP ${res.status}`);
      }
      refresh();
      // The chat's model picker offers providers too; it must stop offering
      // this one now, not on its own next load.
      notifyProvidersChanged();
    } catch (e) {
      setToggleError(e instanceof Error ? e.message : t("settings.providers.changeFailed"));
    } finally {
      setToggling(null);
    }
  }, [refresh, t]);

  // Only providers that actually hold a sign-in belong here: this list is
  // about which of the owner's providers answer, in what order, and which are
  // switched off. Connecting a new one is the panel below. A provider whose
  // sign-in needs refreshing is still theirs and stays listed.
  // ...and not a provider this box can run NO model from (TASK-668). That is
  // the owner's ruling: a row whose every model the gateway would refuse is not
  // part of "what is connected", and the answer comes from the count the
  // catalog route's own enumeration already recorded — no probe, no fork. The
  // server names them and keeps them (`unrunnable`), so the Connect list below
  // can still offer one with its real connection label; the hiding is here,
  // where this list already decides what belongs in it.
  const unrunnable = new Set(summary?.unrunnable ?? []);
  const rows = (summary?.providers ?? []).filter((row) =>
    (row.state === "connected" || row.state === "needs-reauth")
    && row.section !== "localAi"
    && !unrunnable.has(row.id),
  );

  // A row nobody has probed yet cannot be filtered INTO this list — it is not
  // known to hold a sign-in — and the filter above therefore turns a box whose
  // harness is still booting into "No providers connected", which is a
  // confident lie about a working box. Stay on the skeleton until there is
  // something real to show; `useProviderStatus` re-asks on its own until the
  // answers arrive, and the server stops saying `checking` either way
  // (TASK-663). Only while the list would be EMPTY, though: ClawBox AI's link
  // is read from our own store and needs no dashboard, so a row we already
  // know about is shown rather than hidden behind everyone else's spinner.
  // The row being signed out — or just signed out — that the box's answer no
  // longer lists, held in the place it had: while the sign-out still runs, so
  // nothing jumps under the owner's pointer, and after it so it can fold away
  // rather than vanish.
  // A sign-out the box is running that this list did not start — begun
  // before Settings was closed, or in another tab or on another device — is
  // taken up as if it had been: the row in hand, followed to its end, the
  // note after it (TASK-2148). Only once the list has answered, so the row is
  // the box's own where it still lists it.
  useEffect(() => {
    if (providerChange?.action !== "sign-out" || loading || signingOut) return;
    if (followedSignOuts.current.has(providerChange.id)) return;
    followedSignOuts.current.add(providerChange.id);
    const index = rows.findIndex((row) => row.id === providerChange.provider);
    // The box's task is external state this list follows, like a deep link.
    void runSignOut(index >= 0 ? rows[index] : rowForTask(providerChange), index >= 0 ? index : rows.length, providerChange.id);
  }, [providerChange, loading, signingOut, rows, runSignOut]);

  // A provider the box is connecting right now. A row it already lists shows
  // the spinner in place of its state; one it does not list yet is drawn as a
  // row of its own below the others until the box lists it.
  const connecting = providerChange?.action === "sign-in" ? providerChange : null;
  const connectingRow = connecting && !rows.some((row) => row.id === connecting.provider) ? connecting : null;

  const held = signingOut ?? signedOutRow;
  const shown = rows.map((row, index) => ({ row, index, held: false }));
  if (held && !rows.some((row) => row.id === held.row.id)) {
    shown.splice(Math.min(held.index, shown.length), 0, { row: held.row, index: held.index, held: true });
  }
  // A refusal is said on its row; one whose row has left the list (part of
  // the sign-in was removed before the refusal) is said above it instead.
  const strandedSignOutError = signOutError && !rows.some((row) => row.id === signOutError.id)
    ? signOutError.message
    : null;

  // Said once the box's own answer shows the provider signed out, and gone
  // again once a sign-in has connected it — by a list read after the
  // sign-out, not one left on screen by a re-read that failed.
  const noteRowConnected = !!signOutNote && summaryNonce >= signOutNote.read
    && rows.some((row) => row.id === signOutNote.id && row.state === "connected");
  const signedOutNote = signOutNote && !noteRowConnected
    ? t("settings.providers.signedOut", { name: signOutNote.label })
    : null;
  // Cleared — not only hidden — once the box shows it connected again, so a
  // refusal of that new sign-in ("Needs sign-in") cannot bring "Signed out"
  // back.
  useEffect(() => {
    if (signOutNote && noteRowConnected) setSignOutNote(null);
  }, [signOutNote, noteRowConnected]);

  const awaitingProbe = shown.length === 0
    && (summary?.providers ?? []).some((row) => row.state === "checking");

  const hasAnthropicRow = rows.some((row) => row.id === "anthropic");
  // Whether an Anthropic row could still turn up: before the first read, or
  // while the box is still probing that one provider. A deep link waits that
  // out rather than being spent on a list that has not finished arriving.
  const anthropicPending = loading
    || (summary?.providers ?? []).some((row) => row.id === "anthropic" && row.state === "checking");

  // The usage-limit notices land here asking for the accounts. Opened and
  // scrolled to once the row is on screen; on a box with no Anthropic sign-in
  // there is no row and so nothing to show, and the ask is spent all the same.
  useEffect(() => {
    if (!showAnthropicAccounts) return;
    if (hasAnthropicRow) {
      // A request from outside is external state the list synchronises to,
      // like ChromeWindow's maximize signal.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setAccountsOpen(true);
      setRevealRequest((n) => n + 1);
    } else if (anthropicPending) {
      return;
    }
    onAnthropicAccountsShown?.();
  }, [showAnthropicAccounts, hasAnthropicRow, anthropicPending, onAnthropicAccountsShown]);

  // A pass of its own so the scroll runs AFTER the commit that mounted the
  // panel: aligned to the row's top, the card under it comes into view with it.
  useEffect(() => {
    if (!revealRequest) return;
    // Guarded: jsdom ships an Element without it.
    anthropicRowRef.current?.scrollIntoView?.({ block: "start", behavior: prefersReducedMotion() ? "auto" : "smooth" });
  }, [revealRequest]);

  const signOutButton = (row: ProviderStatusRow, index: number, now: { pending: boolean; showPending: boolean; locked: boolean; busy: boolean; armed: boolean; testId?: string; labelTestId?: string; spinnerTestId?: string }) => {
    // The button shows a word or two; its name and tooltip say whose sign-in it removes.
    const name = t(now.armed ? "settings.providers.signOutConfirmNamed" : "settings.providers.signOut", { name: row.label });
    return (
      <button
        type="button"
        className="k-btn"
        data-kind="quiet"
        data-small=""
        data-tone={now.armed ? "bad" : undefined}
        onClick={() => onSignOutClick(row, index)}
        onBlur={now.armed ? disarmSignOut : undefined}
        // The one in hand is off by `aria-disabled` and the guard in onSignOutClick, not by `disabled`:
        // that would drop the focus it has from the second tap onto the page for the whole sign-out.
        disabled={!now.pending && (now.busy || settingDefault !== null || now.locked)}
        aria-disabled={now.pending || undefined}
        aria-busy={now.pending}
        aria-label={now.showPending ? undefined : name}
        aria-describedby={now.locked ? `ai-provider-locked-${row.id}` : undefined}
        title={now.locked ? t("settings.providers.lockedHint") : now.showPending ? undefined : name}
        data-testid={now.testId}
      >
        {now.showPending ? (
          <><span aria-hidden="true" className="k-i material-symbols-rounded k-spin motion-safe:animate-spin" data-testid={now.spinnerTestId}>progress_activity</span>{t("settings.providers.signingOut")}</>
        ) : (
          // Both words in one grid cell, so arming the button never moves the row and the second tap lands where the first did.
          <span className="grid justify-items-center after:invisible after:[grid-area:1/1] after:content-[attr(data-sizer)]" data-sizer={t(now.armed ? "settings.providers.signOutShort" : "settings.providers.signOutConfirm")} data-testid={now.labelTestId}>
            <span className="[grid-area:1/1]">{t(now.armed ? "settings.providers.signOutConfirm" : "settings.providers.signOutShort")}</span>
          </span>
        )}
      </button>
    );
  };

  const unread = !!error && shown.length === 0 && !connectingRow;
  return (
    <InKit value={true}>
      <Section bare testId="ai-provider-list" title={t("settings.providers.title")} about={t("settings.providers.hint")}>
        {/* Never read, there is no last known state to show, and "nothing is connected" would be a guess. */}
        {error && <Note tone="warn" testId="ai-provider-read-failed">{t(unread ? "set.noAnswer" : "settings.providers.readError")}</Note>}
        {(defaultError || toggleError || strandedSignOutError) && (
          <Note tone="bad">
            {/* Each said: a refusal whose row has gone has nowhere else to be. */}
            <>{(defaultError ?? toggleError) && <p>{defaultError ?? toggleError}</p>}{strandedSignOutError && <p>{strandedSignOutError}</p>}</>
          </Note>
        )}
        {/* These three stand in every state and are empty when there is nothing to say: a live region
            that appears together with its text may not be read out at all. The first is the end of a
            sign-out (it opens, stays SIGNED_OUT_NOTE_MS and folds away), the second a default that WAS
            written but with something to add, the third the wait for a box still starting. */}
        <div role="status" aria-live="polite" data-testid="ai-provider-sign-out-note">
          {signingOut && !signedOutNote && (
            <span className="k-sr" data-testid="ai-provider-sign-out-progress">
              {signingOut.phase === "restarting" ? `${t("settings.providers.signingOut")} ${t("settings.providers.signOutRestarting")}` : t("settings.providers.signingOut")}
            </span>
          )}
          {signedOutNote && <p className="provider-sign-out-note set-gone" data-testid="ai-provider-signed-out"><Icon name="check_circle" /><span>{signedOutNote}</span></p>}
        </div>
        <div role="status" aria-live="polite" data-testid="ai-provider-default-warning" className={defaultWarning ? "k-note" : ""} data-tone="warn">{defaultWarning ?? ""}</div>
        <p role="status" aria-live="polite" data-testid="ai-provider-list-checking" className={awaitingProbe ? "k-small set-gap" : ""}>{awaitingProbe ? t("settings.checking") : ""}</p>

        {loading || awaitingProbe ? (
          <div data-testid="ai-provider-list-loading"><Loading label={t("settings.checking")} /></div>
        ) : unread ? null : (
          <ul className="k-plate">
            {shown.map(({ row, index, held: isHeld }) => {
              // Where this row is in a sign-out: running (`pending`), gone from the box's list and folding away
              // (`leaving`), or signed out and still listed (`settled`). A leaving row keeps its spinner to the end.
              const pending = signingOut?.row.id === row.id;
              const signOutState = pending ? "pending" : signedOutRow?.row.id === row.id ? (isHeld ? "leaving" : "settled") : undefined;
              // A sign-out in flight holds every row: a default moved onto the provider being signed out
              // would leave the chat on it (the server serialises the two as well — provider-change-lock.ts).
              const busy = toggling === row.id || settingDefault === row.id || signingOut !== null || providerChange !== null || isHeld;
              const connectingHere = connecting?.provider === row.id && !isHeld;
              // A held row is a picture of one the box no longer lists, so it answers to none of the row's test ids.
              const tid = (id: string) => (isHeld ? undefined : id);
              const canMakeDefault = row.enabled && row.state === "connected" && !row.isDefault;
              // What is used up hangs off the one row it is about, and not off a provider that is switched off.
              const hasUsage = row.id === "clawai" && row.enabled && !isHeld;
              // The Claude accounts too — but with the switch off as well: coding runs go on using them (TASK-902).
              const hasAccounts = row.id === "anthropic" && !isHeld;
              // Every sign-in the box holds can be signed out, a dead one too. `credentialHeld` tells it from the
              // default left with NOTHING to remove; an older server that does not say falls back to "not the
              // default". The default itself is locked, except ClawBox AI on OpenClaw (#1369). The route holds the same rule.
              const canSignOut = row.state === "connected" || (row.state === "needs-reauth" && (row.credentialHeld ?? !row.isDefault));
              const signOutLocked = row.isDefault && (row.id !== "clawai" || summary?.harness === "hermes");
              return (
                <Fragment key={row.id}>
                  <li
                    ref={hasAccounts ? anthropicRowRef : undefined}
                    className={`set-account ${signOutState ? SIGN_OUT_ROW_CLASS[signOutState] : ""}`}
                    data-testid={isHeld ? `ai-provider-held-${row.id}` : `ai-provider-${row.id}`}
                    data-sign-out={signOutState}
                    aria-busy={pending || undefined}
                    aria-hidden={signOutState === "leaving" || undefined}
                    inert={signOutState === "leaving" || undefined}
                  >
                    <span className="provider-sign-out-dim" style={row.enabled ? undefined : { opacity: 0.45 }}><AIProviderIcon provider={row.id} size={26} /></span>
                    <div data-testid={tid(`ai-provider-identity-${row.id}`)}>
                      <span className="provider-sign-out-dim set-account-name">
                        <span className="k-row-label" data-testid={tid(`ai-provider-name-${row.id}`)}>{row.label}</span>
                        {row.isDefault && <span data-testid={tid(`ai-provider-default-${row.id}`)}><Tag>{t("settings.providers.default")}</Tag></span>}
                      </span>
                      {connectingHere
                        ? <ConnectingLabel providerId={row.id} />
                        : row.enabled
                          ? <span className="provider-sign-out-dim"><ProviderConnectionLabel state={row.state} lane={row.credentialLane} /></span>
                          : <span className="provider-sign-out-dim k-row-help">{t("settings.providers.switchedOff")}</span>}
                      {/* Written out, not only a hover title: on a phone there is no hover. The switch names this line. */}
                      {row.isDefault && <span id={`ai-provider-locked-${row.id}`} className="provider-sign-out-dim k-row-help" data-testid={tid(`ai-provider-locked-hint-${row.id}`)}>{t("settings.providers.lockedHint")}</span>}
                      {pending && signingOut?.phase === "restarting" && <span className="k-row-help" data-testid={tid(`ai-provider-sign-out-restarting-${row.id}`)}>{t("settings.providers.signOutRestarting")}</span>}
                      {signOutError?.id === row.id && !isHeld && <span role="alert" className="k-help" data-bad="" data-testid={`ai-provider-sign-out-error-${row.id}`}>{signOutError.message}</span>}
                      {/* The plugin could not start and was switched off by the box: said for a provider the owner has
                          switched off too — those are two different facts. */}
                      {row.needsRepair && !isHeld && <PluginRepairNotice repair={row.needsRepair} onRepaired={refresh} onRecheck={refresh} />}
                      <span className="set-account-do" data-testid={tid(`ai-provider-controls-${row.id}`)}>
                        {canMakeDefault && <span className="provider-sign-out-dim"><Button small onClick={() => void setDefault(row.id)} disabled={busy} testId={tid(`ai-provider-make-default-${row.id}`)}>{t("settings.providers.makeDefault")}</Button></span>}
                        {hasUsage && <Opens open={usageOpen} onToggle={() => setUsageOpen((open) => !open)} label={t("clawaiUsage.title")} controls="clawai-usage-panel" testId="clawai-usage-toggle" />}
                        {hasUsage && onPlan && !inApp && <span className="provider-sign-out-dim"><Button small kind="quiet" onClick={onPlan} disabled={busy && !row.isDefault} testId="clawai-plan-open">{t("set.ai.plan")}</Button></span>}
                        {hasAccounts && <Opens open={accountsOpen} onToggle={() => setAccountsOpen((open) => !open)} label={t("settings.anthropicAccounts.title")} controls="anthropic-accounts-panel" testId="anthropic-accounts-toggle" />}
                        {canSignOut && (
                          <span data-testid={tid(`ai-provider-sign-out-slot-${row.id}`)}>
                            {signOutButton(row, index, { pending, showPending: pending || signOutState === "leaving", locked: signOutLocked, busy, armed: signOutArmed === row.id, testId: tid(`ai-provider-sign-out-${row.id}`), labelTestId: tid(`ai-provider-sign-out-label-${row.id}`), spinnerTestId: tid(`ai-provider-sign-out-spinner-${row.id}`) })}
                          </span>
                        )}
                      </span>
                    </div>
                    {/* The default cannot be switched off: the line under its name says what to do instead. */}
                    <span className="provider-sign-out-dim">
                      <Switch on={row.enabled} label={t("settings.providers.enable", { name: row.label })} busy={busy} disabled={row.isDefault} describedBy={row.isDefault ? `ai-provider-locked-${row.id}` : undefined} testId={tid(`ai-provider-switch-${row.id}`)} onChange={(on) => void setEnabled(row, on)} />
                    </span>
                  </li>
                  {/* In the page only while open: each asks the box again every so often, and shut it asks for nothing. */}
                  {hasUsage && usageOpen && <li className="set-under" id="clawai-usage-panel" data-testid="clawai-usage-panel"><ClawboxAiUsageCard /></li>}
                  {hasAccounts && accountsOpen && <li className="set-under" id="anthropic-accounts-panel" data-testid="anthropic-accounts-panel"><AnthropicAccountsCard /></li>}
                </Fragment>
              );
            })}
            {connectingRow && (
              <li className="set-account" data-testid={`ai-provider-connecting-${connectingRow.provider}`} aria-busy="true">
                <AIProviderIcon provider={connectingRow.provider} size={26} />
                <div><span className="k-row-label">{connectingRow.label}</span><ConnectingLabel providerId={connectingRow.provider} /></div>
              </li>
            )}
            {shown.length === 0 && !connectingRow && <li className="k-pad k-small">{t("settings.providers.empty")}</li>}
          </ul>
        )}

        {/* Plugins with no row of their own (TASK-738): a core update leaves entries for plugins an older core
            bundled, the updater switches them off, and only this says so. Outside the list and its loading: they
            come from the marker file, not from a provider probe. The plugin's own id is its name, as `openclaw plugins` has it. */}
        {(summary?.unattachedRepairs ?? []).length > 0 && (
          <div className="set-gap-top" data-testid="ai-provider-plugin-repairs">
            <Section title={t("settings.providers.strandedPlugins")}>
              {(summary?.unattachedRepairs ?? []).map((repair) => (
                <div key={repair.pluginId} className="k-pad"><span className="k-row-label">{repair.pluginId}</span><PluginRepairNotice repair={repair} onRepaired={refresh} onRecheck={refresh} /></div>
              ))}
            </Section>
          </div>
        )}
      </Section>
    </InKit>
  );
}

/** Opens what stands under the row. */
function Opens({ open, onToggle, label, controls, testId }: { open: boolean; onToggle: () => void; label: string; controls: string; testId: string }) {
  return (
    <span className="provider-sign-out-dim">
      <button type="button" className="k-btn" data-kind="quiet" data-small="" aria-expanded={open} aria-controls={controls} onClick={onToggle} data-testid={testId}>{label}<Icon name={open ? "expand_less" : "expand_more"} /></button>
    </span>
  );
}

/** "Connecting…" under a provider's name while the box connects it. */
function ConnectingLabel({ providerId }: { providerId: string }) {
  const { t } = useT();
  return (
    <span role="status" className="k-status" data-testid={`ai-provider-connecting-label-${providerId}`}>
      <span aria-hidden="true" className="k-i material-symbols-rounded k-spin motion-safe:animate-spin" data-testid={`ai-provider-connecting-spinner-${providerId}`}>progress_activity</span>
      {t("settings.providers.connecting")}
    </span>
  );
}
