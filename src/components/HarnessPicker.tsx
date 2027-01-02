"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useOffScreen } from "@/lib/mobile-back";

import { useT } from "@/lib/i18n";
import { PORTAL_DASHBOARD_URL, PORTAL_SUBSCRIBE_URL } from "@/lib/max-subscription";
import { useInClawBoxApp } from "@/lib/use-in-clawbox-app";
import { shellScanEn } from "@/lib/edition-translations/en-shell-scan";
import { Button, ButtonLink, Dialog, Note, Pad, Row, Section, Status, Tag } from "./kit";

interface HarnessEntry {
  id: string;
  label: string;
  healthy: boolean;
}
interface HarnessStatus {
  active: string;
  /** Optional on purpose: this is unvalidated JSON off the status route, and a
      response that omits the list must render an empty picker, not throw. */
  harnesses?: HarnessEntry[];
  /** Single-harness edition (or dual without a premium license) → no switcher. */
  locked?: boolean;
  edition?: string;
  /** Hermes pre-exec shell scanning. Null/absent on a harness that has none. */
  shellScan?: ShellScanRow | null;
}

interface ShellScanRow {
  state?: string;
  reason?: string;
  failOpen?: boolean;
  retrySuppressedUntil?: string | null;
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** The two single editions a box can be swapped between. */
type SwapHarness = "openclaw" | "hermes";

/**
 * What a GET of `/setup-api/harness/swap` says, after `readSwapStatus` has
 * checked its shape. `swappable` false is the whole answer for a dual or an
 * unknown edition — and for a server that predates the route — and the card
 * then keeps the read-only badge it always had.
 */
interface SwapStatus {
  swappable: boolean;
  target: SwapHarness | null;
  inProgress: boolean;
  inProgressTarget: SwapHarness | null;
  planNameKey: string;
  maxPlanRequired: boolean;
  allowed: boolean;
  /** Is a ClawBox AI account connected to this box at all — paid or Free? */
  subscribed: boolean;
}

/**
 * The three faces of the plan gate, in the order a box passes through them.
 *
 * `subscribe` and `upgrade` are BOTH refusals and are deliberately not the same
 * one: a box with no ClawBox AI account has nothing to upgrade, and telling its
 * owner to "upgrade" sends them looking for a subscription they never bought.
 * The server answers the two facts (`allowed`, `subscribed`) and this is the
 * one place they are turned into a face, so the callout, the tile button and
 * the dialog's footer cannot disagree.
 */
export type SwapGateFace = "allowed" | "upgrade" | "subscribe";

export function swapGateFace(swap: { allowed: boolean; subscribed: boolean }): SwapGateFace {
  if (swap.allowed) return "allowed";
  return swap.subscribed ? "upgrade" : "subscribe";
}

/** Where each refused face sends the owner, and what the button says. */
const GATE_CTA: Record<Exclude<SwapGateFace, "allowed">, { href: string; labelKey: string; testId: string }> = {
  // A Free or Pro account: the plan changes on the portal dashboard, which is
  // where every other upgrade CTA on the device already points.
  upgrade: { href: PORTAL_DASHBOARD_URL, labelKey: "settings.harnessSwapUpgradeMax", testId: "harness-swap-upgrade" },
  // No account at all: subscribing comes first, and connecting the box to it
  // is the second step the callout names (Settings → Providers).
  subscribe: { href: PORTAL_SUBSCRIBE_URL, labelKey: "settings.harnessSwapSubscribe", testId: "harness-swap-subscribe" },
};

/**
 * The face of each harness on the tiles. Names are the products' own and are
 * not translated; the taglines are. The logos are the OpenClaw mascot the
 * installed core ships and the Hermes picture the desktop already draws.
 */
const HARNESS_FACE: Record<SwapHarness, { name: string; logo: string; taglineKey: string }> = {
  openclaw: { name: "OpenClaw", logo: "/openclaw-logo.svg", taglineKey: "settings.harnessTaglineOpenclaw" },
  hermes: { name: "Hermes", logo: "/hermes-agent.png", taglineKey: "settings.harnessTaglineHermes" },
};

/** The root step's phases, in the order the stream announces them. */
const SWAP_PHASES = ["request", "install", "lock", "provision", "carry", "done"] as const;
type SwapPhase = (typeof SWAP_PHASES)[number];

const PHASE_KEYS: Record<SwapPhase, string> = {
  request: "settings.harnessSwapPhaseRequest",
  install: "settings.harnessSwapPhaseInstall",
  lock: "settings.harnessSwapPhaseLock",
  provision: "settings.harnessSwapPhaseProvision",
  carry: "settings.harnessSwapPhaseCarry",
  done: "settings.harnessSwapPhaseDone",
};

/**
 * What the swap does, one line each, in the order a person needs to hear it.
 * The persona line is said per direction: only the Hermes provisioning step
 * seeds the shared identity from the OpenClaw workspace, while the way back
 * runs no identity sync at all, so OpenClaw wakes with whatever its own
 * workspace held — and a promise the swap does not keep is worse than the
 * fact.
 */
function swapStepKeys(target: SwapHarness): string[] {
  return [
    "settings.harnessSwapStepInstall",
    "settings.harnessSwapStepUnavailable",
    target === "hermes" ? "settings.harnessSwapStepPersona" : "settings.harnessSwapStepPersonaKept",
    "settings.harnessSwapStepCarried",
    "settings.harnessSwapStepPerHarness",
    "settings.harnessSwapStepReload",
    "settings.harnessSwapStepBack",
  ];
}

/** How many of the journal's lines the progress pane keeps on screen. */
const LOG_LINES = 6;

/**
 * How long "Done — reloading…" stays up before the desktop reloads when the
 * closing line carried NO notes. The reload is what lands the desktop on the
 * new harness, so it is not optional. When there ARE notes there is no timer
 * at all: they name what the owner has to do next (approve their Telegram
 * account again, sign in to ClawBox AI again), nothing on the box shows them
 * a second time after the reload, and an owner who walked away while a
 * minutes-long install ran would have come back to a desktop that had
 * already thrown them away — so the reload waits for the Reload button.
 */
const SUCCESS_RELOAD_HOLD_MS = 1500;

/**
 * How often the card re-reads a swap that is running without this tab
 * following it — started from another tab, or one whose stream this tab lost.
 * The row it draws meanwhile is read once at load, and a swap takes minutes:
 * without the poll the owner stayed on "in progress" after the unit had
 * finished, on a page whose cached edition was by then the wrong one.
 */
const IN_PROGRESS_POLL_MS = 5000;

/**
 * The step's own phase markers, which the route forwards as plain status
 * lines when it does not map them (its `done` ends the root step, not the
 * swap). A marker is a signal for the phase list, never a sentence for the
 * pane.
 */
const PHASE_MARKER = /^\[harness-swap\] phase=\w+$/;

/**
 * The route's refusal codes the owner's language has a sentence for. Anything
 * else is answered with the route's own English sentence, so a code this table
 * does not know is still an explanation rather than a blank.
 */
const REFUSAL_KEYS: Record<string, string> = {
  busy: "settings.harnessSwapRefusedBusy",
  coding_run_live: "settings.harnessSwapRefusedCodingRun",
  offline: "settings.harnessSwapRefusedOffline",
  disk: "settings.harnessSwapRefusedDisk",
  memory: "settings.harnessSwapRefusedMemory",
  plan_required: "settings.harnessSwapRefusedPlan",
  // The one route code that says the box may be half-swapped, and the one
  // this component makes itself: both are told in the owner's language
  // because both are the sentences that decide what the owner does next.
  lock_unchanged: "settings.harnessSwapRefusedLockUnchanged",
  stream_lost: "settings.harnessSwapStreamLost",
};

function isSwapHarness(value: unknown): value is SwapHarness {
  return value === "openclaw" || value === "hermes";
}

function isSwapPhase(value: unknown): value is SwapPhase {
  return typeof value === "string" && (SWAP_PHASES as readonly string[]).includes(value);
}

/**
 * The swap route's GET, validated. A body that is not the route's (the tests'
 * one-body fetch stubs, an older server answering 404 HTML) reads as "not
 * swappable", never as a throw: this card sits in Settings, and a render
 * throw here takes the whole desktop tree down with it.
 */
function readSwapStatus(body: unknown): SwapStatus | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const target = isSwapHarness(b.target) ? b.target : null;
  const plan = b.plan && typeof b.plan === "object" ? (b.plan as Record<string, unknown>) : {};
  return {
    swappable: b.swappable === true && target !== null,
    target,
    inProgress: b.inProgress === true,
    inProgressTarget: isSwapHarness(b.inProgressTarget) ? b.inProgressTarget : null,
    planNameKey: typeof plan.planNameKey === "string" ? plan.planNameKey : "ai.planNameFree",
    maxPlanRequired: b.maxPlanRequired === true,
    // Absent means allowed: a server from before the field gated nothing, and
    // the refusal is the route's to make — a card that guessed "blocked" over
    // an older server would take the button away from a box that can swap.
    allowed: b.allowed !== false,
    // Absent means NOT subscribed, which is the face that offers the path a
    // subscriber can also take (subscribe, then connect). Read the other way
    // round, a box with no account would be told to upgrade one.
    subscribed: b.subscribed === true,
  };
}

