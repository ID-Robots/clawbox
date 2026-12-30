"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { notifyProvidersChanged } from "@/lib/ui-events";
import { EXTERNAL_ENGINE_DEFAULTS, externalEngineOrigin } from "@/lib/external-engine-shared";
import { Button, Buttons, Check, Field, Note, Pad, SecretField, type ButtonProps } from "@/components/kit";
import { Card } from "@/components/local-ai/ui";

/**
 * Settings → Local AI → External engine (TASK-2376).
 *
 * An OpenAI-compatible server the owner runs — an inference cluster, a vLLM /
 * SGLang / llama.cpp server on the machine or the LAN — used as the box's
 * Local AI instead of the model on the box. The card reads and writes ONE
 * route, `/setup-api/local-ai/external` (Test is its `/test` sibling): the
 * fields, a Test that asks the engine's `/models` and writes nothing, Save
 * (which tests again and makes it the chat's model), and a two-tap Remove that
 * puts the previous Local AI back. The API key is write-only: the route says
 * whether one is on file and never what it is.
 */

interface EngineView {
  configured: boolean;
  displayName?: string;
  modelRef?: string;
  baseUrl?: string;
  modelId?: string;
  contextWindow?: number;
  maxTokens?: number;
  imageInput?: boolean;
  reasoning?: boolean;
  apiKeySet?: boolean;
  activeHarness?: "openclaw" | "hermes";
  localOnlyMode?: boolean;
  hermesMinContextWindow?: number;
  unsupported?: string[];
  status?: { reachable: boolean; modelListed: boolean; latencyMs?: number; code?: string; error?: string };
}

interface Form {
  baseUrl: string;
  apiKey: string;
  clearApiKey: boolean;
  modelId: string;
  contextWindow: string;
  maxTokens: string;
  imageInput: boolean;
  reasoning: boolean;
}

/**
 * A sentence to show: a catalogue key with its values, or the route's own words
 * when it sent a code this card has no key for. Kept as a key and translated
 * at RENDER, so a result that lands before the locale table has loaded is not
 * frozen as the raw key.
 */
type Message = { key: string; params?: Record<string, string | number> } | { raw: string };

// "warn": done, but not all of it (the chat could not be switched, say).
// `suggestReasoningFor`: Test saw the engine reason while the switch is off —
// for THIS engine and model (`testedIdentity` of the form Test was run with),
// so changing either afterwards, or while Test runs, drops the suggestion.
type Outcome = { kind: "ok" | "warn" | "error"; message: Message; models?: string[]; suggestReasoningFor?: string };

const testedIdentity = (form: { baseUrl: string; modelId: string }) => `${form.baseUrl.trim()}\n${form.modelId.trim()}`;

/** The catalogue key for a route `code`, so the owner reads it in their language. */
const ERROR_KEYS: Record<string, string> = {
  unreachable: "localModels.external.error.unreachable",
  unauthorized: "localModels.external.error.unauthorized",
  model_not_listed: "localModels.external.error.modelNotListed",
  bad_response: "localModels.external.error.badResponse",
  address_refused: "localModels.external.error.addressRefused",
  invalid_base_url: "localModels.external.error.baseUrl",
  invalid_model: "localModels.external.error.model",
  invalid_context_window: "localModels.external.error.contextWindow",
  invalid_max_tokens: "localModels.external.error.maxTokens",
  invalid_api_key: "localModels.external.error.apiKey",
  context_too_small_for_hermes: "localModels.external.error.hermesWindow",
  local_only_mode: "localModels.external.localOnly",
};

function formFrom(view: EngineView | null): Form {
  return {
    baseUrl: view?.baseUrl ?? "",
    apiKey: "",
    clearApiKey: false,
    modelId: view?.modelId ?? "",
    contextWindow: String(view?.contextWindow ?? EXTERNAL_ENGINE_DEFAULTS.contextWindow),
    maxTokens: String(view?.maxTokens ?? EXTERNAL_ENGINE_DEFAULTS.maxTokens),
    imageInput: view?.imageInput ?? false,
    reasoning: view?.reasoning ?? false,
  };
}

/**
 * Would Test or Save send a key unencrypted to another machine? An http://
 * address that is not this box's loopback, with a key typed now or one on
 * file (and not being removed). HTTP stays allowed — a LAN server is the
 * common case — but the owner is told before the key goes out.
 */
