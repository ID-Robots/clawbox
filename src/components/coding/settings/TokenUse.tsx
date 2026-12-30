"use client";

import { useCallback, useEffect, useState } from "react";
import type { TokenUse as Use } from "@/lib/coding-agent";
import { saidBy } from "@/lib/failure-words";
import { useT } from "@/lib/i18n";
import { timeAgo } from "../../clawkeep-ui";
import { Bar, Button, Fold, Note, Pad, Row, Section, Status } from "../../kit";
import { tokens, type Project } from "../model";

/** How many projects stand here before the rest is asked for. */
const FIRST = 6;
/** How many tasks are listed at first, and at each press after that. */
const PAGE = 10;

/** What the tasks used: each project against the one that used most, then task by task. The figures are the box's, over every task it still keeps. */
export default function TokenUse({ projects, onOpenRun }: { projects: readonly Project[]; onOpenRun: (id: string) => void }) {
  const { t } = useT();
  const [use, setUse] = useState<Use | null>(null);
  const [trouble, setTrouble] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [shown, setShown] = useState(PAGE);
  const load = useCallback(async () => {
    const says = t("codingAgent.app.tokensUnread");
    setTrouble(null);
    try {
      const res = await fetch("/setup-api/coding-agent/history?tokens=1", { cache: "no-store" });
      const data = await res.json().catch(() => null) as (Use & { error?: string }) | null;
      if (!res.ok || !Array.isArray(data?.projects) || !Array.isArray(data.runs)) throw new Error(data?.error || says);
      setUse(data);
    } catch (err) {
      setTrouble(saidBy(err, says));
    }
  }, [t]);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the read this section opens with
  useEffect(() => { void load(); }, [load]);

  const nameOf = (row: Pick<Use["runs"][number], "kind" | "project" | "directory">) =>
    projects.find((p) => p.directory === row.directory)?.name ?? projects.find((p) => p.folder === row.project && p.kind === row.kind)?.name ?? row.project ?? row.directory.split("/").filter(Boolean).pop() ?? row.directory;
  const most = Math.max(1, ...(use?.projects ?? []).map((row) => row.tokens));
  return (
    <Section title={t("codingAgent.app.tokens")} about={t("codingAgent.app.tokensAbout")} testId="coding-agent-tokens">
      {trouble ? <Pad><Note tone="bad" title={trouble} testId="coding-agent-tokens-error" action={<Button small icon="refresh" onClick={() => void load()} testId="coding-agent-tokens-again">{t("codingAgent.app.again")}</Button>} /></Pad>
        : !use ? <Pad><Status tone="busy">{t("codingAgent.app.reading")}</Status></Pad>
          : use.projects.length === 0 ? <Row icon="toll" label={t("codingAgent.app.tokensNone")} testId="coding-agent-tokens-none" /> : (
            <>
              <ul className="co-spent" data-testid="coding-agent-tokens-projects">
                {(all ? use.projects : use.projects.slice(0, FIRST)).map((row) => (
                  <li key={`${row.kind}:${row.project ?? row.directory}`}><span>{nameOf(row)}</span><b>{tokens(row.tokens)}</b><Bar percent={(row.tokens / most) * 100} /></li>
                ))}
              </ul>
              {!all && use.projects.length > FIRST && <Pad><Button small onClick={() => setAll(true)} testId="coding-agent-tokens-more">{t("codingAgent.more")} ({use.projects.length - FIRST})</Button></Pad>}
              {use.runs.length > 0 && (
                <Fold plain icon="task_alt" title={t("codingAgent.app.tokensByTask")} about={t("codingAgent.app.tokensByTaskAbout")} buttonTestId="coding-agent-tokens-runs">
                  {use.runs.slice(0, shown).map((run) => <Row key={run.id} label={run.task || t("codingAgent.untitled")} help={`${nameOf(run)} · ${timeAgo(run.startedAt, t)}`} value={tokens(run.tokens)} onPress={() => onOpenRun(run.id)} testId={`coding-agent-tokens-${run.id}`} />)}
                  {use.runs.length > shown && <Pad><Button small onClick={() => setShown((n) => n + PAGE)} testId="coding-agent-tokens-runs-more">{t("codingAgent.more")} ({use.runs.length - shown})</Button></Pad>}
                </Fold>
              )}
            </>
          )}
    </Section>
  );
}