/**
 * A refusal in the owner's language when the box sent a code for it, the
 * box's own sentence when it did not, and the generic one when it sent
 * nothing readable at all.
 */
function refusalText(t: Translate, body: unknown): string {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const key = typeof b.code === "string" ? REFUSAL_KEYS[b.code] : undefined;
  if (key) return t(key);
  return typeof b.error === "string" && b.error ? b.error : t("settings.harnessSwapFailed");
}

interface SwapEvent {
  phase?: SwapPhase;
  status?: string;
}
type SwapOutcome = { ok: true; notes: string[] } | { ok: false; error?: string; code?: string };

/**
 * Read the swap route's answer. It is not JSON: it streams NDJSON — `phase`
 * and `status` lines while the root step works, then ONE closing line,
 * `success` or `error`. A stream that ends with neither is NOT a failed swap:
 * the web server or the tunnel went away under the swap while the root unit
 * kept running, so it is answered as `stream_lost` — "the swap failed" over a
 * swap that then finished left the owner two contradictory sentences a minute
 * apart. A line that is not JSON is a torn write and is skipped, the way the
 * other install streams skip them.
 */
async function readSwapStream(res: Response, onEvent: (event: SwapEvent) => void): Promise<SwapOutcome> {
  const consume = (line: string): SwapOutcome | null => {
    if (!line) return null;
    let payload: unknown;
    try {
      payload = JSON.parse(line);
    } catch {
      return null;
    }
    if (!payload || typeof payload !== "object") return null;
    const p = payload as Record<string, unknown>;
    const event: SwapEvent = {};
    if (isSwapPhase(p.phase)) event.phase = p.phase;
    if (typeof p.status === "string" && p.status && !PHASE_MARKER.test(p.status)) event.status = p.status;
    if (event.phase || event.status) onEvent(event);
    if (typeof p.error === "string") {
      return { ok: false, error: p.error, code: typeof p.code === "string" ? p.code : undefined };
    }
    if (p.success === true) {
      const notes = Array.isArray(p.notes) ? p.notes.filter((n): n is string => typeof n === "string") : [];
      return { ok: true, notes };
    }
    return null;
  };

  const reader = res.body?.getReader();
  if (!reader) {
    // No stream to tail (a response object that only carries text): the
    // verdict is still in the body, read whole.
    const text = typeof res.text === "function" ? await res.text() : "";
    for (const line of text.split("\n")) {
      const outcome = consume(line.trim());
      if (outcome) return outcome;
    }
    return { ok: false, code: "stream_lost" };
  }
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      const outcome = consume(line);
      if (outcome) return outcome;
    }
    if (done) break;
  }
  // The closing line may arrive without its newline; it still decides the
  // outcome.
  return consume(buffer.trim()) ?? { ok: false, code: "stream_lost" };
}

