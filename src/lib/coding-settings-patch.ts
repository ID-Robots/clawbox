/**
 * THE CODING TEAM'S PREFERENCES THE ASSISTANT MAY CHANGE — and the ones it may not.
 *
 * Every coding-agent setting is written through POST /setup-api/coding-agent/enable,
 * which admits a PERSON's browser session alone: among its fields is the
 * owner's switch for a delegated shell, and the agent — which holds the MCP
 * bearer middleware admits everywhere else — must not be able to grant itself
 * that consent. The owner then asked (2026-10-30) for the assistant to be able
 * to tune the coding TEAM's parameters from the chat: "make the planner run on
 * Sonnet", "turn the review pass on", "allow three runs at once".
 *
 * This module is the seam between the two: the AGENT-SETTABLE set, its
 * validation and its application, built from exactly the validators and
 * setters the enable route uses (`src/lib/coding-agent.ts`,
 * `src/lib/coding-role-models.ts`) so the two doors refuse in one voice and
 * can never disagree about what a value means. `/setup-api/coding-agent/settings`
 * is its route, admitted to the owner's session OR the MCP bearer; the
 * `coding_settings_get` / `coding_settings_set` MCP tools call that route.
 *
 * EXCLUDED ON PURPOSE — the owner's consent surfaces, which stay on the fenced
 * enable route (or their own fenced routes) and are refused here by name with
 * a message that sends the caller to the Settings page:
 *
 *   - `enabled` — the switch for a delegated shell IS the consent.
 *   - `defaultDirectory` — where unattended runs work; the agent choosing
 *     the folder it is let loose in is the folder fence turned inside out.
 *   - `provider` / `providers` — connecting an account spends the owner's
 *     money or credentials; a role may only be PINNED to a provider the owner
 *     already connected (checked below).
 *   - `realBrowser` — putting a browser on the owner's screen is a consent,
 *     and a tool that could turn it back on makes the owner's "no" temporary
 *     (the same reason `browser_auto_open` has no tool).
 *   - `allowRules` (`coding-agent/permissions`), `injectSecrets` and the
 *     secret store (`coding-agent/secrets`) — what a run may do and what it is
 *     handed; both carry a same-origin fence on top of the cookie.
 *   - `setupComplete`, `clearHarnessFault` — the wizard's and the fault's
 *     state, the owner's to move.
 *
 * HALF-SETTABLE: `acceptanceChecks` and `acceptanceMinFiles` check the
 * assistant's own runs, so it may switch them on or lower the size, while
 * switching them off or raising the size is the owner's (`owner_setting`).
 * Likewise `machinesEnabled`: the assistant may switch Remote machines OFF;
 * switching them ON is the owner's (`owner_setting`), like adding a machine.
 *
 * PURE VALIDATION FIRST, then the writes: a patch is checked WHOLE and refused
 * before any setter runs, the way the enable route checks its body, so a body
 * carrying a good effort and a bad parallel-run count moves nothing.
 */
import {
  checkProjectReviewRounds,
  checkRoleModelsPatch,
  checkRolePlacementPatch,
  CodingAgentError,
  getAcceptanceMinFiles,
  getCodingAgentStatus,
  getMachinesEnabled,
  getProjectReviewRounds,
  getReviewBots,
  getReviewRounds,
  HISTORY_RETENTION_MODES,
  hostMaxParallelRuns,
  MIN_MAX_PARALLEL_RUNS,
  OFFERED_EFFORT_LEVELS,
  setAutoMerge,
  setAutoPr,
  setCodingGitAuthor,
  setEffort,
  setGenerateMedia,
  setHistoryRetention,
  setMaxParallelRuns,
  setPrBodyIncludesTask,
  setProjectReviewRounds,
  setReviewBots,
  setReviewPass,
  setAcceptanceChecks,
  setAcceptanceMinFiles,
  setReviewRounds,
  setRoleModels,
  setMachineSettings,
  setTeamDynamic,
  setTeamsAtOnce,
  setTeamsPerProject,
  MAX_TEAMS_AT_ONCE,
  MIN_TEAMS_AT_ONCE,
  proofProjectNamed,
  REVIEW_BOTS_REFUSAL,
  resolveWorkingDirectory,
  TEAMS_PER_PROJECT_MODES,
  type CodingAgentStatus,
  type HistoryRetentionChange,
} from "./coding-agent";
import { MAX_ACCEPTANCE_MIN_FILES, MIN_ACCEPTANCE_MIN_FILES } from "./coding-acceptance";
import {
  applyProjectFinishStepsPatch,
  MAX_CUSTOM_FINISH_STEPS,
  MAX_FINISH_STEP_EDITS,
  MAX_FINISH_STEP_COMMAND_CHARS,
  readProjectFinishStepsPatch,
  type FinishStepPlan,
  type ProjectFinishStepsPatch,
} from "./coding-finish-steps";
import { projectFinishStepsPlan, readProjectFinishSteps, setFinishStepsSwitch, setProjectFinishSteps } from "./coding-finish-steps-run";
import {
  MAX_PROOF_TIMEOUT_SEC,
  MIN_PROOF_TIMEOUT_SEC,
  PROOF_PUBLISH_MODES,
  PROOF_PUBLISH_RAISE_REFUSAL,
  raisesProofPublish,
  readProjectProofPackPatch,
  type ProjectProofPack,
  type ProjectProofPackPatch,
} from "./coding-proof-pack";
import { readProjectProofPack, setProjectProofPack, type ProofProject } from "./coding-proof-pack-run";
import { isProjectScope } from "./project-mcp-servers";
import { CODING_GIT_EMAIL_REFUSAL, CODING_GIT_NAME_REFUSAL, normalizeCodingGitEmail, normalizeCodingGitName } from "./coding-git-identity";
import { MAX_FIX_ROUNDS, MIN_FIX_ROUNDS } from "./coding-fix-rounds";
import { DEFAULT_REVIEW_BOTS, normalizeReviewBots } from "./coding-review-state";
import { PR_BODY_TASK_MODES } from "./coding-pr-body";
import { MACHINES_OFF_KIND, MACHINES_OFF_REFUSAL } from "./coding-machines-placement";
import { isCodingProvider, type CodingProvider } from "./coding-provider";
import { MODEL_ROLES, ROLE_AUTO, ROLE_EFFORT_LEVELS, ROLE_MODEL_TIERS, roleModelOptions } from "./coding-role-models";
import {
  AGENT_SETTABLE_FIELDS,
  OWNER_ONLY_FIELDS,
  OWNER_SETTING_KIND,
  SETTINGS_PAGE_SENTENCE,
  type AgentSettableField,
} from "./coding-settings-shape";
import { logSafe } from "./log-safe";

