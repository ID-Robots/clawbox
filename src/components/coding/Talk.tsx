"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { TokenUse } from "@/lib/coding-agent";
import { isLive } from "@/lib/coding-agent-status";
import { shapeNameKey, shapeOf, type ShapeSource } from "@/lib/coding-agent-shape";
import { revokePreviews } from "@/lib/chat-attachments";
import { MAX_RUN_MESSAGE_CHARS } from "@/lib/coding-run-messages";
import { buildProjectQuestionPrompt } from "@/lib/coding-project-prompts";
import { useT } from "@/lib/i18n";
import { dispatchChatMessage } from "@/lib/ui-events";
import CodingAgentDiagram, { AgentsMark, type DiagramSource } from "../CodingAgentDiagram";
import { isTeamActive, type TeamView } from "../CodingTeamPage";
import { Button, Buttons, Icon, Menu, Pad, Select, State, Tag } from "../kit";
import { aboutJob, askedAbout, changeDesk, deskOf, isBig, isQuestion, keepPlace, newKey, planBack, turnsOf, useDesk, type Desk, type Plan, type Said as Spoken, type Turn, type Way } from "./desk";
import { itemOfDecision, teamOfRun, type Groups, type Item, type Work } from "./groups";
import type { Project, Run } from "./model";
import { tokens } from "./model";
import { assistantOf, Crab, isBoxOwn, Job, RunStatus, runTitle, SaidBy, shapeName, TeamStatus, workName, type App } from "./parts";
import { addPictures, dropPicture } from "./pictures";
import Standing from "./Standing";
import { deliveryOf, memberName, membersAtWork, refusalOf } from "./Tell";
import { targetOf, type Trouble } from "./use-actions";

/** How many jobs the talk shows before "Earlier". */
const PAGE = 12;

/**
 * A project's conversation: what was asked here, what came of it, and the box
 * the next thing is written in. What Send will do stands under the words before
 * it is pressed: a job for one agent or for a team, a word to the one at work, or
 * an answer from what the project's own records say.
 */
