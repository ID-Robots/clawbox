"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Buttons, Check, Field, Note, Pad, SecretField, type ButtonProps } from "@/components/kit";
import { Card } from "@/components/local-ai/ui";
import { sendsKeyInClear } from "@/components/local-ai/ExternalEngineCard";
import { externalEngineOrigin } from "@/lib/external-engine-shared";

/**
 * Settings → Local AI → Speech to text → Your speech server (TASK-2501 PR-D).
 *
 * The owner's own OpenAI-compatible speech-to-text server, on this box or the
 * LAN, as the engine that transcribes the chat microphone and channel voice
 * notes. Reads `/setup-api/stt` (the engines, the primary, the local-only
 * lock) and writes `/setup-api/stt/endpoint` (Test, Save — which also makes it
 * the engine in use — and a two-tap Remove) and `/setup-api/stt` (Use, for a
 * saved server that is not in use). The key is write-only: the route says
 * whether one is on file and never what it is.
 */

interface EndpointView {
  configured: boolean;
  baseUrl?: string;
  model?: string;
  apiKeySet?: boolean;
}

interface SttView {
  primary?: string;
  localOnly?: boolean;
  engines?: { endpoint?: EndpointView };
}

interface Form {
  baseUrl: string;
  model: string;
  apiKey: string;
  clearApiKey: boolean;
}

type Message = { key: string; params?: Record<string, string | number> } | { raw: string };
type Outcome = { kind: "ok" | "warn" | "error"; message: Message };

const P = "localModels.sttEndpoint.";

/** The catalogue key for a route `code`, so the owner reads it in their language. */
const ERROR_KEYS: Record<string, string> = {
  unreachable: `${P}error.unreachable`,
  unauthorized: `${P}error.unauthorized`,
  address_refused: `${P}error.addressRefused`,
  invalid_base_url: `${P}error.baseUrl`,
  invalid_model: `${P}error.model`,
  invalid_api_key: `${P}error.apiKey`,
  bad_response: `${P}error.badResponse`,
  cloud_ai_locked: `${P}error.locked`,
};

function formFrom(view: EndpointView | null): Form {
  return { baseUrl: view?.baseUrl ?? "", model: view?.model ?? "", apiKey: "", clearApiKey: false };
}

function messageOf(payload: unknown): Message {
  const code = (payload as { code?: unknown } | null)?.code;
  if (typeof code === "string" && ERROR_KEYS[code]) return { key: ERROR_KEYS[code] };
  return { key: `${P}error.generic` };
}

