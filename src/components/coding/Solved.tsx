"use client";

import { useEffect, useRef, useState } from "react";
import type { HelpRound } from "@/lib/coding-help-rounds";
import { useT } from "@/lib/i18n";
import { timeAgo } from "../clawkeep-ui";
import { Button, Icon, Note, Section, State, Status, Tag, type Tone } from "../kit";
import { helpLog, projectOfRun, projectOfTeam, type Helped, type Work } from "./groups";
import type { Run, TeamView } from "./model";
import { Counted, Questions } from "./Overview";
import { isBoxOwn, runTitle, workName, type App } from "./parts";

/** How it stands: a sign, a word and its colour, never the colour alone. */
const ENDS: Record<Helped["ended"], { icon: string; says: string; tone?: Tone }> = {
  solved: { icon: "check_circle", says: "codingAgent.app.endSolved", tone: "good" },
  working: { icon: "pending", says: "codingAgent.app.atWork", tone: "busy" },
  open: { icon: "error", says: "codingAgent.decisions.stillOpen", tone: "warn" },
  owner: { icon: "person", says: "codingAgent.app.endOwner", tone: "warn" },
  stopped: { icon: "stop_circle", says: "codingAgent.statusStopped" },
  merged: { icon: "merge", says: "codingAgent.prMerged", tone: "good" },
};
const ENDED: Record<HelpRound["outcome"], Helped["ended"]> = { working: "working", cleared: "solved", open: "open", owner: "owner" };

/** Longer than this, what the assistant said is cut to its first lines until it is asked for. */
const LONG = 220;

/** One time it was helped: what was wrong, and what the assistant did, in its own words. */
function Words({ round }: { round: HelpRound }) {
  const { t } = useT();
  const [whole, setWhole] = useState(false);
  const long = round.guidance.length > LONG || round.guidance.split("\n").length > 3;
  return (
    <blockquote className="co-words">
      {round.open && <><span className="k-small">{t("codingAgent.app.wasWrong")}</span><span>{round.open}</span></>}
      {round.guidance && <>
        <span className="k-small">{t("codingAgent.app.assistantDid")}</span>
        <span className={long && !whole ? "co-clamp" : undefined} data-testid="coding-solved-did">{round.guidance}</span>
        {long && <span className="co-refs"><Button small kind="quiet" aria-expanded={whole} onClick={() => setWhole((v) => !v)} testId="coding-solved-whole">{t(whole ? "codingAgent.app.lessText" : "codingAgent.app.wholeText")}</Button></span>}
      </>}
    </blockquote>
  );
}

/** One task that got stuck: which, how it stands, the last time it was helped, and the times before that one press away. */
function Entry({ app, work, entry }: { app: App; work: Work; entry: Helped }) {
  const { t } = useT();
  const { item, rounds, hard } = entry, end = ENDS[hard && entry.ended === "owner" ? "open" : entry.ended];
  const last = rounds[rounds.length - 1], before = rounds.slice(0, -1).reverse(), run = item.kind === "run";
  const where = (run ? projectOfRun(item.run, work) : projectOfTeam(item.team, work.projects))?.name;
  const about = run ? !isBoxOwn(item.run) && item.run.subtitle : item.team.subtitle;
  return (
    <li className="co-ask" data-testid="coding-solved-entry" data-item={item.id} data-ended={entry.ended} data-hard={hard ? "" : undefined}>
      <Icon name={hard ? "warning" : end.icon} />
      <div>
        <strong>{run ? runTitle(t, item.run, work.runs, 80) : workName(t, item.team, 80)}</strong>
        {about && <span className="co-about co-gist" data-testid="coding-solved-about">{about}</span>}
        <span className="co-from">
          {hard && <Tag tone="warn">{t("codingAgent.app.hardTag")}</Tag>}
          <Status tone={end.tone}>{t(end.says)}</Status>
          <span className="k-small">{where && <>{where} · </>}{timeAgo(last.at, t)}</span>
        </span>
        <Words round={last} />
        {before.length > 0 && (
          <details className="co-detail" open={hard} data-testid="coding-solved-before">
            <summary>{t("codingAgent.app.triedBefore", { n: before.length })}</summary>
            {before.map((round) => <section key={round.at}><p className="k-small">{timeAgo(round.at, t)} · {t(ENDS[ENDED[round.outcome]].says)}</p><Words round={round} /></section>)}
          </details>
        )}
        <div className="co-refs"><Button kind="quiet" small icon={run ? "smart_toy" : "groups"} onClick={() => (run ? app.p.showRun(item.id) : app.p.showTeam(item.id))} testId="coding-solved-open">{t(run ? "codingAgent.app.openTask" : "codingAgent.app.openTeam")}</Button></div>
      </div>
    </li>
  );
}

/** How many of them the route sends at a time (its own most). */
const OLDER_PAGE = 50;