export default function Talk({ app, project, here, groups, hidden, onOpen }: { app: App; project: Project; here: Work; groups: Groups; /** Narrow, with the pane in front: kept, not drawn. */ hidden: boolean; onOpen: (item: Item) => void }) {
  const { t } = useT();
  const desk = useDesk(project.directory);
  const [shown, setShown] = useState(PAGE);
  const log = useRef<HTMLDivElement>(null);
  const all = [...app.c.runs, ...app.older.older];
  const items: Item[] = [
    ...here.runs.filter((run) => !isBoxOwn(run) && !run.team && !teamOfRun(run, here.teams)).map((run): Item => ({ kind: "run", id: run.id, run })),
    ...here.teams.map((team): Item => ({ kind: "team", id: team.id, team })),
  ];
  const turns = turnsOf(items, desk.said, (run, team) => (team ? memberTitle(t, team, run) : runTitle(t, run, all, 80)), here.runs);
  const waits = new Set(groups.waiting.map((d) => itemOfDecision(d, { runs: all, teams: app.c.teams })?.id));
  const jobs = turns.filter((turn) => turn.who === "box").length;
  // Cut before the oldest job still shown, with what was asked for it.
  let from = 0;
  if (jobs > shown) {
    let left = shown;
    from = turns.length;
    while (left > 0) { from -= 1; if (turns[from].who === "box") left -= 1; }
    if (from > 0 && turns[from - 1].who === "you") from -= 1;
  }

  // Open on the newest, and with it while it is in sight; left somewhere else, that is where it opens again.
  const last = turns[turns.length - 1]?.key, plan = desk.plan !== null;
  useLayoutEffect(() => {
    const el = log.current;
    if (!el || hidden) return;
    const put = () => { const to = deskOf(project.directory).at; el.scrollTop = to ?? el.scrollHeight; };
    put();
    if (typeof ResizeObserver === "undefined") return;
    // A chart finds its size a moment later.
    const watch = new ResizeObserver(() => { if (deskOf(project.directory).at === null) put(); });
    for (const child of el.children) watch.observe(child);
    return () => watch.disconnect();
  }, [project.directory, hidden, last, plan]);
  const scrolled = () => {
    const el = log.current;
    if (!el || hidden || el.clientHeight === 0) return;
    const to = el.scrollHeight - el.scrollTop - el.clientHeight < 40 ? null : el.scrollTop;
    keepPlace(project.directory, to);
  };

  return (
    <section className="co-talk" aria-label={t("codingAgent.app.conversation")} hidden={hidden} data-testid="coding-talk">
      <div className="co-talk-notes"><Standing app={app} /></div>
      <div className="co-turns" role="log" aria-label={t("codingAgent.app.conversation")} aria-relevant="additions" tabIndex={0} ref={log} onScroll={scrolled} data-testid="coding-talk-log">
        {from > 0 && <div className="co-earlier"><Button small kind="quiet" icon="history" onClick={() => { changeDesk(project.directory, { at: log.current?.scrollTop ?? null }); setShown((n) => n + PAGE); }} testId="coding-talk-earlier">{t("codingAgent.app.earlier")}</Button></div>}
        {turns.length === 0 && !desk.plan && <State icon="forum" title={t("codingAgent.app.talkEmpty")} testId="coding-talk-empty">{t("codingAgent.app.talkEmptyAbout")}</State>}
        {turns.slice(from).map((turn) => <Said key={turn.key} app={app} turn={turn} project={project} waits={turn.who === "box" && Boolean(turn.item && waits.has(turn.item.id))} onOpen={onOpen} />)}
        {desk.plan && <PlanCard key={desk.plan.text} app={app} project={project} plan={desk.plan} />}
      </div>
      <Write app={app} project={project} here={here} groups={groups} desk={desk} />
    </section>
  );
}

// ── What was said ──

function Said({ app, project, turn, waits, onOpen }: { app: App; project: Project; turn: Turn; waits: boolean; onOpen: (item: Item) => void }) {
  const { t } = useT();
  const [whole, setWhole] = useState(false);
  if (turn.who !== "box") {
    // A brief of a page long is read on its job's own page; here it is its first lines.
    const long = turn.text.length > 420, text = long && !whole ? `${turn.text.slice(0, 400).trimEnd()}…` : turn.text;
    const to = turn.to && <span className="k-small">{t("codingAgent.app.toldTo", { task: turn.to })}{turn.unread && ` · ${t("codingAgent.app.toldWaits")}`}</span>;
    const more = long && <Button small kind="quiet" onClick={() => setWhole((v) => !v)} aria-expanded={whole}>{t(whole ? "codingAgent.artifactsShowFewer" : "codingAgent.app.wholeText")}</Button>;
    if (turn.who === "assistant") {
      return (
        <div className="co-its" role="group" aria-label={t("codingAgent.app.assistantSaid", { name: assistantOf(app) })} data-testid="coding-talk-assistant">
          <Crab />
          <div><SaidBy app={app} by={turn.by} />{to}<p>{text}</p>{more}</div>
        </div>
      );
    }
    return (
      <div className="co-you" data-testid="coding-talk-you">
        {to}
        <p><span className="k-sr">{t("codingAgent.app.youSaid")} </span>{text}</p>
        {more}
      </div>
    );
  }
  const { item } = turn;
  const says = turn.text ?? (item?.kind === "team" ? t(item.team.source === "owner" ? item.team.status === "queued" ? "codingAgent.app.queuedRun" : "codingAgent.app.startedTeam" : "codingAgent.app.askedTeam") : item ? t(item.run.source === "owner" ? item.run.status === "queued" ? "codingAgent.app.queuedRun" : "codingAgent.app.startedRun" : "codingAgent.app.askedRun") : "");
  return (
    <div className="co-boxsaid" data-testid={item ? `coding-talk-item-${item.id}` : "coding-talk-box"} data-bad={turn.bad ? "" : undefined}>
      <p>{turn.bad && <Icon name="error" />}{says}</p>
      {item && <ul className="k-plate co-jobs"><ItemLine app={app} item={item} waits={waits} onOpen={onOpen} /></ul>}
      {turn.asks && <PassOn app={app} project={project} question={turn.asks} />}
    </div>
  );
}

