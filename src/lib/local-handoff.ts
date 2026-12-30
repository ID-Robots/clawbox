/**
 * A coding run the on-device chat model hands off (TASK-3583).
 *
 * Gemma 4 E2B (~2B, llama.cpp) cannot build an app or write real code, so its
 * lean turns may start a Coding Agent run on one of the owner's cloud
 * providers. Two things a cloud model gets right on its own, the small model
 * does not, and the run route settles them here for a call made by a turn on
 * that model (the model that answered the turn, TASK-3660 P2):
 *
 *  - WHERE. A run needs an existing folder or project, and the small model
 *    names none, or one that does not exist. Such a run gets a fresh folder in
 *    the owner's project folder, named from the task. A call from a cloud model
 *    keeps the refusal that makes it pick the project the user means.
 *  - ON WHAT. The provider the user named wins (refused when it is not ready):
 *    "local" is the box's own engine, Gemma on llama.cpp, run at a window of
 *    MIN_LOCAL_CODING_CONTEXT_TOKENS for the run's length (TASK-3660 P7) and
 *    never swapped for a cloud provider. Otherwise never the box's own engine —
 *    that is the model handing off: the Coding Agent's default when it is a
 *    cloud provider and ready, else the first ready cloud provider. None ready
 *    is a refusal the model can relay.
 *
 * A resume keeps the folder of the run it continues and the provider it ran
 * on. A run on the box's own engine cannot be continued from this chat: its
 * conversation is kept where only that engine reads it, so on a cloud model
 * the continuation would fail at once ("No conversation found"); it is refused
 * in words the model can relay. Under the owner's local-only AI lock nothing
 * is handed off: the request runs as it came.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "./runtime-path";
import { getAll, resolveConfigRoot } from "@/lib/config-store";
import { getLocalAiConfigStoreAlias } from "@/lib/llamacpp-server";
import { getActiveHarness } from "@/lib/harness";
import { readConfig } from "@/lib/openclaw-config";
import { readHermesConfigValue } from "@/lib/hermes-config-yaml";
import { HERMES_LOCAL_PROVIDER } from "@/lib/hermes-local-ai";
import { checkReadiness, ensureProjectFolder, getCodingProvider, getRun, listRuns, resolveWorkingDirectory } from "@/lib/coding-agent";
import { isHeld } from "@/lib/coding-agent-status";
import { cloudAiLockOn } from "@/lib/feature-engine";
import { readInputPaths } from "@/lib/coding-run-inputs";
import { turnFacts, type RunMessage } from "@/lib/coding-run-messages";
import type { RunChatOrigin } from "@/lib/coding-agent-notify";
import { resolveRunProvider, type CodingProvider } from "@/lib/coding-provider";

/** The cloud providers a hand-off may run on, in the order tried after the default. */
export const HANDOFF_PROVIDERS: readonly CodingProvider[] = ["clawbox-ai", "anthropic", "openai"];

export const NO_CLOUD_PROVIDER_CODE = "no_cloud_provider";
export const NO_CLOUD_PROVIDER_TEXT =
  "No cloud model is ready for coding runs on this ClawBox: connect Claude, Codex or ClawBox AI in the Coding Agent app.";
export const LOCAL_RESUME_CODE = "local_resume";
export const LOCAL_RESUME_TEXT =
  "That coding run ran on this ClawBox's own engine, so it cannot be continued from this chat on a cloud model. Resume it with provider \"local\", start it as a new task, or continue it in the Coding Agent app.";

/**
 * Where the chat runtimes' lean plugins leave, for each `coding_agent_run` and
 * `coding_run_message` call a model makes, which model made it (TASK-3660 P2)
 * and how hard it thought, where the runtime says (TASK-4135): one small file per call,
 * its own (`<turnNoteName(task)>.<call>.json`) — the OpenClaw plugin from the attempt that runs
 * the tool (scripts/openclaw-plugins/clawbox-local-lean), the Hermes one from
 * the provider call whose answer holds it (scripts/hermes-plugins/clawbox_local_lean).
 * Written by the runtime, never by the model; only its `<call>` id travels, in
 * the tool's `turn_note`, which the same plugin sets over the model's.
 */
