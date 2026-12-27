"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";
import { MAX_CI_FIX_ATTEMPTS } from "@/lib/coding-ci-limits";
import { saidBy } from "@/lib/failure-words";
import { Button, Fold, Note } from "./kit";

/** A run's failed CI, as the record carries it (src/lib/coding-agent.ts RunCi). */
export interface RunCiView {
  prNumber: number;
  checks: string[];
  tests: string[];
  files: string[];
  excerpt: string;
  unread: string[];
  attempt: number;
  fixRunId: string | null;
}

/**
 * "CI failed" on a run's page: which checks, which tests, which files, the
 * tail of the failed jobs' logs — and the one gesture that helps, a "Fix CI"
 * continuation of this run (POST /setup-api/coding-agent/run with
 * `resumeRunId` and `fixCi`), the box appending what failed to the task.
 *
 * Bounded like the server: offered while attempts are left along the chain
 * (MAX_CI_FIX_ATTEMPTS) and no Fix CI was started from this failure — then the
 * card links that run instead, or says the rest is the owner's.
 */
export default function CodingRunCiCard({
  runId,
  ci,
  settled,
  onStarted,
  runChip,
}: {
  runId: string;
  ci: RunCiView;
  /** The run is over: a continuation cannot start while it works. */
  settled: boolean;
  /** A Fix CI run started; the host opens it. */
  onStarted: (newRunId: string) => void;
  /** A chip naming another run — the host's, so it opens the run's page. */
  runChip: (id: string) => React.ReactNode;
}) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const next = ci.attempt + 1;
  const canFix = settled && !ci.fixRunId && next <= MAX_CI_FIX_ATTEMPTS;

  const fix = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // The task is the harness's, in its language; the failure itself is
        // appended by the box from this run's record.
        body: JSON.stringify({ task: `Fix the failing CI checks on pull request #${ci.prNumber}.`, resumeRunId: runId, fixCi: true }),
      });
      const data = await res.json().catch(() => null) as { run?: { id?: string }; error?: string } | null;
      if (!res.ok || !data?.run?.id) throw new Error(data?.error ?? t("codingAgent.ci.fixFailed"));
      onStarted(data.run.id);
    } catch (err) {
      setError(saidBy(err, t("codingAgent.ci.fixFailed")));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Note
      tone="bad" live={false} title={t("codingAgent.ci.title", { n: ci.prNumber })} testId="coding-agent-run-ci"
      action={canFix && <Button small icon="build" busy={busy} onClick={() => void fix()} testId="coding-agent-ci-fix">{t("codingAgent.ci.fix", { n: next, max: MAX_CI_FIX_ATTEMPTS })}</Button>}
    >
      <div className="co-fold">
        {ci.tests.length > 0 && (
          <div data-testid="coding-agent-ci-tests">
            {t("codingAgent.ci.tests", { n: ci.tests.length })}
            <ul className="co-names">{ci.tests.map((test) => <li key={test} className="k-mono">{test}</li>)}</ul>
          </div>
        )}
        {ci.checks.length > 0 && <p data-testid="coding-agent-ci-checks">{t("codingAgent.ci.checks", { checks: ci.checks.join(", ") })}</p>}
        {ci.files.length > 0 && <p data-testid="coding-agent-ci-files">{t("codingAgent.ci.files", { files: ci.files.join(", ") })}</p>}
        {ci.unread.length > 0 && <p>{t("codingAgent.ci.unread", { checks: ci.unread.join(", ") })}</p>}
        {ci.excerpt && <Fold plain keep title={t("codingAgent.ci.log")}><pre className="co-out" data-testid="coding-agent-ci-log">{ci.excerpt}</pre></Fold>}
        {ci.fixRunId && <p data-testid="coding-agent-ci-fix-run">{t("codingAgent.ci.fixRun")} {runChip(ci.fixRunId)}</p>}
        {!ci.fixRunId && next > MAX_CI_FIX_ATTEMPTS && <p data-testid="coding-agent-ci-exhausted">{t("codingAgent.ci.exhausted", { max: MAX_CI_FIX_ATTEMPTS })}</p>}
        {error && <p role="alert"><strong>{error}</strong></p>}
      </div>
    </Note>
  );
}