// The set itself is in coding-settings-shape.ts (pure), so the MCP server can
// name the fields and the choices without importing the runner; re-exported
// here so a caller of the seam has one import.
export {
  AGENT_SETTABLE_FIELDS,
  OWNER_ONLY_FIELDS,
  OWNER_SETTING_KIND,
  SETTINGS_PAGE_SENTENCE,
  type AgentSettableField,
};

/**
 * The current values of exactly the settable set, plus the choices a caller
 * needs to offer valid ones: what `getCodingAgentStatus` already knows, cut
 * down to what the assistant may touch.
 */
export interface CodingSettingsView {
  effort: CodingAgentStatus["effort"];
  /** The levels the panel offers — what `effort` may be set to. */
  effortLevels: readonly string[];
  /** Every role, every half, "auto" where nothing is stored. */
  roleModels: CodingAgentStatus["roleModels"];
  /** What each role resolves to right now, and whether its provider can run. */
  roleModelMap: CodingAgentStatus["roleModelMap"];
  /** The owner's Remote machines switch: off, every run is on the box and a placement is refused. */
  machinesEnabled: boolean;
  /** Where a team's workers and reviewers run: local, auto or a machine's name. */
  rolePlacement: CodingAgentStatus["rolePlacement"];
  /** `auto` resets a half; a role's `model` may also be one of these tiers or a model id of its provider. */
  roleModelTiers: readonly string[];
  /** The levels a role's own `effort` may be pinned to (a planner or reviewer never runs above xhigh). */
  roleEffortLevels: readonly string[];
  /** The accounts the owner connected — the only providers a role may be pinned to. */
  connectedProviders: CodingProvider[];
  /** The models a role may be pinned to on each connected provider. */
  providerModels: Record<string, readonly string[]>;
  reviewPass: boolean;
  /** Acceptance checks (src/lib/coding-acceptance.ts): the switch, absent = on. */
  acceptanceChecks: boolean;
  /** The files a run must change before a list its builder drafted is checked, and the range offered. */
  acceptanceMinFiles: number;
  minAcceptanceMinFiles: number;
  maxAcceptanceMinFiles: number;
  autoPr: boolean;
  autoMerge: boolean;
  prBodyIncludesTask: CodingAgentStatus["prBodyIncludesTask"];
  prBodyTaskModes: readonly string[];
  teamDynamic: boolean;
  teamsAtOnce: number;
  minTeamsAtOnce: number;
  maxTeamsAtOnce: number;
  teamsPerProject: CodingAgentStatus["teamsPerProject"];
  teamsPerProjectModes: readonly string[];
  maxParallelRuns: number;
  minMaxParallelRuns: number;
  maxMaxParallelRuns: number;
  historyRetention: CodingAgentStatus["historyRetention"];
  historyRetentionModes: readonly string[];
  generateMedia: boolean;
  gitAuthorName: string | null;
  gitAuthorEmail: string | null;
  maxGitAuthorChars: number;
  /** The cap on a change's fix rounds, 0 = off, and the range offered. */
  fixRounds: number;
  minFixRounds: number;
  maxFixRounds: number;
  /** Projects with a cap of their own. */
  fixRoundsByProject: Record<string, number>;
  /** The review bots' logins and check names, and the default list. */
  reviewBots: string[];
  defaultReviewBots: string[];
  /** The owner's switch for every project's finish steps. */
  finishSteps: boolean;
  /** One project's finish steps — present when the read named a project. */
  projectFinishSteps?: ProjectFinishStepsView;
  /** One project's proof pack settings — present when the read named a project. */
  projectProofPack?: ProjectProofPackView;
}

/** A project's proof pack settings as the settings door shows them, with the choices and bounds beside them. */
export interface ProjectProofPackView extends ProjectProofPack {
  project: string;
  /** Which of a code project and a folder project of that name it is. */
  kind: ProofProject["kind"];
  publishModes: readonly string[];
  minTimeoutSec: number;
  maxTimeoutSec: number;
  maxCommandChars: number;
}

/** A project's finish steps as the settings door shows them: detected, edited, custom, built-in. */
export interface ProjectFinishStepsView {
  project: string;
  steps: FinishStepPlan[];
  maxCustom: number;
  maxCommandChars: number;
}

/**
 * The settable set as it stands, off one status read — with one project's
 * finish steps and proof pack when `project` is named (`proofKind`: which
 * project of that name the proof pack is about, see proofProjectOf).
 */