export function sendsKeyInClear(form: Pick<Form, "baseUrl" | "apiKey" | "clearApiKey">, keyOnFile: boolean): boolean {
  let url: URL;
  try {
    url = new URL(form.baseUrl.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "http:") return false;
  // The URL parser has already normalised the host (127.1 and 2130706433 read
  // 127.0.0.1), so loopback is the whole dotted quad, never a name that merely
  // starts with "127." such as 127.engine.example.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host)) return false;
  return form.apiKey.trim() !== "" || (keyOnFile && !form.clearApiKey);
}

function bodyFrom(form: Form): Record<string, unknown> {
  return {
    baseUrl: form.baseUrl.trim(),
    modelId: form.modelId.trim(),
    contextWindow: form.contextWindow.trim(),
    maxTokens: form.maxTokens.trim(),
    imageInput: form.imageInput,
    reasoning: form.reasoning,
    ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
    ...(form.clearApiKey ? { clearApiKey: true } : {}),
  };
}

export default function ExternalEngineCard({ onChanged }: { onChanged?: () => void }) {
  const { t, locale } = useT();
  const [view, setView] = useState<EngineView | null>(null);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<Form>(() => formFrom(null));
  const [busy, setBusy] = useState<null | "test" | "save" | "remove">(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [httpConfirmed, setHttpConfirmed] = useState(false);
  // The last read failed: with nothing shown yet, the card offers Retry; with
  // a view already shown, it keeps that view, its status line says the check
  // failed and it offers Retry beside Edit.
  const [readFailed, setReadFailed] = useState(false);
  const alive = useRef(true);
  // Set on every mount, not only at creation: React's Strict Mode runs the
  // cleanup and the effect again, and a ref left false would drop every answer.
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  // Only the newest read may land: a probe still in flight from mount must not
  // overwrite what a save has just read back.
  const loadSeq = useRef(0);

  const n = useCallback((v: number | undefined) => (typeof v === "number" ? v.toLocaleString(locale) : "—"), [locale]);

  const describe = useCallback((data: { code?: unknown; error?: unknown }): Message => {
    const key = typeof data.code === "string" ? ERROR_KEYS[data.code] : undefined;
    if (key) return { key, params: { min: n(view?.hermesMinContextWindow ?? 64000) } };
    return typeof data.error === "string" && data.error ? { raw: data.error } : { key: "localModels.external.error.generic" };
  }, [n, view?.hermesMinContextWindow]);

  const say = (message: Message): string => ("raw" in message ? message.raw : t(message.key, message.params));

  const load = useCallback(async (probe: boolean) => {
    const seq = ++loadSeq.current;
    try {
      const res = await fetch(`/setup-api/local-ai/external${probe ? "?probe=1" : ""}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as EngineView;
      if (alive.current && seq === loadSeq.current) {
        setView(data);
        setReadFailed(false);
      }
    } catch {
      // Keeps what it showed, and says the read failed.
      if (alive.current && seq === loadSeq.current) setReadFailed(true);
    }
  }, []);

  const reload = useCallback(() => {
    setReadFailed(false);
    void load(false).then(() => load(true));
  }, [load]);

  useEffect(() => {
    reload();
  }, [reload]);

  // Every reset of the form — Set up, Edit, Cancel, a save or a removal —
  // also drops the owner's yes to plain HTTP: a yes is for the address and
  // key it was given for, never one restored from a saved engine.
  const resetForm = (next: Form) => {
    setForm(next);
    setHttpConfirmed(false);
  };

  const set = <K extends keyof Form>(key: K, value: Form[K]) => {
    // A yes is for the address and key it was given for; changing either asks again.
    if (key === "baseUrl" || key === "apiKey" || key === "clearApiKey") setHttpConfirmed(false);
    setForm((f) => ({ ...f, [key]: value }));
  };

  const runTest = async () => {
    const tested = testedIdentity(form);
    setBusy("test");
    setOutcome(null);
    try {
      const res = await fetch("/setup-api/local-ai/external/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // With the reasoning switch off, Test also asks whether the engine
        // reasons, so the card can suggest the switch (it never flips it).
        body: JSON.stringify({ ...bodyFrom(form), ...(form.reasoning || view?.activeHarness === "hermes" ? {} : { detectReasoning: true }) }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok === true) {
        setOutcome({
          kind: "ok",
          message: { key: "localModels.external.testOk", params: { model: form.modelId.trim(), ms: n(data.latencyMs) } },
          ...(data.reasoningDetected === true ? { suggestReasoningFor: tested } : {}),
        });
      } else {
        setOutcome({ kind: "error", message: describe(data), models: Array.isArray(data.models) ? data.models : undefined });
      }
    } catch {
      setOutcome({ kind: "error", message: { key: "localModels.external.error.generic" } });
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const runSave = async () => {
    setBusy("save");
    setOutcome(null);
    try {
      const res = await fetch("/setup-api/local-ai/external", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyFrom(form)),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setEditing(false);
        setHttpConfirmed(false);
        setOutcome(typeof data.warning === "string" && data.warning
          ? { kind: "warn", message: { raw: data.warning } }
          : { kind: "ok", message: { key: "localModels.external.saved", params: { model: data.displayName ?? form.modelId.trim() } } });
        notifyProvidersChanged();
        onChanged?.();
        await load(true);
      } else {
        setOutcome({ kind: "error", message: describe(data), models: Array.isArray(data.models) ? data.models : undefined });
      }
    } catch {
      setOutcome({ kind: "error", message: { key: "localModels.external.error.generic" } });
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const runRemove = async () => {
    setBusy("remove");
    setOutcome(null);
    try {
      const res = await fetch("/setup-api/local-ai/external", { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setConfirmRemove(false);
        setOutcome(typeof data.warning === "string" && data.warning
          ? { kind: "warn", message: { raw: data.warning } }
          : { kind: "ok", message: { key: "localModels.external.removed" } });
        resetForm(formFrom(null));
        notifyProvidersChanged();
        onChanged?.();
        await load(false);
      } else {
        setOutcome({ kind: "error", message: describe(data) });
      }
    } catch {
      setOutcome({ kind: "error", message: { key: "localModels.external.error.generic" } });
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const configured = view?.configured === true;
  // A key that would go unencrypted to another machine waits for the owner's
  // explicit yes; Test and Save stay disabled until then.
  // A saved key is only ever sent back to its own origin (the save path's rule).
  const keyForThisAddress = view?.apiKeySet === true
    && externalEngineOrigin(form.baseUrl) !== ""
    && externalEngineOrigin(form.baseUrl) === externalEngineOrigin(view?.baseUrl ?? "");
  const inClear = sendsKeyInClear(form, keyForThisAddress);
  const sendBlocked = inClear && !httpConfirmed;
  const onHermes = view?.activeHarness === "hermes";
  const localOnly = view?.localOnlyMode === true;

  const E = "localModels.external.";
  const button = (key: string, testId: string | undefined, onClick: () => void, more: Partial<ButtonProps> = {}) => <Button small disabled={busy !== null} testId={testId} onClick={onClick} {...more}>{t(E + key)}</Button>;

  return (
    <Card testId="local-ai-external-card" title={t(`${E}title`)} hint={configured ? t(`${E}inUse`, { model: view?.displayName ?? view?.modelId ?? "" }) : t(`${E}hint`)} busy={busy !== null}>
      <Pad>
        {configured && !editing && (
          <div className="set-stack" data-testid="local-ai-external-summary">
            <div>
              <p>{t(`${E}endpoint`, { url: view?.baseUrl ?? "" })}</p>
              <p data-testid="local-ai-external-status">
                {/* A failed read says so even over an older status: that status may no longer hold. */}
                {readFailed ? t(`${E}status.unread`) : !view?.status ? t(`${E}status.checking`) : view.status.modelListed ? t(`${E}status.ok`, { ms: n(view.status.latencyMs) }) : t(`${E}status.problem`, { problem: say(describe(view.status)) })}
              </p>
              <p className="k-small">{onHermes ? t(`${E}windowOnly`, { context: n(view?.contextWindow) }) : t(`${E}window`, { context: n(view?.contextWindow), max: n(view?.maxTokens) })}</p>
              {view?.reasoning && !onHermes && <p className="k-small" data-testid="local-ai-external-reasoning-on">{t(`${E}reasoningOn`)}</p>}
              <p className="k-small">{t(`${E}onDeviceIdle`)}</p>
            </div>
            <Buttons>
              {readFailed && button("retry", "local-ai-external-retry", reload)}
              {!confirmRemove && button("edit", "local-ai-external-edit", () => { resetForm(formFrom(view)); setEditing(true); setOutcome(null); })}
              {!confirmRemove && button("remove", "local-ai-external-remove", () => setConfirmRemove(true), { kind: "quiet", tone: "bad" })}
              {confirmRemove && button(busy === "remove" ? "removing" : "removeConfirm", "local-ai-external-remove-confirm", () => void runRemove(), { kind: "danger" })}
              {confirmRemove && button("cancel", undefined, () => setConfirmRemove(false), { kind: "quiet" })}
            </Buttons>
          </div>
        )}

        {/* A background read of this card, not the owner's action: a warning, not an alarm. */}
        {view === null && readFailed && !editing && <Note tone="warn" testId="local-ai-external-read-failed" action={button("retry", "local-ai-external-retry", reload)}>{t(`${E}readFailed`)}</Note>}

        {!configured && !editing && view !== null && (
          <><p>{t(`${E}notConfigured`)}</p><Buttons>{button("setUp", "local-ai-external-setup", () => { resetForm(formFrom(null)); setEditing(true); setOutcome(null); })}</Buttons></>
        )}

        {editing && (
          <form className="set-stack" data-testid="local-ai-external-form" onSubmit={(e) => { e.preventDefault(); if (busy === null && !localOnly && !sendBlocked) void runSave(); }}>
            {localOnly && <Note tone="warn" live={false}>{t(`${E}localOnly`)}</Note>}
            <Field id="ext-base-url" label={t(`${E}baseUrl`)} help={t(`${E}baseUrlHint`)} testId="local-ai-external-base-url" type="url" inputMode="url" autoComplete="off" spellCheck={false} placeholder="http://192.0.2.10:8000/v1" value={form.baseUrl} onChange={(e) => set("baseUrl", e.target.value)} />
            {inClear && (
              <Note tone="warn" live={false} testId="local-ai-external-http-warning">
                <p>{t(`${E}httpKeyWarning`)}</p>
                {/* An explicit yes, before Test or Save may send the key. */}
                <div className="set-flush"><Check on={httpConfirmed} onChange={setHttpConfirmed} label={t(`${E}httpKeyConfirm`)} testId="local-ai-external-http-confirm" /></div>
              </Note>
            )}
            <SecretField id="ext-api-key" label={t(`${E}apiKey`)} show={t("login.showKey")} hide={t("login.hideKey")} testId="local-ai-external-api-key" autoComplete="new-password" placeholder={t(keyForThisAddress && !form.clearApiKey ? `${E}apiKeyKeep` : `${E}apiKeyHint`)} value={form.apiKey} onChange={(e) => set("apiKey", e.target.value)} />
            {view?.apiKeySet && <div className="set-flush"><Check on={form.clearApiKey} onChange={(on) => set("clearApiKey", on)} label={t(`${E}clearKey`)} testId="local-ai-external-clear-key" /></div>}
            <Field id="ext-model" label={t(`${E}model`)} help={t(`${E}modelHint`)} testId="local-ai-external-model" type="text" autoComplete="off" spellCheck={false} placeholder="Qwen/Qwen3-32B" value={form.modelId} onChange={(e) => set("modelId", e.target.value)} />
            <div className="set-caps">
              <Field id="ext-context" label={t(`${E}contextWindow`)} testId="local-ai-external-context" type="number" min={1024} step={1} value={form.contextWindow} onChange={(e) => set("contextWindow", e.target.value)} />
              <Field id="ext-max" label={t(`${E}maxTokens`)} testId="local-ai-external-max-tokens" type="number" min={256} step={1} disabled={onHermes} value={form.maxTokens} onChange={(e) => set("maxTokens", e.target.value)} />
            </div>
            <div className="set-flush">
              <Check on={form.imageInput} disabled={onHermes} onChange={(on) => set("imageInput", on)} label={t(`${E}imageInput`)} testId="local-ai-external-image" />
              <Check on={form.reasoning} disabled={onHermes} onChange={(on) => set("reasoning", on)} label={t(`${E}reasoning`)} help={t(onHermes ? `${E}reasoningHermes` : `${E}reasoningHint`)} testId="local-ai-external-reasoning" />
            </div>
            {onHermes && <p className="k-small" data-testid="local-ai-external-hermes-note">{t(`${E}hermesNote`, { min: n(view?.hermesMinContextWindow ?? 64000) })}</p>}
            <Buttons>
              <Button type="submit" busy={busy === "save"} disabled={busy !== null || localOnly || sendBlocked} testId="local-ai-external-save">{t(busy === "save" ? `${E}saving` : `${E}save`)}</Button>
              <Button kind="quiet" busy={busy === "test"} disabled={busy !== null || sendBlocked} onClick={() => void runTest()} testId="local-ai-external-test">{t(busy === "test" ? `${E}testing` : `${E}test`)}</Button>
              <Button kind="quiet" disabled={busy !== null} onClick={() => { setEditing(false); setHttpConfirmed(false); setOutcome(null); }}>{t(`${E}cancel`)}</Button>
            </Buttons>
          </form>
        )}

        {outcome && (
          <Note tone={outcome.kind === "ok" ? "good" : outcome.kind === "warn" ? "warn" : "bad"} testId="local-ai-external-result">
            <p>{say(outcome.message)}</p>
            {outcome.suggestReasoningFor === testedIdentity(form) && editing && !form.reasoning && (
              <div data-testid="local-ai-external-reasoning-suggest"><p>{t(`${E}reasoningDetected`)}</p><Buttons>{button("reasoningEnable", "local-ai-external-reasoning-enable", () => set("reasoning", true))}</Buttons></div>
            )}
            {outcome.models && outcome.models.length > 0 && editing && (
              <div data-testid="local-ai-external-listed"><p>{t(`${E}listed`)}</p><Buttons>{outcome.models.slice(0, 12).map((id) => <Button key={id} small onClick={() => set("modelId", id)}>{id}</Button>)}</Buttons></div>
            )}
          </Note>
        )}
      </Pad>
    </Card>
  );
}
