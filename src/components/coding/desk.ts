import { useSyncExternalStore } from "react";
import { isLive } from "@/lib/coding-agent-status";
import { teammateOf, type RunMessage } from "@/lib/coding-run-messages";
import { taskTitle, workTitle } from "@/lib/task-title";
import type { TeamView } from "../CodingTeamPage";
import { teamOfRun, type Item } from "./groups";
import type { Run } from "./model";

/**
 * What a project's conversation is made of. The box keeps the jobs and what
 * they were told, not a talk: so the talk is read off those records, with the
 * few things only this window knows (a question and its answer, a start that
 * was refused) between them.
 */

/** A picture on its way into the next job, or there already (`path`). */
export interface Picture { key: string; name: string; path: string; previewUrl?: string }
/** What Send does: a job for one agent, one for a team, a word to a job at work (`tell:<run id>`), or an answer from the records. */
export type Way = "run" | "team" | "ask" | `tell:${string}`;
export interface Plan { text: string; pictures: Picture[]; as: "run" | "team" }
/** Said in this window only. `ref`: the job or the message it came to; once that is on record, the record's own turn is the one shown. */
export interface Said { key: string; at: number; who: "you" | "box"; text: string; ref?: string; bad?: boolean; /** The question the records may not have answered. */ asks?: string }
/** Everything half done in one project's conversation. */
export interface Desk { text: string; pictures: Picture[]; /** Chosen by hand; null follows the words. */ way: Way | null; plan: Plan | null; said: Said[]; /** Where it was scrolled to; null is its newest. */ at: number | null }

const EMPTY: Desk = { text: "", pictures: [], way: null, plan: null, said: [], at: null };
// Beside the page, not in it: a message half written must be there after a look at another project, another app or a finished upload.
const desks = new Map<string, Desk>();
const heard = new Set<() => void>();
export const deskOf = (id: string): Desk => desks.get(id) ?? EMPTY;
export function changeDesk(id: string, to: Partial<Desk> | ((desk: Desk) => Partial<Desk>)): void {
  const now = deskOf(id);
  desks.set(id, { ...now, ...(typeof to === "function" ? to(now) : to) });
  for (const tell of heard) tell();
}
/** Kept for the next look only: nothing drawn says it, and it changes at every step of a scroll. */
export function keepPlace(id: string, at: number | null): void { desks.set(id, { ...deskOf(id), at }); }
/** What a plan held, back in the box before what is written there: a plan gives way to another, or to none, and its words and pictures are nowhere else. */
export const planBack = ({ plan, text, pictures }: Pick<Desk, "plan" | "text" | "pictures">): Partial<Desk> =>
  (plan ? { text: [plan.text, text.trim()].filter(Boolean).join("\n\n"), pictures: [...plan.pictures, ...pictures], way: null } : {});
export function clearDesks(): void { desks.clear(); for (const tell of heard) tell(); }
const listen = (tell: () => void) => { heard.add(tell); return () => { heard.delete(tell); }; };
export const useDesk = (id: string): Desk => useSyncExternalStore(listen, () => deskOf(id), () => EMPTY);

let count = 0;
export const newKey = (kind: string) => `${kind}-${(count += 1)}`;

export type Turn =
  | { key: string; at: number; who: "you"; text: string; /** The job it was said to. */ to?: string; /** Told and not read yet. */ unread?: boolean }
  | { key: string; at: number; who: "assistant"; text: string; to?: string; unread?: boolean; /** What it ran on when it said so, as far as known. */ by: Pick<RunMessage, "model" | "effort"> }
  | { key: string; at: number; who: "box"; text: string | null; item?: Item; bad?: boolean; asks?: string };

/** The talk, oldest first. `runs`: every run here; the teams' members among them have no line of their own, only what they were told. */
export function turnsOf(items: readonly Item[], said: readonly Said[], nameOf: (run: Run, team?: TeamView) => string, runs: readonly Run[] = []): Turn[] {
  const turns: Turn[] = [];
  const known = new Set<string>();
  for (const item of items) {
    known.add(item.id);
    const [at, source, task] = item.kind === "run" ? [item.run.queued?.at ?? item.run.startedAt, item.run.source, item.run.task] : [item.team.createdAt, item.team.source, item.team.goal];
    if (source === "owner") turns.push({ key: `you-${item.id}`, at, who: "you", text: task });
    turns.push({ key: `job-${item.id}`, at, who: "box", text: outcome(item), item });
    const team = item.kind === "team" ? item.team : undefined;
    for (const run of item.kind === "run" ? [item.run] : runs.filter((one) => teamOfRun(one, [item.team]))) {
      for (const m of run.messages ?? []) {
        // Neither the box's own note nor what one member wrote to another (which names no sender) was said by anybody here.
        if (m.from === "box" || (team && !m.from && teammateOf(m.text))) continue;
        known.add(m.id);
        const told = { key: m.id, at: m.at, text: m.text, to: nameOf(run, team), unread: m.deliveredAt === null };
        turns.push(m.from === "assistant" ? { ...told, who: "assistant", by: m } : { ...told, who: "you" });
      }
    }
  }
  for (const one of said) if (!one.ref || !known.has(one.ref)) turns.push(one.who === "you" ? { key: one.key, at: one.at, who: "you", text: one.text } : { key: one.key, at: one.at, who: "box", text: one.text, bad: one.bad, asks: one.asks });
  // The box's clock and this window's may differ by seconds: what was said here keeps its order among itself either way.
  return turns.map((turn, i) => ({ turn, i })).sort((a, b) => a.turn.at - b.turn.at || a.i - b.i).map(({ turn }) => turn);
}
/** What came of a finished job, in its own first words: a report's first line that is no heading, without its marks. */
function outcome(item: Item): string | null {
  const says = item.kind === "run" ? (isLive(item.run.status) ? null : item.run.summary) : item.team.finalReview?.notes;
  // What stands between two fences is code or output; one that never closes runs to the end.
  const prose = (says ?? "").replace(/^[ \t]*(```|~~~)[^\n]*(?:\n(?![ \t]*\1)[^\n]*)*(?:\n[ \t]*\1[^\n]*)?/gm, "");
  const line = prose.split("\n").map((one) => one.trim()).find((one) => /\p{L}/u.test(one) && !/^[#|]/.test(one));
  return line ? taskTitle(line.replace(/^(?:[-*•]|\d+[.)])\s+/, "").replace(/\*\*|__|`/g, ""), 220) : null;
}