export async function readCodingSettings(project?: string | null, proofKind?: string | null): Promise<CodingSettingsView> {
  const view = settingsViewFrom(await getCodingAgentStatus());
  if (project) {
    // The finish steps' read refuses a name that is no project first.
    view.projectFinishSteps = await readProjectFinishStepsView(project);
    view.projectProofPack = await readProjectProofPackView(project, proofKind);
  }
  return view;
}

/** One project's proof pack settings: the defaults (the safe summary, screenshots on, no command) for a project nobody touched. */
export async function readProjectProofPackView(project: string, kind?: string | null): Promise<ProjectProofPackView> {
  if (!isProjectScope(project)) throw new CodingAgentError("invalid", "That is not a project name.");
  const found = await proofProjectOf(project, kind);
  return {
    project,
    kind: found.kind,
    ...(await readProjectProofPack(found)),
    publishModes: PROOF_PUBLISH_MODES,
    minTimeoutSec: MIN_PROOF_TIMEOUT_SEC,
    maxTimeoutSec: MAX_PROOF_TIMEOUT_SEC,
    maxCommandChars: MAX_FINISH_STEP_COMMAND_CHARS,
  };
}

/**
 * One project's steps, detected in its folder now and merged with what the
 * owner changed. The folder is found the way a run finds it, so a name that is
 * not a project the owner's runs could reach is refused rather than read.
 */
export async function readProjectFinishStepsView(project: string): Promise<ProjectFinishStepsView> {
  if (!isProjectScope(project)) throw new CodingAgentError("invalid", "That is not a project name.");
  const directory = await projectScopeDirectory(project);
  return { project, steps: await projectFinishStepsPlan(directory, project), maxCustom: MAX_CUSTOM_FINISH_STEPS, maxCommandChars: MAX_FINISH_STEP_COMMAND_CHARS };
}

/**
 * The folder a project scope names: a code project of that id when there is
 * one, else the folder of that name in the owner's project folder — the two
 * things a run's scope can be. Refused when it is neither.
 */
async function projectScopeDirectory(project: string): Promise<string> {
  try {
    return (await resolveWorkingDirectory({ projectId: project })).directory;
  } catch (err) {
    if (!(err instanceof CodingAgentError)) throw err;
    return (await resolveWorkingDirectory({ directory: project })).directory;
  }
}

/**
 * The project a proof pack setting is about, filed as its runs read it
 * (proofProjectFor): `kind` says which of a code project and a folder project
 * of that name; without it, the code project when there is one, else the
 * folder, the way projectScopeDirectory finds the same name.
 */
async function proofProjectOf(project: string, kind: unknown): Promise<ProofProject> {
  if (kind != null && kind !== "codeProject" && kind !== "folder") throw new CodingAgentError("invalid", 'kind is "codeProject" or "folder".');
  const resolved = kind === "folder" ? await resolveWorkingDirectory({ directory: project })
    : kind === "codeProject" ? await resolveWorkingDirectory({ projectId: project })
      : await resolveWorkingDirectory({ projectId: project }).catch((err: unknown) => {
        if (err instanceof CodingAgentError) return resolveWorkingDirectory({ directory: project });
        throw err;
      });
  // A code project by the id its runs record (a multi-folder project's id resolves to its folder).
  return resolved.projectId ? proofProjectNamed("codeProject", resolved.projectId) : proofProjectNamed("folder", project);
}

/** The view cut out of a status the caller already holds (the route re-reads once after a write). */
export function settingsViewFrom(status: CodingAgentStatus): CodingSettingsView {
  return {
    effort: status.effort,
    effortLevels: status.effortLevels,
    roleModels: status.roleModels,
    roleModelMap: status.roleModelMap,
    machinesEnabled: status.machinesEnabled,
    rolePlacement: status.rolePlacement,
    roleModelTiers: ROLE_MODEL_TIERS,
    roleEffortLevels: ROLE_EFFORT_LEVELS,
    connectedProviders: status.connectedProviders,
    providerModels: Object.fromEntries(status.connectedProviders.map((p) => [p, roleModelOptions(p)])),
    reviewPass: status.reviewPass,
    acceptanceChecks: status.acceptanceChecks,
    acceptanceMinFiles: status.acceptanceMinFiles,
    minAcceptanceMinFiles: MIN_ACCEPTANCE_MIN_FILES,
    maxAcceptanceMinFiles: MAX_ACCEPTANCE_MIN_FILES,
    autoPr: status.autoPr,
    autoMerge: status.autoMerge,
    prBodyIncludesTask: status.prBodyIncludesTask,
    prBodyTaskModes: PR_BODY_TASK_MODES,
    teamDynamic: status.teamDynamic,
    teamsAtOnce: status.teamsAtOnce,
    minTeamsAtOnce: status.minTeamsAtOnce,
    maxTeamsAtOnce: status.maxTeamsAtOnce,
    teamsPerProject: status.teamsPerProject,
    teamsPerProjectModes: TEAMS_PER_PROJECT_MODES,
    maxParallelRuns: status.maxParallelRuns,
    minMaxParallelRuns: status.minMaxParallelRuns,
    maxMaxParallelRuns: status.maxMaxParallelRuns,
    historyRetention: status.historyRetention,
    historyRetentionModes: HISTORY_RETENTION_MODES,
    generateMedia: status.generateMedia,
    gitAuthorName: status.gitAuthorName,
    gitAuthorEmail: status.gitAuthorEmail,
    maxGitAuthorChars: status.maxGitAuthorChars,
    fixRounds: status.fixRounds,
    minFixRounds: status.minFixRounds,
    maxFixRounds: status.maxFixRounds,
    fixRoundsByProject: status.fixRoundsByProject,
    reviewBots: status.reviewBots,
    defaultReviewBots: status.defaultReviewBots,
    finishSteps: status.finishSteps,
  };
}

