"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useOffScreen } from "@/lib/mobile-back";
import { formatAccountReset } from "@/lib/anthropic-chat-swap";
import { useT } from "@/lib/i18n";
import { Button, Buttons, Check, Field, Menu, Note, SecretField, Status, Tag, type Tone } from "./kit";
import { openInKiosk } from "@/lib/kiosk-tabs-client";
import { notifyProvidersChanged } from "@/lib/ui-events";

/**
 * Settings → Providers → Anthropic accounts (TASK-902, TASK-1260).
 *
 * More than one Anthropic account on the box, in the owner's order, and ONE of
 * them active: every Claude consumer on the box — coding runs, the chat's
 * gateway and its scheduled tasks — uses it. When it hits its usage limit, or
 * Anthropic refuses its credential, all of them move to the next account
 * together and the interrupted work carries on (src/lib/anthropic-swap.ts);
 * the chat holds every Claude account and moves inside the turn itself
 * (src/lib/anthropic-gateway.ts) once the owner has put it on them here —
 * "Use these accounts for the chat too", no sign-in of its own;
 * the box stays there unless the owner turned on "return to the first
 * account". This card is where the owner sees that happen — which account is
 * active, which is limited and until when, the last swap and what each
 * consumer did about it — and where accounts are connected, ordered (the first
 * usable one in a new order becomes active), renamed, re-authenticated and
 * removed.
 *
 * A Claude account is connected through the box's EXISTING Anthropic sign-in
 * (`/setup-api/ai-models/oauth/start` → the owner pastes the code Anthropic
 * shows → `…/exchange`), which leaves the tokens in the server's handoff file;
 * the accounts route takes them from there. No token ever reaches this page:
 * the route answers labels and states, and a pasted API key is cleared from
 * the field the moment it has landed.
 */

type AccountKind = "oauth" | "api_key" | "login";
type AccountStatus = "ok" | "limited" | "expired" | "revoked";

interface AccountView {
  id: string;
  label: string;
  email: string | null;
  kind: AccountKind;
  status: AccountStatus;
  limitedUntil: number | null;
  priority: number;
  active: boolean;
  /**
   * TASK-2141 — absent from an older server's answer. The model weeks spent
   * on the account: runs on those models wait, the account is NOT limited.
   */
  modelLimits?: { family: string; name: string; until: number }[];
  /** Anthropic's own percents, when the server read them (`?usage=1`). */
  usage?: {
    sessionPercent: number | null;
    weeklyPercent: number | null;
    models: { name: string; family: string | null; percent: number; spent: boolean }[];
    extraUsage: { enabled: boolean; spendLimitReached: boolean } | null;
  } | null;
}

type SwapCause = "limit" | "auth" | "reset" | "owner" | "removed" | "added" | "renewed";
type ConsumerName = "coding" | "gateway" | "retries";

interface ConsumerOutcome {
  status: "ok" | "skipped" | "failed" | "pending";
  code: string | null;
  count: number | null;
}

interface SwapView {
  at: number;
  fromLabel: string | null;
  toLabel: string | null;
  cause: SwapCause;
  limitedUntil: number | null;
  nextResetAt: number | null;
  consumers: Partial<Record<ConsumerName, ConsumerOutcome>>;
}

interface PoolView {
  accounts: AccountView[];
  health: { total: number; healthy: number; limited: number; allLimited: boolean; nextResetAt: number | null };
  activeAccountId: string | null;
  loginAvailable: boolean;
  /** TASK-1260 — absent from an older server's answer. */
  returnToPrimary?: boolean;
  lastSwap?: SwapView | null;
  /**
   * Whether the chat runs on the pool's Claude accounts, and which one its
   * order leads with. `available`: this box's chat runs on OpenClaw at all
   * (absent from an older server's answer).
   */
  gateway?: { following: boolean; accountId: string | null; label: string | null; available?: boolean } | null;
  /** POST only. */
  verified?: boolean;
  /** `use_for_chat` only: the chat runs on the accounts, and the box qualified the model write (or reported it failed over a model already on Claude). */
  warning?: string;
}

