"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { saidBy } from "@/lib/failure-words";
import Ask from "./coding/Ask";
import DeviceCodeCard from "./DeviceCodeCard";
import { Button, Fold, InKit, Note, Pad, SecretField, Status } from "./kit";

/**
 * Settings → Coding Agent: the owner's OWN OpenAI account, for runs set to
 * OpenAI — which run on the Codex CLI. The twin of CodingAgentAnthropicCard,
 * built the same way (its own route, its own read, its own refusal slot), with
 * one difference: BOTH ways in are this box's own. The API key is stored here,
 * and the ChatGPT sign-in is made here too — Codex's device flow, in the coding
 * agent's own Codex home — so each has its own button to take it back.
 *
 * The key is never read back and the field is emptied the instant a save
 * lands, exactly as on the Anthropic card.
 */

export interface CodexLogin {
  id: string;
  status: "starting" | "pending" | "approved" | "failed" | "expired" | "cancelled";
  verificationUrl: string | null;
  userCode: string | null;
  error: string | null;
  expiresAt: number;
}

export interface OpenAIState {
  connected: boolean;
  hasKey: boolean;
  hasLogin: boolean;
  /** `shared`: the ChatGPT sign-in from Settings → Providers (TASK-3850). */
  source: "key" | "chatgpt" | "shared" | null;
  status: "connected" | "disconnected" | "limited";
  limitedUntil: number | null;
  codexInstalled: boolean;
  models?: string[];
  defaultModel?: string | null;
  /** POST of a key only: did OpenAI confirm it, or could the box not ask? */
  verified?: boolean;
  /** A sign-in in progress, on the answers that concern one. */
  login?: CodexLogin | null;
}

/** How often a pending sign-in is asked about. */
const POLL_MS = 3_000;

const ROUTE = "/setup-api/coding-agent/openai";

