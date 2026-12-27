/**
 * Coding Agent "Machines" (TASK-3655): WHERE a coding team's worker and
 * reviewer runs go — on the box (`local`), on any free healthy machine
 * (`auto`), or on one machine the owner named. The planner, the lead and the
 * final review always run on the box: they read the project folder itself.
 *
 * PURE: no fs, no child_process, no `@/` imports — the MCP server (mcp/) reads
 * the words and the notes from here, and the orchestrator hands in what it
 * read (the machines, the cloud budget) so the decision is a table to test.
 *
 * THE CONTRACT the remote runner and the team view read:
 *
 *   - `Placement` is `local`, `auto` or a machine's NAME. Each role has one in
 *     the owner's setting (`coding_agent_role_placement`, default local for
 *     both); a team may override either (`coding_team_run` `machines`, kept as
 *     `TeamBoard.placement`); the planner may pin one task (`TeamTask.machine`).
 *     A pin is stronger than the team's override, which is stronger than the
 *     setting; a pin holds for the task's worker AND its reviewer.
 *   - `placeRun` decides once per run start, just before it, and never waits:
 *     a machine, or the box — with a NOTE when the box was not what was asked
 *     for. The decision is recorded as `CodingRun.machine` ({id, name}; absent
 *     on the box) and, on the team's cast list, as `TeamRunRef.machine` (the
 *     name) or `TeamRunRef.placementNote`.
 *   - `auto` takes a machine that passed its last test and that nothing holds,
 *     SSH hosts before EC2 (an SSH host costs nothing), no EC2 while the cloud
 *     budget is spent, ONE task per machine; else the box, `no_free_machine`
 *     (or `budget_capped` when the cap is all that stood in the way).
 *   - A NAMED machine that is gone, over the budget, unhealthy or busy is the
 *     box with that note — never a wait, never a failed task.
 *   - `not_remote_capable` and `machine_lost` are the remote runner's: a run
 *     it cannot send, and a machine that dropped mid-run (the task is retried
 *     on the box or another machine).
 */
import { MACHINE_ID_RE, MACHINE_NAME_RE, RESERVED_MACHINE_NAMES, type MachineKind } from "./coding-machines-shape";

/**
 * The owner's switch for the whole feature (Settings -> Coding Agent, "Remote
 * machines"): OFF unless it is exactly `true`. Off, every run is on the box
 * whatever a placement says, and the Machines routes and tools refuse with
 * `machines_off`. Turning it off deletes no machine, and the EC2 sweep still
 * stops what a box left running.
 */
export const CODING_AGENT_MACHINES_ENABLED_CONFIG_KEY = "coding_agent_machines_enabled";

/** The refusal kind while the switch is off, and its sentence. */
export const MACHINES_OFF_KIND = "machines_off";
export const MACHINES_OFF_REFUSAL = "Remote machines are off on this ClawBox: every coding run works on the box. The owner turns them on in the Coding Agent app -> Settings.";
/** The next step the MCP tools give with that refusal. */
export const MACHINES_OFF_NEXT = "Do not retry it. To use other machines, the user turns on Remote machines in the Coding Agent app -> Settings; until then leave any machine choice out and every run works on this ClawBox.";

/** The owner's per-role placement in config.json. */
export const CODING_AGENT_ROLE_PLACEMENT_CONFIG_KEY = "coding_agent_role_placement";

/** The two placement words; anything else a placement says is a machine's name. */
export const PLACEMENT_WORDS = ["local", "auto"] as const;
export type PlacementWord = (typeof PLACEMENT_WORDS)[number];
/** `local`, `auto`, or the name of one of the owner's machines. */
export type Placement = PlacementWord | (string & {});

/** The roles a placement is for: the planner stays on the box. */
export const PLACED_ROLES = ["worker", "reviewer"] as const;
export type PlacedRole = (typeof PLACED_ROLES)[number];

export interface RolePlacement {
  worker: Placement;
  reviewer: Placement;
}

/** A box that never chose: every run on the box, as before machines existed. */
export const DEFAULT_ROLE_PLACEMENT: Readonly<RolePlacement> = Object.freeze({ worker: "local", reviewer: "local" });