/** A patch that passed `checkCodingSettingsPatch`: only settable fields, each of the right shape. */
export type CodingSettingsPatch = Partial<Record<AgentSettableField, unknown>>;

export type CodingSettingsCheck =
  | { ok: true; patch: CodingSettingsPatch; fields: AgentSettableField[] }
  | { ok: false; error: string; kind: typeof OWNER_SETTING_KIND | typeof MACHINES_OFF_KIND | "invalid" };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const refuse = (error: string, kind: typeof OWNER_SETTING_KIND | typeof MACHINES_OFF_KIND | "invalid" = "invalid"): CodingSettingsCheck => ({ ok: false, error, kind });

/** A write's own re-check refusing the assistant the owner's setting: answered as the check's `owner_setting` is. */
export class OwnerSettingError extends Error {
  readonly kind = OWNER_SETTING_KIND;
}

/**
 * What the assistant is told when it names review bots. `invalid`, not
 * `owner_setting`: that kind sends the owner to the Settings page, which has
 * no field for the list.
 */
export const REVIEW_BOTS_OWNER_REFUSAL =
  "The review-bot list is not the assistant's to change: it decides whose change requests a pull request may be merged past. The assistant may only put the default list back while the owner has not set a list of their own.";

/**
 * What the assistant is told when it turns the fix-round cap off — `invalid`
 * for the same reason. Off hands a pull request to the checks-only watcher,
 * which merges on green and reads no review: the merge gate again.
 */
export const FIX_ROUNDS_OFF_OWNER_REFUSAL =
  "Turning the fix-round cap off (0) is not the assistant's to do: a pull request is then merged once its checks pass, with no review read. The assistant may set 1 or more.";

/** Raising the acceptance size is the owner's: the assistant's runs are what it checks. */
/** The assistant publishing more of a project's proof pack than it does now. */
const PROOF_PUBLISH_RAISE_OWNER_REFUSAL = `${PROOF_PUBLISH_RAISE_REFUSAL} ${SETTINGS_PAGE_SENTENCE}`;
const ACCEPTANCE_SIZE_OWNER_REFUSAL = `Raising the number of changed files a run's own acceptance checks wait for is the owner's alone. ${SETTINGS_PAGE_SENTENCE}`;

/** The sentence a bad switch value gets — the setters' own wording, per switch. */
const SWITCH_REFUSAL: Readonly<Record<string, string>> = {
  reviewPass: "The review pass switch must be true or false.",
  acceptanceChecks: "The acceptance checks switch must be true or false.",
  autoPr: "The pull-request switch must be true or false.",
  autoMerge: "The merge switch must be true or false.",
  generateMedia: "The media switch must be true or false.",
  teamDynamic: "The team lead switch must be true or false.",
  machinesEnabled: "The remote machines switch must be true or false.",
  finishSteps: "The finish steps switch must be true or false.",
};

/**
 * Is this body a patch this door may apply? Refused WHOLE — before any setter
 * runs — on a field the assistant may never change (`owner_setting`, naming
 * the Settings page), a field nobody knows, an empty body, or any value the
 * enable route would refuse, with the enable route's own sentence.
 *
 * The role-model check reads what is stored (a model named alone runs on the
 * role's stored provider), which is why this is async. On top of
 * `checkRoleModelsPatch`, a role's PROVIDER must be one the owner connected:
 * the enable route lets the owner pick a provider before pasting its key, but
 * the assistant pinning a role to an account nobody connected is a team that
 * cannot start, and the choice of which accounts pay is the owner's.
 */
/**
 * Off for a project is a 0 of its own, or its cap taken off while the owner's
 * own cap is (or stays) 0 — the owner's alone (FIX_ROUNDS_OFF_OWNER_REFUSAL).
 */
function turnsProjectCapOff(caps: Record<string, number | null>, ownerCap: unknown): boolean {
  const values = Object.values(caps);
  return values.includes(0) || (ownerCap === 0 && values.includes(null));
}

/** The default review-bot list, in any order and case. */
function isDefaultBotList(bots: readonly string[]): boolean {
  const key = (list: readonly string[]) => list.map((b) => b.toLowerCase()).sort().join("\n");
  return key(bots) === key(DEFAULT_REVIEW_BOTS);
}

