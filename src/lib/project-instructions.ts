/**
 * A project's INSTRUCTIONS: what the owner wants done the same way every time,
 * written once on the project's Context and handed to every run in it — a solo
 * run, a team's planner, each of its workers, its reviewers, a checker.
 *
 * Stored in data/config.json under ONE key, the way a project's MCP servers and
 * folders are: `{ [project]: text }`. NOT a file in the project, unlike the run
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
import { redactCredentialShapes } from "@/lib/incident-sanitize";
import { PROJECT_FOLDER_CONFIG_KEY, projectFolderFrom } from "@/lib/project-folder";
import { SECRET_SCOPE_RE } from "@/lib/project-secrets-shape";

/** The config key. */
export const PROJECT_INSTRUCTIONS_KEY = "coding_agent_project_instructions";

/** Every run pays for them on every turn: enough for a page of rules, not for a manual. */
export const MAX_PROJECT_INSTRUCTIONS_CHARS = 8_000;

const CODE_PROJECTS_DIR = path.join(DATA_DIR, "code-projects");

export class ProjectInstructionsError extends Error {
  constructor(readonly code: "invalid_project" | "too_long" | "secret" | "store_unreadable", message: string) {
    super(message);
    this.name = "ProjectInstructionsError";
  }
}

function isProject(name: unknown): name is string {
  return typeof name === "string" && SECRET_SCOPE_RE.test(name);
}

const tidy = (text: string) => text.replace(/\r\n?/g, "\n").trim();

/** The stored map, as far as it is one. With no prototype: a project may be called `__proto__`. */
function storedMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [project, text] of Object.entries(value as Record<string, unknown>)) {
    // Cut as well as refused at the save: a hand-edited file must not fill a prompt.
    const kept = isProject(project) && typeof text === "string" ? tidy(text).slice(0, MAX_PROJECT_INSTRUCTIONS_CHARS) : "";
    if (kept) out[project] = kept;
  }
  return out;
}

/** A project's instructions, "" when it has none. Throws when the store cannot be read: the page must not show an empty box over a text that is there. */
export async function readProjectInstructions(project: unknown): Promise<string> {
  if (!isProject(project)) throw new ProjectInstructionsError("invalid_project", "A project is named by its id or its folder's name.");
  const { value, known } = await getKnown(PROJECT_INSTRUCTIONS_KEY);
  if (!known) throw new ProjectInstructionsError("store_unreadable", "This ClawBox could not read its settings file.");
  return storedMap(value)[project] ?? "";
}

/** Every change after the previous one: a read-modify-write of one key, from two tabs or two people. */
let chain: Promise<unknown> = Promise.resolve();

function change(project: string, text: string): Promise<void> {
  const next = chain.then(async () => {
    const { value, known } = await getKnown(PROJECT_INSTRUCTIONS_KEY);
    if (!known) throw new ProjectInstructionsError("store_unreadable", "This ClawBox could not read its settings file, so nothing was changed.");
    const map = storedMap(value);
    if ((map[project] ?? "") === text) return;
    if (text) map[project] = text;
    else delete map[project];
    await set(PROJECT_INSTRUCTIONS_KEY, Object.keys(map).length > 0 ? map : undefined);
  });
  chain = next.catch(() => undefined);
  return next;
}

/** Replace a project's instructions; an empty text removes them. Answers what is stored now. */
export async function setProjectInstructions(project: unknown, raw: string): Promise<string> {
  if (!isProject(project)) throw new ProjectInstructionsError("invalid_project", "A project is named by its id or its folder's name.");
  const text = tidy(raw);
  if (text.length > MAX_PROJECT_INSTRUCTIONS_CHARS) {
    throw new ProjectInstructionsError("too_long", `Instructions are at most ${MAX_PROJECT_INSTRUCTIONS_CHARS} characters (${text.length} given).`);
  }
  if (redactCredentialShapes(text) !== text) {
    throw new ProjectInstructionsError("secret", "These instructions look like they hold a password or a token. Every run reads them; keep secrets in the project's secret store.");
  }
  await change(project, text);
  return text;
}

/** A deleted project's instructions go with it, the way its secrets do. Never throws. */
export async function deleteProjectInstructions(project: string): Promise<void> {
  if (!isProject(project)) return;
  await change(project, "").catch((err) => {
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
 * team worker's copy, and a copy inside a copy, name the same project. Null for
 * a run in no project of the owner's.
 *
 * Synchronous, because the spawn is: a retry respawns from a `close` handler.
 */
export function projectNamer(): (run: RunPlace) => string | null {
  const chosen = getKnownSync(PROJECT_FOLDER_CONFIG_KEY);
  const roots = new Set<string>();
  for (const base of [...(chosen.known ? [projectFolderFrom(chosen.value)] : []), CODE_PROJECTS_DIR]) {
    roots.add(path.resolve(base));
    // A run records its folder symlink-resolved; the owner's setting may not be.
    try { roots.add(fs.realpathSync(base)); } catch { /* not there: only the spelling as it is */ }
  }
  return ({ projectId, directory }) => {
    if (projectId) return projectId;
    for (const root of roots) {
      if (!directory.startsWith(root + path.sep)) continue;
      const first = path.relative(root, directory).split(path.sep)[0];
      // A dot-folder is state, not a project — the cut the projects listing makes.
      if (first && !first.startsWith(".")) return first;
    }
    return null;
  };
}

/** The instructions this spawn carries, "" for none, null when the store cannot be read: the run still starts, and is told so. Never throws. */
export function instructionsForRun(run: RunPlace): string | null {
  const project = projectNamer()(run);
  if (!isProject(project)) return "";
  const { value, known } = getKnownSync(PROJECT_INSTRUCTIONS_KEY);
  if (!known) {
    console.error("[project-instructions] the settings file could not be read: this run starts without its project's instructions");
    return null;
  }
  return storedMap(value)[project] ?? "";
}

/**
 * The block a run's system prompt carries: orders, unlike the run notes, which
 * are facts — delimited, so the run can tell them from the device's own words,
 * and with the delimiter itself taken out of the text.
 */
export function projectInstructionsBlock(instructions: string | null): string | null {
  // Not silence: whoever reads the result must not take it for work that followed them.
  if (instructions === null) return "Project instructions — this device could not read them for this run, so any the owner of this project wrote are missing here. Say so at the start of your final message.";
  const text = instructions.replace(/<\/?project-instructions>/gi, "").trim();
  if (!text) return null;
  return [
    "Project instructions — what the owner of this project wants from every run in it, a team's planner, workers and reviewers included. Follow them. Where they disagree with your brief above or with your task, the brief and the task come first.",
    "<project-instructions>",
    text,
    "</project-instructions>",
  ].join("\n");
}