/** A job on one line of the talk: what is done about it is done where it opens. */
function ItemLine({ app, item, waits, onOpen }: { app: App; item: Item; waits: boolean; onOpen: (item: Item) => void }) {
  const { t } = useT();
  const all = [...app.c.runs, ...app.older.older];
  const source: ShapeSource<Run, TeamView> = item.kind === "run" ? { kind: "run", run: item.run, runs: all } : { kind: "team", team: item.team };
  return (
    <Job
      mark={<AgentsMark source={source} runOf={(id) => all.find((r) => r.id === id)} />} title={item.kind === "run" ? runTitle(t, item.run, all) : workName(t, item.team)} sub={item.kind === "team" ? item.team.subtitle : isBoxOwn(item.run) ? undefined : item.run.subtitle} says={shapeName(t, source)} openId={`coding-talk-open-${item.id}`} data={{ "data-item": item.id }}
      status={waits ? <Tag tone="warn">{t("codingAgent.app.waitsForYou")}</Tag> : item.kind === "run" ? <RunStatus run={item.run} /> : <TeamStatus team={item.team} />} onOpen={() => onOpen(item)}
    />
  );
}

/** What the records do not say: the assistant can be asked, or an agent sent to look. */
function PassOn({ app, project, question }: { app: App; project: Project; question: string }) {
  const { t } = useT();
  return (
    <Buttons>
      {app.ask && <Button small icon="chat" onClick={() => dispatchChatMessage(buildProjectQuestionPrompt({ name: project.name, directory: project.directory }, question))} testId="coding-talk-ask-chat">{t("codingAgent.app.askChat")}</Button>}
      <Button small kind="quiet" icon="smart_toy" onClick={() => changeDesk(project.directory, (desk) => ({ ...planBack(desk), plan: { text: question, pictures: [], as: "run" }, at: null }))} testId="coding-talk-ask-agent">{t("codingAgent.app.askAgent")}</Button>
    </Buttons>
  );
}

// ── Before a start ──

/** Can a job start here now: the agent is on, and has what it needs. */
const canStart = (app: App) => app.c.status !== null && app.c.status.enabled && app.c.status.readiness?.ready !== false;
/** How many jobs are ahead of a new one, when it would wait its turn. */
function ahead(app: App, project: Project, as: "run" | "team"): number {
  const { status, runs, teams } = app.c;
  if (as === "run") { const live = runs.filter((r) => isLive(r.status) && !r.team).length; return status?.maxParallelRuns && live >= status.maxParallelRuns ? live : 0; }
  const live = teams.filter((x) => isTeamActive(x.status));
  const mine = live.filter((x) => (x.copyOf ?? x.directory) === project.directory || (project.kind === "codeProject" && x.projectId === project.folder)).length;
  return status?.teamsAtOnce && live.length >= status.teamsAtOnce ? live.length : status?.teamsPerProject !== "multi" ? mine : 0;
}