export async function checkCodingSettingsPatch(body: unknown, connectedProviders: readonly CodingProvider[], opts: { owner?: boolean } = {}): Promise<CodingSettingsCheck> {
  if (!isPlainObject(body)) return refuse("Invalid request body: expected an object of settings to change.");
  const keys = Object.keys(body);
  for (const key of keys) {
    if ((OWNER_ONLY_FIELDS as readonly string[]).includes(key)) {
      return refuse(`"${key}" is not a setting the assistant may change. ${SETTINGS_PAGE_SENTENCE}`, OWNER_SETTING_KIND);
    }
    if (!(AGENT_SETTABLE_FIELDS as readonly string[]).includes(key)) {
      return refuse(`Unknown setting "${key}". The settings that can be changed here: ${AGENT_SETTABLE_FIELDS.join(", ")}.`);
    }
  }
  if (keys.length === 0) {
    return refuse(`Nothing to change. Name at least one of: ${AGENT_SETTABLE_FIELDS.join(", ")}.`);
  }
  const patch = body as CodingSettingsPatch;

  if ("effort" in patch && !(OFFERED_EFFORT_LEVELS as readonly unknown[]).includes(patch.effort)) {
    return refuse(`Effort must be one of: ${OFFERED_EFFORT_LEVELS.join(", ")}.`);
  }
  for (const field of Object.keys(SWITCH_REFUSAL)) {
    if (field in patch && typeof patch[field as AgentSettableField] !== "boolean") return refuse(SWITCH_REFUSAL[field]);
  }
  if ("prBodyIncludesTask" in patch && !(PR_BODY_TASK_MODES as readonly unknown[]).includes(patch.prBodyIncludesTask)) {
    return refuse(`What a pull request includes of the task must be one of: ${PR_BODY_TASK_MODES.join(", ")}.`);
  }
  if ("maxParallelRuns" in patch) {
    const runs = patch.maxParallelRuns;
    if (typeof runs !== "number" || !Number.isInteger(runs) || runs < MIN_MAX_PARALLEL_RUNS || runs > hostMaxParallelRuns()) {
      return refuse(`The number of runs at once must be a whole number between ${MIN_MAX_PARALLEL_RUNS} and ${hostMaxParallelRuns()}.`);
    }
  }
  if ("acceptanceMinFiles" in patch) {
    const files = patch.acceptanceMinFiles;
    if (typeof files !== "number" || !Number.isInteger(files) || files < MIN_ACCEPTANCE_MIN_FILES || files > MAX_ACCEPTANCE_MIN_FILES) {
      return refuse(`The number of changed files must be a whole number between ${MIN_ACCEPTANCE_MIN_FILES} and ${MAX_ACCEPTANCE_MIN_FILES}.`);
    }
  }
  // The acceptance checks are the check on the assistant's own work: it may
  // switch them on and have them run on smaller runs, never switch them off or
  // raise the size — the owner's alone, refused like a finish step's command.
  if (opts.owner !== true) {
    if (patch.acceptanceChecks === false) {
      return refuse(`Switching the acceptance checks off is the owner's alone. ${SETTINGS_PAGE_SENTENCE}`, OWNER_SETTING_KIND);
    }
    if ("acceptanceMinFiles" in patch && (patch.acceptanceMinFiles as number) > (await getAcceptanceMinFiles())) {
      return refuse(ACCEPTANCE_SIZE_OWNER_REFUSAL, OWNER_SETTING_KIND);
    }
    // Remote machines on sends a run's checkout and credentials off the box:
    // the owner's consent, like the machines themselves. Off stays anyone's.
    if (patch.machinesEnabled === true) {
      return refuse(`Turning Remote machines on is the owner's alone. ${SETTINGS_PAGE_SENTENCE}`, OWNER_SETTING_KIND);
    }
  }
  if ("teamsAtOnce" in patch) {
    const teams = patch.teamsAtOnce;
    if (typeof teams !== "number" || !Number.isInteger(teams) || teams < MIN_TEAMS_AT_ONCE || teams > MAX_TEAMS_AT_ONCE) {
      return refuse(`The number of teams at once must be a whole number between ${MIN_TEAMS_AT_ONCE} and ${MAX_TEAMS_AT_ONCE}.`);
    }
  }
  if ("teamsPerProject" in patch && !(TEAMS_PER_PROJECT_MODES as readonly unknown[]).includes(patch.teamsPerProject)) {
    return refuse(`Teams per project must be one of: ${TEAMS_PER_PROJECT_MODES.join(", ")}.`);
  }
  if ("fixRounds" in patch) {
    const rounds = patch.fixRounds;
    if (typeof rounds !== "number" || !Number.isInteger(rounds) || rounds < MIN_FIX_ROUNDS || rounds > MAX_FIX_ROUNDS) {
      return refuse(`The fix-round cap must be a whole number between ${MIN_FIX_ROUNDS} and ${MAX_FIX_ROUNDS} (0 turns it off).`);
    }
    if (rounds === 0 && opts.owner !== true) return refuse(FIX_ROUNDS_OFF_OWNER_REFUSAL);
  }
  if ("fixRoundsByProject" in patch) {
    const refusal = checkProjectReviewRounds(patch.fixRoundsByProject, await getProjectReviewRounds());
    if (refusal) return refuse(refusal);
    if (opts.owner !== true) {
      const ownerCap = "fixRounds" in patch ? patch.fixRounds : await getReviewRounds();
      if (turnsProjectCapOff(patch.fixRoundsByProject as Record<string, number | null>, ownerCap)) return refuse(FIX_ROUNDS_OFF_OWNER_REFUSAL);
    }
  }
  if ("reviewBots" in patch && patch.reviewBots !== null) {
    if (!normalizeReviewBots(patch.reviewBots)) return refuse(REVIEW_BOTS_REFUSAL);
    // The list decides whose change request the pull-request loop may take as
    // answered and whose replied-to threads it drops — the merge gate. Naming
    // an account on it is the owner's alone.
    if (opts.owner !== true) return refuse(REVIEW_BOTS_OWNER_REFUSAL);
  }
  if ("reviewBots" in patch && patch.reviewBots === null && opts.owner !== true) {
    // The default is not always the strictest list: an owner who took a bot
    // off it keeps that bot's change requests and replied-to threads blocking.
    // Putting the default back over the owner's own list is the owner's too.
    if (!isDefaultBotList(await getReviewBots())) return refuse(REVIEW_BOTS_OWNER_REFUSAL);
  }
  if ("historyRetention" in patch && !(HISTORY_RETENTION_MODES as readonly unknown[]).includes(patch.historyRetention)) {
    return refuse(`The run history setting must be one of: ${HISTORY_RETENTION_MODES.join(", ")}.`);
  }
  // Both halves of the commit identity: a string, or null / "" to clear one.
  // Checked here with the resolver's own normaliser so a bad address refuses
  // the whole body before the name beside it is written (the setter checks
  // both before writing either, but the other fields would already be saved).
  if ("gitAuthorName" in patch) {
    const raw = patch.gitAuthorName;
    if (raw !== null && typeof raw !== "string") return refuse(CODING_GIT_NAME_REFUSAL);
    if (typeof raw === "string" && raw.trim() !== "" && !normalizeCodingGitName(raw)) return refuse(CODING_GIT_NAME_REFUSAL);
  }
  if ("gitAuthorEmail" in patch) {
    const raw = patch.gitAuthorEmail;
    if (raw !== null && typeof raw !== "string") return refuse(CODING_GIT_EMAIL_REFUSAL);
    if (typeof raw === "string" && raw.trim() !== "" && !normalizeCodingGitEmail(raw)) return refuse(CODING_GIT_EMAIL_REFUSAL);
  }
  if ("roleModels" in patch) {
    const connected = connectedProviders.length ? connectedProviders : [];
    if (isPlainObject(patch.roleModels)) {
      for (const role of MODEL_ROLES) {
        const entry = patch.roleModels[role];
        if (!isPlainObject(entry) || !("provider" in entry)) continue;
        const provider = entry.provider;
        if (provider === null || provider === ROLE_AUTO) continue;
        if (isCodingProvider(provider) && !connected.includes(provider)) {
          return refuse(
            `roleModels.${role}.provider must be one of the connected providers (${connected.join(", ")}), or ${ROLE_AUTO}. Connecting an account is the owner's: ${SETTINGS_PAGE_SENTENCE}`,
          );
        }
      }
    }
    // The shape, the roles, the fields, the provider/model pairs — the
    // library's own verdict, against what is stored.
    const refusal = await checkRoleModelsPatch(patch.roleModels);
    if (refusal) return refuse(refusal);
  }
  if ("rolePlacement" in patch) {
    // Remote machines off (and not turned on by this patch): no placement at all.
    if (!("machinesEnabled" in patch ? patch.machinesEnabled === true : await getMachinesEnabled())) return refuse(MACHINES_OFF_REFUSAL, MACHINES_OFF_KIND);
    // Either half; a name must be one of the machines the owner added.
    const refusal = await checkRolePlacementPatch(patch.rolePlacement);
    if (refusal) return refuse(refusal);
  }

  if ("projectFinishSteps" in patch) {
    // One project's steps: `{ project, steps?, custom? }`. A command is the
    // owner's alone (readProjectFinishStepsPatch says why), refused to anyone
    // else as the owner's setting it is.
    const raw = patch.projectFinishSteps;
    const project = isPlainObject(raw) ? raw.project : undefined;
    if (typeof project !== "string" || !isProjectScope(project)) {
      return refuse("projectFinishSteps needs the project it is about: { project: \"<name>\", steps?, custom? }.");
    }
    const read = readProjectFinishStepsPatch(raw, opts.owner === true);
    if (!read.ok) return read.ownerOnly ? refuse(`${read.error} ${SETTINGS_PAGE_SENTENCE}`, OWNER_SETTING_KIND) : refuse(read.error);
    // A project this box does not have is refused here, before anything is written.
    try {
      await projectScopeDirectory(project);
    } catch (err) {
      if (err instanceof CodingAgentError) return refuse(err.message);
      throw err;
    }
    // Bounded: any step id may be switched, so the changes a project keeps are counted.
    if (Object.keys(applyProjectFinishStepsPatch(await readProjectFinishSteps(project), read.patch).steps).length > MAX_FINISH_STEP_EDITS) {
      return refuse(`A project keeps changes to at most ${MAX_FINISH_STEP_EDITS} finish steps. Put a step back as it was detected before changing another.`);
    }
    patch.projectFinishSteps = { project, patch: read.patch };
  }

  if ("projectProofPack" in patch) {
    // One project's proof pack: `{ project, publish?, screens?, command?, timeoutSec? }`.
    // A command and its time limit are the owner's alone, and so is publishing
    // more than the project does now (readProjectProofPackPatch says why),
    // refused to anyone else as the owner's setting they are.
    const raw = patch.projectProofPack;
    const project = isPlainObject(raw) ? raw.project : undefined;
    if (typeof project !== "string" || !isProjectScope(project)) {
      return refuse("projectProofPack needs the project it is about: { project: \"<name>\", kind?, publish?, screens?, command?, timeoutSec? }.");
    }
    const finishFor = (patch.projectFinishSteps as { project?: unknown } | undefined)?.project;
    if (finishFor !== undefined && finishFor !== project) {
      return refuse("projectFinishSteps and projectProofPack name different projects. Change one project at a time.");
    }
    const read = readProjectProofPackPatch(raw, opts.owner === true);
    if (!read.ok) return read.ownerOnly ? refuse(`${read.error} ${SETTINGS_PAGE_SENTENCE}`, OWNER_SETTING_KIND) : refuse(read.error);
    // A project this box does not have is refused here, before anything is written.
    let proofProject: ProofProject;
    try {
      proofProject = await proofProjectOf(project, (raw as { kind?: unknown }).kind);
    } catch (err) {
      if (err instanceof CodingAgentError) return refuse(err.message);
      throw err;
    }
    // Publishing more than the project does now is the owner's: the assistant
    // may lower it (to none) but never raise it back. Checked again as written.
    if (opts.owner !== true && raisesProofPublish(await readProjectProofPack(proofProject), read.patch)) {
      return refuse(PROOF_PUBLISH_RAISE_OWNER_REFUSAL, OWNER_SETTING_KIND);
    }
    patch.projectProofPack = { project: proofProject, patch: read.patch };
  }

  const fields = AGENT_SETTABLE_FIELDS.filter((f) => f in patch);
  return { ok: true, patch, fields };
}

