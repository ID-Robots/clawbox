"use client";

/**
 * A project's CONTEXT: what every task in it starts with, in one place. The
 * instructions the owner wrote once (src/lib/project-instructions.ts), the
 * folders that change together (CodingProjectFoldersCard), what earlier tasks
 * wrote down (src/lib/coding-run-notes.ts) and the files they left.
 *
 * It reads and writes for itself, and is told only the project, its runs and
 * where a press leads: whichever page it stands on hands those in.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { saidBy } from "@/lib/failure-words";
import { renderText } from "@/lib/chat-markdown";
import { SECRET_SCOPE_RE } from "@/lib/project-secrets-shape";
import { timeAgo } from "../clawkeep-ui";
import CodingProjectFoldersCard from "../CodingProjectFoldersCard";
import { Button, Field, Loading, Note, Pad, Row, Section, Status } from "../kit";
import Ask from "./Ask";
import { runBelongsTo, type Project, type Run } from "./model";
import { runTitle } from "./parts";
import { projectQuery } from "./use-project";

interface Props {
  project: Project;
  /** Every run this window knows: the project's own are picked out here. */
  runs: readonly Run[];
  /** The owner's other folder projects: what can be added to this one. */
  candidates: string[];
  onOpenRun: (id: string) => void;
  /** The way to the project's files and what changed in them. */
  onFiles: () => void;
  /** Hands the notes to the chat to be changed there. Absent where no chat listens. */
  onAsk?: () => void;
}

export default function ProjectContext({ project, runs, candidates, onOpenRun, onFiles, onAsk }: Props) {
  const { t } = useT();
  // What is kept per project is kept under its name, in the letters of a scope (src/lib/project-secrets-shape.ts).
  const named = SECRET_SCOPE_RE.test(project.folder);
  return (
    <div className="co-page" data-testid="coding-project-context">
      <Instructions key={`instructions-${project.kind}-${project.folder}`} project={project} named={named} />
      <Section title={t("codingAgent.app.foldersAndFiles")} testId="coding-project-context-folders">
        {project.kind === "folder" && named
          ? <Pad><CodingProjectFoldersCard key={`folders-${project.folder}`} project={project.folder} candidates={candidates} /></Pad>
          : <Row icon="folder" label={<span className="k-mono">{project.directory}</span>} />}
        <Row icon="folder_open" label={t("codingAgent.app.filesAndChanges")} onPress={onFiles} testId="coding-project-context-files" />
      </Section>
      <Remembered key={`notes-${project.directory}`} project={project} onAsk={onAsk} />
      <Made project={project} runs={runs} onOpenRun={onOpenRun} />
    </div>
  );
}

// ── Instructions ──

interface Kept { text: string; max: number }
/** Typed and not saved yet, per project, of its kind and name: a look at another tab must not cost the words. */
const drafts = new Map<string, string>();

