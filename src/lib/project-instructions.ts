/**
 * A project's INSTRUCTIONS: what the owner wants done the same way every time,
 * written once on the project's Context and handed to every run in it — a solo
 * run, a team's planner, each of its workers, its reviewers, a checker.
 *
 * Stored in data/config.json under ONE key, `{ "folder:shop": text }`: a folder
 * project and a code project may have the same name, and each has its own, the
 * way their proof pack settings do. NOT a file in the project, unlike the run
 * notes: a run writes in its project's folder, and one that could rewrite its
 * own orders could write the next run's too. No tool of the assistant's
 * reaches this store either; the route takes a person's session only.
 *
 * Read at EVERY spawn (coding-agent.ts `spawnRun`, the one place a run starts,
 * whoever asked for it), so a change reaches the next run and the next worker
 * of a team already at work. A project with none leaves the run's prompt as it
 * was, byte for byte.
 */
import fs from "fs";
import path from "@/lib/runtime-path";
import { DATA_DIR, getKnown, getKnownSync, set } from "@/lib/config-store";
import { classifyFolders, MAX_CLASSIFIED_FOLDERS } from "@/lib/coding-folder-kind";
import { isProjectBeingRemoved } from "@/lib/coding-project-removal-lock";
import { redactCredentialShapes } from "@/lib/incident-sanitize";
import { processStore } from "@/lib/process-store";
import { PROJECT_FOLDER_CONFIG_KEY, projectFolderFrom } from "@/lib/project-folder";
import { SECRET_SCOPE_RE } from "@/lib/project-secrets-shape";

/** The config key. */
export const PROJECT_INSTRUCTIONS_KEY = "coding_agent_project_instructions";

/** Every run pays for them on every turn: enough for a page of rules, not for a manual. */
export const MAX_PROJECT_INSTRUCTIONS_CHARS = 8_000;

const CODE_PROJECTS_DIR = path.join(DATA_DIR, "code-projects");

export class ProjectInstructionsError extends Error {
  constructor(readonly code: "invalid_project" | "too_long" | "secret" | "store_unreadable" | "being_removed", message: string) {
    super(message);
    this.name = "ProjectInstructionsError";
  }
}

/** WHICH project: a folder project and a code project may share a name. */
export interface NamedProject { kind: "folder" | "codeProject"; name: string }

function isProject(project: { kind?: unknown; name?: unknown } | null): project is NamedProject {
  return (project?.kind === "folder" || project?.kind === "codeProject") && typeof project.name === "string" && SECRET_SCOPE_RE.test(project.name);
}

/** Its key in the stored map, as its proof pack settings' row is named. */
const keyOf = ({ kind, name }: NamedProject) => `${kind === "codeProject" ? "code" : "folder"}:${name}`;

const NAMES_ONE = "A project is named by its kind, folder or codeProject, and its id or its folder's name.";

const tidy = (text: string) => text.replace(/\r\n?/g, "\n").trim();

/**
 * The folders of removed projects whose entry may still be stored, by key:
 * written down before the folder goes, in a file of its own beside the settings,
 * so that a restart in between loses nothing. While that very folder is there
 * (it could not be moved) the entry is its own; else nobody reads it, and the
 * next write leaves it out.
 */
const OWED_FILE = path.join(DATA_DIR, "project-instructions-owed.json");
interface Owed { directory: string; instance: string }
const owed = () => processStore(`project-instructions:owed-removals:${DATA_DIR}`, () => {
  try { return new Map(Object.entries(JSON.parse(fs.readFileSync(OWED_FILE, "utf8")) as Record<string, Owed>)); } catch { return new Map<string, Owed>(); }
});
/** Which folder stands there, as `folderInstance` (coding-proof-pack-run.ts) tells them apart. */
function instanceAt(directory: string): string {
  try {
    const stat = fs.statSync(directory);
    return stat.isDirectory() ? String(stat.birthtimeMs || stat.ino) : "";
  } catch { return ""; }
}
const isGone = (key: string): boolean => { const was = owed().get(key); return was !== undefined && instanceAt(was.directory) !== was.instance; };
/** The record as it is to be from now on: on disk first, whole or not at all, and in memory only once it is there. */
function writeOwed(next: Map<string, Owed>): void {
  if (next.size > 0) {
    fs.writeFileSync(`${OWED_FILE}.tmp`, JSON.stringify(Object.fromEntries(next)));
    fs.renameSync(`${OWED_FILE}.tmp`, OWED_FILE);
  } else fs.rmSync(OWED_FILE, { force: true });
  for (const key of owed().keys()) if (!next.has(key)) owed().delete(key);
}

/** The stored map, as far as it is one. */
function storedMap(value: unknown, gone: (key: string) => boolean = isGone): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, text] of Object.entries(value as Record<string, unknown>)) {
    // Cut as well as refused at the save: a hand-edited file must not fill a prompt.
    const kept = SECRET_SCOPE_RE.test(/^(?:code|folder):(.+)$/.exec(key)?.[1] ?? "") && typeof text === "string" ? tidy(text).slice(0, MAX_PROJECT_INSTRUCTIONS_CHARS) : "";
    if (kept && !gone(key)) out[key] = kept;
  }
  return out;
}