export function turnNotesDir(): string {
  return path.join(resolveConfigRoot(), "data", "handoff-turns");
}

/** A note older than this is not about the call in hand: the runtime writes it just before the call. */
export const TURN_NOTE_TTL_MS = 2 * 60_000;

/** The stem of a task's notes: the plugins hash the same trimmed text. */
export function turnNoteName(task: string): string {
  return crypto.createHash("sha256").update(task.trim(), "utf8").digest("hex").slice(0, 32);
}

/** A call's own note id, as both plugins make it: 8 random bytes in hex. */
const TURN_NOTE_CALL = /^[0-9a-f]{16}$/;

/**
 * This call's own note, TAKEN: claimed by a rename, so no two requests ever
 * read the same note. Bound to the call (round 6): `call` is the note's id,
 * which the runtime's plugin set in the run tool's `turn_note` over anything
 * the model wrote there, as it wrote the note — so a note another call of the
 * same task left (a cloud call refused before its note was taken, a call whose
 * own note was lost) is never this one's. A call that carries no id is
 * unbound: null, as with no note at all (the route then fails closed on a box
 * with Local AI on llama.cpp). An id with no fresh, readable note under it —
 * one the model made up, a note never written — is "untrusted", and the
 * owner's guard then runs (fails closed).
 */
export async function takeTurnNote(task: string, call: unknown, now = Date.now()): Promise<({ local: boolean } & Pick<RunMessage, "model" | "effort">) | "untrusted" | null> {
  const dir = turnNotesDir();
  let names: string[] = [];
  try {
    names = await fs.promises.readdir(/* turbopackIgnore: true */ dir);
  } catch {
    names = [];
  }
  for (const name of names) {
    const file = path.join(dir, name);
    // Notes go once they are stale.
    const stat = await fs.promises.stat(/* turbopackIgnore: true */ file).catch(() => null);
    if (stat && now - stat.mtimeMs > TURN_NOTE_TTL_MS) await fs.promises.unlink(/* turbopackIgnore: true */ file).catch(() => {});
  }
  if (typeof call !== "string" || !TURN_NOTE_CALL.test(call)) return null;
  const mine = path.join(dir, `${turnNoteName(task)}.${call}.json`);
  const taken = path.join(dir, `.${path.basename(mine)}.${crypto.randomBytes(4).toString("hex")}.taken`);
  try {
    await fs.promises.rename(/* turbopackIgnore: true */ mine, taken);
  } catch {
    // No note under this id (or another request took it first): not this call's.
    return "untrusted";
  }
  try {
    const parsed = JSON.parse(await fs.promises.readFile(/* turbopackIgnore: true */ taken, "utf8")) as { local?: unknown; at?: unknown; model?: unknown; effort?: unknown };
    return typeof parsed.local === "boolean" && typeof parsed.at === "number" && Math.abs(now - parsed.at) <= TURN_NOTE_TTL_MS ? { local: parsed.local, ...turnFacts(parsed) } : "untrusted";
  } catch {
    return "untrusted";
  } finally {
    await fs.promises.unlink(/* turbopackIgnore: true */ taken).catch(() => {});
  }
}

/**
 * Could a turn on this box be on the on-device llama.cpp model at all — the box's chat or any
 * agent's own? Not without Local AI on llama.cpp. A call that left no note on such a box faces the
 * owner's guard (fails closed); on a box without it, it cannot be a local turn. Unreadable: it could.
 */
export async function localModelOnBox(): Promise<boolean> {
  try {
    return getLocalAiConfigStoreAlias(await getAll()) !== null;
  } catch {
    return true;
  }
}

/** Is the box's chat on the on-device llama.cpp model — the one whose turns are lean? */
export async function chatOnLocalModel(): Promise<boolean> {
  try {
    if ((await getActiveHarness()) === "hermes") {
      return (await readHermesConfigValue("model.provider")) === HERMES_LOCAL_PROVIDER;
    }
    const model = (await readConfig())?.agents?.defaults?.model;
    const primary = typeof model === "string" ? model : model?.primary;
    return typeof primary === "string" && primary.trim().startsWith("llamacpp/");
  } catch {
    return false;
  }
}