/** What every run and every member of a team is told, saved whole and only when asked: half a sentence must not reach the next task. */
function Instructions({ project: { kind, folder: project }, named }: { project: Project; named: boolean }) {
  const { t } = useT();
  const own = `${kind}:${project}`;
  const help = useId();
  const [kept, setKept] = useState<Kept | null>(null);
  const [draft, setDraft] = useState<string | null>(() => drafts.get(own) ?? null);
  const [trouble, setTrouble] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const type = (text: string | null) => { setDraft(text); if (text === null) drafts.delete(own); else drafts.set(own, text); };

  const ask = useCallback(async (says: string, init?: RequestInit): Promise<Kept> => {
    const res = await fetch(`/setup-api/coding-agent/project-instructions${init ? "" : `?kind=${kind}&project=${encodeURIComponent(project)}`}`, { cache: "no-store", ...init });
    const data = await res.json().catch(() => null) as { instructions?: unknown; maxChars?: unknown; error?: string; code?: string } | null;
    if (!res.ok || typeof data?.instructions !== "string") throw new Error(data?.code === "secret" ? t("codingAgent.app.contextSecret") : data?.error || says);
    return { text: data.instructions, max: typeof data.maxChars === "number" ? data.maxChars : 8_000 };
  }, [kind, project, t]);

  // One read at a time that counts: a slow one must not put an old text over a saved one.
  const reads = useRef(0);
  const load = useCallback(async () => {
    const mine = ++reads.current;
    const says = t("codingAgent.app.instructionsUnread");
    try {
      const next = await ask(says);
      if (mine === reads.current) { setKept(next); setTrouble(null); }
    } catch (err) {
      if (mine === reads.current) setTrouble(saidBy(err, says));
    }
  }, [ask, t]);
  useEffect(() => {
    if (!named) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the read this page opens with
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a counter, not a node: the newest value is the one to move past
    return () => { reads.current++; };
  }, [load, named]);

  const text = draft ?? kept?.text ?? "";
  const over = kept ? text.trim().length - kept.max : 0;
  const changed = kept !== null && draft !== null && draft.trim() !== kept.text;
  const save = async () => {
    if (!changed || over > 0 || busy) return;
    const sent = text, says = t("codingAgent.app.instructionsUnsaved");
    setBusy(true);
    setTrouble(null);
    reads.current++;
    try {
      setKept(await ask(says, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind, project, instructions: sent }) }));
      // Typed on while it was being saved: that stays, not saved yet.
      if ((drafts.get(own) ?? sent) === sent) type(null);
      setSaved(true);
    } catch (err) {
      setTrouble(saidBy(err, says));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title={t("codingAgent.app.instructions")} about={t("codingAgent.app.instructionsAbout")} testId="coding-project-instructions" bare>
      {!named ? <Note live={false} testId="coding-project-instructions-unnamed">{t("codingAgent.app.contextUnnamed")}</Note>
        : !kept ? (trouble
          ? <Note tone="bad" title={trouble} testId="coding-project-instructions-error" action={<Button small icon="refresh" onClick={() => void load()} testId="coding-project-instructions-again">{t("codingAgent.app.again")}</Button>} />
          : <Loading label={t("codingAgent.app.reading")} rows={2} />)
          : (
            <form className="co-write" onSubmit={(e) => { e.preventDefault(); void save(); }}>
              <div className="k-box" data-bad={over > 0 ? "" : undefined}>
                <textarea
                  rows={5} value={text} aria-label={t("codingAgent.app.instructions")} aria-describedby={help} aria-invalid={over > 0 || undefined} placeholder={t("codingAgent.app.instructionsExample")}
                  onChange={(e) => { setSaved(false); type(e.target.value); }} data-testid="coding-project-instructions-text"
                />
              </div>
              {trouble && <Note tone="bad" title={trouble} testId="coding-project-instructions-error" />}
              <div className="co-after">
                <span id={help} className="k-help" data-bad={over > 0 ? "" : undefined} role="status" data-testid="coding-project-instructions-says">
                  {over > 0 ? t("codingAgent.app.instructionsOver", { n: over })
                    : changed ? t("codingAgent.app.notSaved")
                      : saved ? <Status tone="good">{t(kept.text ? "codingAgent.app.instructionsSaved" : "codingAgent.app.instructionsGone")}</Status> : null}
                </span>
                <Button type="submit" busy={busy} disabled={!changed || over > 0} testId="coding-project-instructions-save">{t("codingAgent.app.save")}</Button>
              </div>
            </form>
          )}
    </Section>
  );
}

// ── What it remembers ──

/** One note, and the lines of the file it stands on. */
export interface NoteBlock { text: string; from: number; to: number }

const BULLET = /^([-*+]|\d+[.)])\s/;
/**
 * The line the code block opened on this one closes on; this one, where none is.
 * It may open on the bullet's own line, and one that never closes is no block:
 * taken for one it would hold every note after it, and Remove would take them
 * along. One in a bullet ends with the bullet, so the next bullet is not its code.
 */