/** A project's instructions, "" when it has none. Throws when the store cannot be read: the page must not show an empty box over a text that is there. */
export async function readProjectInstructions(project: { kind: unknown; name: unknown }): Promise<string> {
  if (!isProject(project)) throw new ProjectInstructionsError("invalid_project", NAMES_ONE);
  if (owed().size > 0) await change(() => {}).catch(() => undefined);
  const { value, known } = await getKnown(PROJECT_INSTRUCTIONS_KEY);
  if (!known) throw new ProjectInstructionsError("store_unreadable", "This ClawBox could not read its settings file.");
  return storedMap(value)[keyOf(project)] ?? "";
}

/** Every change after the previous one: a read-modify-write of one key, from two tabs or two people. */
const queue = processStore(`project-instructions:changes:${DATA_DIR}`, () => ({ last: Promise.resolve() as Promise<unknown> }));

function change(edit: (map: Record<string, string>) => void): Promise<void> {
  const next = queue.last.then(async () => {
    const { value, known } = await getKnown(PROJECT_INSTRUCTIONS_KEY);
    if (!known) throw new ProjectInstructionsError("store_unreadable", "This ClawBox could not read its settings file, so nothing was changed.");
    // Looked at once: a folder that goes meanwhile stays owed, with its text, for the next change.
    const late = [...owed().keys()].filter(isGone), map = storedMap(value, (key) => late.includes(key));
    const save = () => set(PROJECT_INSTRUCTIONS_KEY, Object.keys(map).length > 0 ? map : undefined);
    // Still there and nobody is removing it: that removal did not come about, and its record would take the project's text one day.
    const settled = [...owed()].filter(([key, was]) => late.includes(key) || !isProjectBeingRemoved(was.directory)).map(([key]) => key);
    if (settled.length > 0) {
      // What is owed first, the entry and then its record: a record left behind would take what is saved under that name now.
      if (late.some((key) => key in Object(value))) await save();
      writeOwed(new Map([...owed()].filter(([key]) => !settled.includes(key))));
    }
    const before = JSON.stringify(map);
    edit(map);
    if (JSON.stringify(map) !== before) await save();
  });
  queue.last = next.catch(() => undefined);
  return next;
}

/** Replace a project's instructions; an empty text removes them. Answers what is stored now. */
export async function setProjectInstructions(project: { kind: unknown; name: unknown }, raw: string): Promise<string> {
  if (!isProject(project)) throw new ProjectInstructionsError("invalid_project", NAMES_ONE);
  const text = tidy(raw);
  if (text.length > MAX_PROJECT_INSTRUCTIONS_CHARS) {
    throw new ProjectInstructionsError("too_long", `Instructions are at most ${MAX_PROJECT_INSTRUCTIONS_CHARS} characters (${text.length} given).`);
  }
  if (redactCredentialShapes(text) !== text) {
    throw new ProjectInstructionsError("secret", "These instructions look like they hold a password or a token. Every run reads them; keep secrets in the project's secret store.");
  }
  await change((map) => {
    // Still owed after the look at what is: that removal is moving the folder, and what is kept under this name goes with it.
    if (owed().has(keyOf(project))) throw new ProjectInstructionsError("being_removed", "A project of this name is being removed right now, so nothing was saved. Try again in a moment.");
    if (text) map[keyOf(project)] = text; else delete map[keyOf(project)];
  });
  return text;
}

/** Before a project's folder goes: whatever becomes of the rest, a new project of that name has none of its instructions. Never throws: a removal is not held back by it. */
export async function markProjectInstructionsRemoved(project: NamedProject, directory: string): Promise<void> {
  if (!isProject(project)) return;
  // First what an older removal under this name still owes. Where that cannot be put away, its record stays: it is what hides that text.
  await change(() => {}).catch(() => undefined);
  if (isGone(keyOf(project))) return;
  owed().set(keyOf(project), { directory, instance: instanceAt(directory) });
  try { writeOwed(new Map(owed())); } catch (err) {
    console.error("[project-instructions] a project's removal could not be written down:", err instanceof Error ? err.message : err);
  }
}

/** A deleted project's instructions go with it, the way its secrets do. Never throws: `markProjectInstructionsRemoved` holds where the store does not take it. */
export async function deleteProjectInstructions(project: NamedProject): Promise<void> {
  if (!isProject(project)) return;
  // Only what is owed: once that is put away, what is kept under this name was saved for another project.
  await change(() => {}).catch((err) => {
    console.error("[project-instructions] a deleted project's instructions could not be removed:", err instanceof Error ? err.message : err);
  });
}

// ── what a run gets ─────────────────────────────────────────────────────────

type RunPlace = { projectId?: string | null; directory: string };