/** Why a run is on the box although something else was asked for. */
export const PLACEMENT_NOTES = [
  "no_free_machine",
  "machine_busy",
  "machine_unhealthy",
  "machine_missing",
  "budget_capped",
  "not_remote_capable",
  "machine_lost",
] as const;
export type PlacementNote = (typeof PLACEMENT_NOTES)[number];

/** Each note in a line of English — the team's status text (the app words them in its own locale). */
export const PLACEMENT_NOTE_WORDS: Readonly<Record<PlacementNote, string>> = {
  no_free_machine: "no machine was free and healthy",
  machine_busy: "its machine was busy with another task",
  machine_unhealthy: "its machine did not pass its last test",
  machine_missing: "its machine is no longer on the list",
  budget_capped: "the monthly cloud budget is spent",
  not_remote_capable: "this run cannot be sent to another machine",
  machine_lost: "the connection to its machine was lost",
};

/** Where a run was placed: the machine's id (what the store keys) and name (what the owner sees). */
export interface PlacedMachine {
  id: string;
  name: string;
}

/** `placeRun`'s answer: a machine, or the box — with a note when the box was the fallback. */
export interface PlacementDecision {
  machine: PlacedMachine | null;
  note: PlacementNote | null;
}

/** What the decision reads of a machine: `MachineView` (src/lib/coding-machines.ts) fits it. */
export interface PlacementCandidate {
  id: string;
  name: string;
  kind: MachineKind;
  /** The last test passed; null when it was never tested (not healthy). */
  healthy: boolean | null;
  /** A run holds it right now. */
  busy?: boolean;
}

export interface PlaceRunInput {
  role: PlacedRole;
  /** The owner's Remote machines switch: off, the box, whatever was asked. */
  enabled: boolean;
  /** The owner's setting. */
  setting?: Partial<RolePlacement> | null;
  /** The team's override (`TeamBoard.placement`). */
  override?: Partial<RolePlacement> | null;
  /** The planner's pin on the task (`TeamTask.machine`). */
  pin?: Placement | null;
  /** The owner's machines, in the store's order. */
  machines: readonly PlacementCandidate[];
  /** False for a machine another run holds or is being placed on — one task per machine. */
  isFree?: (id: string) => boolean;
  /** The monthly cloud budget is spent: no EC2 machine (SSH hosts cost nothing). */
  capped?: boolean;
}

type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

/** `local`, `auto` or a machine name — never an id: the owner names machines, the store keys them. */
export function isPlacement(raw: unknown): raw is Placement {
  if (typeof raw !== "string") return false;
  if ((PLACEMENT_WORDS as readonly string[]).includes(raw)) return true;
  return MACHINE_NAME_RE.test(raw) && !RESERVED_MACHINE_NAMES.includes(raw) && !MACHINE_ID_RE.test(raw);
}

export function isPlacementNote(raw: unknown): raw is PlacementNote {
  return typeof raw === "string" && (PLACEMENT_NOTES as readonly string[]).includes(raw);
}

/** A placed machine read back off a record: both halves in their shapes, else null. */
export function placedMachineFrom(raw: unknown): PlacedMachine | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.id !== "string" || !MACHINE_ID_RE.test(m.id)) return null;
  if (typeof m.name !== "string" || !isPlacement(m.name) || (PLACEMENT_WORDS as readonly string[]).includes(m.name)) return null;
  return { id: m.id, name: m.name };
}

/** What `role` asks for: the task's pin, else the team's override, else the owner's setting, else the box. */
export function wantedPlacement(input: Pick<PlaceRunInput, "role" | "setting" | "override" | "pin">): Placement {
  for (const p of [input.pin, input.override?.[input.role], input.setting?.[input.role]]) {
    if (isPlacement(p)) return p;
  }
  return "local";
}

/** Nothing is asked of a machine: the run starts as every run did before machines. */
export function wantsLocal(input: Pick<PlaceRunInput, "role" | "setting" | "override" | "pin">): boolean {
  return wantedPlacement(input) === "local";
}