/** m:ss — digits and a colon read the same in every locale the desktop speaks. */
function formatElapsed(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * `t`, but this card never renders a raw key.
 *
 * `I18nProvider` serves `t(key) === key` until its dynamic import of the
 * catalogue resolves — and forever if that import fails, which it explicitly
 * contemplates ("the device is offline mid-update"). Everything else on this
 * card is hardcoded English and would look normal beside it, so the one
 * sentence in the product that says a security control is off would be the only
 * thing on screen reading `shellScan.offTitle`. The English table is imported
 * statically, so it cannot be the thing that failed to load.
 */
function scanCopy(t: Translate, key: string, params?: Record<string, string | number>): string {
  const translated = t(key, params);
  if (translated !== key) return translated;
  const english = shellScanEn[key] ?? key;
  return params ? english.replace(/\{(\w+)\}/g, (m, name) => String(params[name] ?? m)) : english;
}

/**
 * What to say about pre-exec shell scanning, or null when there is nothing to
 * say. Returning null for a healthy box is the point: a box whose scanner is
 * installed must not be warned at, or the warning stops meaning anything.
 *
 * `severe` separates the two live regions below. "Off" and "blocked" are a
 * security control not doing its job; "unknown" is only this box failing to
 * read its own settings.
 */
function shellScanWarning(
  scan: ShellScanRow | null | undefined,
  t: Translate,
  locale: string,
): { title: string; detail: string; severe: boolean } | null {
  if (!scan || scan.state === "on") return null;
  if (scan.state === "unknown") {
    return { title: scanCopy(t, "shellScan.unknownTitle"), detail: scanCopy(t, "shellScan.unknownDetail"), severe: false };
  }
  if (scan.reason === "disabled-by-config") {
    return { title: scanCopy(t, "shellScan.offTitle"), detail: scanCopy(t, "shellScan.disabledDetail"), severe: true };
  }
  // Upstream suppresses the re-download for 24 h after a failure, so "connect
  // it to the internet" is not the whole story and the owner has to be told.
  const until = scan.retrySuppressedUntil
    // The UI locale, not the runtime default: the rest of this sentence is
    // already in the owner's language, so the timestamp inside it has to be.
    ? ` ${scanCopy(t, "shellScan.retryAfter", { time: new Date(scan.retrySuppressedUntil).toLocaleString(locale) })}`
    : "";
  // The two outcomes are opposites, not degrees: fail-open runs the command
  // unchecked, fail-closed refuses to run it at all.
  return scan.failOpen
    ? { title: scanCopy(t, "shellScan.offTitle"), detail: `${scanCopy(t, "shellScan.missingDetail")}${until}`, severe: true }
    : { title: scanCopy(t, "shellScan.blockedTitle"), detail: `${scanCopy(t, "shellScan.blockedDetail")}${until}`, severe: true };
}

/**
 * The two harnesses side by side on a locked box: the one this box runs, with
 * its health dot and chip, and the other with the button that swaps to it.
 * Both are always drawn — the swap is a choice between two named things, and
 * a box that only showed the one it has gave the owner nothing to choose.
 */
function HarnessTiles({
  active,
  activeHealthy,
  swap,
  onSwap,
}: {
  active: SwapHarness;
  activeHealthy: boolean;
  swap: SwapStatus;
  onSwap: () => void;
}) {
  const { t } = useT();
  return (
    <>
      {(Object.keys(HARNESS_FACE) as SwapHarness[]).map((id) => {
        const face = HARNESS_FACE[id];
        const isActive = id === active;
        return (
          <Row key={id} wrap testId={`harness-tile-${id}`} data={{ "data-active": isActive ? "true" : undefined }}
            // eslint-disable-next-line @next/next/no-img-element -- a static asset the desktop already draws
            mark={<img src={face.logo} alt="" width={40} height={40} className="set-logo" />}
            label={<span className="set-account-name">{face.name}{isActive && <span data-testid="harness-this-box"><Tag>{t("settings.harnessThisBox")}</Tag></span>}</span>}
            help={t(face.taglineKey)}>
            {/* The status route's health, never a fixed green: on a locked box this is the only health signal the owner gets. */}
            {isActive && <HarnessHealth healthy={activeHealthy} name={face.name} testId="harness-tile-dot" />}
            {!isActive && swap.target === id && !swap.inProgress && <Button icon="swap_horiz" onClick={onSwap} testId="harness-swap-button">{t("settings.harnessSwapTo", { name: face.name })}</Button>}
          </Row>
        );
      })}
    </>
  );
}

function HarnessHealth({ healthy, name, testId }: { healthy: boolean; name: string; testId?: string }) {
  const { t } = useT();
  return <Status tone={healthy ? "good" : "warn"} testId={testId}>{healthy ? t("settings.harnessActive") : t("settings.harnessNotRunning", { name })}</Status>;
}

type SwapStage = "confirm" | "running" | "done" | "failed";

/**
 * The swap's modal: first the question (the plan callout, what the swap does,
 * Cancel / Continue), then — once the owner has said yes — the progress of the
 * root step it started, in the same panel. The panel stays put through the
 * stages because a root step cannot be cancelled: there is nowhere for the
 * owner to go until it has finished or failed.
 */
function SwapDialog({
  target,
  swap,
  onClose,
}: {
  target: SwapHarness;
  swap: SwapStatus;
  /** `aftermath` says the box may have changed under the card (a swap that
      failed part-way), so the caller re-reads it; a Cancel touched nothing. */
  onClose: (aftermath: boolean) => void;
}) {
  const { t } = useT();
  const [stage, setStage] = useState<SwapStage>("confirm");
  const [phase, setPhase] = useState<SwapPhase>("request");
  const [lines, setLines] = useState<string[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  const [elapsed, setElapsed] = useState(0);

  const face = HARNESS_FACE[target];
  const plan = t(swap.planNameKey);

  // Escape and the backdrop dismiss the question and the failure notice, and
  // nothing else: a root step in flight cannot be called back, and a finished
  // one is about to reload the desktop.
  const dismiss = () => {
    if (stage === "running" || stage === "done") return;
    onClose(stage === "failed");
  };
  // Focus lands on the primary control, as ConfirmDialog's does; the hook
  // puts it on the first control, which here is the callout's own link. Two
  // refs because the primary is Continue on the Max plan and the portal CTA on
  // every other one — Continue is still DRAWN there, disabled, so the owner
  // sees what the plan is in the way of, but a disabled control takes no
  // focus and is not the thing to offer.
  const continueRef = useRef<HTMLButtonElement>(null);
  const upgradeRef = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    (upgradeRef.current ?? continueRef.current)?.focus();
  }, []);

  // The control that had focus unmounts with the question, and the trap only
  // pulls focus back on the NEXT Tab — so between Continue and that keystroke
  // the focus sat on <body>, outside a panel that had made everything else
  // inert. Put it on the stage's one control, or on what the box says
  // while there is none.
  const closeRef = useRef<HTMLButtonElement>(null);
  const reloadRef = useRef<HTMLButtonElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (stage === "confirm") return;
    const control = stage === "failed" ? closeRef.current : stage === "done" ? reloadRef.current : null;
    (control ?? logRef.current)?.focus();
  }, [stage]);

  // The clock for the wait: a Hermes install is minutes of pip with long
  // silences, and the follow forwards only the journal's LAST line per poll,
  // so the pane can sit unchanged for a minute with nothing but the pulsing
  // chip to say the box is alive — the Voice tab's counter, for the same
  // reason. Started here, not in `start`: a synchronous setState there would
  // race the stage flip.
  useEffect(() => {
    if (stage !== "running") return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [stage]);

  const start = useCallback(async () => {
    setStage("running");
    setPhase("request");
    setLines([]);
    const fail = (body: unknown) => {
      setMessage(refusalText(t, body));
      setStage("failed");
    };
    try {
      const res = await fetch("/setup-api/harness/swap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ harness: target }),
      });
      if (!res.ok) {
        fail(await res.json().catch(() => ({})));
        return;
      }
      const outcome = await readSwapStream(res, (event) => {
        if (event.phase) setPhase(event.phase);
        const status = event.status;
        if (status) setLines((prev) => [...prev, status].slice(-LOG_LINES));
      });
      if (!outcome.ok) {
        fail(outcome);
        return;
      }
      setNotes(outcome.notes);
      setStage("done");
      // The desktop chat resolves its harness on mount and stays mounted, and
      // the client caches the edition for the page's life: only a reload
      // lands the whole desktop on the harness the box now runs. With notes
      // to read, the Reload button is that reload (see SUCCESS_RELOAD_HOLD_MS).
      if (outcome.notes.length === 0) window.setTimeout(() => window.location.reload(), SUCCESS_RELOAD_HOLD_MS);
    } catch {
      // A fetch that threw is a connection that went away, before or during
      // the stream; the swap on the box is not what threw.
      fail({ code: "stream_lost" });
    }
  }, [t, target]);

  const gate = swapGateFace(swap);
  // Inside the Android app the callout says what the switch needs, and nothing says where to get it.
  const inApp = useInClawBoxApp();
  const calloutBody =
    gate === "allowed"
      ? t("settings.harnessSwapMaxIncluded", { plan })
      : gate === "upgrade"
        ? t("settings.harnessSwapMaxRequired", { plan })
        : t(inApp ? "settings.harnessSwapRefusedPlan" : "settings.harnessSwapMaxSubscribe");
  const cta = gate === "allowed" ? null : GATE_CTA[gate];
  const currentIndex = SWAP_PHASES.indexOf(phase);

  return (
    <Dialog open onClose={dismiss} locked={stage === "running" || stage === "done"} testId="harness-swap-dialog" titleId="harness-swap-title" data={{ "data-stage": stage }}
      // The heading is the dialog's name, so it says the stage: "Switching to Hermes…" over a red "the swap failed" was announced as exactly that contradiction.
      title={t(stage === "running" ? "settings.harnessSwapWorking" : stage === "done" ? "settings.harnessSwapDoneTitle" : "settings.harnessSwapTitle", { name: face.name })}
      actions={stage === "confirm" ? (
        <>
          <Button onClick={() => onClose(false)} testId="harness-swap-cancel">{t("cancel")}</Button>
          {/* Off rather than gone while the plan is in the way: gone, the dialog said what the switch does and offered nothing to do it with. */}
          <Button ref={continueRef} kind={cta ? "key" : "main"} icon="swap_horiz" disabled={!swap.allowed} title={swap.allowed ? undefined : t("settings.harnessSwapRefusedPlan")} onClick={() => void start()} testId="harness-swap-continue">{t("settings.harnessSwapContinue", { plan })}</Button>
          {/* The way forward on this plan: to subscribe, or to move an account up to Max. */}
          {cta && !inApp && <ButtonLink ref={upgradeRef} kind="main" icon="open_in_new" href={cta.href} testId={cta.testId}>{t(cta.labelKey)}</ButtonLink>}
        </>
      ) : stage === "done" && notes.length > 0 ? <Button ref={reloadRef} kind="main" icon="refresh" onClick={() => window.location.reload()} testId="harness-swap-reload">{t("settings.harnessSwapReloadNow")}</Button>
        : stage === "failed" ? <Button ref={closeRef} onClick={() => onClose(true)} testId="harness-swap-close">{t("settings.harnessSwapClose")}</Button> : undefined}>
      {stage === "confirm" ? (
        <>
          <Note tone={cta ? "warn" : "good"} live={false} testId="harness-swap-callout" title={t("settings.harnessSwapMaxTitle")}>{calloutBody}</Note>
          <h4 className="k-row-label">{t("settings.harnessSwapWhatHappens")}</h4>
          <ul className="set-dots" data-testid="harness-swap-steps">{swapStepKeys(target).map((key) => <li key={key}>{t(key, { name: face.name })}</li>)}</ul>
        </>
      ) : (
        <>
          <ol className="set-went" data-testid="harness-swap-phases">
            {SWAP_PHASES.map((p, i) => {
              const state = stage === "done" || i < currentIndex ? "done" : i === currentIndex && stage === "running" ? "current" : "pending";
              return <li key={p} data-testid={`harness-swap-phase-${p}`} data-state={state} data-step-state={state}><Status tone={state === "done" ? "good" : state === "current" ? "busy" : undefined}>{t(PHASE_KEYS[p])}</Status></li>;
            })}
          </ol>
          <div ref={logRef} role="log" tabIndex={0} aria-label={t("settings.harnessSwapWorking", { name: face.name })} className="k-log" data-testid="harness-swap-log">{lines.map((line, i) => <div key={`${i}-${line}`}>{line}</div>)}</div>
          {stage === "running" && (
            <p className="k-small set-ends"><span>{t("settings.harnessSwapNoCancel")}</span><span data-testid="harness-swap-elapsed" style={{ whiteSpace: "nowrap" }}>{t("settings.harnessSwapElapsed", { time: formatElapsed(elapsed) })}</span></p>
          )}
          {stage === "done" && (
            <Note tone="good" testId="harness-swap-done" title={t(notes.length > 0 ? "settings.harnessSwapDoneRead" : "settings.harnessSwapReloading")}>
              {notes.length > 0 && <ul className="set-dots">{notes.map((note) => <li key={note}>{note}</li>)}</ul>}
            </Note>
          )}
          {stage === "failed" && <Note tone="bad" testId="harness-swap-error">{message}</Note>}
        </>
      )}
    </Dialog>
  );
}

