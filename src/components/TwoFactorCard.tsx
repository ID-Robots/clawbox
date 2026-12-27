"use client";

import { useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Button, Buttons, CopyButton, Field, Note, Pad, Section, SecretField, Status as Says, Verdict } from "./kit";
import { useT } from "@/lib/i18n";

/**
 * Settings → Password: two-factor sign-in for the OWNER's login (TASK-3114,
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
  const downloadCodes = () => {
    const url = URL.createObjectURL(new Blob([`${t("settings.twoFactor.recoveryTitle")} - ClawBox\n\n${codesText}\n`], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "clawbox-recovery-codes.txt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  if (hidden) return null;
  const title = t("settings.twoFactor.title");
  if (loadFailed) {
    return (
      <Section id="set-two-factor" title={title} testId="two-factor-card">
        <Pad><Note tone="bad" action={<Button small icon="refresh" onClick={() => setReads((n) => n + 1)} testId="two-factor-retry">{t("chat.retry")}</Button>}>{t("remoteControl.loadFailed")}</Note></Pad>
      </Section>
    );
  }
  if (!status) return null;

  const passwordField = (onEnter: () => void) => (
    <SecretField
      id="two-factor-password" label={t("settings.security.currentPassword")} show={t("settings.security.showCurrentPassword")} hide={t("settings.security.hideCurrentPassword")}
      value={password} maxLength={128} autoComplete="current-password" onChange={(e) => setPassword(e.target.value)}
      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onEnter(); } }}
    />
  );
  const codeField = (labelKey: string, onEnter: () => void) => (
    <Field
      id="two-factor-code" label={t(labelKey)} type="text" value={code} maxLength={32} autoComplete="one-time-code" autoCapitalize="none" spellCheck={false}
      onChange={(e) => setCode(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onEnter(); } }}
    />
  );
  const cancel = <Button onClick={reset} disabled={busy}>{t("cancel")}</Button>;

  return (
    <Section id="set-two-factor" title={title} about={t("settings.twoFactor.hint")} testId="two-factor-card"
      action={<Says tone={status.enabled ? "good" : undefined} testId="two-factor-state">{t(status.enabled ? "settings.twoFactor.on" : "settings.twoFactor.off")}</Says>}>
      <Pad>
        {status.unreadable && <Note tone="bad">{t("settings.twoFactor.unreadable", { command: status.command ?? "" })}</Note>}

        {!status.enabled && step === "idle" && (
          <>
            <p className="k-small">{t("settings.twoFactor.offNote")}</p>
            <Buttons><Button icon="phonelink_lock" onClick={() => { reset(); setMessage(null); setStep("password"); }} testId="two-factor-turn-on">{t("settings.twoFactor.turnOn")}</Button></Buttons>
          </>
        )}

        {!status.enabled && step === "password" && (
          <div className="k-form">
            {passwordField(() => { if (password && !busy) void begin(); })}
            <Buttons><Button kind="main" busy={busy} disabled={!password} onClick={() => void begin()}>{t("settings.twoFactor.continue")}</Button>{cancel}</Buttons>
          </div>
        )}

        {!status.enabled && step === "scan" && setup && (
          <div className="k-form">
            <div className="set-scan">
              <span className="set-qr" data-testid="two-factor-qr"><QRCodeSVG value={setup.uri} size={180} level="M" bgColor="#ffffff" fgColor="#000000" /></span>
              <div>
                <p>{t("settings.twoFactor.scan")}</p>
                <p className="k-field-label">{t("settings.twoFactor.keyLabel")}</p>
                <code className="k-code" data-testid="two-factor-key">{setup.secret.replace(/(.{4})/g, "$1 ").trim()}</code>
              </div>
            </div>
            {codeField("settings.twoFactor.codePlaceholder", () => { if (code.trim() && !busy) void enable(); })}
            <p className="k-small">{t("settings.twoFactor.sessionsNote")}</p>
            <Buttons><Button kind="main" busy={busy} disabled={!code.trim()} onClick={() => void enable()} testId="two-factor-confirm">{t("settings.twoFactor.confirm")}</Button>{cancel}</Buttons>
          </div>
        )}

        {step === "codes" && (
          <div className="k-form" data-testid="two-factor-recovery">
            <Note tone="warn" live={false} title={t("settings.twoFactor.recoveryTitle")}>{t("settings.twoFactor.recoveryHint")}</Note>
            <ul className="k-log set-codes">{recoveryCodes.map((c) => <li key={c}>{c}</li>)}</ul>
            <Buttons>
              <CopyButton small={false} text={codesText} label={t("settings.twoFactor.copy")} done={t("settings.twoFactor.copied")} />
              <Button icon="download" onClick={downloadCodes}>{t("settings.twoFactor.download")}</Button>
              <Button kind="main" onClick={finish} testId="two-factor-done">{t("settings.twoFactor.done")}</Button>
            </Buttons>
          </div>
        )}

        {status.enabled && step === "idle" && (
          <>
            {typeof status.recoveryLeft === "number" && <p data-testid="two-factor-recovery-left">{t("settings.twoFactor.recoveryLeft", { count: String(status.recoveryLeft) })}</p>}
            <Buttons><Button onClick={() => { reset(); setMessage(null); setStep("off"); }} testId="two-factor-turn-off">{t("settings.twoFactor.turnOff")}</Button></Buttons>
          </>
        )}

        {status.enabled && step === "off" && (
          <div className="k-form">
            <p>{t("settings.twoFactor.offHint")}</p>
            {passwordField(() => undefined)}
            {codeField("settings.twoFactor.offCodePlaceholder", () => { if (password && code.trim() && !busy) void disable(); })}
            <Buttons><Button kind="danger" busy={busy} disabled={!password || !code.trim()} onClick={() => void disable()} testId="two-factor-confirm-off">{t("settings.twoFactor.turnOff")}</Button>{cancel}</Buttons>
          </div>
        )}

        <Verdict said={message && { type: message.type, message: t(message.key, message.params) }} />
      </Pad>
    </Section>
  );
}