/** Starts it and says so in the talk; refused, the talk says why, and the words are back in the box. */
async function begin(app: App, t: ReturnType<typeof useT>["t"], project: Project, plan: Plan): Promise<void> {
  const id = project.directory, words = newKey("said");
  const inputs = plan.pictures.map((picture) => picture.path).filter(Boolean);
  try {
    const made = plan.as === "team" ? await app.a.startTeam(targetOf(project), plan.text, inputs) : await app.a.startRun(targetOf(project), plan.text, inputs);
    revokePreviews(plan.pictures);
    // Its record says all this itself, once the list has it (`ref`).
    const says = t(made.queued ? "codingAgent.app.queuedRun" : plan.as === "team" ? "codingAgent.app.startedTeam" : "codingAgent.app.startedRun"), now = Date.now();
    changeDesk(id, (desk) => ({ at: null, said: [...desk.said, { key: words, at: now, who: "you", text: plan.text, ref: made.id }, { key: `${words}-box`, at: now, who: "box", text: says, ref: made.id }] }));
  } catch (err) {
    const { says, said } = err as Trouble, now = Date.now();
    changeDesk(id, (desk) => ({
      at: null, said: [...desk.said, { key: words, at: now, who: "you", text: plan.text }, { key: `${words}-box`, at: now, who: "box", bad: true, text: said && said !== says ? `${says} ${t("codingAgent.app.boxSaid", { said })}` : says }],
      ...planBack({ ...desk, plan }), ...(desk.text.trim() || desk.pictures.length ? {} : { way: plan.as }),
    }));
  }
}

/** What would happen, before it does: who works on it, drawn as planned, and the two ways on. */
function PlanCard({ app, project, plan }: { app: App; project: Project; plan: Plan }) {
  const { t } = useT();
  const { status } = app.c;
  const [busy, setBusy] = useState(false);
  const team = plan.as === "team";
  // As the settings stand: whether its work is checked after, and by whom, is known before it starts. A team's shape is its planner's to choose.
  const run = { id: "plan", task: plan.text, status: "draft" as const, startedAt: 0, completedAt: null, reviewPass: status?.reviewPass, acceptance: status?.acceptanceChecks === false ? null : { state: "drafting" } };
  const board = { id: "plan", goal: plan.text, projectId: null, directory: project.directory, status: "queued", plannerRunId: null, tasks: [], log: [], alerts: 0, error: null, createdAt: 0, updatedAt: 0 } satisfies TeamView;
  const source: DiagramSource = team ? { kind: "team", team: board } : { kind: "run", run };
  const shape = shapeOf(source), before = ahead(app, project, plan.as), over = plan.text.length - (status?.maxTaskChars ?? Infinity);
  const drop = () => changeDesk(project.directory, (desk) => ({ ...planBack(desk), plan: null }));
  const start = async () => { setBusy(true); changeDesk(project.directory, { plan: null }); await begin(app, t, project, plan); };
  return (
    <section className="k-plate co-plan-card" aria-label={t("codingAgent.app.plan")} data-testid="coding-plan" data-as={plan.as}>
      <Pad>
        <p className="co-plan-says">{plan.text.length > 300 ? `${plan.text.slice(0, 290).trimEnd()}…` : plan.text}</p>
        <div className="co-plan-chart" inert><CodingAgentDiagram source={source} onOpenRun={() => {}} compact figures={false} legend={false} testId="coding-plan-chart" /></div>
        <p><strong>{team ? t("codingAgent.app.team") : shape.id && t(shapeNameKey(shape.id))}</strong><span className="k-help">{team ? t("codingAgent.app.planTeam") : t(shape.why)}</span></p>
        {over > 0 && <p className="k-help" data-bad="">{t("codingAgent.app.instructionsOver", { n: over })}</p>}
        {before > 0 && <p className="k-help" data-testid="coding-plan-waits">{t("codingAgent.app.sayWaits", { n: before })}</p>}
        <Buttons>
          <Button kind="main" icon="play_arrow" busy={busy} disabled={!canStart(app) || over > 0} onClick={() => void start()} testId="coding-plan-start">{t("codingAgent.startDraft")}</Button>
          <Button onClick={() => changeDesk(project.directory, { plan: { ...plan, as: team ? "run" : "team" } })} testId="coding-plan-swap">{t(team ? "codingAgent.app.makeOne" : "codingAgent.app.makeTeam")}</Button>
          <Button kind="quiet" onClick={drop} testId="coding-plan-drop">{t("codingAgent.app.planDrop")}</Button>
        </Buttons>
      </Pad>
    </section>
  );
}

