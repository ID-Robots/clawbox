"use client";

import { useState, type FormEvent } from "react";
import { Button, Check, Dialog, Note, SecretField } from "@/components/kit";
import { useT } from "@/lib/i18n";
import { failureText } from "./model";
import type { ClawKeep } from "./use-clawkeep";

const LEAST = 8;

/**
 * The password form, the same in the wizard and in its own window. Two fields
 * and a tick: `{ passphrase, confirm }` both go to the route, which checks them
 * against each other too — a browser sometimes fills the second one with an old
 * value, and a copy locked with the wrong password cannot be opened again.
 */
export function PasswordForm({ pw, setPw, confirm, setConfirm, ack, setAck, testIds, disabled }: {
  pw: string; setPw: (v: string) => void; confirm: string; setConfirm: (v: string) => void; ack: boolean; setAck: (v: boolean) => void; testIds?: { pw: string; confirm: string; ack: string }; disabled?: boolean;
}) {
  const { t } = useT();
  const eye = { show: t("ck.eye.show"), hide: t("ck.eye.hide"), autoComplete: "new-password", disabled };
  return (
    <div className="k-form">
      <Note tone="warn" live={false}>
        <p>{t("clawkeep.encryption.warning1")} <strong>{t("clawkeep.encryption.warning2")}</strong>{t("clawkeep.encryption.warning3")}</p>
      </Note>
      <SecretField {...eye} autoFocus={!testIds} label={t("clawkeep.encryption.passphraseLabel")} value={pw} onChange={(e) => setPw(e.target.value)} testId={testIds?.pw}
        help={pw.length === 0 ? t("clawkeep.encryption.passphrasePlaceholder") : pw.length >= LEAST ? t("clawkeep.encryption.lengthOk") : t("clawkeep.encryption.lengthShort", { remaining: LEAST - pw.length })} />
      <SecretField {...eye} label={t("clawkeep.encryption.confirmLabel")} value={confirm} onChange={(e) => setConfirm(e.target.value)} testId={testIds?.confirm}
        // Red only once more typing cannot make them the same; until then the same words, calmly.
        help={confirm.length > 0 && pw !== confirm ? t("clawkeep.encryption.mismatch") : undefined}
        error={confirm.length > 0 && !pw.startsWith(confirm) ? t("clawkeep.encryption.mismatch") : undefined} />
      <div className="ck-ack">
        <Check on={ack} onChange={setAck} disabled={disabled} testId={testIds?.ack} label={<>{t("clawkeep.encryption.ack1")} <strong>{t("clawkeep.encryption.ack2")}</strong>{t("clawkeep.encryption.ack3")}</>} />
      </div>
    </div>
  );
}
export const passwordReady = (pw: string, confirm: string, ack: boolean) => pw.length >= LEAST && pw === confirm && ack;

function SetPassword({ onCancel, onSaved }: { onCancel: () => void; onSaved: () => Promise<void> }) {
  const { t } = useT();
  const [pw, setPw] = useState("");
  const [confirm, setConfirm] = useState("");
  const [ack, setAck] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = passwordReady(pw, confirm, ack) && !saving;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/setup-api/clawkeep/encryption", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ passphrase: pw, confirm }) });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      await onSaved();
    } catch (err) {
      setError(failureText(err, t));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog open onClose={onCancel} locked={saving} title={t("clawkeep.encryption.setTitle")} testId="clawkeep-set-password">
      <p>{t("clawkeep.encryption.setDescription")}</p>
      <form onSubmit={(e) => void submit(e)} className="k-form">
        <PasswordForm pw={pw} setPw={setPw} confirm={confirm} setConfirm={setConfirm} ack={ack} setAck={setAck} disabled={saving} />
        {error && <Note tone="bad">{error}</Note>}
        <div className="k-dialog-foot">
          <Button onClick={onCancel} disabled={saving}>{t("clawkeep.cancel")}</Button>
          <Button kind="main" type="submit" busy={saving} disabled={!ready}>{saving ? t("clawkeep.encryption.saving") : t("clawkeep.encryption.save")}</Button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * The box does not know the password of the copy that was picked (it was reset,
 * or the copy came from another box), or the one tried last was wrong.
 */
function AskPassword({ name, initialError, onCancel, onSubmit }: { name: string; initialError?: string; onCancel: () => void; onSubmit: (pw: string) => Promise<{ ok: boolean; error?: string }> }) {
  const { t } = useT();
  const [pw, setPw] = useState("");
  const [trying, setTrying] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pw || trying) return;
    setTrying(true);
    setError(null);
    const outcome = await onSubmit(pw);
    setTrying(false);
    if (!outcome.ok) setError(outcome.error || t("clawkeep.encryption.restoreFailed"));
  };
  return (
    <Dialog open onClose={onCancel} locked={trying} title={t("clawkeep.encryption.enterTitle")} testId="clawkeep-ask-password">
      <p>{t("clawkeep.encryption.enterDescriptionPrefix")} <strong>{name}</strong> {t("clawkeep.encryption.enterDescriptionSuffix")}</p>
      <form onSubmit={(e) => void submit(e)} className="k-form">
        <SecretField quiet autoFocus label={t("clawkeep.encryption.passphraseLabel")} placeholder={t("clawkeep.encryption.passphraseLabel")} show={t("ck.eye.show")} hide={t("ck.eye.hide")} disabled={trying}
          value={pw} onChange={(e) => { setPw(e.target.value); setError(null); }} help={t("clawkeep.encryption.localOnly")} error={error ?? undefined} />
        <div className="k-dialog-foot">
          <Button onClick={onCancel} disabled={trying}>{t("clawkeep.cancel")}</Button>
          <Button kind="main" type="submit" busy={trying} disabled={!pw}>{trying ? t("clawkeep.encryption.decrypting") : t("clawkeep.encryption.decryptRestore")}</Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Every question ClawKeep asks, over whichever page is open. */
export default function Dialogs({ ck, nameOf }: { ck: ClawKeep; nameOf: (file: string) => string }) {
  const { t } = useT();
  const { confirmPending: ask, passphraseSetup, restorePassphrase } = ck;
  return (
    <>
      <Dialog open={ask !== null} onClose={() => ck.setConfirmPending(null)} title={ask?.title} testId="clawkeep-confirm"
        actions={<>
          <Button onClick={() => ck.setConfirmPending(null)}>{t("clawkeep.cancel")}</Button>
          <Button kind={ask?.danger ? "danger" : "main"} onClick={() => { const run = ask?.onConfirm; ck.setConfirmPending(null); void run?.(); }}>{ask?.confirmLabel}</Button>
        </>}>
        {typeof ask?.body === "string" ? <p>{ask.body}</p> : ask?.body}
      </Dialog>
      {passphraseSetup && (
        <SetPassword onCancel={() => ck.setPassphraseSetup(null)} onSaved={async () => { const next = passphraseSetup.onSaved; ck.setPassphraseSetup(null); await ck.refresh(); next?.(); }} />
      )}
      {restorePassphrase && (
        <AskPassword name={nameOf(restorePassphrase.name)} initialError={restorePassphrase.error} onCancel={() => ck.setRestorePassphrase(null)}
          onSubmit={async (pw) => {
            const outcome = await ck.performRestore(restorePassphrase.name, pw);
            if (outcome.ok) ck.setRestorePassphrase(null);
            // Wrong password: the window stays, so the copy need not be picked again.
            return outcome.ok ? { ok: true } : { ok: false, error: outcome.wrong ? t("clawkeep.encryption.wrongPassphrase") : t("clawkeep.encryption.restoreFailed") };
          }} />
      )}
    </>
  );
}