const onBox = (note: PlacementNote | null = null): PlacementDecision => ({ machine: null, note });
const onMachine = (m: PlacementCandidate): PlacementDecision => ({ machine: { id: m.id, name: m.name }, note: null });

/** Where one run of a team goes — see the contract at the top. Never throws, never waits. */
export function placeRun(input: PlaceRunInput): PlacementDecision {
  if (input.enabled !== true) return onBox();
  const want = wantedPlacement(input);
  if (want === "local") return onBox();
  const capped = input.capped === true;
  const free = (m: PlacementCandidate) => m.busy !== true && (input.isFree ? input.isFree(m.id) : true);
  if (want === "auto") {
    const ready = input.machines.filter((m) => m.healthy === true && free(m));
    // SSH hosts first, each kind in the store's order: an SSH host costs nothing.
    const ordered = [...ready.filter((m) => m.kind === "ssh"), ...ready.filter((m) => m.kind !== "ssh")];
    const pick = ordered.find((m) => !(capped && m.kind === "ec2"));
    if (pick) return onMachine(pick);
    return onBox(ordered.length > 0 ? "budget_capped" : "no_free_machine");
  }
  const named = input.machines.find((m) => m.name === want);
  if (!named) return onBox("machine_missing");
  if (capped && named.kind === "ec2") return onBox("budget_capped");
  if (named.healthy !== true) return onBox("machine_unhealthy");
  if (!free(named)) return onBox("machine_busy");
  return onMachine(named);
}

// ── the owner's setting ────────────────────────────────────────────────────

/** The setting as stored: each half a placement, else the box. */
export function rolePlacementFrom(raw: unknown): RolePlacement {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    worker: isPlacement(r.worker) ? r.worker : DEFAULT_ROLE_PLACEMENT.worker,
    reviewer: isPlacement(r.reviewer) ? r.reviewer : DEFAULT_ROLE_PLACEMENT.reviewer,
  };
}

const PLANNER_STAYS = "The planner always runs on the box: only worker and reviewer have a placement.";

/** One half as a caller typed it: trimmed and lowercased (machine names are lowercase). */
function placementWord(raw: unknown): string | null {
  return typeof raw === "string" ? raw.trim().toLowerCase() : null;
}

function badPlacement(role: string, raw: unknown): string {
  // Never String() on an object: its own toString may throw (or say anything).
  const shown = typeof raw === "string" ? `"${raw.slice(0, 40)}"` : raw !== null && (typeof raw === "object" || typeof raw === "function") ? (Array.isArray(raw) ? "a list" : "an object") : String(raw);
  return `${role}: ${shown} is not a placement. Use local (this box), auto (a free healthy machine) or the name of one of the owner's machines.`;
}

function unknownMachine(role: string, name: string, names: readonly string[]): string {
  return `${role}: "${name}" is not one of this box's machines (${names.length ? names.join(", ") : "none yet"}). Add it under Remote machines first, or use local or auto.`;
}

/**
 * The owner's (or the assistant's) edit to the setting: `{ worker?, reviewer? }`,
 * either half alone. Refused WHOLE on any half that is not a placement, a role
 * that has none (the planner), or — when `machineNames` is given — a name that
 * is not one of the box's machines.
 */
export function applyRolePlacementPatch(current: RolePlacement, patch: unknown, machineNames?: readonly string[] | null): Checked<RolePlacement> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "A placement is an object: { worker?, reviewer? }, each local, auto or a machine's name." };
  }
  const next: RolePlacement = { ...current };
  for (const [key, raw] of Object.entries(patch as Record<string, unknown>)) {
    if (key === "planner") return { ok: false, error: PLANNER_STAYS };
    if (!(PLACED_ROLES as readonly string[]).includes(key)) return { ok: false, error: `"${key.slice(0, 40)}" has no placement: only worker and reviewer do.` };
    const value = placementWord(raw);
    if (!isPlacement(value)) return { ok: false, error: badPlacement(key, raw) };
    if (machineNames && !(PLACEMENT_WORDS as readonly string[]).includes(value) && !machineNames.includes(value)) {
      return { ok: false, error: unknownMachine(key, value, machineNames) };
    }
    next[key as PlacedRole] = value;
  }
  return { ok: true, value: next };
}