// ── The message box ──

/** A member of a team by name, where more than its team is spoken of. */
const memberTitle = (t: ReturnType<typeof useT>["t"], team: TeamView, run: Run) => `${workName(t, team, 40)}: ${memberName(t, team, run)}`;

/** The tokens of a project, as the box adds them up over every task it keeps, not only the ones listed here; null when it cannot be read. */
async function tokensOf(project: Project): Promise<number | null> {
  try {
    const res = await fetch("/setup-api/coding-agent/history?tokens=1", { cache: "no-store" });
    if (!res.ok) return null;
    const { projects } = await res.json() as TokenUse;
    return projects.find((row) => row.kind === project.kind && row.project === project.folder)?.tokens ?? 0;
  } catch { return null; }
}

/** An answer from the records, with nothing guessed: null when they do not hold one. */
async function answerFrom(t: ReturnType<typeof useT>["t"], locale: string, question: string, app: App, project: Project, groups: Groups): Promise<string | null> {
  const name = (run: Run) => t("codingAgent.app.quoted", { name: runTitle(t, run, app.c.runs, 80) }), goal = (team: TeamView) => t("codingAgent.app.quoted", { name: workName(t, team, 80) });
  // Five by name, and how many there are besides.
  const list = (names: string[]) => names.length > 5 ? `${names.slice(0, 5).join(", ")} ${t("codingAgent.proof.more", { n: names.length - 5 })}` : new Intl.ListFormat(locale, { type: "conjunction" }).format(names);
  switch (askedAbout(question)) {
    case "tokens": { const used = await tokensOf(project); return used === null ? t("codingAgent.app.tokensUnread") : used > 0 ? t("codingAgent.app.answerTokens", { n: tokens(used) }) : t("codingAgent.app.tokensNone"); }
    case "waits": return groups.waiting.length ? t("codingAgent.app.answerWaits", { n: groups.waiting.length }) : t("codingAgent.decisions.noneOpen");
    case "works": {
      const { runs, teams } = groups.working, live = [...teams.filter((x) => isTeamActive(x.status)).map(goal), ...runs.filter((r) => isLive(r.status)).map(name)];
      return live.length ? t("codingAgent.app.answerWorks", { tasks: list(live) }) : t("codingAgent.app.answerIdle");
    }
    case "ready": return groups.ready.length ? t("codingAgent.app.answerReady", { tasks: list(groups.ready.map((item) => (item.kind === "run" ? name(item.run) : goal(item.team)))) }) : t("codingAgent.app.answerNoneReady");
    default: return null;
  }
}

