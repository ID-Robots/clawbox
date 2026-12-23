"use client";

import { useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import StatusMessage from "./StatusMessage";
import { useT } from "@/lib/i18n";
import { copyToClipboard } from "@/lib/clipboard";

/**
 * Settings → System: two-factor sign-in for the OWNER's login (TASK-3114,
 * src/app/setup-api/system/two-factor/route.ts). Turning it on asks the
 * current password, shows the key as a QR code and as text, and turns on only
 * after one right 6-digit code; the recovery codes are shown that once.
 * Turning it off asks the password and a code. Hidden from anyone the route
 * refuses (another user, a box that predates it).
 */

const URL_ = "/setup-api/system/two-factor";

type Status = { enabled: boolean; unreadable: boolean; recoveryLeft?: number; command?: string };
type Step = "idle" | "password" | "scan" | "codes" | "off";
type Message = { type: "success" | "error"; key: string; params?: Record<string, string> } | null;

const INPUT_BOX = "flex items-center bg-white/[0.04] border border-white/[0.08] rounded-lg overflow-hidden focus-within:border-orange-400/60";
const INPUT = "flex-1 min-w-0 px-3 py-2 bg-transparent text-sm text-[var(--text-primary)] outline-none placeholder-white/20";
const PRIMARY = "px-4 py-2 bg-[#fe6e00] hover:bg-[#ff8b1a] disabled:opacity-30 text-white rounded-lg text-sm font-semibold cursor-pointer border-none transition-all";
const SECONDARY = "px-3 py-2 bg-white/[0.06] hover:bg-white/[0.12] text-xs text-[var(--text-primary)] rounded-lg cursor-pointer border-none transition-colors";

/** A refused change's line, from the route's `code` (never its English text). */
function errorKey(status: number, data: { code?: unknown; command?: unknown }): Message {
  if (data.code === "two_factor_unreadable" && typeof data.command === "string") {
    return { type: "error", key: "settings.twoFactor.unreadable", params: { command: data.command } };
  }
  if (status === 429) return { type: "error", key: "login.tooManyAttempts" };
  if (data.code === "bad_code") return { type: "error", key: "settings.twoFactor.badCode" };
  if (data.code === "no_setup") return { type: "error", key: "settings.twoFactor.expired" };
  if (status === 401) return { type: "error", key: "login.incorrectPassword" };
  return { type: "error", key: "settings.twoFactor.failed" };
}

export default function TwoFactorCard() {
  const { t } = useT();
  const [status, setStatus] = useState<Status | null>(null);
  const [hidden, setHidden] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [step, setStep] = useState<Step>("idle");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message>(null);

  // Bumped to read the state again after a change.
  const [reads, setReads] = useState(0);

  useEffect(() => {
    let live = true;
    fetch(URL_, { cache: "no-store" })
      .then(async (r) => {
        const d = r.ok ? ((await r.json()) as Status) : null;
        if (!live) return;
        if (d) {
          setLoadFailed(false);
          const enabled = d.enabled === true;
          setStatus({ enabled, unreadable: d.unreadable === true, recoveryLeft: d.recoveryLeft, command: d.command });
          // Another tab changed it: a form for the other state has no buttons left.
          setStep((s) => ((enabled ? s === "password" || s === "scan" : s === "off") ? "idle" : s));
        } else if (r.status >= 500) setLoadFailed(true);
        else setHidden(true);
      })
      .catch(() => {
        if (live) setLoadFailed(true);
      });
    return () => {
      live = false;
    };
  }, [reads]);

  const reset = () => {
    setStep("idle");
    setPassword("");
    setCode("");
    setSetup(null);
    setCopied(false);
  };

  const post = async (body: Record<string, string>): Promise<{ ok: boolean; data: Record<string, unknown> }> => {
    setBusy(true);
    setMessage(null);
    try {
      const r = await fetch(URL_, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (!r.ok) setMessage(errorKey(r.status, data));
      // Turned on from another tab: this card's state is old, so it is read again.
      if (data.code === "already_on") {
        reset();
        // On now, not when the read lands, as in disable() below.
        setStatus((s) => (s ? { ...s, enabled: true } : s));
        setReads((n) => n + 1);
      }
      return { ok: r.ok, data };
    } catch {
      setMessage({ type: "error", key: "settings.twoFactor.failed" });
      return { ok: false, data: {} };
    } finally {
      setBusy(false);
    }
  };

  const begin = async () => {
    const { ok, data } = await post({ action: "begin", password });
    if (!ok || typeof data.secret !== "string" || typeof data.uri !== "string") return;
    setPassword("");
    setSetup({ secret: data.secret, uri: data.uri });
    setStep("scan");
  };

  const enable = async () => {
    const { ok, data } = await post({ action: "enable", code });
    // On, but the other sessions were not ended: the codes are shown all the same.
    if (data.code === "on_sessions_not_ended") setMessage({ type: "error", key: "settings.twoFactor.onNotEnded" });
    else if (!ok) {
      setCode("");
      // Both: the box has dropped this setup, so its QR code is of no use now.
      if (data.code === "no_setup" || data.code === "sessions_not_ended") reset();
      return;
    }
    setRecoveryCodes(Array.isArray(data.recoveryCodes) ? data.recoveryCodes.filter((c): c is string => typeof c === "string") : []);
    setStatus((s) => (s ? { ...s, enabled: true } : s));
    setSetup(null);
    setCode("");
    setStep("codes");
  };

  const disable = async () => {
    const { ok } = await post({ action: "disable", password, code });
    if (!ok) {
      setCode("");
      return;
    }
    reset();
    // Off now, not when the read below lands: a second click on Turn off in
    // between would leave the card with no buttons.
    setStatus((s) => (s ? { ...s, enabled: false } : s));
    setMessage({ type: "success", key: "settings.twoFactor.turnedOff" });
    setReads((n) => n + 1);
  };

  const finish = () => {
    setRecoveryCodes([]);
    reset();
    setMessage({ type: "success", key: "settings.twoFactor.turnedOn" });
    setReads((n) => n + 1);
  };

  const codesText = recoveryCodes.join("\n");
  const copyCodes = async () => {
    if (await copyToClipboard(codesText)) setCopied(true);
  };
  const downloadCodes = () => {
    const url = URL.createObjectURL(new Blob([`${t("settings.twoFactor.recoveryTitle")} - ClawBox\n\n${codesText}\n`], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "clawbox-recovery-codes.txt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  if (hidden) return null;
  if (loadFailed) {
    return (
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-5 space-y-2" data-testid="two-factor-card">
        <h3 className="text-[10px] font-semibold text-[var(--text-muted)] uppercase tracking-widest">{t("settings.twoFactor.title")}</h3>
        <StatusMessage type="error" message={t("remoteControl.loadFailed")} />
        <button type="button" onClick={() => setReads((n) => n + 1)} className={SECONDARY} data-testid="two-factor-retry">{t("chat.retry")}</button>
      </div>
    );
  }
  if (!status) return null;

  const passwordField = (onEnter: () => void) => (
    <div className={INPUT_BOX}>
      <label htmlFor="two-factor-password" className="sr-only">{t("settings.security.currentPassword")}</label>
      <input
        id="two-factor-password"
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onEnter(); } }}
        placeholder={t("settings.security.currentPassword")}
        maxLength={128}
        autoComplete="current-password"
        className={INPUT}
      />
    </div>
  );
  const codeField = (placeholderKey: string, onEnter: () => void) => (
    <div className={INPUT_BOX}>
      <label htmlFor="two-factor-code" className="sr-only">{t(placeholderKey)}</label>
      <input
        id="two-factor-code"
        type="text"
        value={code}
        onChange={(e) => setCode(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onEnter(); } }}
        placeholder={t(placeholderKey)}
        maxLength={32}
        autoComplete="one-time-code"
        autoCapitalize="none"
        spellCheck={false}
        className={`${INPUT} tracking-widest placeholder:tracking-normal`}
      />
    </div>
  );

  return (
    <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-5" data-testid="two-factor-card">
      <div className="flex items-center gap-2 mb-2">
        <span className="material-symbols-rounded text-[var(--coral-bright)]" style={{ fontSize: 18 }}>phonelink_lock</span>
        <h3 className="text-[10px] font-semibold text-[var(--text-muted)] uppercase tracking-widest">{t("settings.twoFactor.title")}</h3>
        <span
          className={`ml-auto text-[10px] font-semibold uppercase tracking-widest ${status.enabled ? "text-emerald-400" : "text-[var(--text-muted)]"}`}
          data-testid="two-factor-state"
        >
          {t(status.enabled ? "settings.twoFactor.on" : "settings.twoFactor.off")}
        </span>
      </div>
      <p className="text-[11px] text-[var(--text-muted)] opacity-60 mb-3 leading-relaxed">{t("settings.twoFactor.hint")}</p>

      {status.unreadable && (
        <p className="text-[12px] text-amber-200/90 mb-3 leading-relaxed break-words" role="alert">
          {t("settings.twoFactor.unreadable", { command: status.command ?? "" })}
        </p>
      )}

      {!status.enabled && step === "idle" && (
        <>
          <p className="text-[11px] text-[var(--text-muted)] opacity-60 mb-3 leading-relaxed">{t("settings.twoFactor.offNote")}</p>
          <button type="button" onClick={() => { reset(); setMessage(null); setStep("password"); }} className={PRIMARY} data-testid="two-factor-turn-on">
            {t("settings.twoFactor.turnOn")}
          </button>
        </>
      )}

      {!status.enabled && step === "password" && (
        <div className="space-y-2">
          {passwordField(() => { if (password && !busy) void begin(); })}
          <div className="flex gap-2">
            <button type="button" onClick={begin} disabled={busy || !password} className={PRIMARY}>{t("settings.twoFactor.continue")}</button>
            <button type="button" onClick={reset} disabled={busy} className={SECONDARY}>{t("cancel")}</button>
          </div>
        </div>
      )}

      {!status.enabled && step === "scan" && setup && (
        <div className="space-y-3">
          <p className="text-xs text-[var(--text-secondary)] leading-relaxed">{t("settings.twoFactor.scan")}</p>
          <div className="flex justify-center">
            <div className="rounded-xl bg-white p-3" data-testid="two-factor-qr">
              <QRCodeSVG value={setup.uri} size={180} level="M" bgColor="#ffffff" fgColor="#000000" />
            </div>
          </div>
          <div className="text-center">
            <div className="text-[10px] uppercase tracking-widest text-[var(--text-muted)]">{t("settings.twoFactor.keyLabel")}</div>
            <code className="text-sm font-mono text-[var(--text-primary)] break-all select-all" data-testid="two-factor-key">
              {setup.secret.replace(/(.{4})/g, "$1 ").trim()}
            </code>
          </div>
          {codeField("settings.twoFactor.codePlaceholder", () => { if (code.trim() && !busy) void enable(); })}
          <p className="text-[11px] text-[var(--text-muted)] opacity-60 leading-relaxed">{t("settings.twoFactor.sessionsNote")}</p>
          <div className="flex gap-2">
            <button type="button" onClick={enable} disabled={busy || !code.trim()} className={PRIMARY} data-testid="two-factor-confirm">{t("settings.twoFactor.confirm")}</button>
            <button type="button" onClick={reset} disabled={busy} className={SECONDARY}>{t("cancel")}</button>
          </div>
        </div>
      )}

      {step === "codes" && (
        <div className="space-y-3" data-testid="two-factor-recovery">
          <h4 className="text-sm font-semibold text-[var(--text-primary)]">{t("settings.twoFactor.recoveryTitle")}</h4>
          <p className="text-xs text-[var(--text-secondary)] leading-relaxed">{t("settings.twoFactor.recoveryHint")}</p>
          <ul className="grid grid-cols-2 gap-1.5 font-mono text-sm text-[var(--text-primary)] bg-white/[0.04] rounded-lg p-3 m-0 list-none">
            {recoveryCodes.map((c) => <li key={c}>{c}</li>)}
          </ul>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={copyCodes} className={SECONDARY}>{t(copied ? "settings.twoFactor.copied" : "settings.twoFactor.copy")}</button>
            <button type="button" onClick={downloadCodes} className={SECONDARY}>{t("settings.twoFactor.download")}</button>
            <button type="button" onClick={finish} className={`${PRIMARY} ml-auto`} data-testid="two-factor-done">{t("settings.twoFactor.done")}</button>
          </div>
        </div>
      )}

      {status.enabled && step === "idle" && (
        <div className="space-y-2">
          {typeof status.recoveryLeft === "number" && (
            <p className="text-xs text-[var(--text-secondary)]" data-testid="two-factor-recovery-left">
              {t("settings.twoFactor.recoveryLeft", { count: String(status.recoveryLeft) })}
            </p>
          )}
          <button type="button" onClick={() => { reset(); setMessage(null); setStep("off"); }} className={SECONDARY} data-testid="two-factor-turn-off">
            {t("settings.twoFactor.turnOff")}
          </button>
        </div>
      )}

      {status.enabled && step === "off" && (
        <div className="space-y-2">
          <p className="text-xs text-[var(--text-secondary)] leading-relaxed">{t("settings.twoFactor.offHint")}</p>
          {passwordField(() => undefined)}
          {codeField("settings.twoFactor.offCodePlaceholder", () => { if (password && code.trim() && !busy) void disable(); })}
          <div className="flex gap-2">
            <button type="button" onClick={disable} disabled={busy || !password || !code.trim()} className={PRIMARY} data-testid="two-factor-confirm-off">
              {t("settings.twoFactor.turnOff")}
            </button>
            <button type="button" onClick={reset} disabled={busy} className={SECONDARY}>{t("cancel")}</button>
          </div>
        </div>
      )}

      {message && <StatusMessage type={message.type} message={t(message.key, message.params)} />}
    </div>
  );
}
