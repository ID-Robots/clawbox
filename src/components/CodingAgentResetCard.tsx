"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";
import { notifyCodingAgentChanged } from "@/lib/ui-events";
import { Button, Dialog, Note, Pad } from "./kit";

/**
 * "Start over": switch the coding agent off, forget the folder, the effort, the
 * ceilings and the finished runs, and go back to the first steps. Behind a
 * question that says so: everything it clears can be set again, but not by
 * accident. Its own component, as it undoes the settings form it stands under.
 */
export default function CodingAgentResetCard({ onReset }: { onReset?: () => void }) {
  const { t } = useT();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/reset", { method: "POST" });
      if (!res.ok) {
        const out = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(out?.error || t("codingAgent.resetFailed"));
      }
      setAsking(false);
      notifyCodingAgentChanged();
      onReset?.();
    } catch (err) {
      setError(err instanceof Error && !(err instanceof TypeError) ? err.message : t("codingAgent.resetFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="coding-agent-reset-card">
      <Pad><div className="k-split"><span>{t("codingAgent.app.resetAbout")}</span><Button tone="bad" icon="restart_alt" onClick={() => { setError(null); setAsking(true); }} testId="coding-agent-reset">{t("codingAgent.resetButton")}</Button></div></Pad>
      <Dialog
        open={asking} alert locked={busy} title={t("codingAgent.app.resetAsk")} onClose={() => setAsking(false)} testId="coding-agent-reset-ask"
        actions={
          <>
            <Button disabled={busy} onClick={() => setAsking(false)}>{t("cancel")}</Button>
            <Button kind="danger" busy={busy} onClick={() => void reset()} testId="coding-agent-reset-yes">{t("codingAgent.resetButton")}</Button>
          </>
        }
      >
        {t("codingAgent.resetHint")}
        {error && <Note tone="bad" title={error} testId="coding-agent-reset-error" />}
      </Dialog>
    </div>
  );
}