// ── What a message is ──

/** A question ends in its mark, in every language this app speaks. */
export const isQuestion = (text: string) => /[?？]\s*$/.test(text);
/** Several jobs in one message: a line each, or three and more in a row. */
export function isBig(text: string): boolean {
  const lines = text.split("\n").filter((line) => /^\s*(?:[-*•]|\d+[.)])\s+\S/.test(line));
  const parts = text.split(/[,;\n]|\s(?:and|then|и|после)\s/i).filter((part) => part.trim().split(/\s+/).length > 1);
  return lines.length > 1 || parts.length > 2;
}
/** Words any job may have, in the languages of this app that part their words: they name none. */
const ANY_JOB = new Set(("about after again before being below above build change could create different every first follow instead other please rather remove right should their there these thing think those under until update using where which while would write "
  + "искам искаме моля трябва направи направиш създай създадеш добави добавиш промени промениш оправи поправи махни който която което които когато където вместо между отново също така всички всеки всяка преди после повече малко нещо "
  + "bitte erstelle erstellen mache machen ändere ändern hinzufügen sollen sollte möchte möchten einen einem einer eines diese dieser dieses nicht wieder zwischen neuen neues "
  + "favor quiero crear cambia cambiar añade añadir agrega agregar debería donde cuando desde hasta entre sobre también todos todas puede hacer nueva nuevo "
  + "voudrais créer ajoute ajouter changer devrait cette notre votre toutes quand aussi faire nouvelle nouveau plaît "
  + "favore vorrei creare aggiungi aggiungere cambiare dovrebbe della delle degli nella quando anche tutti tutte questo questa nuovo nuova "
  + "graag alstublieft maken toevoegen verander veranderen moeten tussen wanneer nieuwe andere "
  + "snälla skapa lägga ändra skulle måste denna detta mellan också andra").split(" "));
/** The first word of a sentence, past what only asks for it: "Could you translate …" begins with "translate". */
const begins = (of: string) => /^\P{L}*(?:(?:please|can|could|would|will|you|we|us|i|d|ll|s|m|want|need|like|to|let|lets|now|next|then|also|just|and|so|ok|okay|hey|hi|моля|те|ви|ми|бих|искам|искал|искала|трябва|може|можеш|можете|ли|да|нека|хайде|сега|после|също|само|и|а|ок|здравей)\P{L}+)*(\p{L}+)/u.exec(of.toLocaleLowerCase())?.[1];
/** The job at work a sentence is about: one of its longer words is in the name. Not the one both begin with, which says what to do. A word of the project's own name says nothing. */
export function aboutJob(text: string, runs: readonly Run[], project = ""): Run | null {
  const longer = (of: string) => new Set(of.toLocaleLowerCase().match(/\p{L}{5,}/gu) ?? []);
  const words = longer(text);
  for (const word of [...longer(project), ...ANY_JOB]) words.delete(word);
  // Its title says what comes of it, its brief what to do: the word may be in either.
  return runs.find((run) => [workTitle(run, 120), taskTitle(run.task, 120)].some((name) => {
    const same = begins(name) === begins(text) ? begins(name) : null;
    return [...longer(name)].some((word) => words.has(word) && word !== same);
  })) ?? null;
}

export type Asked = "tokens" | "waits" | "works" | "ready";
/** Why something is so: no record says it. */
const WHY = /(?:^|\P{L})(?:why|защо)(?!\p{L})/iu;
/** "Can you add …?": something to do, unless it is to tell or to show. */
const TO_DO = /^\s*(?:please\s+)?(?:can|could|would|will)\s+(?:you|we|i)\s+(?!(?:please\s+)?(?:tell|show|say|list|see)\b)|^\s*(?:моля\s+)?(?:може|можеш|можете|можем|би|бихте)\s+ли\s+(?!(?:да\s+)?(?:ми\s+)?(?:каж|покаж|изброи|видя))/i;
/** What a short question asks of the records, in English or Bulgarian; null when they hold no answer to it. */
export function askedAbout(text: string): Asked | null {
  if (text.trim().split(/\s+/).length > 9 || WHY.test(text) || TO_DO.test(text)) return null;
  if (/\b(tokens?|spen[dt]|costs?)\b|(?:^|\P{L})(?:токен|похарч|струва)/iu.test(text)) return "tokens";
  if (/\bwait(s|ing)?\b|\bneeds?\b.*\bme\b|\bdecide\b|(?:^|\P{L})(?:чака|от мен(?!\p{L})|реш[аи])/iu.test(text)) return "waits";
  if (/\b(working|running|doing|progress|status|going|what\s+works)\b|(?:^|\P{L})(?:(?:работ|прав)(?:и|иш|ите|ят)(?!\p{L})|върви|докъде|напредва)/iu.test(text)) return "works";
  if (/\b(ready|review|finished|done)\b|(?:^|\P{L})(?:готов|завърш|свърш|преглед)/iu.test(text)) return "ready";
  return null;
}