/** Every page of one list. `whole` is false when a page could not be read: `list` is what came before it. */
async function readHelped<T extends { id: string }>(path: string, name: string, signal: AbortSignal): Promise<{ list: T[]; whole: boolean }> {
  // By id: a list that grows between two pages sends its last one again.
  const found = new Map<string, T>();
  try {
    // The teams come all at once, with no total: one time round.
    for (let from = 0, total = 1; from < total; from += OLDER_PAGE) {
      const res = await fetch(`/setup-api/coding-agent/${path}${from ? `&offset=${from}` : ""}`, { cache: "no-store", signal });
      const data = res.ok ? await res.json() as Record<string, unknown> : {}, list = data[name] as T[];
      if (!Array.isArray(list)) throw new Error(name);
      for (const x of list) found.set(x.id, x);
      total = Number(data.total ?? 0);
    }
    return { list: [...found.values()], whole: true };
  } catch {
    return { list: [...found.values()], whole: false };
  }
}

/**
 * What was helped and is not in the runs and teams the app holds: all of it, as this
 * page opens, and again when a helped one comes to the app's lists or leaves them, or a
 * question about one is answered (`held`), or its copy here would stay as it was. A whole
 * read takes the place of the one before it. Null: not read yet.
 */
function useOlderHelped(held: string) {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [teams, setTeams] = useState<TeamView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    const stop = new AbortController();
    void (async () => {
      const [r, x] = await Promise.all([
        readHelped<Run>(`runs?history=1&helped=1&limit=${OLDER_PAGE}`, "runs", stop.signal),
        readHelped<TeamView>("team?helped=1&slim=1", "teams", stop.signal),
      ]);
      if (stop.signal.aborted) return;
      // Not whole: what was there stays, and the page says so.
      setRuns((had) => (r.whole ? r.list : had ?? (r.list.length ? r.list : null)));
      setTeams((had) => (x.whole ? x.list : had));
      setFailed(!r.whole || !x.whole);
    })();
    return () => { stop.abort(); };
  }, [held, tries]);
  return { runs, teams, failed, again: () => setTries((n) => n + 1) };
}

/** One of each id, the first in the list. */
const firstOfEach = <T extends { id: string }>(list: readonly T[]) => [...new Map([...list].reverse().map((x) => [x.id, x])).values()];

/**
 * What the assistant solved, over all projects: the hard tasks on top, what needs
 * the owner, and the log, the one helped last first. A task stands here once.
 */
export default function Solved({ app, work }: { app: App; work: Work }) {
  const { t } = useT();
  const { c } = app, { load } = c;
  // An answer changes its task, and with nothing at work the app reads no task again by itself.
  const answers = c.decisionsRead === "ok" ? c.decisions.map((d) => `${d.id}:${d.status}:${d.outcome?.at ?? ""}`).join() : null, seen = useRef(answers);
  useEffect(() => {
    if (answers === null || answers === seen.current) return;
    if (seen.current !== null) void load();
    seen.current = answers;
  }, [answers, load]);
  const older = useOlderHelped([...[...c.runs, ...c.teams].filter((x) => x.helpRounds?.length).map((x) => x.id), answers].join());
  // The newer word first: what the app reads again and again, what this page read, and the older runs opened before.
  const all: Work = { ...work, runs: firstOfEach([...c.runs, ...(older.runs ?? []), ...work.runs]), teams: firstOfEach([...work.teams, ...(older.teams ?? [])]) };
  // An empty list that was never read does not say that nobody is asked.
  const log = helpLog({ ...all, decisions: c.decisionsRead === "ok" || c.decisions.length > 0 ? c.decisions : null }), hard = log.filter((x) => x.hard), rest = log.filter((x) => !x.hard);
  const lines = (entries: Helped[]) => <ul className="co-jobs">{entries.map((entry) => <Entry key={entry.item.id} app={app} work={all} entry={entry} />)}</ul>;
  // "Nothing" is said only of what was read.
  const nothing = log.length === 0 && older.runs !== null && older.teams !== null && c.decisionsRead === "ok" && !c.decisions.some((d) => d.status === "open");
  return (
    <div className="co-page" data-testid="coding-solved">
      {older.failed && <Note tone="warn" title={t("codingAgent.history.loadFailed")} testId="coding-solved-unread" action={<Button small onClick={older.again} testId="coding-solved-retry">{t("codingAgent.decisions.retry")}</Button>} />}
      {hard.length > 0 && <Section title={<Counted name={t("codingAgent.app.hard")} n={hard.length} />} about={t("codingAgent.app.hardAbout")} testId="coding-solved-hard">{lines(hard)}</Section>}
      <Questions app={app} decisions={c.decisions}>
        {rest.length > 0 ? <Section title={t("codingAgent.app.solvedLog")} testId="coding-solved-log">{lines(rest)}</Section>
          : nothing && <State icon="task_alt" title={t("codingAgent.app.solvedNone")} testId="coding-solved-none" />}
      </Questions>
    </div>
  );
}