/**
 * Names the project a run belongs to, the way the projects listing does: a
 * code project's id, else the first folder under the owner's project folder —
 * or under the box's own code projects — that the run's directory sits in. A
 * worktree lies inside its project (`<project>/.clawbox/worktrees/…`), so a
 * team worker's copy, and a copy inside a copy, name the same project; a git
 * worktree or a run's copy BESIDE its project names the project it is of.
 * `originals`: folders known to be nobody's copy (coding-folder-kind.ts). Null for
 * a run in no project of the owner's; undefined when the settings file cannot be
 * read, so where the owner's project folder is, and whose run this is, is not known.
 *
 * Synchronous, because the spawn is: a retry respawns from a `close` handler.
 */
export function projectNamer(originals?: ReadonlySet<string>): (run: RunPlace) => NamedProject | null | undefined {
  const chosen = getKnownSync(PROJECT_FOLDER_CONFIG_KEY);
  const roots = new Map<string, NamedProject["kind"]>();
  const add = (base: string, kind: NamedProject["kind"]) => {
    const spelled = [path.resolve(base)];
    // A run records its folder symlink-resolved; the owner's setting may not be.
    try { spelled.push(fs.realpathSync(base)); } catch { /* not there: only the spelling as it is */ }
    // The owner's folder first, as in the listing: pointed at the code projects by hand, it is the kind their rows have.
    for (const root of spelled) if (!roots.has(root)) roots.set(root, kind);
  };
  if (chosen.known) add(projectFolderFrom(chosen.value), "folder");
  add(CODE_PROJECTS_DIR, "codeProject");
  // The innermost first: code projects under the owner's project folder are not the project their path begins with.
  const inward = [...roots].sort(([a], [b]) => b.length - a.length);
  /** The project the folder `name` in `root` is a worktree or a copy of, as the listing files it: a copy only under a project that is listed beside it. */
  const parents = new Map<string, string | null>();
  const parentOf = (root: string, name: string): string | null => {
    const dir = path.join(root, name), known = parents.get(dir);
    if (known !== undefined) return known;
    let names: string[] = [];
    // The folders the listing looks at (`readFolderNames` in coding-agent.ts), no link among them.
    try { names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort().slice(0, MAX_CLASSIFIED_FOLDERS); } catch { /* not there: nothing beside it */ }
    // A copy without a mark of its own is named after what it copies: only those can be its original.
    const kindOf = (one: string) => classifyFolders(root, names.filter((n) => one.startsWith(n)), originals).get(one);
    const own = kindOf(name), parent = own?.parent ? path.resolve(own.parent) : null;
    const listed = parent !== null && (own?.kind === "worktree" || (roots.get(path.dirname(parent)) === "folder" && kindOf(path.basename(parent))?.kind === "project"));
    parents.set(dir, listed ? parent : null);
    return listed ? parent : null;
  };
  const inside = (directory: string, beside: boolean): NamedProject | null => {
    for (const [root, kind] of inward) {
      if (!directory.startsWith(root + path.sep)) continue;
      const first = path.relative(root, directory).split(path.sep)[0];
      // A dot-folder is state, not a project — the cut the projects listing makes.
      if (!first || first.startsWith(".")) continue;
      const parent = beside && kind === "folder" ? parentOf(root, first) : null;
      return parent ? inside(parent, false) : { kind, name: first };
    }
    return null;
  };
  return ({ projectId, directory }) => {
    if (projectId) return { kind: roots.get(path.resolve(CODE_PROJECTS_DIR)) ?? "codeProject", name: projectId };
    return inside(directory, true) ?? (chosen.known ? null : undefined);
  };
}

/** The instructions this spawn carries, "" for none, null when the store cannot be read: the run still starts, and is told so. Never throws. */
export function instructionsForRun(run: RunPlace, originals?: ReadonlySet<string>): string | null {
  const project = projectNamer(originals)(run);
  // Certainly in no project, or in one nothing can be kept for.
  if (project !== undefined && !isProject(project)) return "";
  const { value, known } = getKnownSync(PROJECT_INSTRUCTIONS_KEY);
  if (!project || !known) {
    console.error("[project-instructions] the settings file could not be read: this run starts without its project's instructions");
    return null;
  }
  return storedMap(value)[keyOf(project)] ?? "";
}

/**
 * The block a run's system prompt carries: orders, unlike the run notes, which
 * are facts — delimited, so the run can tell them from the device's own words,
 * and with the delimiter itself taken out of the text.
 */
export function projectInstructionsBlock(instructions: string | null): string | null {
  // Not silence: whoever reads the result must not take it for work that followed them.
  if (instructions === null) return "Project instructions — this device could not read them for this run, so any the owner of this project wrote are missing here. Say so at the start of your final message.";
  let text = instructions;
  // Until none is left: one taken out may make another of what stood around it.
  for (let was = ""; was !== text;) { was = text; text = text.replace(/<[\s/]*project-instructions\s*>/gi, ""); }
  text = text.trim();
  if (!text) return null;
  return [
    "Project instructions — what the owner of this project wants from every run in it, a team's planner, workers and reviewers included. Follow them. Where they disagree with your brief above or with your task, the brief and the task come first.",
    "<project-instructions>",
    text,
    "</project-instructions>",
  ].join("\n");
}