const CAUSE_KEY: Record<SwapCause, string> = {
  limit: "settings.anthropicAccounts.reasonLimitNoTime",
  auth: "settings.anthropicAccounts.reasonAuth",
  reset: "settings.anthropicAccounts.reasonReset",
  owner: "settings.anthropicAccounts.reasonOwner",
  removed: "settings.anthropicAccounts.reasonRemoved",
  added: "settings.anthropicAccounts.reasonAdded",
  renewed: "settings.anthropicAccounts.reasonRenewed",
};

const CONSUMER_KEY: Record<ConsumerName, string> = {
  coding: "settings.anthropicAccounts.consumerCoding",
  gateway: "settings.anthropicAccounts.consumerGateway",
  retries: "settings.anthropicAccounts.consumerRetries",
};

/** A consumer's fixed outcome word, as the owner reads it. Never a process's own text. */
function outcomeKey(outcome: ConsumerOutcome): string {
  if (outcome.status === "pending") return outcome.code === "waiting_for_reset" ? "settings.anthropicAccounts.outcomeHeld" : "settings.anthropicAccounts.outcomePending";
  if (outcome.status === "failed") return "settings.anthropicAccounts.outcomeFailed";
  switch (outcome.code) {
    case "moved": return "settings.anthropicAccounts.outcomeMoved";
    case "nothing_running": return "settings.anthropicAccounts.outcomeNothing";
    case "switched":
    case "switched_partly":
    case "renewed":
    case "already": return "settings.anthropicAccounts.outcomeSwitched";
    case "retried": return "settings.anthropicAccounts.outcomeRetried";
    case "not_transferable": return "settings.anthropicAccounts.outcomeNotTransferable";
    default: return "settings.anthropicAccounts.outcomeNotAffected";
  }
}

/** What the connect panel is doing: adding an account, or signing one in again. */
type Panel =
  | { mode: "connect"; method: "oauth" | "key" }
  | { mode: "reauth"; method: "oauth" | "key"; id: string; label: string };

/** How often the card re-reads while it is on screen — a limit's state changes on its own clock. */
const POLL_MS = 30_000;

const KIND_KEY: Record<AccountKind, string> = {
  oauth: "settings.anthropicAccounts.kindOauth",
  api_key: "settings.anthropicAccounts.kindApiKey",
  login: "settings.anthropicAccounts.kindLogin",
};

/** A reset in the owner's own clock, with the weekday when it is not today. */
const formatReset = formatAccountReset;