export default function SttEndpointCard({ onChanged, refreshSignal }: {
  onChanged?: () => void;
  /** Changes when the parent read the transcription status again — another card may have changed the engine. */
  refreshSignal?: number;
}) {
  const { t } = useT();
  const [stt, setStt] = useState<SttView | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<Form>(() => formFrom(null));
  const [busy, setBusy] = useState<null | "test" | "save" | "use" | "remove">(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    try {
      const res = await fetch("/setup-api/stt", { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as SttView;
      if (!alive.current) return;
      setStt(body);
      setReadFailed(false);
    } catch {
      if (alive.current) setReadFailed(true);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, refreshSignal]);

  const endpoint = stt?.engines?.endpoint ?? null;
  const configured = endpoint?.configured === true;
  const inUse = configured && stt?.primary === "endpoint";
  const localOnly = stt?.localOnly === true;
  // A key that would go unencrypted to another machine is SAID, not held
  // back: a LAN server on plain HTTP is the common case, and the recordings
  // take that road with or without a key. A saved key counts only for its own
  // origin, the one the save path would send it to.
  const keyForThisAddress = endpoint?.apiKeySet === true
    && externalEngineOrigin(form.baseUrl) !== ""
    && externalEngineOrigin(form.baseUrl) === externalEngineOrigin(endpoint?.baseUrl ?? "");
  const inClear = editing && sendsKeyInClear(form, keyForThisAddress);
  const say = (m: Message) => ("raw" in m ? m.raw : t(m.key, m.params));
  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => ({ ...f, [key]: value }));

  const send = async (kind: "test" | "save"): Promise<void> => {
    setBusy(kind);
    setOutcome(null);
    try {
      const res = await fetch("/setup-api/stt/endpoint", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl: form.baseUrl.trim(),
          model: form.model.trim(),
          ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
          ...(form.clearApiKey ? { clearApiKey: true } : {}),
          ...(kind === "test" ? { test: true } : {}),
        }),
      });
      const body = await res.json().catch(() => null);
      if (!alive.current) return;
      if (!res.ok) {
        setOutcome({ kind: "error", message: messageOf(body) });
        return;
      }
      if (kind === "test") {
        setOutcome({ kind: "ok", message: { key: `${P}testOk`, params: { ms: Number(body?.latencyMs ?? 0) } } });
        return;
      }
      setEditing(false);
      setOutcome(
        typeof body?.warning === "string"
          ? { kind: "warn", message: { raw: body.warning } }
          : { kind: "ok", message: { key: `${P}saved` } },
      );
      await reload();
      onChanged?.();
    } catch {
      if (alive.current) setOutcome({ kind: "error", message: { key: `${P}error.generic` } });
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const use = async () => {
    setBusy("use");
    setOutcome(null);
    try {
      const res = await fetch("/setup-api/stt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ primary: "endpoint" }),
      });
      const body = await res.json().catch(() => null);
      if (!alive.current) return;
      if (!res.ok) setOutcome({ kind: "error", message: messageOf(body) });
      else if (typeof body?.warning === "string") setOutcome({ kind: "warn", message: { raw: body.warning } });
      await reload();
      onChanged?.();
    } catch {
      if (alive.current) setOutcome({ kind: "error", message: { key: `${P}error.generic` } });
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const remove = async () => {
    setBusy("remove");
    setOutcome(null);
    try {
      const res = await fetch("/setup-api/stt/endpoint", { method: "DELETE" });
      const body = await res.json().catch(() => null);
      if (!alive.current) return;
      setConfirmRemove(false);
      if (!res.ok) {
        setOutcome({ kind: "error", message: messageOf(body) });
        return;
      }
      setOutcome(
        typeof body?.warning === "string"
          ? { kind: "warn", message: { raw: body.warning } }
          : { kind: "ok", message: { key: `${P}removed` } },
      );
      await reload();
      onChanged?.();
    } catch {
      if (alive.current) setOutcome({ kind: "error", message: { key: `${P}error.generic` } });
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const button = (key: string, onClick: () => void, more: Partial<ButtonProps> = {}) => <Button small disabled={busy !== null} onClick={onClick} {...more}>{t(`${P}${key}`)}</Button>;
  return (
    <Card testId="local-ai-stt-endpoint-card" title={t(`${P}title`)} hint={t(`${P}hint`)} busy={busy !== null}>
      <Pad>
        {localOnly && <Note tone="warn" live={false} testId="local-ai-stt-endpoint-local-only">{t(`${P}localOnly`)}</Note>}
        {stt === null && readFailed && <Note tone="warn" action={button("retry", () => void reload())}>{t(`${P}readFailed`)}</Note>}

        {configured && !editing && (
          <div data-testid="local-ai-stt-endpoint-summary" className="set-stack">
            <p>{t(inUse ? `${P}inUse` : `${P}standby`, { url: endpoint?.baseUrl ?? "", model: endpoint?.model ?? "" })}</p>
            <Buttons>
              {!confirmRemove && !inUse && button("use", () => void use(), { testId: "local-ai-stt-endpoint-use" })}
              {!confirmRemove && button("edit", () => { setForm(formFrom(endpoint)); setEditing(true); setOutcome(null); }, { testId: "local-ai-stt-endpoint-edit", kind: inUse ? "key" : "quiet" })}
              {!confirmRemove && button("remove", () => setConfirmRemove(true), { testId: "local-ai-stt-endpoint-remove", kind: "quiet", tone: "bad" })}
              {confirmRemove && button(busy === "remove" ? "removing" : "removeConfirm", () => void remove(), { testId: "local-ai-stt-endpoint-remove-confirm", kind: "danger" })}
              {confirmRemove && button("cancel", () => setConfirmRemove(false), { kind: "quiet" })}
            </Buttons>
          </div>
        )}

        {stt !== null && !configured && !editing && (
          <><p>{t(`${P}notConfigured`)}</p><Buttons>{button("setUp", () => { setForm(formFrom(null)); setEditing(true); setOutcome(null); }, { testId: "local-ai-stt-endpoint-setup" })}</Buttons></>
        )}

        {editing && (
          <form className="set-stack" data-testid="local-ai-stt-endpoint-form" onSubmit={(e) => { e.preventDefault(); if (busy === null) void send("save"); }}>
            <Field id="stt-endpoint-base-url" label={t(`${P}baseUrl`)} help={t(`${P}baseUrlHint`)} testId="local-ai-stt-endpoint-base-url" type="url" inputMode="url" autoComplete="off" spellCheck={false}
              placeholder="http://192.168.1.20:8000/v1" // public-hygiene: allow an example LAN address shown to the user, not a real host
              value={form.baseUrl} onChange={(e) => set("baseUrl", e.target.value)} />
            <Field id="stt-endpoint-model" label={t(`${P}model`)} help={t(`${P}modelHint`)} testId="local-ai-stt-endpoint-model" type="text" autoComplete="off" spellCheck={false} placeholder="whisper-1" value={form.model} onChange={(e) => set("model", e.target.value)} />
            <SecretField id="stt-endpoint-api-key" label={t(`${P}apiKey`)} show={t("login.showKey")} hide={t("login.hideKey")} testId="local-ai-stt-endpoint-api-key" autoComplete="new-password" placeholder={endpoint?.apiKeySet && !form.clearApiKey ? t(`${P}apiKeyKeep`) : ""} value={form.apiKey} onChange={(e) => set("apiKey", e.target.value)} />
            {endpoint?.apiKeySet && <div className="set-flush"><Check on={form.clearApiKey} onChange={(on) => set("clearApiKey", on)} label={t(`${P}clearKey`)} testId="local-ai-stt-endpoint-clear-key" /></div>}
            {inClear && <Note tone="warn" live={false} testId="local-ai-stt-endpoint-http-warning">{t(`${P}httpKeyWarning`)}</Note>}
            <Buttons>
              <Button type="submit" busy={busy === "save"} disabled={busy !== null || !form.baseUrl.trim()} testId="local-ai-stt-endpoint-save">{t(busy === "save" ? `${P}saving` : `${P}save`)}</Button>
              <Button kind="quiet" disabled={busy !== null || !form.baseUrl.trim()} onClick={() => void send("test")} testId="local-ai-stt-endpoint-test">{t(busy === "test" ? `${P}testing` : `${P}test`)}</Button>
              <Button kind="quiet" disabled={busy !== null} onClick={() => { setEditing(false); setOutcome(null); }}>{t(`${P}cancel`)}</Button>
            </Buttons>
          </form>
        )}

        {outcome && <Note tone={outcome.kind === "ok" ? "good" : outcome.kind === "warn" ? "warn" : "bad"} testId="local-ai-stt-endpoint-outcome">{say(outcome.message)}</Note>}
      </Pad>
    </Card>
  );
}