/** The provider a hand-off runs on, or null when no cloud provider is ready. */
export function pickHandoffProvider(
  named: unknown,
  ownerDefault: CodingProvider,
  ready: (id: CodingProvider) => boolean,
): CodingProvider | null {
  // Asked for on the box's own engine: run there, never sent to a cloud provider (TASK-3660 P7).
  if (named === "local") return "local";
  if (typeof named === "string" && (HANDOFF_PROVIDERS as readonly string[]).includes(named)) return named as CodingProvider;
  const order = HANDOFF_PROVIDERS.includes(ownerDefault) ? [ownerDefault, ...HANDOFF_PROVIDERS] : [...HANDOFF_PROVIDERS];
  return order.find(ready) ?? null;
}

/**
 * A folder name from the task's first words: `build-me-a-one`, never empty.
 * `claim` makes the folder and answers false when the name is already there,
 * so two hand-offs of the same task at once each get their own.
 */
export async function folderNameFor(task: string, claim: (name: string) => Promise<boolean>): Promise<string> {
  const words = task.toLowerCase().normalize("NFKD").replace(/[^a-z0-9\s-]/g, " ").split(/[\s-]+/).filter(Boolean);
  const base = words.slice(0, 5).join("-").slice(0, 40).replace(/-+$/, "") || "task";
  if (await claim(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    if (await claim(`${base}-${n}`)) return `${base}-${n}`;
  }
  const last = `${base}-${Date.now().toString(36)}`;
  if (await claim(last)) return last;
  throw new Error(`No free folder name for "${base}".`);
}

export type HandoffAnswer =
  // `madeFolder`: the folder made for this run (its `directory`), so a refused run removes it again (TASK-3614).
  | { ok: true; projectId: string | null; directory: string | null; provider: CodingProvider; model: unknown; madeFolder?: string }
  | { ok: false; error: string; code: string };

/** Settle where and on what a hand-off from the local model runs; null when the request runs as it came. */
export async function settleLocalHandoff(input: {
  task: string;
  projectId: unknown;
  directory: unknown;
  provider: unknown;
  model: unknown;
  resumeRunId?: unknown;
}): Promise<HandoffAnswer | null> {
  // Under the local-only AI lock no cloud is allowed, so nothing is handed off.
  if (await cloudAiLockOn()) return null;

  // Named as startRun reads it: undefined, null and "" name nothing.
  const namedProvider = input.provider !== undefined && input.provider !== null && input.provider !== "";
  const resumeRunId = typeof input.resumeRunId === "string" ? input.resumeRunId.trim() : "";
  if (resumeRunId) {
    // A run on the box's own engine: on any other provider its conversation is not there, so the run would fail.
    // Asked for on that engine (TASK-3660 P7), it continues there, as it came.
    if (getRun(resumeRunId)?.provider === "local") {
      return input.provider === "local" ? null : { ok: false, error: LOCAL_RESUME_TEXT, code: LOCAL_RESUME_CODE };
    }
    // A resume naming no provider keeps the one its run ran on.
    if (!namedProvider) return null;
  }

  const [readiness, ownerDefault] = await Promise.all([checkReadiness(), getCodingProvider()]);
  const ready = (id: CodingProvider) => readiness.providers.some((p) => p.id === id && p.ready);
  const provider = pickHandoffProvider(input.provider, ownerDefault, ready);
  if (!provider) return { ok: false, error: NO_CLOUD_PROVIDER_TEXT, code: NO_CLOUD_PROVIDER_CODE };
  // A provider the caller named that cannot run now (TASK-3614): queued, it would wait for readiness at
  // the head of the queue and hold every run behind it. Refused as the start's own readiness check refuses it.
  if (!ready(provider)) {
    // Worded as the start's own refusal: what is in every provider's way, then this provider's own problems.
    const shared = readiness.problems.filter((m) => !readiness.providers.some((p) => p.problems.includes(m)));
    const why = [...shared, ...(readiness.providers.find((p) => p.id === provider)?.problems ?? [])].join(" ");
    return { ok: false, error: why || "That provider is not ready for coding runs on this ClawBox: the Coding Agent app says what it needs.", code: "not_ready" };
  }
  // The caller's model rides with the provider it named, or with the one picked when it named none;
  // a model for a provider that was replaced does not.
  const model = !namedProvider || provider === input.provider ? input.model : undefined;
  // Checked as startRun checks it, before any folder is made for a run that would be refused.
  const choice = resolveRunProvider(provider, model, provider);
  if (!choice.ok) return { ok: false, error: choice.error, code: "provider" };

  const projectId = typeof input.projectId === "string" && input.projectId.trim() ? input.projectId : null;
  const directory = typeof input.directory === "string" && input.directory.trim() ? input.directory : null;
  // A resume continues in its run's folder (startRun reads it from that run): no folder is made.
  if (resumeRunId) return { ok: true, projectId, directory, provider, model };
  if (projectId || directory) {
    try {
      await resolveWorkingDirectory({ projectId, directory });
      return { ok: true, projectId, directory, provider, model };
    } catch {
      // Not a folder this box has: the run gets a fresh one, as with none.
    }
  }
  const base = await ensureProjectFolder();
  // The one folder the task itself names (TASK-3660): the run works there, and the owner's guard
  // (holdForOwner) sees the files it holds. A fresh folder only when the task names none, or several.
  const inTask = await foldersNamedInTask(input.task, base);
  if (inTask.length === 1) {
    try {
      await resolveWorkingDirectory({ directory: inTask[0] });
      return { ok: true, projectId: null, directory: inTask[0], provider, model };
    } catch {
      // A folder no run may work in: a fresh one, as with none.
    }
  }
  const name = await folderNameFor(input.task, async (n) => {
    try {
      await fs.promises.mkdir(/* turbopackIgnore: true */ path.join(base, n));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  });
  const made = path.join(base, name);
  return { ok: true, projectId: null, directory: made, provider, model, madeFolder: made };
}

/**
 * The folder a refused hand-off made, removed only while it is still empty: a refusal never costs a file.
 * Kept when a run held on this box (queued, running, paused, a draft) names it: another request was admitted into it meanwhile.
 */
export async function dropHandoffFolder(directory: string | null): Promise<void> {
  if (!directory) return;
  const real = await fs.promises.realpath(/* turbopackIgnore: true */ directory).catch(() => directory);
  if (listRuns(Infinity).some((run) => isHeld(run.status) && (run.directory === directory || run.directory === real))) return;
  await fs.promises.rmdir(/* turbopackIgnore: true */ directory).catch(() => {});
}

// ─── The owner's say before a local turn's files go to a cloud model (TASK-3660) ──

export const OWNER_CONFIRM_CODE = "owner_confirm";
export const OWNER_CONFIRM_TEXT =
  "Nothing has started: this task would send files already in its folder to a cloud model, so the owner is asked on the ClawBox desktop first (Send to the cloud, No, or Do it locally). Tell the user that, and stop.";
export const OWNER_BUSY_TEXT =
  "Nothing has started: the owner is already being asked about another request on the ClawBox desktop, or just said no to this one. Tell the user that, and stop.";

/** What a held hand-off starts with once the owner has answered: the run request as the route would have started it. */
export interface HeldHandoff {
  task: string;
  title?: unknown;
  subtitle?: unknown;
  projectId?: unknown;
  directory?: unknown;
  resumeRunId?: unknown;
  provider?: unknown;
  model?: unknown;
  effort?: unknown;
  deliverable?: unknown;
  acceptance?: unknown;
  inputs?: unknown;
  experience?: unknown;
  baseBranch?: unknown;
  fixCi?: unknown;
  /** The user asked again for work the owner stopped: the owner's-stop check at the answer lets it through, as the route does. */
  userAskedAgain?: unknown;
  /** The chat that asked (findChatOrigin, when the card is raised): told of the run the answer starts. */
  chatOrigin?: RunChatOrigin | null;
  /** The run's own folder: where "Do it locally" runs a resume's task. */
  folder?: string;
  /** The folder the hand-off made for this request: dropped (dropHandoffFolder) when the owner answers No or the card runs out. */
  madeFolder?: string;
}

/** Does the folder hold anything at all? A folder that cannot be read is treated as holding files. */
async function holdsFiles(folder: string): Promise<boolean> {
  try {
    return (await fs.promises.readdir(/* turbopackIgnore: true */ folder)).length > 0;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ENOENT";
  }
}

/**
 * The files and folders that exist which a task names by path, absolute or `~/…` (the account's home):
 * quoted whole, spaces and all, and unquoted with the rest of its line up to each later space or comma, kept
 * exactly as written (`~/Private Documents/pay  roll.csv`) and with its runs of spaces made one, each length
 * that exists. A longer one is looked for only while its folder (up to its last `/`) exists, and the line's
 * spaces are read only that far, so the lookups grow with the task's length, not its square.
 */
async function pathsNamedInTask(task: string): Promise<string[]> {
  const home = os.homedir();
  const resolve = (raw: string) => path.resolve(/* turbopackIgnore: true */ raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw);
  const folders = new Map<string, Promise<boolean>>();
  const inFolder = (raw: string) => {
    const folder = resolve(raw.slice(0, raw.lastIndexOf("/") + 1));
    if (!folders.has(folder)) folders.set(folder, fs.promises.stat(/* turbopackIgnore: true */ folder).then((s) => s.isDirectory(), () => false));
    return folders.get(folder)!;
  };
  const raws = [...task.matchAll(/(["'`])((?:~\/|\/)[^"'`\n]+?)\1/g)].map((m) => m[2]);
  for (const m of task.matchAll(/(?:~\/|\/)[^\s"'`<>()[\]{},;]+/g)) {
    const line = task.slice(m.index ?? 0).split("\n", 1)[0];
    const ends = function* () {
      yield m[0].length;
      for (const w of line.matchAll(/\s+|["'`<>()[\]{},;]/g)) yield w.index ?? 0;
      yield line.length;
    };
    let last = m[0].length - 1;
    for (const end of ends()) {
      if (end <= last) continue;
      last = end;
      const forms = [...new Set([line.slice(0, end), line.slice(0, end).replace(/ {2,}/g, " ")])];
      const alive = [];
      for (const form of forms) if (await inFolder(form)) alive.push(form);
      if (!alive.length) break;
      raws.push(...alive);
    }
  }
  const found = new Set<string>();
  for (const raw of new Set(raws)) {
    // The path exactly as written first (`~/payroll!` is a file of that name); a sentence's closing
    // punctuation (`~/Documents/payroll.xlsx.`) is left off only when no such path exists.
    let candidate = resolve(raw);
    let stat = await fs.promises.stat(/* turbopackIgnore: true */ candidate).catch(() => null);
    if (!stat) {
      candidate = candidate.replace(/[.:!?]+$/, "");
      stat = await fs.promises.stat(/* turbopackIgnore: true */ candidate).catch(() => null);
    }
    if (stat?.isFile() || stat?.isDirectory()) found.add(candidate);
  }
  return [...found];
}

/**
 * The folders under the owner's project folder that a task names: by path
 * (absolute or `~/…`; a file's own folder), or by a top-level folder's own
 * name when that name is no plain word (`payroll-2026`). A small model names
 * the folder in the task far more often than in `directory`.
 */
export async function foldersNamedInTask(task: string, base: string): Promise<string[]> {
  const found = new Set<string>();
  const inside = (p: string) => p !== base && p.startsWith(base + path.sep);
  for (let candidate of await pathsNamedInTask(task)) {
    const stat = await fs.promises.stat(/* turbopackIgnore: true */ candidate).catch(() => null);
    if (stat?.isFile()) candidate = path.dirname(candidate);
    if (inside(candidate)) found.add(path.join(base, path.relative(base, candidate).split(path.sep)[0]));
  }
  const entries = await fs.promises.readdir(/* turbopackIgnore: true */ base, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.length < 4 || /^[a-z]+$/i.test(entry.name)) continue;
    const escaped = entry.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^\\w-])${escaped}($|[^\\w-])`).test(task)) found.add(path.join(base, entry.name));
  }
  return [...found];
}

/**
 * GUARD (TASK-3660): a turn on the local model handing coding work to a CLOUD
 * provider in a folder that already holds files does not start the run. The
 * owner is asked on the desktop card instead — "Send to the cloud", "No" or
 * "Do it locally" — and only that answer starts it (startHeldHandoff). Nothing
 * the model sends can answer it: the card is the owner's alone (the approval
 * route takes the owner's session, never the assistant's bearer), and no
 * argument of the run tool skips it. An empty or new folder runs as before.
 * Null: the request runs as it came.
 */
export async function holdForOwner(held: HeldHandoff): Promise<{ error: string; code: string; busy?: true } | null> {
  // Under the local-only AI lock nothing reaches a cloud model at all.
  if (await cloudAiLockOn()) return null;
  const resumeId = typeof held.resumeRunId === "string" ? held.resumeRunId.trim() : "";
  const resumed = resumeId ? getRun(resumeId) : null;
  const named = held.provider !== undefined && held.provider !== null && held.provider !== "";
  const provider = named ? held.provider : resumed ? resumed.provider : await getCodingProvider();
  if (provider === "local") return null;
  const folder = resumed
    ? resumed.directory
    : await resolveWorkingDirectory({
      projectId: typeof held.projectId === "string" ? held.projectId : null,
      directory: typeof held.directory === "string" ? held.directory : null,
    }).then((r) => r.directory, () => null);
  // Not only the run's folder: the files the task points the run at by path, anywhere on the box
  // (a cloud run reads a USB stick under /media as well as the home), and the project folders it
  // names (several of them, so the hand-off made a fresh one).
  const base = await ensureProjectFolder().catch(() => null);
  const inTask = [
    ...(base ? await foldersNamedInTask(held.task, base) : []),
    ...(await pathsNamedInTask(held.task)),
    // The files given to the run as `inputs`: staged into its inputs folder, the cloud model reads them too.
    ...readInputPaths(held.inputs).filter((p) => path.isAbsolute(p)),
  ];
  let holding: string | null = folder && (await holdsFiles(folder)) ? folder : null;
  for (const p of inTask) {
    if (holding) break;
    if (await holdsFiles(p)) holding = p;
  }
  if (!holding) return null;
  const { requestPowerApproval, PowerApprovalConflict } = await import("@/lib/power-approval");
  const where = typeof provider === "string" ? provider : "cloud";
  // The chat that asks, as the route finds it for a run it starts: the run the owner's answer starts tells it.
  const { findChatOrigin } = await import("@/lib/coding-agent-notify");
  const asked = await findChatOrigin();
  const chatOrigin = asked?.sole === false ? null : asked;
  // The card approves what it shows (round 6): the provider it names and the folder resolved now, not an
  // omitted provider and a bare folder name that the start — or the queue — would resolve again at the answer,
  // after the owner's default or project folder may have changed. A resume keeps its run's own.
  const bound = resumed ? {} : {
    provider,
    ...(folder && !(typeof held.projectId === "string" && held.projectId.trim()) ? { directory: folder } : {}),
  };
  try {
    await requestPowerApproval("coding_handoff", `${path.basename(holding)} → ${where}: ${held.task}`, { ...held, ...bound, folder: folder ?? undefined, chatOrigin });
  } catch (err) {
    // Not kept for the card on screen: `busy` tells the route to drop a folder it made for this request.
    if (err instanceof PowerApprovalConflict) return { error: OWNER_BUSY_TEXT, code: OWNER_CONFIRM_CODE, busy: true };
    throw err;
  }
  return { error: OWNER_CONFIRM_TEXT, code: OWNER_CONFIRM_CODE };
}

/**
 * Start a held hand-off with the owner's answer (src/lib/power-approval.ts):
 * "cloud" as the model asked for it, "local" on the box's own engine (the P7
 * path) in the same folder — a resume's task as a new run there, since a cloud
 * session cannot continue on the engine. A refusal is said on the card.
 */
export async function startHeldHandoff(request: unknown, choice: "cloud" | "local"): Promise<void> {
  const held = request as HeldHandoff;
  if (!held || typeof held.task !== "string") throw new Error("No held coding request");
  const { startOrQueueRun, newRunId, CodingAgentError } = await import("@/lib/coding-agent");
  const { PowerApprovalConflict } = await import("@/lib/power-approval");
  const { ownerStopRefusal, ownerStopWorkForRun, releaseOwnerStopHold } = await import("@/lib/coding-team");
  const { forgetRunChatOrigin, recordRunChatOrigin } = await import("@/lib/coding-agent-notify");
  const { chatOriginKey } = await import("@/lib/chat-tabs");
  const local = choice === "local";
  const resumed = typeof held.resumeRunId === "string" && held.resumeRunId.trim() !== "";
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  // Work the owner stopped while the card waited is refused on the card, as the route refuses it,
  // unless the user asked again; then the start lifts the hold, as the route's does.
  const askedAgain = held.userAskedAgain === true;
  const holdWork = await ownerStopWorkForRun({ task: held.task, projectId: text(held.projectId), directory: text(held.directory), resumeRunId: text(held.resumeRunId) });
  const stopped = holdWork && !askedAgain ? ownerStopRefusal(holdWork) : null;
  if (stopped) throw new PowerApprovalConflict(stopped.message);
  // The folder the card showed (round 7): a project id is kept as an id, and a multi-folder one is resolved
  // again from the project folder as it is now, which the owner may have moved while the card waited.
  const projectId = text(held.projectId)?.trim();
  if (!resumed && projectId) {
    const now = await resolveWorkingDirectory({ projectId }).then((r) => r.directory, () => null);
    if (now !== null && now !== (held.folder ?? null)) {
      throw new PowerApprovalConflict("The project folder changed while this question waited, so the run was not started in a folder this card did not show. Ask for it again.");
    }
  }
  // The chat that asked hears of the run, as one started by the route does: kept under the id before the start.
  const origin = held.chatOrigin ?? null;
  const runId = newRunId();
  if (origin) recordRunChatOrigin(runId, origin);
  try {
    const { run, queued } = await startOrQueueRun({
      runId,
      originSessionKey: origin?.sole ? chatOriginKey(origin.key) : null,
      task: held.task,
      title: held.title,
      subtitle: held.subtitle,
      projectId: local && resumed ? null : text(held.projectId),
      directory: local && resumed ? held.folder ?? null : text(held.directory),
      resumeRunId: local ? null : text(held.resumeRunId),
      provider: local ? "local" : held.provider,
      model: local ? undefined : held.model,
      ...(held.effort !== undefined && held.effort !== null ? { effort: held.effort } : {}),
      source: "agent",
      deliverable: held.deliverable,
      ...(held.acceptance !== undefined && held.acceptance !== null ? { acceptance: held.acceptance } : {}),
      inputs: held.inputs,
      experience: held.experience,
      ...(held.baseBranch !== undefined && held.baseBranch !== null ? { baseBranch: held.baseBranch } : {}),
      // A Fix CI continuation stays one on the cloud; a new run on the engine has no run of its own to fix.
      ...(held.fixCi === true && !local ? { fixCi: true } : {}),
    });
    if (origin && run.id !== runId) recordRunChatOrigin(run.id, origin);
    if (holdWork && askedAgain) releaseOwnerStopHold(holdWork);
    const { pushPendingAction } = await import("@/lib/pending-actions");
    void pushPendingAction({ type: "coding_run", phase: queued ? "queued" : "started", runId: run.id, projectId: run.projectId }, `coding-run:${run.id}`).catch(() => {});
    if (!local) {
      const { standByLocalChatModelSoon } = await import("@/lib/local-ai-runtime");
      void standByLocalChatModelSoon().catch(() => {});
    }
  } catch (err) {
    if (origin) forgetRunChatOrigin(runId);
    // Said on the card in the start's own words: the question is answered and gone, so there is nothing to retry there.
    if (err instanceof CodingAgentError) throw new PowerApprovalConflict(err.message);
    throw new PowerApprovalConflict(`The coding run could not be started: ${err instanceof Error ? err.message : String(err)}`);
  }
}