// Lets the user pick which agent harness (OpenClaw / Hermes) backs the device.
// Both share one identity; providers stay per-harness. Self-contained so it
// drops into Settings → System with a single import.
export default function HarnessPicker() {
  const { t, locale } = useT();
  const [status, setStatus] = useState<HarnessStatus | null>(null);
  const [swap, setSwap] = useState<SwapStatus | null>(null);
  const [switching, setSwitching] = useState<string | null>(null);
  const [swapOpen, setSwapOpen] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    // Both reads in flight together, and both set in one go: the swap read is
    // what turns the badge into the tiles, and set on its own it would flash
    // the badge first on every open of the page.
    const swapRead = fetch("/setup-api/harness/swap", { cache: "no-store" })
      .then(async (res) => (res.ok ? readSwapStatus(await res.json()) : null))
      .catch(() => null);
    try {
      const res = await fetch("/setup-api/harness/status", { cache: "no-store" });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const body = await res.json();
      const swapBody = await swapRead;
      setStatus(body);
      setSwap(swapBody);
    } catch {
      setError("Could not load harness status");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // A swap this tab is not following — another tab's, or one whose stream
  // this tab lost — ends without telling this page, and the page's cached
  // edition is wrong from that moment. Ask until it has ended, then reload,
  // for the reason the dialog reloads: nothing short of that lands the
  // desktop on the harness the box now runs. Only the tab that started the
  // swap reads `inProgress` false here, since its own dialog owns the reload.
  const inProgress = swap?.inProgress === true;
  const offScreen = useOffScreen();
  useEffect(() => {
    if (!inProgress || offScreen) return;
    let settled = false;
    const timer = window.setInterval(async () => {
      try {
        const res = await fetch("/setup-api/harness/swap", { cache: "no-store" });
        if (!res.ok) return;
        const next = readSwapStatus(await res.json());
        if (settled || !next || next.inProgress) return;
        settled = true;
        window.clearInterval(timer);
        window.location.reload();
      } catch {
        // The box is mid-swap and may not answer every tick; the next one asks again.
      }
    }, IN_PROGRESS_POLL_MS);
    return () => {
      settled = true;
      window.clearInterval(timer);
    };
  }, [inProgress, offScreen]);

  const select = useCallback(
    async (id: string) => {
      if (switching || status?.active === id) return;
      setSwitching(id);
      setError("");
      try {
        const res = await fetch("/setup-api/harness/select", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ harness: id }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t("settings.harnessSwitchFailed"));
        // The desktop chat resolves its harness on mount and stays mounted, so
        // a live switch wouldn't reach an already-open chat. Reload so the whole
        // desktop re-mounts against the newly-selected harness — a clean, sure
        // apply for a deliberate engine switch.
        window.location.reload();
        return;
      } catch (e) {
        setError(e instanceof Error ? e.message : t("settings.harnessSwitchFailed"));
        setSwitching(null);
      }
    },
    [switching, status, t],
  );

  const closeSwap = useCallback(
    (aftermath: boolean) => {
      setSwapOpen(false);
      // A swap that failed part-way may have left the box the other edition,
      // or with the request still in flight: the card must say what is there
      // now, not what it read before the owner pressed Continue.
      if (aftermath) void load();
    },
    [load],
  );

  const activeEntry = status?.harnesses?.find((h) => h.id === status.active);
  const warning = shellScanWarning(status?.shellScan, t, locale);
  // The tiles need a target to swap to and an active harness they can name;
  // anything else on a locked box is the badge.
  const tiles = status?.locked && swap?.swappable && swap.target && isSwapHarness(status.active) ? { active: status.active, target: swap.target, swap } : null;
  const inProgressName = tiles ? HARNESS_FACE[tiles.swap.inProgressTarget ?? tiles.target].name : "";

  return (
    <>
    <Section title={t("settings.harnessTitle")} about={t("settings.harnessHint")}>
      {tiles ? (
        <>
          <HarnessTiles active={tiles.active} activeHealthy={activeEntry?.healthy ?? false} swap={tiles.swap} onSwap={() => setSwapOpen(true)} />
          <Pad>
            {tiles.swap.inProgress && <p role="status" data-testid="harness-swap-in-progress"><Status tone="busy">{t("settings.harnessSwapInProgress", { name: inProgressName })}</Status></p>}
            <div className="k-small" data-testid="harness-swap-plan">
              <p>{t("settings.harnessSwapPlan", { plan: t(tiles.swap.planNameKey) })}</p>
              {/* Which plan the swap needs, and, for a box already on the other harness, that nothing is being taken away from it. */}
              {tiles.swap.maxPlanRequired && !tiles.swap.allowed && <><p>{t("settings.harnessSwapRefusedPlan")}</p><p>{t("settings.harnessSwapKeepsHarness")}</p></>}
            </div>
          </Pad>
        </>
      ) : status?.locked ? (
        // Nothing to swap to (a dual box without its licence, an edition nothing on the box named): only what this box runs.
        <Row label={activeEntry?.label ?? status.active} help={t("settings.harnessThisEdition")}>
          {/* No health in the answer is not "working". */}
          <HarnessHealth healthy={activeEntry?.healthy ?? false} name={activeEntry?.label ?? status.active} testId="harness-locked-dot" />
        </Row>
      ) : (status?.harnesses ?? []).map((h) => {
        const active = status?.active === h.id;
        return (
          <Row key={h.id} label={h.label} help={!h.healthy ? t("settings.harnessUnavailable", { name: h.label }) : undefined}>
            {active || !h.healthy
              ? <Status tone={h.healthy ? "good" : "warn"}>{t(active ? "settings.harnessActive" : "settings.harnessOffline")}</Status>
              : <Button small busy={switching === h.id} disabled={!!switching} aria-label={`${h.label}. ${t("settings.harnessSwitch")}`} onClick={() => void select(h.id)}>{t("settings.harnessSwitch")}</Button>}
          </Row>
        );
      })}
      {!status && !error && <Pad><Status tone="busy">{t("loading")}</Status></Pad>}
      {error && <Pad><Note tone="bad">{error}</Note></Pad>}
    </Section>
    {warning && <Note tone={warning.severe ? "bad" : "warn"} testId="shell-scan-warning" title={warning.title}>{warning.detail}</Note>}
    {tiles && swapOpen && <SwapDialog target={tiles.target} swap={tiles.swap} onClose={closeSwap} />}
    </>
  );
}