function Write({ app, project, here, groups, desk }: { app: App; project: Project; here: Work; groups: Groups; desk: Desk }) {
  const { t, locale } = useT();
  const { c, a } = app;
  const id = project.directory, hint = useId();
  const file = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);
  const [trouble, setTrouble] = useState<string | null>(null);
  const { text, pictures } = desk;
  const words = text.trim();

  // Whom a word can go to: a run at work or paused, of the ones the box still lists (it reads nothing for an older one), and whoever works in a team now.
  const members = here.teams.filter((team) => isTeamActive(team.status)).flatMap((team) => membersAtWork(team, c.runs).map((run) => ({ run, name: memberTitle(t, team, run) })));
  const solo = here.runs.filter((run) => c.runs.some((r) => r.id === run.id) && (run.status === "running" || run.status === "paused") && !run.team && !isBoxOwn(run) && !members.some((one) => one.run.id === run.id));
  const jobs = [...solo.map((run) => ({ run, name: runTitle(t, run, c.runs, 60) })), ...members];
  const chosen = desk.way?.startsWith("tell:") && !jobs.some((job) => `tell:${job.run.id}` === desk.way) ? null : desk.way;
  const about = pictures.length === 0 && words ? aboutJob(words, solo, project.name) : null;
  const way: Way = chosen ?? (words && isQuestion(words) && pictures.length === 0 ? "ask" : about ? `tell:${about.id}` : "run");
  const told = jobs.find((job) => `tell:${job.run.id}` === way);
  // Several jobs in one message, and nobody said how: it is shown first.
  const big = chosen === null && way === "run" && isBig(words);

  const max = told ? MAX_RUN_MESSAGE_CHARS : way === "ask" ? Infinity : c.status?.maxTaskChars ?? Infinity;
  const over = words.length - max, loading = pictures.some((picture) => !picture.path);
  const starts = way === "run" || way === "team", before = way === "run" || way === "team" ? ahead(app, project, way) : 0;
  const stuck = over > 0 ? t("codingAgent.app.instructionsOver", { n: over })
    : loading ? t("codingAgent.planner.imageUploading")
      : pictures.length > 0 && !starts ? t("codingAgent.app.sayNoPictures")
        : starts && !canStart(app) ? t("codingAgent.app.sayOff") : null;
  const says = stuck ?? (way === "ask" ? t("codingAgent.app.sayAsk")
    : told ? t(told.run.status === "paused" ? "codingAgent.app.sayTellPaused" : "codingAgent.app.sayTell", { task: told.name })
      : big ? t("codingAgent.app.sayPlan")
        : `${t(way === "team" ? "codingAgent.app.sayTeam" : "codingAgent.app.sayRun")}${before > 0 ? ` ${t("codingAgent.app.sayWaits", { n: before })}` : ""}`);

  // As tall as what is written, to a point.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    if (el.scrollHeight > 0) el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  const clear = () => changeDesk(id, { text: "", pictures: [], way: null, at: null });
  const add = async (files: File[]) => { setTrouble(null); setTrouble(await addPictures(t, id, files)); };
  const plan = () => { if (words && !stuck && starts) { changeDesk(id, (was) => ({ text: "", pictures: [], way: null, at: null, ...planBack({ plan: was.plan, text: "", pictures: [] }), plan: { text: words, pictures, as: way === "team" || big ? "team" : "run" } })); } };
  const send = async () => {
    if (!words || stuck || busy) return;
    setTrouble(null);
    if (way === "ask") {
      const key = newKey("said"), say = (one: Omit<Spoken, "at">) => changeDesk(id, (was) => ({ said: [...was.said, { ...one, at: Date.now() }] }));
      say({ key, who: "you", text: words });
      clear();
      setBusy(true);
      const answer = await answerFrom(t, locale, words, app, project, groups);
      say({ key: `${key}-box`, who: "box", text: answer ?? t("codingAgent.app.answerUnknown"), asks: words });
      setBusy(false);
      return;
    }
    if (big) { plan(); return; }
    setBusy(true);
    if (!told) {
      clear();
      await begin(app, t, project, { text: words, pictures, as: way === "team" ? "team" : "run" });
    } else {
      try {
        const { delivery, messageId } = await a.tell(told.run.id, words);
        const now = Date.now(), key = newKey("said");
        // The record of whoever was told shows it, a team's member's too (`ref`); until the list has that member, this does.
        changeDesk(id, (was) => ({ said: [...was.said, ...(told.run.team ? [{ key, at: now, who: "you" as const, text: words, ref: messageId }] : []), { key: `${key}-box`, at: now + 1, who: "box", text: `${t("codingAgent.app.gaveTo", { task: told.name })} ${deliveryOf(t, delivery)}` }] }));
        // Typed on, or a picture added, while it was on its way: that stays.
        changeDesk(id, (was) => (was.text.trim() !== words ? {} : { text: "", at: null, ...(was.way === desk.way && was.pictures.length === 0 ? { way: null } : {}) }));
      } catch (err) { setTrouble(refusalOf(t, err as Trouble)); }
    }
    setBusy(false);
  };

  const more: { id: string; icon: string; label: string; testId: string; onPick: () => void }[] = app.ask ? [
    { id: "run", icon: "tune", label: t("codingAgent.app.moreRun"), testId: "coding-agent-project-start-run", onPick: () => app.ask?.({ project: project.directory }) },
    { id: "team", icon: "groups", label: t("codingAgent.app.moreTeam"), testId: "coding-agent-project-start-team", onPick: () => app.ask?.({ project: project.directory, team: true }) },
  ] : [];
  const strip: ReactNode = pictures.length > 0 && (
    <ul className="co-strip" aria-label={t("codingAgent.app.pictures")} data-testid="coding-write-pictures">
      {pictures.map((picture) => (
        <li key={picture.key} aria-busy={!picture.path || undefined}>
          {/* eslint-disable-next-line @next/next/no-img-element -- a picture of this browser's own, not of the network */}
          {picture.previewUrl ? <img src={picture.previewUrl} alt={picture.name} /> : <Icon name={picture.path ? "image" : ""} spin={!picture.path} />}
          <Button small only kind="key" icon="close" aria-label={t("codingAgent.planner.imageRemove", { name: picture.name })} title={picture.name} onClick={() => dropPicture(id, picture)} />
        </li>
      ))}
    </ul>
  );
  return (
    <form
      className="co-say" data-testid="coding-write" onSubmit={(e) => { e.preventDefault(); void send(); }}
      onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); }} onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); void add([...e.dataTransfer.files]); } }}
    >
      {strip}
      <div className="k-box">
        <Button kind="quiet" only icon="add_photo_alternate" aria-label={t("codingAgent.app.addPicture")} title={t("codingAgent.app.addPicture")} onClick={() => file.current?.click()} testId="coding-write-picture" />
        <input ref={file} type="file" accept="image/*" multiple hidden tabIndex={-1} aria-label={t("codingAgent.app.addPicture")} data-testid="coding-write-file" onChange={(e) => { const files = [...(e.target.files ?? [])]; e.target.value = ""; void add(files); }} />
        <textarea
          ref={box} rows={1} value={text} aria-label={t("codingAgent.app.message")} aria-describedby={hint} placeholder={t("codingAgent.app.messageExample")} data-testid="coding-write-text"
          onChange={(e) => { setTrouble(null); changeDesk(id, { text: e.target.value }); }}
          onPaste={(e) => { const files = [...e.clipboardData.files]; if (files.length && !e.clipboardData.getData("text/plain")) { e.preventDefault(); void add(files); } }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }}
        />
        <Button kind="quiet" disabled={!words || !starts || stuck !== null} onClick={plan} testId="coding-write-plan">{t("codingAgent.app.planIt")}</Button>
        <Button type="submit" kind={desk.plan ? "key" : "main"} only icon="arrow_upward" aria-label={t("codingAgent.app.send")} busy={busy} disabled={!words || stuck !== null} testId="coding-write-send" />
      </div>
      <div className="co-say-under">
        <Select aria-label={t("codingAgent.app.wayLabel")} value={way} onChange={(e) => { setTrouble(null); changeDesk(id, { way: e.target.value as Way }); }} testId="coding-write-way">
          <option value="run">{t("codingAgent.shape.one")}</option>
          <option value="team">{t("codingAgent.app.team")}</option>
          {jobs.map((job) => <option key={job.run.id} value={`tell:${job.run.id}`}>{t("codingAgent.app.wayTell", { task: job.name })}</option>)}
          <option value="ask">{t("codingAgent.app.wayAsk")}</option>
        </Select>
        <p id={hint} className="k-help" role="status" data-bad={stuck || trouble ? "" : undefined} data-testid="coding-write-says">{trouble ?? says}</p>
        {more.length > 0 && <Menu label={t("codingAgent.app.moreWays")} items={more} testId="coding-write-more" />}
      </div>
    </form>
  );
}