function fenceEnd(lines: string[], at: number): number {
  const [, before, mark] = /^(\s*(?:(?:[-*+]|\d+[.)])\s+)*)(`{3,}(?=[^`]*$)|~{3,})/.exec(lines[at]) ?? [];
  if (!mark) return at;
  const closes = new RegExp(`^\\s*${mark}${mark[0]}*\\s*$`);
  for (let to = at + 1; to < lines.length && !(before && BULLET.test(lines[to])); to += 1) if (closes.test(lines[to])) return to;
  return at;
}
/** The notes as a person reads them: a bullet with what is indented under it, a heading, a paragraph. A fenced block stays whole, its blank lines too. */
export function noteBlocks(notes: string): NoteBlock[] {
  const out: NoteBlock[] = [];
  let open: NoteBlock | null = null, fenced = -1;
  notes.split("\n").forEach((line, at, lines) => {
    if (at <= fenced && open) { open.text += `\n${line}`; open.to = at; return; }
    if (!line.trim()) { open = null; return; }
    if (!open || BULLET.test(line) || /^#{1,6}\s/.test(line)) { open = { text: line, from: at, to: at }; out.push(open); }
    else { open.text += `\n${line}`; open.to = at; }
    fenced = fenceEnd(lines, at);
    if (/^#{1,6}\s/.test(line)) open = null;
  });
  return out;
}
/** The same note in a newer reading of the file: of several with the same words, the one that was pressed, counted from the top. None when there are more or fewer of them by now: which one was pressed is not known then, and it is pressed again. */
function again(block: NoteBlock, shown: NoteBlock[], now: NoteBlock[]): NoteBlock | undefined {
  const alike = (blocks: NoteBlock[]) => blocks.filter((b) => b.text === block.text);
  const same = alike(now), were = alike(shown);
  return same.length !== were.length ? undefined : same[were.filter((b) => b.from < block.from).length];
}
/** The words of a note without its bullet, and without the indent all that is under it shares: what is deeper, in code, stays deeper. */
export function wordsOf({ text }: Pick<NoteBlock, "text">): string {
  const [first, ...rest] = text.split("\n");
  const under = Math.min(...rest.filter((line) => line.trim()).map((line) => line.search(/\S/)));
  return [first.replace(/^[-*+]\s+/, ""), ...rest.map((line) => line.slice(under))].join("\n");
}

/** What earlier tasks wrote down, a line each; the owner adds one, or takes one away. Runs add theirs through a door of their own. */
function Remembered({ project, onAsk }: { project: Project; onAsk?: () => void }) {
  const { t } = useT();
  const query = projectQuery(project);
  const [notes, setNotes] = useState<string | null>(null);
  const [trouble, setTrouble] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState("");
  const [removing, setRemoving] = useState<NoteBlock | null>(null);

  /** The notes, or null: somebody else changed them since the ones sent along were read, and nothing was saved. */
  const ask = useCallback(async (says: string, init?: RequestInit): Promise<string | null> => {
    const res = await fetch(`/setup-api/coding-agent/run-notes${init ? "" : `?${query}`}`, { cache: "no-store", ...init });
    const data = await res.json().catch(() => null) as { notes?: unknown; error?: string; kind?: string } | null;
    if (data?.kind === "changed") return null;
    if (!res.ok || typeof data?.notes !== "string") {
      throw new Error(data?.kind === "secret" ? t("codingAgent.app.contextSecret") : data?.kind === "too_long" ? t("codingAgent.app.rememberedFull") : data?.error || says);
    }
    return data.notes;
  }, [query, t]);

  const reads = useRef(0);
  const load = useCallback(async () => {
    const mine = ++reads.current;
    const says = t("codingAgent.app.rememberedUnread");
    try {
      const next = await ask(says);
      if (mine === reads.current) { setNotes(next); setTrouble(null); }
    } catch (err) {
      if (mine === reads.current) setTrouble(saidBy(err, says));
    }
  }, [ask, t]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the read this page opens with
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a counter, not a node: the newest value is the one to move past
    return () => { reads.current++; };
  }, [load]);

  /** The file is saved whole, and a task may write to it at any moment: the box takes the change only on the notes it was made on, else it is made again on the new ones. */
  const change = async (make: (now: string) => string): Promise<boolean> => {
    const says = t("codingAgent.app.rememberedUnsaved");
    setBusy(true);
    setTrouble(null);
    reads.current++;
    try {
      const where = project.kind === "codeProject" ? { projectId: project.folder } : { directory: project.directory };
      for (let tries = 0; tries < 5; tries += 1) {
        const now = await ask(says) ?? "", next = make(now);
        const kept = next === now ? now : await ask(says, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...where, notes: next, was: now }) });
        if (kept !== null) { setNotes(kept); return true; }
      }
      throw new Error(says);
    } catch (err) {
      setTrouble(saidBy(err, says));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const add = async () => {
    const text = adding.trim();
    // Typed on while it was on its way: that stays.
    if (text && await change((now) => `${now.trimEnd()}\n- ${text}`.trimStart())) setAdding((typed) => (typed.trim() === text ? "" : typed));
  };
  const remove = (block: NoteBlock) => void change((now) => {
    const same = again(block, noteBlocks(notes ?? ""), noteBlocks(now));
    return same ? now.split("\n").filter((_, at) => at < same.from || at > same.to).join("\n") : now;
  });

  const blocks = notes === null ? [] : noteBlocks(notes);
  return (
    <Section title={t("codingAgent.app.remembered")} about={t("codingAgent.app.rememberedAbout")} testId="coding-run-notes">
      {notes === null ? (trouble
        ? <Pad><Note tone="bad" title={trouble} testId="coding-run-notes-error" action={<Button small icon="refresh" onClick={() => void load()} testId="coding-run-notes-again">{t("codingAgent.app.again")}</Button>} /></Pad>
        : <Pad><Status tone="busy">{t("codingAgent.app.reading")}</Status></Pad>) : (
        <>
          {blocks.length === 0 ? <Row icon="bookmark" label={t("codingAgent.app.rememberedNone")} testId="coding-run-notes-none" /> : (
            <ul className="co-results co-notes" data-testid="coding-run-notes-body">
              {blocks.map((block) => (
                <li key={`${block.from}-${block.text}`} data-testid="coding-run-note">
                  <div className="co-text">{renderText(wordsOf(block), t("chat.table"))}</div>
                  <Button small only kind="quiet" icon="close" disabled={busy} onClick={() => setRemoving(block)} aria-label={t("codingAgent.app.rememberedRemove", { note: wordsOf(block).split("\n")[0].slice(0, 80) })} testId="coding-run-note-remove" />
                </li>
              ))}
            </ul>
          )}
          <Pad>
            <form className="co-key" onSubmit={(e) => { e.preventDefault(); void add(); }}>
              <Field label={t("codingAgent.app.rememberedAdd")} value={adding} maxLength={500} onChange={(e) => setAdding(e.target.value)} testId="coding-run-notes-text" />
              <Button type="submit" icon="add" busy={busy} disabled={!adding.trim()} testId="coding-run-notes-add">{t("codingAgent.app.rememberedAddDo")}</Button>
            </form>
            {trouble && <Note tone="bad" title={trouble} testId="coding-run-notes-error" />}
            {onAsk && blocks.length > 0 && <Button small kind="quiet" icon="chat" onClick={onAsk} testId="coding-run-notes-ask">{t("codingAgent.runNotes.askToChange")}</Button>}
          </Pad>
        </>
      )}
      <Ask open={removing !== null} title={t("codingAgent.app.rememberedRemoveAsk")} yes={t("codingAgent.rulesRemove")} onNo={() => setRemoving(null)} onYes={() => { if (removing) remove(removing); setRemoving(null); }} testId="coding-run-note-remove">
        {removing && wordsOf(removing).slice(0, 300)}
      </Ask>
    </Section>
  );
}

