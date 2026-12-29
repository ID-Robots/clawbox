"use client";

import { useCallback, useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { onCodingAgentChanged } from "@/lib/ui-events";
import { ALLOW_RULE_REFUSAL_KEYS, isAllowRuleRefusal, MAX_ALLOW_RULES } from "@/lib/coding-permission-rules";
import { saidBy } from "@/lib/failure-words";
import { Button, Field, Note, Pad } from "./kit";

/**
 * Settings → Coding Agent → "Allowed from now on": the owner's standing
 * permission rules, read and edited in one place.
 *
 * The list is filled mostly from the OTHER end — "Allow next time" on a refused
 * action, on the run's own page (CodingRunDenials) — because that is where the
 * owner finds out a permission was wanted at all. This card is where they see
 * everything they have granted and take any of it back, and it accepts a typed
 * rule for the owner who knows what they want before a run asks for it.
 *
 * Its own component, and its own reads and writes, rather than part of the
 * settings panel's status: the panel serialises its setting writes through one
 * chain so two answers cannot land out of order, and a list with its own add
 * and remove does not belong in that chain. It reloads on the same
 * "coding agent changed" event the app raises when a rule is saved from a run,
 * so a Settings window left open does not go stale.
 */

/** What the permissions route answers a GET with. */
interface RulesPayload {
  allowRules?: unknown;
  maxAllowRules?: unknown;
  /** The folder a run may read with no rule at all — where the owner puts a
   *  file a run needs. Absent from an older server, and then the note is left
   *  off rather than pointing at a folder this page made up. */
  sharedInputsDir?: unknown;
}

function rulesFrom(payload: RulesPayload): string[] {
  return Array.isArray(payload.allowRules)
    ? payload.allowRules.filter((r): r is string => typeof r === "string")
    : [];
}

export default function CodingAgentRulesCard() {
  const { t } = useT();
  const [rules, setRules] = useState<string[]>([]);
  const [max, setMax] = useState<number>(MAX_ALLOW_RULES);
  /** False until the first read comes back, so an empty list is not claimed early. */
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sharedInputs, setSharedInputs] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/setup-api/coding-agent/permissions", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json() as RulesPayload;
      setRules(rulesFrom(payload));
      if (typeof payload.maxAllowRules === "number" && payload.maxAllowRules > 0) setMax(payload.maxAllowRules);
      setSharedInputs(typeof payload.sharedInputsDir === "string" && payload.sharedInputsDir ? payload.sharedInputsDir : null);
    } catch {
      // Not new information about the rules — the card keeps what it last
      // knew rather than claiming the list is empty, which would invite the
      // owner to re-add a rule that is already in force.
      setError(t("codingAgent.rulesFailed"));
    } finally {
      setLoaded(true);
    }
  }, [t]);

  // The card has no other moment to ask, and each answer is one render.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);
  // A rule saved from a run's page is the commonest way this list grows, and
  // it happens in another window.
  useEffect(() => onCodingAgentChanged(() => { void load(); }), [load]);

  /**
   * The rule-level refusal, worded here rather than taken from the server.
   *
   * The route answers a stable `code` beside its own English sentence; the code
   * is what this card can say in the owner's language. The sentence is the
   * fallback for a code this build does not know — an older box, a newer route.
   */
  const refusalText = (data: { error?: string; code?: string } | null, fallback: string) =>
    isAllowRuleRefusal(data?.code) ? t(ALLOW_RULE_REFUSAL_KEYS[data.code]) : (data?.error || fallback);

  /** Both writes answer with the whole re-read status, so the list is the box's. */
  const write = async (init: RequestInit, url: string, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(url, init);
      const payload = await res.json().catch(() => null) as (RulesPayload & { error?: string; code?: string }) | null;
      if (!res.ok) throw new Error(refusalText(payload, fallback));
      if (payload) setRules(rulesFrom(payload));
      return true;
    } catch (err) {
      setError(saidBy(err, fallback));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    const rule = draft.trim();
    if (!rule) {
      setError(t("codingAgent.ruleRefusedEmpty"));
      return;
    }
    const ok = await write(
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rule }) },
      "/setup-api/coding-agent/permissions",
      t("codingAgent.rulesFailed"),
    );
    if (ok) setDraft("");
  };

  const remove = (rule: string) => write(
    { method: "DELETE" },
    `/setup-api/coding-agent/permissions?rule=${encodeURIComponent(rule)}`,
    t("codingAgent.rulesFailed"),
  );

  const full = rules.length >= max;

  return (
    <Pad testId="coding-agent-rules-card">
      <div className="co-fold">
        <p className="k-small">{t("codingAgent.rulesHint")}</p>
        {/* A run was refused a file, so where does the file go? Not a rule — the folder below needs none, and the assistant's own media
            folder can never be opened by one however the rule is written. */}
        {sharedInputs && <p className="k-small co-text" data-testid="coding-agent-rules-inputs">{t("codingAgent.rulesInputs", { shared: sharedInputs })}</p>}
        {loaded && rules.length === 0 ? (
          <p data-testid="coding-agent-rules-empty">{t("codingAgent.rulesEmpty")}</p>
        ) : (
          <ul className="co-plain co-rows">
            {rules.map((rule) => (
              <li key={rule} data-testid="coding-agent-rule-row">
                <span className="k-mono co-text co-grow">{rule}</span>
                <Button small kind="quiet" onClick={() => void remove(rule)} disabled={busy} aria-label={t("codingAgent.rulesRemoveOne", { rule })} testId="coding-agent-rule-remove">{t("codingAgent.rulesRemove")}</Button>
              </li>
            ))}
          </ul>
        )}
        {/* Typing one by hand. Off when the list is full rather than hidden, so the count beside it explains why nothing can be added. */}
        <form className="co-key" onSubmit={(e) => { e.preventDefault(); if (!busy && !full) void add(); }}>
          <Field
            label={t("codingAgent.rulesLabel")} value={draft} spellCheck={false} autoCapitalize="off" autoCorrect="off" placeholder={t("codingAgent.rulesPlaceholder")}
            onChange={(e) => setDraft(e.target.value)} disabled={busy || full} testId="coding-agent-rule-input" help={<span data-testid="coding-agent-rules-count">{t("codingAgent.rulesCount", { n: rules.length, max })}</span>}
          />
          <Button type="submit" disabled={busy || full} testId="coding-agent-rule-add">{t("codingAgent.rulesAdd")}</Button>
        </form>
        {error && <Note tone="bad" testId="coding-agent-rules-error">{error}</Note>}
      </div>
    </Pad>
  );
}
