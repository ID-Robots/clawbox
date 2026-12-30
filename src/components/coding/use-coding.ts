"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { boxNowMs, noteBoxClock } from "@/lib/box-clock";
import { readCodingStarts, runRecordStartStep, START_POLL_MS, teamStartStep, type CodingStartView } from "@/lib/coding-start-phase";
import { samePlainData } from "@/lib/same-plain-data";
import { isLive } from "@/lib/coding-agent-status";
import { isPrPending } from "@/lib/coding-pr-state";
import type { DecisionEntry } from "@/lib/coding-decision-state";
import { mergeSlimRuns, mergeSlimTeams, runsSettledSinceHeld, teamsSettledSinceHeld } from "@/lib/coding-agent-slim";
import { onCodingAgentChanged, onCodingDecisionChanged, onCodingRunStarted, onCodingTeamChanged } from "@/lib/ui-events";
import { monotonicNow } from "@/lib/visible-interval";
import { DECISIONS_ROUTE, readDecisionList, readDecisionNames } from "../CodingDecisionInbox";
import { isTeamActive, type TeamView } from "../CodingTeamPage";
import type { GitHubState } from "./settings-types";
import { GITHUB_LIVE_POLL_MS, NOW_IDLE_TICK_MS, NOW_LIVE_TICK_MS, POLL_MS, TIMED_READ_DEADLINE_MS, type AppStatus, type Project, type Run } from "./model";

/** The reads `load()` makes. */
type Reader = "status" | "runs" | "github" | "projects" | "teams" | "decisions";