// ── The files the tasks made ──

/** How many tasks' files are listed at first, and at each press after that. */
const MADE_PAGE = 5;
/** A task in the project, or a team member's in a copy of it, which lies inside the project. */
const isHere = (run: Run, project: Project) => runBelongsTo(run, project) || run.directory.startsWith(`${project.directory}/.clawbox/worktrees/`);

function Made({ project, runs, onOpenRun }: { project: Project; runs: readonly Run[]; onOpenRun: (id: string) => void }) {
  const { t } = useT();
  const [shown, setShown] = useState(MADE_PAGE);
  const made = runs.filter((run) => isHere(run, project)).map((run) => ({ run, names: [...(run.filesTouched ?? []), ...(run.artifacts ?? []).map((file) => file.name)] }))
    .filter(({ names }) => names.length > 0).sort((a, b) => b.run.startedAt - a.run.startedAt);
  return (
    <Section title={t("codingAgent.app.made")} about={t("codingAgent.app.madeAbout")} testId="coding-project-made">
      {made.length === 0 && <Row icon="draft" label={t("codingAgent.app.madeNone")} testId="coding-project-made-none" />}
      {made.slice(0, shown).map(({ run, names }) => (
        <Row
          key={run.id} icon="draft" label={runTitle(t, run, [...runs])} onPress={() => onOpenRun(run.id)} testId={`coding-project-made-${run.id}`}
          help={<>{timeAgo(run.completedAt ?? run.startedAt, t)} · {names.slice(0, 3).map((name) => name.split("/").pop()).join(", ")}{names.length > 3 && ", …"}</>}
          value={names.length === 1 ? t("codingAgent.app.oneFile") : t("codingAgent.app.nFiles", { n: names.length })}
        />
      ))}
      {made.length > shown && <Pad><Button small onClick={() => setShown((n) => n + MADE_PAGE)} testId="coding-project-made-more">{t("codingAgent.more")} ({made.length - shown})</Button></Pad>}
    </Section>
  );
}