// ── a team's override ──────────────────────────────────────────────────────

/** How long `coding_team_run`'s `machines` may be. */
export const MAX_MACHINES_OVERRIDE_CHARS = 120;

export const MACHINES_OVERRIDE_HELP =
  "machines is local, auto or a machine's name for both roles, or worker=<…>,reviewer=<…> with each local, auto or a machine's name; the planner always runs on the box.";

/** The machine names a placement names — what must be checked against the box's machines; none for local and auto. */
export function namedMachines(placement: Partial<RolePlacement> | null | undefined): string[] {
  const words = PLACEMENT_WORDS as readonly string[];
  return [...new Set(Object.values(placement ?? {}).filter((p): p is string => typeof p === "string" && !words.includes(p)))];
}

/** An override as a board keeps it: the valid halves, or null when none is. */
export function placementOverrideFrom(raw: unknown): Partial<RolePlacement> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const out: Partial<RolePlacement> = {};
  for (const role of PLACED_ROLES) if (isPlacement(r[role])) out[role] = r[role] as Placement;
  return Object.keys(out).length ? out : null;
}

/**
 * A team's override as the caller sent it — the MCP tool's ONE flat string:
 * `local` (or `auto`, or a machine's name) for both roles, or
 * `worker=<…>,reviewer=<…>` naming either or both — or the object an app
 * sends. Absent, null or blank: no override. `machineNames`, when given,
 * refuses a name that is not one of the box's machines.
 */
export function parseMachinesOverride(raw: unknown, machineNames?: readonly string[] | null): Checked<Partial<RolePlacement> | null> {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const checked = applyRolePlacementPatch({ ...DEFAULT_ROLE_PLACEMENT }, raw, machineNames);
    if (!checked.ok) return checked;
    const given = Object.keys(raw as object) as PlacedRole[];
    if (given.length === 0) return { ok: true, value: null };
    return { ok: true, value: Object.fromEntries(given.map((role) => [role, checked.value[role]])) as Partial<RolePlacement> };
  }
  if (typeof raw !== "string" || raw.length > MAX_MACHINES_OVERRIDE_CHARS) return { ok: false, error: MACHINES_OVERRIDE_HELP };
  const text = raw.trim().toLowerCase();
  if (!text) return { ok: true, value: null };
  if (!text.includes("=")) {
    if (text.includes(",") || !isPlacement(text)) return { ok: false, error: MACHINES_OVERRIDE_HELP };
    return parseMachinesOverride({ worker: text, reviewer: text }, machineNames);
  }
  const patch: Record<string, string> = {};
  for (const part of text.split(",")) {
    const m = /^\s*([a-z]+)\s*=\s*(\S+)\s*$/.exec(part);
    if (!m) return { ok: false, error: MACHINES_OVERRIDE_HELP };
    if (m[1] === "planner") return { ok: false, error: PLANNER_STAYS };
    // The key written is one of the roles, never the caller's text.
    const role = PLACED_ROLES.find((r) => r === m[1]);
    if (!role) return { ok: false, error: `"${m[1].slice(0, 40)}" has no placement: only worker and reviewer do. ${MACHINES_OVERRIDE_HELP}` };
    if (role in patch) return { ok: false, error: `machines names ${role} twice. ${MACHINES_OVERRIDE_HELP}` };
    patch[role] = m[2];
  }
  const checked = parseMachinesOverride(patch, machineNames);
  return checked.ok ? checked : { ok: false, error: `${checked.error} ${MACHINES_OVERRIDE_HELP}` };
}

/** Where a team's run is, in a few words — the status text: `on <name>`, or on the box and why. */
export function placementWords(ref: { machine?: string | null; placementNote?: string | null }): string | null {
  if (typeof ref.machine === "string" && ref.machine) return `on ${ref.machine}`;
  if (isPlacementNote(ref.placementNote)) return `on this box: ${PLACEMENT_NOTE_WORDS[ref.placementNote]}`;
  return null;
}