export default function AnthropicAccountsCard() {
  const { t, locale } = useT();
  const [view, setView] = useState<PoolView | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [signInOpened, setSignInOpened] = useState(false);
  const [code, setCode] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [label, setLabel] = useState("");
  const [renaming, setRenaming] = useState<{ id: string; label: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  /** Writes started — a read issued before one is dropped, like the Coding Agent's own card. */
  const writes = useRef(0);

  const load = useCallback(async () => {
    const issuedAt = writes.current;
    try {
      // `usage=1`: the weekly percent and the model weeks too (TASK-2141) —
      // the server asks Anthropic at most every ten minutes per account.
      const res = await fetch("/setup-api/anthropic/accounts?usage=1", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const next = await res.json() as PoolView;
      if (writes.current !== issuedAt) return;
      setView(next);
      setReadFailed(false);
    } catch {
      // Keep what the card last knew rather than claiming the accounts are gone.
      if (writes.current === issuedAt) setReadFailed(true);
    }
  }, []);

  const offScreen = useOffScreen();
  useEffect(() => {
    if (offScreen) return;
    void load();
    const timer = setInterval(() => { void load(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [load, offScreen]);

  /**
   * The two refusals a re-authentication with the WRONG Claude account earns,
   * in the owner's language, built from the facts the route sends beside its
   * English sentence. Null for any other answer, which keeps that sentence.
   */
  const localRefusal = (code: unknown, details: unknown): string | null => {
    if (!details || typeof details !== "object") return null;
    const d = details as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === "string" && v ? v : null);
    const signedIn = text(d.signedIn);
    const expected = text(d.expected);
    const label = text(d.label);
    if (code === "wrong_account" && signedIn && expected && label) {
      return t("settings.anthropicAccounts.refusedWrongAccount", { signedIn, expected, label });
    }
    if (code === "duplicate" && signedIn && label) return t("settings.anthropicAccounts.refusedDuplicate", { signedIn, label });
    return null;
  };

  const readError = async (res: Response): Promise<string> => {
    try {
      const body = await res.json() as { error?: unknown; code?: unknown; details?: unknown };
      const local = localRefusal(body.code, body.details);
      // `t` answers the bare key until the locale pack has loaded.
      if (local && !local.startsWith("settings.")) return local;
      return typeof body.error === "string" && body.error.trim() ? body.error : t("settings.anthropicAccounts.actionFailed");
    } catch {
      return t("settings.anthropicAccounts.actionFailed");
    }
  };

  /** One write to the accounts route; answers the re-read pool, or null after saying why it failed. */
  const act = async (body: Record<string, unknown>, tag: string): Promise<PoolView | null> => {
    writes.current += 1;
    setBusy(tag);
    setError(null);
    setNote(null);
    try {
      const res = await fetch("/setup-api/anthropic/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(await readError(res));
      const next = await res.json() as PoolView;
      setView(next);
      setReadFailed(false);
      return next;
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.anthropicAccounts.actionFailed"));
      return null;
    } finally {
      setBusy(null);
    }
  };

  const closePanel = () => {
    // The panel's refusal goes with the panel: after Cancel it would sit over
    // the list describing a key or a code that is no longer on screen.
    setError(null);
    setPanel(null);
    setSignInOpened(false);
    setCode("");
    setApiKey("");
    setLabel("");
  };

  const openPanel = (next: Panel) => {
    closePanel();
    setError(null);
    setNote(null);
    setPanel(next);
  };

  /** Step 1: the box's own Anthropic sign-in, opened in a new tab. */
  const startSignIn = async () => {
    setBusy("signin");
    setError(null);
    try {
      const res = await fetch("/setup-api/ai-models/oauth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "anthropic" }),
      });
      if (!res.ok) throw new Error(await readError(res));
      const { url } = await res.json() as { url?: unknown };
      if (typeof url !== "string" || !url.startsWith("https://")) throw new Error(t("settings.anthropicAccounts.actionFailed"));
      // On the laptop's kiosk Chrome this goes through the kiosk API, so the
      // desktop's shelf lists the sign-in tab and can bring the owner back to
      // paste the code; everywhere else it is the same window.open as before.
      openInKiosk(url);
      setSignInOpened(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.anthropicAccounts.actionFailed"));
    } finally {
      setBusy(null);
    }
  };

  /** Step 2: the pasted code → the tokens in the server's handoff → an account in the pool. */
  const finishSignIn = async () => {
    if (!panel || !code.trim()) return;
    setBusy("connect");
    setError(null);
    try {
      const res = await fetch("/setup-api/ai-models/oauth/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: code.trim() }),
      });
      if (!res.ok) throw new Error(await readError(res));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.anthropicAccounts.actionFailed"));
      setBusy(null);
      return;
    }
    const done = panel.mode === "reauth"
      ? await act({ action: "reauth_oauth", id: panel.id }, "connect")
      : await act({ action: "connect_oauth", label: label.trim() || undefined }, "connect");
    if (done) closePanel();
  };

  const saveKey = async () => {
    if (!panel || !apiKey.trim()) return;
    const done = panel.mode === "reauth"
      ? await act({ action: "replace_key", id: panel.id, apiKey: apiKey.trim() }, "connect")
      : await act({ action: "add_key", apiKey: apiKey.trim(), label: label.trim() || undefined }, "connect");
    // Out of the DOM the moment it has landed, whatever the answer said.
    setApiKey("");
    if (done) {
      closePanel();
      if (done.verified === false) setNote(t("settings.anthropicAccounts.savedUnchecked"));
    }
  };

  /**
   * "Use these accounts for the chat too" sets the chat's default model, so
   * the rest of Settings is told; and a save the box qualified (the gateway
   * still coming back, say) says so rather than letting the card claim it
   * settled.
   */
  const putChatOnAccounts = async () => {
    const done = await act({ action: "use_for_chat" }, "chat");
    if (!done) return;
    notifyProvidersChanged();
    if (typeof done.warning === "string" && done.warning) setNote(done.warning);
  };

  const move = (index: number, delta: -1 | 1) => {
    if (!view) return;
    const ids = view.accounts.map((a) => a.id);
    const to = index + delta;
    if (to < 0 || to >= ids.length) return;
    [ids[index], ids[to]] = [ids[to], ids[index]];
    void act({ action: "reorder", ids }, `move:${ids[to]}`);
  };

  const now = Date.now();
  const accounts = view?.accounts ?? [];
  const health = view?.health;
  const activeAccount = accounts.find((a) => a.id === view?.activeAccountId) ?? null;
  const lastSwap = view?.lastSwap ?? null;
  // Only a server that says the chat CAN run on the pool is offered the
  // switch; one that predates it keeps the sentence and nothing to press.
  const chatAvailable = view?.gateway?.available !== false;
  const offerChat = view?.gateway?.available === true && !view.gateway.following
    && accounts.some((a) => a.kind === "oauth" && a.status !== "expired" && a.status !== "revoked");

  const summary = !view
    ? null
    : health && health.total === 0
      ? { text: t("settings.anthropicAccounts.summaryNone"), tone: "muted" as const }
      : health?.allLimited && health.nextResetAt
        ? { text: t("settings.anthropicAccounts.summaryAllLimited", { time: formatReset(health.nextResetAt, locale, now) }), tone: "amber" as const }
        : { text: t("settings.anthropicAccounts.summaryReady", { ready: health?.healthy ?? 0, total: health?.total ?? 0 }), tone: (health?.healthy ?? 0) > 0 ? "ok" as const : "amber" as const };

  const statusOf = (account: AccountView): { text: string; tone?: Tone } => {
    if (account.status === "limited" && account.limitedUntil) return { text: t("settings.anthropicAccounts.statusLimited", { time: formatReset(account.limitedUntil, locale, now) }), tone: "warn" };
    if (account.status === "expired") return { text: t("settings.anthropicAccounts.statusExpired"), tone: "bad" };
    if (account.status === "revoked") return { text: t("settings.anthropicAccounts.statusRevoked"), tone: "bad" };
    if (account.active) return { text: t("settings.anthropicAccounts.statusInUse"), tone: "good" };
    return { text: t("settings.anthropicAccounts.statusReady") };
  };

  /**
   * Anthropic's own percents and the model weeks (TASK-2141): the session and
   * the account's week when Anthropic said, each model week, and a
   * model week a run found spent — that one says until when its runs wait,
   * and the status chip stays "Ready": the account answers every other model.
   */
  const usageChips = (account: AccountView) => {
    const usage = account.usage ?? null;
    const waiting = account.modelLimits ?? [];
    const chips: { key: string; text: string; amber: boolean }[] = [];
    const pct = (value: number) => String(Math.round(value));
    if (usage?.sessionPercent != null) chips.push({ key: "session", text: t("settings.anthropicAccounts.usageSession", { percent: pct(usage.sessionPercent) }), amber: usage.sessionPercent >= 90 });
    if (usage?.weeklyPercent != null) chips.push({ key: "week", text: t("settings.anthropicAccounts.usageWeek", { percent: pct(usage.weeklyPercent) }), amber: usage.weeklyPercent >= 90 });
    // Keyed by position too: Anthropic may send two weeks under one name.
    for (const [index, week] of (usage?.models ?? []).entries()) {
      if (week.family && waiting.some((l) => l.family === week.family)) continue;
      chips.push({ key: `model-${index}-${week.name}`, text: t("settings.anthropicAccounts.usageModelWeek", { model: week.name, percent: pct(week.percent) }), amber: week.spent || week.percent >= 90 });
    }
    for (const limit of waiting) {
      chips.push({ key: `wait-${limit.family}`, text: t("settings.anthropicAccounts.modelLimited", { model: limit.name, time: formatReset(limit.until, locale, now) }), amber: true });
    }
    if (usage?.extraUsage?.spendLimitReached) chips.push({ key: "spend", text: t("settings.anthropicAccounts.spendLimitReached"), amber: true });
    if (chips.length === 0) return null;
    return (
      <span className="k-row-help" data-testid={`anthropic-account-usage-${account.id}`}>
        {chips.map((chip, i) => <span key={chip.key}>{i > 0 && " · "}<span style={chip.amber ? { color: "var(--k-warn)" } : undefined}>{chip.text}</span></span>)}
      </span>
    );
  };

  /**
   * Said where the owner is looking. While the connect panel is open the
   * refusal belongs beside its Save/Connect button: at the top of the card it
   * sat a whole list above that button — 926 px on a phone with eight
   * accounts — so a refused key simply vanished from its field with no word
   * on screen.
   */
  const errorAlert = error ? <Note tone="bad" testId="anthropic-accounts-error">{error}</Note> : null;

  const saveName = () => { if (renaming) void act({ action: "rename", id: renaming.id, label: renaming.label }, "rename").then((ok) => { if (ok) setRenaming(null); }); };
  const off = busy !== null;

  return (
    <div className="set-stack" data-testid="anthropic-accounts">
      <p className="set-account-name">
        <b className="k-sec-title" role="heading" aria-level={3}>{t("settings.anthropicAccounts.title")}</b>
        {summary && <span data-testid="anthropic-accounts-summary"><Tag tone={summary.tone === "amber" ? "warn" : summary.tone === "ok" ? "good" : undefined}>{summary.text}</Tag></span>}
      </p>
      <p className="k-small">{t("settings.anthropicAccounts.intro")}</p>

      {view && accounts.length > 0 && (
        health?.allLimited ? (
          <Note tone="warn" icon="hourglass_top" testId="anthropic-accounts-all-limited">
            {health.nextResetAt ? t("settings.anthropicAccounts.allLimitedBanner", { time: formatReset(health.nextResetAt, locale, now) }) : t("settings.anthropicAccounts.noneCanAnswer")}
          </Note>
        ) : activeAccount ? (
          // Where NEW work starts and, said apart because it can differ, what the chat is on.
          <p data-testid="anthropic-accounts-active">
            {t("settings.anthropicAccounts.activeNow", { label: activeAccount.label })}
            {chatAvailable && <> <span data-testid="anthropic-accounts-chat">{view.gateway?.following && view.gateway.label ? t("settings.anthropicAccounts.activeChatOn", { label: view.gateway.label }) : t("settings.anthropicAccounts.activeChatOwn")}</span></>}
          </p>
        ) : null
      )}

      {offerChat && (
        <div className="set-stack" data-testid="anthropic-accounts-use-for-chat">
          <p className="k-small">{t("settings.anthropicAccounts.useForChatHint")}</p>
          <Buttons><Button small busy={busy === "chat"} disabled={off} onClick={() => void putChatOnAccounts()} testId="anthropic-accounts-use-for-chat-button">{t(busy === "chat" ? "settings.anthropicAccounts.useForChatWorking" : "settings.anthropicAccounts.useForChat")}</Button></Buttons>
        </div>
      )}

      {!panel && errorAlert}
      <div role="status" aria-live="polite" className={note ? "k-note" : "k-sr"} data-tone="warn">{note ?? ""}</div>

      {!view ? (
        <p className="k-small" data-testid="anthropic-accounts-loading">{t(readFailed ? "settings.anthropicAccounts.loadFailed" : "settings.anthropicAccounts.loading")}</p>
      ) : accounts.length === 0 ? (
        <p data-testid="anthropic-accounts-empty">{t("settings.anthropicAccounts.empty")}</p>
      ) : (
        <ol className="set-order">
          {accounts.map((account, index) => {
            const status = statusOf(account);
            return (
              <li key={account.id} data-testid={`anthropic-account-${account.id}`}>
                <span className="set-order-at" data-on={account.active ? "" : undefined} aria-hidden="true">{account.priority}</span>
                <div>
                  {renaming?.id === account.id ? (
                    <div className="k-join">
                      <Field label={t("settings.anthropicAccounts.renameLabel")} quiet value={renaming.label} maxLength={60} autoFocus testId={`anthropic-account-rename-field-${account.id}`}
                        onChange={(e) => setRenaming({ id: account.id, label: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") saveName(); if (e.key === "Escape") setRenaming(null); }} />
                      <Button disabled={off || !renaming.label.trim()} onClick={saveName}>{t("settings.anthropicAccounts.renameSave")}</Button>
                    </div>
                  ) : (
                    <span className="set-account-name">
                      <span className="k-row-label" data-testid={`anthropic-account-label-${account.id}`}>{account.label}</span>
                      <Status tone={status.tone} testId={`anthropic-account-status-${account.id}`}>{status.text}</Status>
                    </span>
                  )}
                  <span className="k-row-help">{[account.email, t(KIND_KEY[account.kind])].filter(Boolean).join(" · ")}</span>
                  {usageChips(account)}
                  {account.kind === "login" && <span className="k-row-help">{t("settings.anthropicAccounts.loginNote")}</span>}
                  {confirmRemove === account.id && (
                    <div className="k-btns" style={{ marginTop: 8 }}>
                      <Button small kind="danger" disabled={off} onClick={() => { setConfirmRemove(null); void act({ action: "remove", id: account.id }, "remove"); }} testId={`anthropic-account-remove-confirm-${account.id}`}>{t("settings.anthropicAccounts.removeNamed", { label: account.label })}</Button>
                      {/* The keyboard comes here from the menu, and goes back to it. */}
                      <Button small kind="quiet" autoFocus onClick={(e) => { const menu = e.currentTarget.closest("li")?.querySelector<HTMLElement>('[aria-haspopup="menu"]'); setConfirmRemove(null); menu?.focus(); }}>{t("settings.anthropicAccounts.cancel")}</Button>
                    </div>
                  )}
                </div>
                <Menu label={t("set.moreFor", { name: account.label })} disabled={off} testId={`anthropic-account-menu-${account.id}`} items={[
                  ...(index > 0 ? [{ id: "up", icon: "arrow_upward", label: t("settings.anthropicAccounts.moveUp"), testId: `anthropic-account-up-${account.id}`, onPick: () => move(index, -1) }] : []),
                  ...(index < accounts.length - 1 ? [{ id: "down", icon: "arrow_downward", label: t("settings.anthropicAccounts.moveDown"), testId: `anthropic-account-down-${account.id}`, onPick: () => move(index, 1) }] : []),
                  { id: "rename", icon: "edit", label: t("settings.anthropicAccounts.rename"), testId: `anthropic-account-rename-${account.id}`, onPick: () => setRenaming({ id: account.id, label: account.label }) },
                  ...(account.kind !== "login" ? [{ id: "reauth", icon: "key", label: t("settings.anthropicAccounts.reauth"), testId: `anthropic-account-reauth-${account.id}`, onPick: () => openPanel({ mode: "reauth", method: account.kind === "api_key" ? "key" : "oauth", id: account.id, label: account.label }) }] : []),
                  { id: "remove", icon: "delete", tone: "bad", label: t("settings.anthropicAccounts.remove"), testId: `anthropic-account-remove-${account.id}`, onPick: () => setConfirmRemove(account.id) },
                ]} />
              </li>
            );
          })}
        </ol>
      )}

      {view && accounts.length > 1 && (
        <div className="set-flush" data-testid="anthropic-accounts-return-to-primary">
          <Check on={view.returnToPrimary === true} disabled={off} label={t("settings.anthropicAccounts.returnToPrimary")} help={t("settings.anthropicAccounts.returnToPrimaryHint")} onChange={(on) => void act({ action: "set_return_to_primary", on }, "preference")} />
        </div>
      )}

      {lastSwap && (
        <div data-testid="anthropic-accounts-last-swap">
          <p className="k-row-label">{t("settings.anthropicAccounts.lastSwapTitle")}</p>
          <p>{formatReset(lastSwap.at, locale, now)} · {lastSwap.fromLabel ?? t("settings.anthropicAccounts.swapNoAccount")} → {lastSwap.toLabel ?? t("settings.anthropicAccounts.swapNoAccount")}</p>
          <p className="k-small">{lastSwap.cause === "limit" && lastSwap.limitedUntil ? t("settings.anthropicAccounts.reasonLimit", { time: formatReset(lastSwap.limitedUntil, locale, now) }) : t(CAUSE_KEY[lastSwap.cause] ?? CAUSE_KEY.owner)}</p>
          {Object.keys(lastSwap.consumers ?? {}).length > 0 && (
            <ul>
              {(["coding", "gateway", "retries"] as const).map((name) => {
                const outcome = lastSwap.consumers?.[name];
                if (!outcome) return null;
                return (
                  <li key={name} className="k-small" data-testid={`anthropic-accounts-swap-${name}`}>
                    {t(CONSUMER_KEY[name])}: <span style={outcome.status === "failed" ? { color: "var(--k-bad)" } : outcome.status === "ok" ? { color: "var(--k-good)" } : undefined}>{t(outcomeKey(outcome), { count: outcome.count ?? 0 })}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {panel ? (
        <div className="set-stack set-inner" data-testid="anthropic-accounts-panel">
          <p className="k-sec-title">{panel.mode === "reauth" ? t("settings.anthropicAccounts.reauthTitle", { label: panel.label }) : t(panel.method === "key" ? "settings.anthropicAccounts.keyTitle" : "settings.anthropicAccounts.connectTitle")}</p>
          {panel.mode === "connect" && <Field label={t("settings.anthropicAccounts.labelField")} value={label} maxLength={60} placeholder={t("settings.anthropicAccounts.labelPlaceholder")} onChange={(e) => setLabel(e.target.value)} testId="anthropic-accounts-label" />}
          {panel.method === "oauth" ? (
            <>
              {/* Signing in again takes the SAME account only, so "the account you want to add" would send the owner into a refusal. */}
              <p>{t(panel.mode === "reauth" ? "settings.anthropicAccounts.stepSignInReauth" : "settings.anthropicAccounts.stepSignIn")}</p>
              <Buttons><Button kind={signInOpened ? "key" : "main"} icon="open_in_new" busy={busy === "signin"} disabled={off} onClick={() => void startSignIn()} testId="anthropic-accounts-signin">{t("settings.anthropicAccounts.openSignIn")}</Button></Buttons>
              <p>{t("settings.anthropicAccounts.stepPaste")}</p>
              <div className="k-join">
                <Field label={t("settings.anthropicAccounts.codePlaceholder")} quiet autoComplete="off" spellCheck={false} value={code} placeholder={t("settings.anthropicAccounts.codePlaceholder")} onChange={(e) => setCode(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void finishSignIn(); }} testId="anthropic-accounts-code" />
                <Button kind={signInOpened ? "main" : "key"} busy={busy === "connect"} disabled={off || !code.trim()} onClick={() => void finishSignIn()} testId="anthropic-accounts-finish">{t(busy === "connect" ? "settings.anthropicAccounts.connecting" : "settings.anthropicAccounts.connect")}</Button>
              </div>
            </>
          ) : (
            <div className="k-join">
              <SecretField label={t("settings.anthropicAccounts.apiKeyLabel")} show={t("login.showKey")} hide={t("login.hideKey")} value={apiKey} placeholder={t("settings.anthropicAccounts.apiKeyPlaceholder")} onChange={(e) => setApiKey(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void saveKey(); }} testId="anthropic-accounts-key" />
              <Button kind="main" busy={busy === "connect"} disabled={off || !apiKey.trim()} onClick={() => void saveKey()} testId="anthropic-accounts-save-key">{t(busy === "connect" ? "settings.anthropicAccounts.connecting" : "settings.anthropicAccounts.saveKey")}</Button>
            </div>
          )}
          {errorAlert}
          <Buttons>
            {panel.mode === "connect" && <Button small kind="quiet" onClick={() => setPanel({ mode: "connect", method: panel.method === "oauth" ? "key" : "oauth" })} testId="anthropic-accounts-switch-method">{t(panel.method === "oauth" ? "settings.anthropicAccounts.useApiKey" : "settings.anthropicAccounts.useSignIn")}</Button>}
            <Button small kind="quiet" onClick={closePanel}>{t("settings.anthropicAccounts.cancel")}</Button>
          </Buttons>
        </div>
      ) : view && (
        <Buttons>
          <Button small icon="add" disabled={off} onClick={() => openPanel({ mode: "connect", method: "oauth" })} testId="anthropic-accounts-connect">{t(accounts.length === 0 ? "settings.anthropicAccounts.connectFirst" : "settings.anthropicAccounts.connectAnother")}</Button>
          {view.loginAvailable && <Button small kind="quiet" disabled={off} onClick={() => void act({ action: "add_login" }, "login")} testId="anthropic-accounts-add-login">{t("settings.anthropicAccounts.addLogin")}</Button>}
        </Buttons>
      )}
    </div>
  );
}
