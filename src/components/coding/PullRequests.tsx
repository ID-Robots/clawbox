"use client";

import { useCallback, useEffect, useState } from "react";
import type { PrStanding, PrUnread, PullRequestList, PullRequestRow } from "@/lib/coding-pr-list";
import { githubPage } from "@/lib/github-url";
import { useT } from "@/lib/i18n";
import { setVisibleInterval } from "@/lib/visible-interval";
import { timeAgo } from "../clawkeep-ui";
import { Button, Fold, Loading, Note, Row, Section, State, Status, type Tone } from "../kit";
import { LIST_PAGE } from "./model";
import type { App } from "./parts";

/** How often the open tab asks again; the box asks GitHub no oftener than it wants to (coding-pr-list.ts). */
export const PRS_POLL_MS = 120_000;

const TONE: Record<PrStanding, Tone | undefined> = { draft: undefined, running: "busy", failed: "bad", asked: "warn", ready: "good" };
const UNREAD: readonly PrUnread[] = ["rate", "noAnswer", "refused"];

/** One pull request: the whole line leads to it on GitHub. An address that is no page there leads nowhere. */
function Line({ row }: { row: PullRequestRow }) {
  const { t } = useT();
  const when = timeAgo(row.at, t);
  return (
    <Row
      label={row.title} href={githubPage(row.url) ?? undefined} testId="coding-pr" data={{ "data-standing": row.standing ?? "merged" }}
      help={<><span className="k-mono">{row.repo} #{row.number}</span> · {t(row.standing ? "codingAgent.app.changed" : "codingAgent.app.prsMergedWhen", { when })}</>}
    >
      {row.standing && <Status tone={TONE[row.standing]}>{t(`codingAgent.app.prs.${row.standing}`)}</Status>}
    </Row>
  );
}

/** The latest first, a page at a time. */
function Lines({ rows, testId }: { rows: readonly PullRequestRow[]; testId: string }) {
  const { t } = useT();
  const [shown, setShown] = useState(2 * LIST_PAGE);
  return (
    <>
      <Section testId={testId}>{rows.slice(0, shown).map((row) => <Line key={`${row.repo}#${row.number}`} row={row} />)}</Section>
      {rows.length > shown && <div className="co-after"><Button onClick={() => setShown((n) => n + 2 * LIST_PAGE)} testId={`${testId}-more`}>{t("codingAgent.more")} ({rows.length - shown})</Button></div>}
    </>
  );
}

/** The first page's third tab: the pull requests of all projects on GitHub, to read here and to work on there. */
export default function PullRequests({ app }: { app: App }) {
  const { t } = useT();
  const [list, setList] = useState<PullRequestList | null>(null);
  const [unread, setUnread] = useState(false);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const res = await fetch("/setup-api/coding-agent/prs", { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      setList(await res.json() as PullRequestList);
      setUnread(false);
    } catch {
      setUnread(true);
    }
  }, []);
  useEffect(() => {
    void (async () => { await load(); })();
    return setVisibleInterval(() => { void load(); }, PRS_POLL_MS);
  }, [load]);
  const again = <Button small icon="refresh" busy={busy} onClick={() => { setBusy(true); void load().finally(() => setBusy(false)); }} testId="coding-prs-again">{t("codingAgent.app.again")}</Button>;

  if (!list) {
    return unread ? <State alert icon="cloud_off" title={t("codingAgent.app.noAnswer")} testId="coding-prs-unread" action={again}>{t("codingAgent.app.noAnswerAbout")}</State>
      : <Loading label={t("codingAgent.app.reading")} rows={4} />;
  }
  if (list.signedOut) {
    return (
      <State icon="link_off" title={t("codingAgent.app.prsSignedOut")} testId="coding-prs-signed-out" action={<Button kind="main" onClick={() => app.p.showSettings(null, "accounts")} testId="coding-prs-settings">{t("codingAgent.app.prsToSettings")}</Button>}>
        {t("codingAgent.app.prsSignedOutAbout")}
      </State>
    );
  }
  return (
    <div className="co-page" data-testid="coding-prs">
      {unread && <Note tone="warn" title={t("codingAgent.app.noAnswer")} testId="coding-prs-stale" action={again}>{t("codingAgent.app.noAnswerAbout")}</Note>}
      {UNREAD.map((why) => {
        const names = list.unread.filter((u) => u.why === why).map((u) => u.name).join(", ");
        return names && <Note key={why} tone="warn" title={t(`codingAgent.app.prsUnread.${why}`)} testId={`coding-prs-unread-${why}`} action={why === "noAnswer" && !unread && again}>{t(`codingAgent.app.prsUnreadAbout.${why}`, { names })}</Note>;
      })}
      {list.open.length > 0 ? <Lines rows={list.open} testId="coding-prs-open" />
        // "None" is said only when every repository has answered.
        : list.unread.length === 0 && <State icon="merge" title={t(list.repos > 0 ? "codingAgent.app.prsNone" : "codingAgent.app.prsNoRepo")} testId="coding-prs-none">{t(list.repos > 0 ? "codingAgent.app.prsNoneAbout" : "codingAgent.app.prsNoRepoAbout")}</State>}
      {list.cut.length > 0 && <Note live={false} testId="coding-prs-cut">{t("codingAgent.app.prsCut", { names: list.cut.join(", ") })}</Note>}
      {list.merged.length > 0 && <Fold bare icon="merge" title={t("codingAgent.app.prsMerged", { n: list.merged.length })} testId="coding-prs-merged" buttonTestId="coding-prs-merged-open"><Lines rows={list.merged} testId="coding-prs-merged-list" /></Fold>}
    </div>
  );
}
