"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import Ask from "./coding/Ask";
import { Button, Fold, Note, Pad, SecretField, Status } from "./kit";

/**
 * Settings → Coding Agent: the owner's OWN Anthropic account, beside the
 * account's own row and built the same way as GitHub's — its own route, its own read, its own
 * refusal slot, so a failure here never takes the settings above it down.
 *
 * TWO WAYS IN AND ONLY ONE OF THEM IS OURS. A `claude` login the owner made
 * in the Terminal app is reported and never touched: this card can neither
 * create it nor remove it, and says so rather than showing a Disconnect that
 * would not do what it says. The API key IS ours to hold, so it has Save and
 * Remove — and the field is emptied the instant the save lands, because a
 * credential left sitting in an input is a credential in the DOM of every tab
 * that page is open in.
 *
 * The key is never read BACK. The route answers whether one is stored, never
 * the value and never a masked form of it, so there is nothing here to
 * pre-fill and nothing for a screenshot to leak.
 */

export interface AnthropicState {
  connected: boolean;
  hasKey: boolean;
  hasLogin: boolean;
  source: "key" | "login" | null;
  models?: string[];
  defaultModel?: string | null;
  /** POST only: did Anthropic confirm the key, or could the box not ask? */
  verified?: boolean;
}

export default function CodingAgentAnthropicCard({ onChanged, open, onToggle }: {
  /** Fired after a save or a removal, so the panel re-reads readiness: this
   *  card is what decides whether an `anthropic` run may start at all. */
  onChanged?: () => void;
  /** Opened from outside, by the button beside the account's name. */
  open?: boolean;
  onToggle?: (open: boolean) => void;
}) {
  const { t } = useT();
  const [state, setState] = useState<AnthropicState | null>(null);
  /** True once a read has ACTUALLY answered. `state === null` cannot stand in
   *  for it: that is also what the card holds before the first read, and
   *  before this the render path drew "not connected" over a request that had
   *  simply failed — a false statement about the owner's account. */
  const [read, setRead] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const onChangedRef = useRef(onChanged);
  useEffect(() => { onChangedRef.current = onChanged; }, [onChanged]);

  /**
   * How many credential writes have STARTED. A read carries the count it was
   * issued under and drops its answer if that has moved on: the first GET and
   * a save or a remove can be in flight together (the card is on screen from
   * mount, and the owner may paste a key into it straight away), and a read
   * answered from before the write describes an account that no longer
   * exists. It used to win simply by finishing later, and the card then
   * claimed "not connected" over a key that had just been accepted, until
   * something remounted it.
   */
  const writes = useRef(0);

  const load = useCallback(async () => {
    const issuedAt = writes.current;
    try {
      const res = await fetch("/setup-api/coding-agent/anthropic", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const next = await res.json() as AnthropicState;
      // A write began while this was on the wire; its own answer is the truth.
      if (writes.current !== issuedAt) return;
      setState(next);
      setRead(true);
    } catch {
      // Not new information about the account: the card keeps what it last
      // knew rather than claiming the owner has been disconnected — and while
      // it has never known anything, it says nothing at all.
    }
  }, []);

  // The card has no other moment to ask, and each answer is one render.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  /** The route's own sentence when it sent one — it names the actual refusal. */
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
      const res = await fetch("/setup-api/coding-agent/anthropic", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey }),
      });
      if (!res.ok) throw new Error(await readError(res, t("codingAgent.anthropicSaveFailed")));
      const next = await res.json() as AnthropicState;
      setState(next);
      setRead(true);
      // Out of the DOM the moment it has landed.
      setDraft("");
      // Said only when the check did NOT happen: claiming "saved" is the
      // normal outcome, claiming "checked" when the box was offline is a lie.
      setNote(next.verified === false ? t("codingAgent.anthropicSavedUnchecked") : null);
      onChangedRef.current?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("codingAgent.anthropicSaveFailed"));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    writes.current += 1;
    setBusy("remove");
    setError(null);
    setNote(null);
    try {
      const res = await fetch("/setup-api/coding-agent/anthropic", { method: "DELETE" });
      if (!res.ok) throw new Error(await readError(res, t("codingAgent.anthropicRemoveFailed")));
      setState(await res.json() as AnthropicState);
      setRead(true);
      onChangedRef.current?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("codingAgent.anthropicRemoveFailed"));
    } finally {
      setBusy(null);
    }
  };

  // Nothing is known until a read has answered: "not connected" would be a claim this card is in no position to make.
  const [tone, says] = !read ? ["busy", "codingAgent.anthropicUnknown"] as const
    : state?.source === "key" ? ["good", "codingAgent.anthropicViaKey"] as const
      : state?.source === "login" ? ["good", "codingAgent.anthropicViaLogin"] as const
        : [undefined, "codingAgent.anthropicOff"] as const;
  return (
    <Fold
      plain open={open} onToggle={onToggle} icon="key" title={t("codingAgent.anthropicTitle")} testId="coding-agent-anthropic-card" buttonTestId="coding-agent-anthropic-open"
      about={<span data-testid="coding-agent-anthropic-state">{tone ? <Status tone={tone}>{t(says)}</Status> : t(says)}</span>}
    >
      <Pad>
        <div className="co-fold">
          <p className="k-small">{t("codingAgent.anthropicHint")}</p>
          <form className="co-key" onSubmit={(e) => { e.preventDefault(); if (busy === null) void save(); }}>
            <SecretField
              label={t("codingAgent.anthropicKeyLabel")} show={t("set.show")} hide={t("set.hide")} placeholder={t("codingAgent.anthropicKeyPlaceholder")}
              value={draft} onChange={(e) => setDraft(e.target.value)} disabled={busy !== null} error={error} testId="coding-agent-anthropic-key"
            />
            <Button type="submit" busy={busy === "save"} disabled={busy !== null || draft.trim() === ""} testId="coding-agent-anthropic-save">{busy === "save" ? t("codingAgent.anthropicSaving") : t("codingAgent.anthropicSave")}</Button>
          </form>
          {/* The login the owner made themselves, when there is no key: said, so they know where the access comes from, and that removing a
              key here would not have ended it. */}
          {read && state?.hasLogin && !state.hasKey && <p className="k-small" data-testid="coding-agent-anthropic-login-note">{t("codingAgent.anthropicLoginNote")}</p>}
          {note && <Note testId="coding-agent-anthropic-note">{note}</Note>}
          {/* Only for the key — a login this card did not make is not this card's to end. */}
          {read && state?.hasKey && <Button small kind="quiet" busy={busy === "remove"} disabled={busy !== null} onClick={() => setAsking(true)} testId="coding-agent-anthropic-remove">{t("codingAgent.anthropicRemove")}</Button>}
        </div>
      </Pad>
      <Ask open={asking} title={t("codingAgent.app.removeKeyAsk", { name: "Anthropic" })} yes={t("codingAgent.anthropicRemove")} onNo={() => setAsking(false)} onYes={() => { setAsking(false); void remove(); }} testId="coding-agent-anthropic-remove">{t("codingAgent.app.removeKeyAbout")}</Ask>
    </Fold>
  );
}
