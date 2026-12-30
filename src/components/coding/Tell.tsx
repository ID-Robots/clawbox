"use client";

import { useState } from "react";
import { holdsResumableSession } from "@/lib/coding-agent-status";
import { MAX_QUEUED_RUN_MESSAGES, MAX_RUN_MESSAGE_CHARS, RUN_MESSAGE_REFUSAL_KEYS, teammateOf, type RunMessageDelivery, type RunMessageRefusal } from "@/lib/coding-run-messages";
import { useT } from "@/lib/i18n";
import { taskTitle } from "@/lib/task-title";
import type { TeamView } from "../CodingTeamPage";
import { Button, Icon, Section, Select } from "../kit";
import { changeDesk, useDesk } from "./desk";
import { runBelongsTo, type Run } from "./model";
import { Crab, isBoxOwn, SaidBy, workName, type App } from "./parts";
import { targetOf, type Trouble } from "./use-actions";

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** Why the box did not take a message, in the reader's words where it named the reason. */
export function refusalOf(t: Translate, trouble: Trouble): string {
  const key = RUN_MESSAGE_REFUSAL_KEYS[trouble.code as RunMessageRefusal];
  return key ? t(key, { max: MAX_RUN_MESSAGE_CHARS, n: MAX_QUEUED_RUN_MESSAGES }) : trouble.said || trouble.says;
}
/** When the run reads what it was just told. */
export const deliveryOf = (t: Translate, how: RunMessageDelivery): string => t(how === "delivered" ? "codingAgent.app.toldRead" : how === "after_tool_call" ? "codingAgent.app.toldSoon" : "codingAgent.app.toldLater");

/** The live members of a team: whoever may be told something. The planner reads the project and is gone before a word reaches it. */
export const membersAtWork = (team: TeamView, runs: readonly Run[]): Run[] => runs.filter((r) => r.status === "running" && r.team?.role !== "planner" && (r.team?.id === team.id || (team.runs ?? []).some((one) => one.id === r.id)));
/** "Part t2: Draw the map": a member by what it works on. */
export function memberName(t: Translate, team: TeamView, run: Run): string {
  const task = team.tasks.find((one) => one.task_id === run.team?.taskId || one.assigned_to === run.id || one.reviewRunId === run.id);
  const about = task ? taskTitle(task.task_description ?? "", 60) || task.task_id : workName(t, run, 60);
  return run.team?.role === "reviewer" ? t("codingAgent.app.tellReviewer", { task: about }) : about;
}

/**
 * The message box of one job. While it can still be told something, the words go
 * to its own run, over the route that was always there; over a finished one they
 * begin the next run in the same place, which carries its session on where it can.
 * The box goes on only from a run it still lists: over an older one they begin a
 * new task in its project.
 */
export default function Tell({ app, run, team }: { app: App; run?: Run; /** A team is told through a member at work: nobody else reads anything. */ team?: TeamView }) {
  const { t } = useT();
  const { c, a } = app;
  const members = team ? membersAtWork(team, c.runs) : [];
  const id = `tell:${run?.id ?? team?.id}`;
  const { text, way } = useDesk(id);
  const picked = members.find((r) => way === `tell:${r.id}`);
  const to = run ?? picked ?? members[0];
  // Begun for a member that is done by now: the words are kept, and go to nobody else before somebody is chosen.
  const lost = way !== null && !run && !picked && text.trim() !== "";
  const [said, setSaid] = useState<{ says: string; bad?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  if (!to) return null;
  const older = !c.runs.some((r) => r.id === to.id), tells = !older && holdsResumableSession(to.status);
  // What the box began itself, or a team, is that run's or that team's business: nothing is asked for on top of it once it is over.
  // An older one begins anew in the project, and needs no session to go on from.
  if (!tells && (isBoxOwn(to) || to.team || (!older && !to.sessionId))) return null;
  const project = c.projects.find((x) => runBelongsTo(to, x));
  if (older && !project) return null;
  const words = text.trim(), over = words.length - (tells ? MAX_RUN_MESSAGE_CHARS : c.status?.maxTaskChars ?? Infinity);
  const off = !tells && c.status !== null && (!c.status.enabled || c.status.readiness?.ready === false);
  const send = async () => {
    if (!words || over > 0 || busy || off || lost) return;
    setBusy(true);
    setSaid(null);
    try {
      if (tells) {
        const { delivery } = await a.tell(to.id, words);
        setSaid({ says: deliveryOf(t, delivery) });
      } else if (older && project) {
        const { id: started } = await a.startRun(targetOf(project), words, []);
        if (started) app.p.showRun(started);
      } else await a.carryOn(to.id, words);
      // Typed on while it was on its way: that stays.
      changeDesk(id, (desk) => (desk.text.trim() === words ? { text: "" } : {}));
    } catch (err) {
      setSaid({ says: refusalOf(t, err as Trouble), bad: true });
    } finally {
      setBusy(false);
    }
  };
  const label = t(tells ? "codingAgent.app.tellIt" : older ? "codingAgent.app.talkEmpty" : "codingAgent.app.askChange");
  // What one member wrote to another was not said here (`turnsOf`).
  const told = (to.messages ?? []).filter((m) => m.from !== "box" && (m.from || !teammateOf(m.text))).slice(-5);
  return (
    <div className="co-tell" data-testid="coding-tell">
      <form onSubmit={(e) => { e.preventDefault(); void send(); }}>
        {(members.length > 1 || lost) && (
          <Select aria-label={t("codingAgent.app.tellWho")} value={lost ? "" : to.id} onChange={(e) => changeDesk(id, { way: `tell:${e.target.value}` })} testId="coding-tell-who">
            {lost && <option value="" disabled>{t("codingAgent.app.tellWho")}</option>}
            {members.map((r) => <option key={r.id} value={r.id}>{memberName(t, team!, r)}</option>)}
          </Select>
        )}
        <div className="k-box">
          <textarea
            rows={1} value={text} aria-label={label} placeholder={label} data-testid="coding-tell-text" onChange={(e) => { setSaid(null); changeDesk(id, { text: e.target.value, ...(team && !lost ? { way: `tell:${to.id}` } : {}) }); }}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }}
          />
          <Button type="submit" kind="quiet" only icon="arrow_upward" aria-label={t("codingAgent.app.send")} busy={busy} disabled={!words || over > 0 || off || lost} testId="coding-tell-send" />
        </div>
        <p className="k-help" role="status" data-bad={said?.bad || over > 0 || lost ? "" : undefined} data-testid="coding-tell-said">
          {over > 0 ? t("codingAgent.app.instructionsOver", { n: over }) : said?.says ?? (lost ? t("codingAgent.app.tellWho") : tells ? team ? t("codingAgent.app.tellGoesTo", { task: memberName(t, team, to) }) : "" : t(off ? "codingAgent.app.sayOff" : older ? "codingAgent.app.askOlderAbout" : "codingAgent.app.askChangeAbout"))}
        </p>
      </form>
      {told.length > 0 && (
        <Section title={t(told.some((m) => m.from === "assistant") ? "codingAgent.app.toldBoth" : "codingAgent.app.told")} testId="coding-tell-told">
          <ul className="co-plain co-in">{told.map((m) => <li key={m.id}>{m.from === "assistant" ? <Crab /> : <Icon name="chat" />}<span className="co-grow">{m.from === "assistant" && <><SaidBy app={app} by={m} />{"\n"}</>}{m.text}</span><span className="k-small">{t(m.deliveredAt === null ? "codingAgent.app.toldWaits" : "codingAgent.app.toldHasIt")}</span></li>)}</ul>
        </Section>
      )}
    </div>
  );
}