export interface CodingSettingsApplied {
  /** The fields this call changed, in the order they were applied. */
  changed: AgentSettableField[];
  /** What happened to Claude Code's transcript period, when the history setting moved. */
  transcripts: HistoryRetentionChange["transcripts"];
  /** The settable set re-read after the writes. */
  settings: CodingSettingsView;
}

/**
 * Apply a CHECKED patch through the same setters the enable route uses, in
 * the same order, with the same journal lines (naming the actor, so the
 * owner's journal says who moved a knob). `checkCodingSettingsPatch` first,
 * always: the setters still throw `CodingAgentError("invalid")` on what they
 * refuse, but by then an earlier field in the body may be saved.
 */
export async function applyCodingSettingsPatch(patch: CodingSettingsPatch, actor: "owner" | "assistant"): Promise<CodingSettingsApplied> {
  const by = `by the ${actor}`;
  const changed: AgentSettableField[] = [];
  let transcripts: HistoryRetentionChange["transcripts"] = [];

  // The switch and the placement in one write, the placement checked first:
  // one refused changes neither (coding-agent.ts setMachineSettings). First of
  // all: it is the one setter that can still refuse what the check passed (a
  // machine removed since, the switch turned off since), and nothing else in
  // the patch may be saved when it does.
  if ("machinesEnabled" in patch || "rolePlacement" in patch) {
    const saved = await setMachineSettings({
      ...("machinesEnabled" in patch ? { enabled: patch.machinesEnabled } : {}),
      ...("rolePlacement" in patch ? { placement: patch.rolePlacement } : {}),
    });
    if ("machinesEnabled" in patch) {
      console.error(`[coding-agent] remote machines switched ${saved.enabled ? "on" : "off"} ${by}`);
      changed.push("machinesEnabled");
    }
    if ("rolePlacement" in patch) {
      // Not the names: a machine's name is the owner's.
      console.error(`[coding-agent] where the team's workers and reviewers run was changed ${by}`);
      changed.push("rolePlacement");
    }
  }
  const hasName = "gitAuthorName" in patch;
  const hasEmail = "gitAuthorEmail" in patch;
  if (hasName || hasEmail) {
    // ONE call for both halves, for the reason the enable route gives: two
    // setters in a row could store the name and refuse the address.
    const saved = await setCodingGitAuthor({
      ...(hasName ? { name: patch.gitAuthorName as string | null } : {}),
      ...(hasEmail ? { email: patch.gitAuthorEmail as string | null } : {}),
    });
    // Never the values — they are the owner's own name and address.
    if (hasName) {
      console.error(`[coding-agent] commit author name ${saved.name ? "set" : "cleared"} ${by}`);
      changed.push("gitAuthorName");
    }
    if (hasEmail) {
      console.error(`[coding-agent] commit author e-mail ${saved.email ? "set" : "cleared"} ${by}`);
      changed.push("gitAuthorEmail");
    }
  }
  if ("effort" in patch) {
    const saved = await setEffort(patch.effort as string);
    console.error(`[coding-agent] effort set to ${saved} ${by}`);
    changed.push("effort");
  }
  if ("roleModels" in patch) {
    const saved = await setRoleModels(patch.roleModels);
    console.error(`[coding-agent] team role models set ${by}: ${JSON.stringify(saved)}`);
    changed.push("roleModels");
  }
  if ("reviewPass" in patch) {
    const saved = await setReviewPass(patch.reviewPass);
    console.error(`[coding-agent] review pass switched ${saved ? "on" : "off"} ${by}`);
    changed.push("reviewPass");
  }
  if ("acceptanceChecks" in patch) {
    const saved = await setAcceptanceChecks(patch.acceptanceChecks);
    console.error(`[coding-agent] acceptance checks switched ${saved ? "on" : "off"} ${by}`);
    changed.push("acceptanceChecks");
  }
  if ("acceptanceMinFiles" in patch) {
    // The assistant's rule again, against the size as committed when it is
    // written: an owner who lowered it meanwhile keeps theirs.
    const files = patch.acceptanceMinFiles as number;
    if (actor === "owner") await setAcceptanceMinFiles(files);
    else await setAcceptanceMinFiles(files, async () => (files > (await getAcceptanceMinFiles()) ? ACCEPTANCE_SIZE_OWNER_REFUSAL : null));
    // The number is not in the line, for the reason the runs at once give.
    console.error(`[coding-agent] the size a run must reach before its drafted acceptance checks are run was changed ${by}`);
    changed.push("acceptanceMinFiles");
  }
  if ("autoPr" in patch) {
    const saved = await setAutoPr(patch.autoPr);
    console.error(`[coding-agent] auto pull requests switched ${saved ? "on" : "off"} ${by}`);
    changed.push("autoPr");
  }
  if ("prBodyIncludesTask" in patch) {
    const saved = await setPrBodyIncludesTask(patch.prBodyIncludesTask);
    console.error(`[coding-agent] pull requests will carry the task as ${logSafe(saved)}, ${by}'s choice`);
    changed.push("prBodyIncludesTask");
  }
  if ("autoMerge" in patch) {
    const saved = await setAutoMerge(patch.autoMerge);
    console.error(`[coding-agent] merging a cleared pull request switched ${saved ? "on" : "off"} ${by}`);
    changed.push("autoMerge");
  }
  if ("maxParallelRuns" in patch) {
    await setMaxParallelRuns(patch.maxParallelRuns);
    // The number is not in the line, for the reason the enable route gives
    // (js/log-injection); the answer carries it.
    console.error(`[coding-agent] the number of coding runs at once was changed ${by}`);
    changed.push("maxParallelRuns");
  }
  if ("historyRetention" in patch) {
    // The same hand-back the enable route does: "everything" pins Claude
    // Code's transcript period, "standard" releases it (setHistoryRetention).
    const change = await setHistoryRetention(patch.historyRetention);
    transcripts = change.transcripts;
    console.error(`[coding-agent] run history set to ${logSafe(change.policy.mode)} ${by}`);
    for (const t of transcripts) {
      if (t.state !== "already") console.error(`[coding-agent] Claude Code transcript period ${t.state}: ${logSafe(t.file)}`);
    }
    changed.push("historyRetention");
  }
  if ("generateMedia" in patch) {
    const saved = await setGenerateMedia(patch.generateMedia);
    console.error(`[coding-agent] generated pictures and audio switched ${saved ? "on" : "off"} ${by}`);
    changed.push("generateMedia");
  }
  if ("teamDynamic" in patch) {
    const saved = await setTeamDynamic(patch.teamDynamic);
    console.error(`[coding-agent] the coding team's lead switched ${saved ? "on" : "off"} ${by}`);
    changed.push("teamDynamic");
  }
  if ("teamsAtOnce" in patch) {
    await setTeamsAtOnce(patch.teamsAtOnce);
    // The number is not in the line, for the reason the runs at once give.
    console.error(`[coding-agent] the number of coding teams at once was changed ${by}`);
    changed.push("teamsAtOnce");
  }
  if ("teamsPerProject" in patch) {
    const saved = await setTeamsPerProject(patch.teamsPerProject);
    console.error(`[coding-agent] coding teams per project set to ${logSafe(saved)} ${by}`);
    changed.push("teamsPerProject");
  }
  if ("fixRounds" in patch) {
    await setReviewRounds(patch.fixRounds);
    // The number is not in the line, for the reason the runs at once give.
    console.error(`[coding-agent] the fix-round cap was changed ${by}`);
    changed.push("fixRounds");
  }
  if ("fixRoundsByProject" in patch) {
    // The assistant's rule again, against the owner's cap as committed when the
    // map is written: an owner who turned their cap off meanwhile keeps every
    // project cap they left in place.
    const caps = patch.fixRoundsByProject as Record<string, number | null>;
    if (actor === "owner") await setProjectReviewRounds(caps);
    else await setProjectReviewRounds(caps, async () => (turnsProjectCapOff(caps, await getReviewRounds()) ? FIX_ROUNDS_OFF_OWNER_REFUSAL : null));
    // Neither the projects nor the numbers: a project's name is the owner's.
    console.error(`[coding-agent] a project's fix-round cap was changed ${by}`);
    changed.push("fixRoundsByProject");
  }
  if ("reviewBots" in patch) {
    // The default goes back only over the default as committed when it is
    // written: a list the owner set meanwhile is theirs.
    const saved = actor === "owner" ? await setReviewBots(patch.reviewBots)
      : await setReviewBots(patch.reviewBots, async () => (isDefaultBotList(await getReviewBots()) ? null : REVIEW_BOTS_OWNER_REFUSAL));
    console.error(`[coding-agent] the review bot list was changed ${by} (${saved.length} entries)`);
    changed.push("reviewBots");
  }
  if ("finishSteps" in patch) {
    const saved = await setFinishStepsSwitch(patch.finishSteps);
    console.error(`[coding-agent] finish steps switched ${saved ? "on" : "off"} ${by}`);
    changed.push("finishSteps");
  }
  let project: string | null = null;
  let proofKind: string | null = null;
  if ("projectFinishSteps" in patch) {
    // Shaped by `checkCodingSettingsPatch`, which is the only way in here.
    const checked = patch.projectFinishSteps as { project: string; patch: ProjectFinishStepsPatch };
    project = checked.project;
    await setProjectFinishSteps(project, checked.patch);
    // Never the commands: they are the owner's own, and may name anything.
    console.error(`[coding-agent] a project's finish steps were changed ${by}`);
    changed.push("projectFinishSteps");
  }
  if ("projectProofPack" in patch) {
    // Shaped by `checkCodingSettingsPatch`, which is the only way in here.
    const checked = patch.projectProofPack as { project: ProofProject; patch: ProjectProofPackPatch };
    project = checked.project.name;
    proofKind = checked.project.kind;
    // The assistant's rule again, against the mode as stored when it is
    // written: an owner who turned publishing down meanwhile keeps theirs.
    if (actor === "owner") await setProjectProofPack(checked.project, checked.patch);
    else {
      await setProjectProofPack(checked.project, checked.patch, (stored) => {
        if (raisesProofPublish(stored, checked.patch)) throw new OwnerSettingError(PROOF_PUBLISH_RAISE_OWNER_REFUSAL);
      });
    }
    // Neither the project nor the command: both are the owner's own.
    console.error("[coding-agent] a project's proof pack settings were changed %s", logSafe(by));
    changed.push("projectProofPack");
  }

  return { changed, transcripts, settings: await readCodingSettings(project, proofKind) };
}
