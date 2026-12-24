"use client";

import { isSettled } from "@/lib/coding-agent-status";
import { useT } from "@/lib/i18n";
import { PageHeader } from "../kit";
import { isTeamActive } from "../CodingTeamPage";
import History from "./History";
import type { App } from "./parts";

/** Finished: everything that has an outcome, newest first. */
export default function Finished({ app }: { app: App }) {
  const { t } = useT();
  const { c, older } = app;
  const runs = [...c.runs, ...older.older.filter((o) => !c.runs.some((r) => r.id === o.id))].filter((r) => isSettled(r.status));
  return (
    <>
      <PageHeader title={t("codingAgent.app.finished")} about={t("codingAgent.app.finishedAbout")} />
      <History app={app} find project={null} runs={runs} teams={c.teams.filter((x) => !isTeamActive(x.status) && x.status !== "queued")} />
    </>
  );
}