const post = async (body: Record<string, unknown>): Promise<Response> => fetch(ROUTE, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

function clock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export default function CodingAgentOpenAICard({ onChanged, open, onToggle }: {
  /** Fired after any change, so the panel re-reads readiness. */
  onChanged?: () => void;
  /** Opened from outside, by the button beside the account's name. */
  open?: boolean;
  onToggle?: (open: boolean) => void;
}) {
  const { t } = useT();
  const [state, setState] = useState<OpenAIState | null>(null);
  const [read, setRead] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<"save" | "remove" | "login" | "signout" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [asking, setAsking] = useState<"key" | "login" | null>(null);
  const [login, setLogin] = useState<CodexLogin | null>(null);
  const onChangedRef = useRef(onChanged);
  useEffect(() => { onChangedRef.current = onChanged; }, [onChanged]);
  /** Writes started; a read issued before the latest one is dropped (see the Anthropic card). */
  const writes = useRef(0);

  const load = useCallback(async () => {
    const issuedAt = writes.current;
    try {
      const res = await fetch(ROUTE, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const next = await res.json() as OpenAIState;
      if (writes.current !== issuedAt) return;
      setState(next);
      setRead(true);
    } catch {
      // Keep what was last known; never claim "not connected" over a failed read.
    }
  }, []);

  // The card has no other moment to ask, and each answer is one render.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  const readError = async (res: Response, fallback: string): Promise<string> => {
    try {
      const body = await res.json() as { error?: unknown };
      return typeof body.error === "string" && body.error.trim() ? body.error : fallback;
    } catch {
      return fallback;
    }
  };

  const save = async () => {
    const apiKey = draft.trim();
    if (!apiKey) return;
    writes.current += 1;
    setBusy("save");
    setError(null);
    setNote(null);
    try {
      const res = await post({ apiKey });
      if (!res.ok) throw new Error(await readError(res, t("codingAgent.openaiSaveFailed")));
      const next = await res.json() as OpenAIState;
      setState(next);
      setRead(true);
      setDraft("");
      setNote(next.verified === false ? t("codingAgent.openaiSavedUnchecked") : null);
      onChangedRef.current?.();
    } catch (err) {
      setError(saidBy(err, t("codingAgent.openaiSaveFailed")));
    } finally {
      setBusy(null);
    }
  };

  const removeWhat = async (what: "key" | "login") => {
    writes.current += 1;
    setBusy(what === "key" ? "remove" : "signout");
    setError(null);
    setNote(null);
    const fallback = what === "key" ? t("codingAgent.openaiRemoveFailed") : t("codingAgent.openaiSignOutFailed");
    try {
      const res = await fetch(what === "key" ? ROUTE : `${ROUTE}?what=login`, { method: "DELETE" });
      if (!res.ok) throw new Error(await readError(res, fallback));
      setState(await res.json() as OpenAIState);
      setRead(true);
      onChangedRef.current?.();
    } catch (err) {
      setError(saidBy(err, fallback));
    } finally {
      setBusy(null);
    }
  };

  /** A sign-in's answer, applied: the account state, and the sign-in or its end. */
  const applyLogin = useCallback((next: OpenAIState) => {
    setState(next);
    setRead(true);
    const current = next.login ?? null;
    if (!current) return;
    if (current.status === "approved") {
      setLogin(null);
      onChangedRef.current?.();
    } else if (current.status === "failed") {
      setLogin(null);
      setError(current.error || t("codingAgent.openaiSignInFailed"));
    } else if (current.status === "expired") {
      setLogin(null);
      setError(t("codingAgent.openaiSignInExpired"));
    } else if (current.status === "cancelled") {
      setLogin(null);
    } else {
      setLogin(current);
    }
  }, [t]);

  const startLogin = async () => {
    writes.current += 1;
    setBusy("login");
    setError(null);
    setNote(null);
    try {
      const res = await post({ action: "login-start" });
      if (!res.ok) throw new Error(await readError(res, t("codingAgent.openaiSignInFailed")));
      applyLogin(await res.json() as OpenAIState);
    } catch (err) {
      setError(saidBy(err, t("codingAgent.openaiSignInFailed")));
    } finally {
      setBusy(null);
    }
  };

  const cancelLogin = async () => {
    const id = login?.id;
    setLogin(null);
    if (!id) return;
    try {
      await post({ action: "login-cancel", id });
    } catch {
      // The sign-in ends by itself when its code expires.
    }
  };

  // While a sign-in waits on the owner, ask how it stands.
  const pendingId = login && (login.status === "pending" || login.status === "starting") ? login.id : null;
  useEffect(() => {
    if (!pendingId) return;
    let stopped = false;
    const timer = setInterval(async () => {
      try {
        const res = await post({ action: "login-poll", id: pendingId });
        if (stopped) return;
        if (res.status === 404) {
          setLogin(null);
          setError(t("codingAgent.openaiSignInFailed"));
          return;
        }
        if (!res.ok) return;
        applyLogin(await res.json() as OpenAIState);
      } catch {
        // A missed poll is retried on the next tick.
      }
    }, POLL_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, [pendingId, applyLogin, t]);

  const [tone, status, says] = !read ? ["busy", undefined, t("codingAgent.openaiUnknown")] as const
    : state?.status === "limited" && state.limitedUntil ? ["warn", "limited", t("codingAgent.openaiLimited", { time: clock(state.limitedUntil) })] as const
      : state?.source === "key" ? ["good", "connected", t("codingAgent.openaiViaKey")] as const
        : state?.source === "chatgpt" ? ["good", "connected", t("codingAgent.openaiViaChatgpt")] as const
          : state?.source === "shared" ? ["good", "connected", t("codingAgent.openaiViaProviders")] as const
          : [undefined, "disconnected", t("codingAgent.openaiOff")] as const;
  return (
    <Fold
      plain open={open} onToggle={onToggle} icon="key" title={t("codingAgent.openaiTitle")} testId="coding-agent-openai-card" buttonTestId="coding-agent-openai-open"
      about={<span data-testid="coding-agent-openai-state" data-status={status}>{tone ? <Status tone={tone}>{says}</Status> : says}</span>}
    >
      <Pad>
        <div className="co-fold">
          <p className="k-small">{t("codingAgent.openaiHint")}</p>
          {read && state && !state.codexInstalled && <Note tone="warn" live={false} testId="coding-agent-openai-no-codex">{t("codingAgent.openaiNoCodex")}</Note>}
          <form className="co-key" onSubmit={(e) => { e.preventDefault(); if (busy === null) void save(); }}>
            <SecretField
              label={t("codingAgent.openaiKeyLabel")} show={t("set.show")} hide={t("set.hide")} placeholder={t("codingAgent.openaiKeyPlaceholder")}
              value={draft} onChange={(e) => setDraft(e.target.value)} disabled={busy !== null} testId="coding-agent-openai-key"
            />
            <Button type="submit" busy={busy === "save"} disabled={busy !== null || draft.trim() === ""} testId="coding-agent-openai-save">{busy === "save" ? t("codingAgent.openaiSaving") : t("codingAgent.openaiSave")}</Button>
          </form>
          {!login && !(read && state?.hasLogin) && (
            <Button icon="login" busy={busy === "login"} disabled={busy !== null || (read && state?.codexInstalled === false)} onClick={() => void startLogin()} testId="coding-agent-openai-signin">{busy === "login" ? t("codingAgent.openaiSigningIn") : t("codingAgent.openaiSignIn")}</Button>
          )}
          {login?.verificationUrl && login.userCode && (
            <div className="co-code" data-testid="coding-agent-openai-login">
              <InKit value={true}><DeviceCodeCard code={login.userCode} verificationUrl={login.verificationUrl} polling testId="coding-agent-openai-device" actions={<Button kind="quiet" onClick={() => void cancelLogin()} testId="coding-agent-openai-signin-cancel">{t("codingAgent.openaiCancel")}</Button>} /></InKit>
            </div>
          )}
          {/* Both are there: which one a task uses, so removing one is not a surprise. */}
          {read && state?.hasKey && state.hasLogin && <p className="k-small" data-testid="coding-agent-openai-both-note">{t("codingAgent.openaiBothNote")}</p>}
          {/* The gateway's sign-in, shared: where it is ended, and what goes first. */}
          {read && state?.source === "shared" && <p className="k-small" data-testid="coding-agent-openai-providers-note">{t("codingAgent.openaiProvidersNote")}</p>}
          {note && <Note testId="coding-agent-openai-note">{note}</Note>}
          {error && <Note tone="bad" testId="coding-agent-openai-error">{error}</Note>}
          {read && (state?.hasKey || state?.hasLogin) && (
            <div className="co-refs">
              {state.hasKey && <Button small kind="quiet" busy={busy === "remove"} disabled={busy !== null} onClick={() => setAsking("key")} testId="coding-agent-openai-remove">{t("codingAgent.openaiRemove")}</Button>}
              {state.hasLogin && <Button small kind="quiet" busy={busy === "signout"} disabled={busy !== null} onClick={() => setAsking("login")} testId="coding-agent-openai-signout">{t("codingAgent.openaiSignOut")}</Button>}
            </div>
          )}
        </div>
      </Pad>
      <Ask
        open={asking !== null} title={asking === "login" ? t("codingAgent.app.signOutChatgptAsk") : t("codingAgent.app.removeKeyAsk", { name: "OpenAI" })} yes={asking === "login" ? t("codingAgent.openaiSignOut") : t("codingAgent.openaiRemove")}
        onNo={() => setAsking(null)} onYes={() => { const what = asking; setAsking(null); if (what) void removeWhat(what); }} testId={asking === "login" ? "coding-agent-openai-signout" : "coding-agent-openai-remove"}
      >{t(asking === "login" ? "codingAgent.app.signOutChatgptAbout" : "codingAgent.app.removeKeyAbout")}</Ask>
    </Fold>
  );
}