/** Everything the app knows of the box, and how it is kept fresh: moved here whole from CodingAgentApp (TASK-3907). */
export function useCoding() {
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  // The starts on their way and the ones refused: the runs list's `starting`.
  const [starts, setStarts] = useState<CodingStartView[]>([]);
  /** The recent coding teams, newest first — what home's Now cards and the Team page draw. */
  const [teams, setTeams] = useState<TeamView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [github, setGithub] = useState<GitHubState | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  /** The project folder the list was read from; null until one is set. */
  const [projectsDir, setProjectsDir] = useState<string | null>(null);
  /** The decision inbox (src/lib/coding-decisions.ts): open entries first, as the route lists them. */
  const [decisions, setDecisions] = useState<DecisionEntry[]>([]);
  /** What the open ones' runs and teams are called: `runs` and `teams` hold only the newest. */
  const [decisionNames, setDecisionNames] = useState<ReturnType<typeof readDecisionNames>>({});
  /** How the last read of the inbox went: "none waiting" is said only after one that worked. */
  const [decisionsRead, setDecisionsRead] = useState<"pending" | "ok" | "failed">("pending");
  // Whether the signed-in user may answer, as the decisions route says (see readDecisions).
  const [canAnswer, setCanAnswer] = useState(true);
  /** The last read of the box itself failed: what is on screen may be old, or there is nothing yet. */
  const [unread, setUnread] = useState(false);

  /** Reads still on their way, by reader — what a tick of the live poll checks before starting another. */
  const readsOut = useRef<Record<Reader, number>>({ status: 0, runs: 0, github: 0, projects: 0, teams: 0, decisions: 0 });
  // What the window holds, for a tick to compare its slim answer against: a
  // run or a team that settled since the last read has final text the slim
  // record does not carry, and the tick asks for a whole read at once.
  const runsRef = useRef<Run[]>([]);
  const teamsRef = useRef<TeamView[]>([]);
  useEffect(() => { runsRef.current = runs; }, [runs]);
  useEffect(() => { teamsRef.current = teams; }, [teams]);
  const settleReadDue = useRef(false);
  /** Bumped by a tick that saw something settle; the effect below answers it with a whole read. */
  const [settleReadAsked, setSettleReadAsked] = useState(0);
  /** When the GitHub read was last started, by any caller, on `monotonicNow()`'s clock. */
  const githubAskedAt = useRef(Number.NEGATIVE_INFINITY);

  /**
   * `tick` is the live poll's clock (every POLL_MS while a run works). A tick
   * starts no reader whose previous read is still on its way — on a busy box,
   * or with github.com not answering (`gh` waits up to a minute), the reads
   * used to pile up a dozen deep — and asks GitHub only every
   * GITHUB_LIVE_POLL_MS. Every other caller (mount, focus, Settings saving, an
   * action's own re-read, the read after a run settles) reads all four, as
   * it always did.
   */
  /** The decision inbox, open and closed — its own reader, for load() and for the ring's word that an entry moved. */
  // Reads applied in the order they were ISSUED: an older read landing after a
  // newer one's list never puts its older list back.
  const decisionReads = useRef({ issued: 0, applied: 0 });
  // And a read that left before a refused answer does not give the buttons back.
  const answerRefusals = useRef(0);
  const answerRefused = useCallback(() => { answerRefusals.current += 1; setCanAnswer(false); }, []);
  const readDecisions = useCallback(() => {
    const seq = ++decisionReads.current.issued;
    const refusals = answerRefusals.current;
    const stale = () => seq < decisionReads.current.applied;
    return fetch(`${DECISIONS_ROUTE}?status=all`, { cache: "no-store" }).then(async (r) => {
      if (!r.ok) { if (!stale()) setDecisionsRead("failed"); return; }
      const data = await r.json().catch(() => null) as { decisions?: unknown; names?: unknown; canAnswer?: unknown } | null;
      if (!Array.isArray(data?.decisions)) { if (!stale()) setDecisionsRead("failed"); return; }
      if (stale()) return;
      decisionReads.current.applied = seq;
      if (refusals === answerRefusals.current) setCanAnswer(data.canAnswer !== false);
      const next = readDecisionList(data.decisions);
      setDecisions((prev) => (samePlainData(prev, next) ? prev : next));
      const names = readDecisionNames(data.names);
      setDecisionNames((prev) => (samePlainData(prev, names) ? prev : names));
      setDecisionsRead("ok");
    }, () => { if (!stale()) setDecisionsRead("failed"); });
  }, []);

  const load = useCallback(async ({ tick = false }: { tick?: boolean } = {}) => {
    const out = readsOut.current;
    const read = (name: Reader, go: () => Promise<void>): Promise<void> => {
      if (tick && out[name] > 0) return Promise.resolve();
      out[name] += 1;
      return go().finally(() => { out[name] -= 1; });
    };
    // Four reads, each APPLIED AS IT LANDS rather than all four together:
    // the projects read costs the device a `git log` per project and, on a
    // busy box (a run going, a build), takes seconds — and while the four
    // were awaited as one, the run page kept saying RUNNING for that long
    // after Pause or Stop had answered (the sweep of 2026-09-07). The runs
    // and the status are what an action's feedback needs, so they must not
    // wait for the slowest reader.
    const status = read("status", () => {
      const sentAt = Date.now();
      // A tick's read has a deadline (TIMED_READ_DEADLINE_MS); given up, it
      // changes nothing on screen, and `read` lets the next tick ask again.
      const abort = tick ? new AbortController() : null;
      const deadline = abort ? setTimeout(() => abort.abort(), TIMED_READ_DEADLINE_MS) : undefined;
      return fetch("/setup-api/coding-agent/status", { cache: "no-store", ...(abort ? { signal: abort.signal } : {}) }).then(async (s) => {
        // The window's "N ago"s and run clocks are the box's (src/lib/box-clock.ts),
        // and on its own page this is the read that says what that clock reads.
        noteBoxClock(s, sentAt);
        if (!s.ok) throw new Error("status");
        const next = await s.json() as AppStatus;
        if (abort?.signal.aborted) return;
        setStatus(next);
        setUnread(false);
      }).catch((err: unknown) => { if (!abort?.signal.aborted) throw err; })
        .finally(() => clearTimeout(deadline));
    });
    // A tick reads the settled runs SLIM — their progress lines and result
    // text emptied on the box (`?slim=1`, src/lib/coding-agent-slim.ts) —
    // and merges what comes back over the full records this window holds
    // from its mount read; a settled run's text never changes, and sending
    // it every 5 s was most of a 337 KB tick. The other callers read whole,
    // which is also what fills a run that settled between two ticks.
    const runs = read("runs", () => fetch(`/setup-api/coding-agent/runs?limit=30&artifacts=1${tick ? "&slim=1" : ""}`, { cache: "no-store" }).then(async (r) => {
      if (!r.ok) return;
      const data = await r.json() as { runs?: Run[]; starting?: unknown };
      const next = Array.isArray(data.runs) ? data.runs : [];
      if (tick && runsSettledSinceHeld(runsRef.current, next).length > 0) settleReadDue.current = true;
      setRuns((prev) => (tick ? mergeSlimRuns(prev, next) : next));
      // The starts on their way and the ones refused (src/lib/coding-start-phase.ts):
      // Now's "Starting…" rows, until each start's record is in `runs`.
      const listed = new Set(next.map((run) => run.id));
      const nextStarts = readCodingStarts(data.starting).filter((start) => !listed.has(start.id));
      setStarts((prev) => (samePlainData(prev, nextStarts) ? prev : nextStarts));
    }));
    const githubDue = !tick || monotonicNow() - githubAskedAt.current >= GITHUB_LIVE_POLL_MS;
    const github = !githubDue ? Promise.resolve() : read("github", () => {
      githubAskedAt.current = monotonicNow();
      return fetch("/setup-api/coding-agent/git", { cache: "no-store" }).then(async (g) => {
        if (g.ok) setGithub(await g.json() as GitHubState);
      });
    });
    // Read on the same cadence as the runs: a row's live dot, the icon a run
    // draws in its first seconds and a folder a run has just started in all
    // come from it. The `git log` per project it used to cost every time is
    // answered from the box's memory while the project's HEAD has not moved
    // (`lastCommit` in coding-git.ts).
    const projects = read("projects", () => fetch("/setup-api/coding-agent/projects", { cache: "no-store" }).then(async (p) => {
      if (!p.ok) return;
      const data = await p.json() as { directory?: string | null; projects?: Project[] };
      setProjects(Array.isArray(data.projects) ? data.projects : []);
      setProjectsDir(typeof data.directory === "string" ? data.directory : null);
    }));
    // The teams, on the runs' own beat: home's Now cards and the Team page
    // are drawn from them, and a chart must move with the runs it shows. One
    // list read; the Team page asks by id only for a board this list lacks.
    // Slim on a tick like the runs: a settled board's log and its tasks'
    // text were two thirds of a 694 KB read, for teams done days before.
    const teamsRead = read("teams", () => fetch(`/setup-api/coding-agent/team${tick ? "?slim=1" : ""}`, { cache: "no-store" }).then(async (r) => {
      if (!r.ok) return;
      const data = await r.json().catch(() => null) as { teams?: TeamView[] } | null;
      const next = data?.teams;
      if (!Array.isArray(next)) return;
      if (tick && teamsSettledSinceHeld(teamsRef.current, next).length > 0) settleReadDue.current = true;
      setTeams((prev) => (tick ? mergeSlimTeams(prev, next) : next));
    }));
    // What waits on the owner: the header's count and the inbox face. On the
    // runs' beat while one works (a review loop ends in an entry); an idle
    // window hears of a new one off the ring (onCodingDecisionChanged below).
    const decisionsRead = read("decisions", readDecisions);
    try {
      // The status read is the one whose failure is the page's failure; the
      // others fail quietly, as they always did.
      const [statusOutcome] = await Promise.allSettled([status, runs, github, projects, teamsRead, decisionsRead]);
      if (statusOutcome.status === "rejected") throw statusOutcome.reason;
    } catch {
      setUnread(true);
    } finally {
      setLoading(false);
    }
    // A tick that saw a run or a team settle reads everything whole at once
    // (not a tick, so nothing slim): the record's final text, the folder's
    // new commit, the follow-up run. The poll's own settle read (below) only
    // comes when the LAST live thing settles. Asked through state rather
    // than a call: this function cannot name itself inside its own body.
    if (tick && settleReadDue.current) {
      settleReadDue.current = false;
      setSettleReadAsked((n) => n + 1);
    }
  }, [readDecisions]);

  useEffect(() => { void (async () => { await load(); })(); }, [load]);
  useEffect(() => { if (settleReadAsked > 0) void (async () => { await load(); })(); }, [settleReadAsked, load]);

  // The settings live in another window now. Re-read the box when Settings
  // says it saved something — the chip, the checklist and a run's Backup
  // button all follow the switch and the GitHub account — and when this tab
  // comes back into view, which is how a phone returns from /app/settings.
  // And when a run or a team begins anywhere — the chat, the MCP, another
  // device: the desktop hears it off the notice ring the run and team routes
  // write the moment a start arrives. An open window with nothing live has
  // no poll of its own, and used to show a run the chat had started only
  // when it was next shown or reopened.
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === "visible") void load(); };
    const off = onCodingAgentChanged(() => { void load(); });
    const offRun = onCodingRunStarted(() => { void load({ tick: true }); });
    const offTeam = onCodingTeamChanged(() => { void load({ tick: true }); });
    const offDecision = onCodingDecisionChanged(() => { void readDecisions().catch(() => {}); });
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      off();
      offRun();
      offTeam();
      offDecision();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, readDecisions]);

  /** Just the GitHub half of `load()`, for the moment a backup is refused:
   *  a 503 usually means the probe would answer differently now, and
   *  re-running the whole load would overwrite the run list for no reason. */
  const loadGithub = useCallback(async () => {
    githubAskedAt.current = monotonicNow();
    try {
      const g = await fetch("/setup-api/coding-agent/git", { cache: "no-store" });
      if (g.ok) setGithub(await g.json() as GitHubState);
    } catch {
      // A failed re-probe is not new information. Leave the buttons alone.
    }
  }, []);

  // A running run changes every few seconds; nothing else here does. One
  // more read after the last live run settles: the runner writes the settled
  // record BEFORE it commits the work and starts the automatic review pass,
  // so the poll that saw the finish saw a folder with no new commit and no
  // follow-up run — and would otherwise have been the last.
  // Live OR waiting on GitHub Actions. The CI wait begins exactly when the run
  // stops being live, so a gate on isLive alone would stop polling at the
  // moment the checks chip starts changing — it would freeze at whatever the
  // last poll happened to see, clock included.
  // A team at work counts too: between one of its runs settling and the next
  // starting it has no live run, and its chart must not freeze in the gap.
  // A start on its way counts as well: its record lands within seconds.
  const anyStarting = starts.some((x) => x.failedAt === null)
    || runs.some((r) => runRecordStartStep(r) !== null)
    || teams.some((x) => { const step = teamStartStep(x); return step === "planner_starting" || step === "worker_starting"; });
  // A run in its finish steps too: its record turns `completed` within minutes. And one whose checker has yet to start.
  const anyRunning = anyStarting || runs.some((r) => isLive(r.status) || r.status === "finishing" || r.chainOpen || isPrPending(r.pr)) || teams.some((x) => isTeamActive(x.status));
  // Only a LIVE run moves a progress bar or occupies the harness; a PR waiting
  // on Actions does neither, so the clock and the harness gate read this one —
  // a CI wait can last many minutes, and a re-render a second for nothing is
  // the kind of idle CPU work this box cannot spare.
  const anyLive = runs.some((r) => isLive(r.status));
  const sawRunning = useRef(false);
  useEffect(() => {
    if (anyRunning) {
      sawRunning.current = true;
      const id = setInterval(() => {
        // A page nobody can see reads nothing on the clock: coming back into
        // view is a full read of its own (the visibility effect above).
        if (document.visibilityState === "hidden") return;
        void load({ tick: true });
      }, anyStarting ? START_POLL_MS : POLL_MS);
      return () => clearInterval(id);
    }
    if (!sawRunning.current) return;
    sawRunning.current = false;
    const id = setTimeout(() => { void load(); }, POLL_MS);
    return () => clearTimeout(id);
  }, [anyRunning, anyStarting, load]);
  // A trial ClawBox whose ClawBox AI is still coming with its claim
  // (TASK-3379): the token lands within a minute and nothing else re-reads
  // an idle window, so the "setting up" line would stay for as long as the
  // window is open. Read on the live poll's beat until the flag is gone; a
  // hidden page waits for its visible edge. No flag (every physical box), no timer.
  const clawaiPending = status?.readiness?.clawaiPending === true;
  // The same beat while the box installs a missing `claude` again by itself
  // (TASK-3412): about a minute, and the line goes once it is back.
  const claudeInstalling = status?.readiness?.claudeRepair?.state === "installing";
  useEffect(() => {
    if (!clawaiPending && !claudeInstalling) return;
    const id = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void load({ tick: true });
    }, POLL_MS);
    return () => clearInterval(id);
  }, [clawaiPending, claudeInstalling, load]);
  // After a failed attempt the box tries again on the first status read past
  // `retryAt`, and nothing else reads an idle window: one read then, a beat
  // late, on the box's clock (`retryAt` is the box's time). Each answer
  // re-arms it, so what is left of a skew is waited out a beat at a time; a
  // hidden page reads nothing and waits for its visible edge. A read that
  // fails changes nothing and so re-arms nothing, that edge's read included:
  // the beat goes on, hidden or not, until an answer replaces `claudeRepair`
  // and this effect's cleanup clears that timer.
  const claudeRepair = status?.readiness?.claudeRepair;
  useEffect(() => {
    if (claudeRepair?.state !== "failed") return;
    let id: ReturnType<typeof setTimeout>;
    const read = () => {
      id = setTimeout(read, POLL_MS);
      if (document.visibilityState === "hidden") return;
      void load({ tick: true });
    };
    id = setTimeout(read, Math.max(claudeRepair.retryAt - boxNowMs(), 0) + POLL_MS);
    return () => clearTimeout(id);
  }, [claudeRepair, load]);
  // The clock the progress estimate reads. Held in state, ticking once a
  // second while a run is live (as the activity pill does), so the bar
  // moves between polls and render stays pure — a Date.now() in render
  // would freeze the bar for five seconds at a time.
  //
  // It keeps ticking while NOTHING is live too, once a minute, because it is
  // also what re-renders the "N minutes ago" labels (a project's last commit,
  // a run's "started"/"updated"): `timeAgo` reads the time when the page is
  // drawn, so a page nothing redraws says "just now" an hour later. The
  // desktop's own renders — its clock every minute, the pairing poll — used
  // to redraw this window as a side effect; its windows are memoised now, so
  // this app has to keep its own time. A minute is the labels' own grain.
  //
  // Stopped while the page is hidden (a phone with the desktop in a
  // background tab draws nothing), and set at once on the way back so the
  // first frame the owner sees is current rather than up to a minute old.
  // The same on the box's own screen, which can be hidden too — the kiosk's
  // desktop tab while the owner is on another of its tabs, a minimised monitor
  // session window: a clock nobody can see needs no ticks, and the visible
  // edge sets it at once. The live poll's reads above wait there likewise,
  // and for the same reason need no exemption: the visible edge re-reads all
  // four, and nothing they bring acts on the screen while it is away.
  //
  // The box's clock (src/lib/box-clock.ts), as every time it is held against
  // is: off the browser's, a laptop a minute behind the box started each run
  // a minute late and called a commit just made "in the future".
  const [now, setNow] = useState(() => boxNowMs());
  useEffect(() => {
    // A start on its way ticks by the second too: Now's "Starting…" row shows its clock.
    const every = anyLive || anyStarting ? NOW_LIVE_TICK_MS : NOW_IDLE_TICK_MS;
    let id: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (id === null) id = setInterval(() => setNow(boxNowMs()), every);
    };
    const stop = () => {
      if (id !== null) clearInterval(id);
      id = null;
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        stop();
        return;
      }
      setNow(boxNowMs());
      start();
    };
    if (document.visibilityState !== "hidden") start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [anyLive, anyStarting]);


  return {
    status, runs, starts, teams, loading, busy, setBusy, unread, github, projects, setProjects, projectsDir,
    decisions, setDecisions, decisionNames, decisionsRead, canAnswer, answerRefused, readDecisions, load, loadGithub, now, claudeInstalling, anyRunning,
  };
}
export type Coding = ReturnType<typeof useCoding>;
