/**
 * The wire shapes of `/setup-api/coding-agent/status` and `/setup-api/coding-agent/git`. One definition for the app's pages and its
 * settings, so the two cannot drift. (Moved out of CodingAgentSettingsPanel, which still exports them.)
 */
import type { PrBodyTaskMode } from "@/lib/coding-pr-body";
import type { CodingProvider } from "@/lib/coding-provider";
import type { ClaudeRepair, ClaudeRepairReason } from "@/lib/coding-harness-repair";
import type { HistoryRetentionMode } from "@/lib/coding-run-history";
import type { ModelRole, ROLE_AUTO } from "@/lib/coding-role-models";
import type { PlanGate } from "@/lib/paid-plan-gate";

export interface Readiness {
  ready: boolean;
  wrapperInstalled: boolean;
  claudeInstalled: boolean;
  clawaiConnected: boolean;
  /** Has the owner's own Anthropic access — a saved key, or a `claude` login
   *  they made in the Terminal app? Optional: an older server does not answer
   *  with it, and the picker below must not call a box unconnected on that
   *  alone. */
  anthropicConnected?: boolean;
  /** setpriv, which strips the web server's network capabilities off a run.
   *  Not given a row of its own: it is present on every ClawBox, and when it
   *  is not, `problems` says so in the owner's words. */
  capabilityDropAvailable: boolean;
  /** False while a failed run's "the harness could not get a model to answer"
   *  is still remembered. Unlike its siblings it is a memory rather than a
   *  look at the disk, and it is what makes the box refuse the NEXT run
   *  instead of letting it die the same way. Optional: a server that predates
   *  it sends nothing, and absent must read as healthy. */
  harnessHealthy?: boolean;
  problems: string[];
  /** Per provider: could a run start on it now, and what it is missing.
   *  `problems` here are the provider's own; the box's are in the list above.
   *  Optional: an older server answers without it, and no provider's choices
   *  are then drawn as unavailable. */
  providers?: { id: CodingProviderId; ready: boolean; problems: string[] }[];
  /** A trial ClawBox whose ClawBox AI is still on its way from the claim:
   *  "getting ready", never a sign-in (TASK-3379). Sent only on a trial box. */
  clawaiPending?: boolean;
  /** `claude` is missing and the box is installing it again by itself
   *  (TASK-3412): `installing` while that runs, `failed` with why while it
   *  waits to try again. Absent when `claude` is there. */
  claudeRepair?: ClaudeRepair;
}

/** The words for each reason, after "Claude Code · could not be installed: ". */
export const CLAUDE_REPAIR_REASON_KEY: Record<ClaudeRepairReason, string> = {
  download: "codingAgent.claudeInstallReasonDownload",
  refused: "codingAgent.claudeInstallReasonRefused",
  installer: "codingAgent.claudeInstallReasonInstaller",
  missing: "codingAgent.claudeInstallReasonMissing",
};

export type Effort = "low" | "medium" | "high" | "xhigh" | "max" | "ultracode";

/** Which account pays for a run — src/lib/coding-provider.ts. */
export type CodingProviderId = CodingProvider;

export interface GitHubState {
  installed: boolean;
  connected: boolean;
  login: string | null;
  loginCommand: string;
  /** "unreachable" means gh is here but could not reach github.com — a
   *  network fault. "not_runnable" means it is here and would not execute, so
   *  the remedy is permissions, not `gh auth login`. Neither reads like a
   *  missing install, and neither reads like "not connected": every reason the
   *  library can answer has an arm below, or the card says something false. */
  reason?: "not_installed" | "unreachable" | "not_runnable";
}

export interface AgentStatus {
  /** False until the owner finishes the setup wizard; the app shows the
   *  wizard instead of its home page while it is. */
  setupComplete: boolean;
  /** The owner's switch for branch -> pull request -> wait for checks ->
   *  merge. Optional: an older server does not answer with it. */
  autoPr?: boolean;
  /** How much of the run's task that pull request carries, always redacted
   *  (TASK-1366). Optional: an older server answers with none, and the control
   *  is then not drawn at all. */
  prBodyIncludesTask?: PrBodyTaskMode;
  /** May the box merge a pull request its own review loop cleared? Optional:
   *  an older server answers with none and the card then shows no control;
   *  OFF when absent — it is a consent, not a preference. */
  autoMerge?: boolean;
  /** How many runs may be going at once. Optional: an older server answers
   *  with none and the control is then not drawn at all. */
  maxParallelRuns?: number;
  minMaxParallelRuns?: number;
  maxMaxParallelRuns?: number;
  /** What the box keeps of finished runs (TASK-1178). Optional, for the reason
   *  the counted settings are: an older server answers with none and the Run
   *  history card is then not drawn at all. */
  historyRetention?: HistoryRetentionMode;
  historyLiveKept?: number;
  /** The folder the device proposes when none is chosen: ~/Projects. The
   *  wizard pre-fills it, and saving it creates it. */
  suggestedDirectory?: string;
  enabled: boolean;
  /** Does this box's ClawBox AI plan cover the coding agent, and which plan is
   *  on record? Optional: a server that predates the gate answers with none,
   *  and nothing is then drawn rather than a warning being invented. */
  planGate?: PlanGate;
  ready: boolean;
  readiness: Readiness;
  running: number;
  /** The folder a run uses when the assistant names neither project nor path. */
  defaultDirectory: string | null;
  /**
   * Who the box authors its commits as when a PROJECT has no git identity of
   * its own. Optional: a server that predates the setting answers with
   * neither, and the fields are simply not drawn there.
   */
  gitAuthorName?: string | null;
  gitAuthorEmail?: string | null;
  /** How long either half may be. Optional for the same reason. */
  maxGitAuthorChars?: number;
  effort: Effort;
  effortLevels: Effort[];
  /** The owner's default account for a run nobody names one for. Optional:
   *  a server that predates the selector answers with neither field, and the
   *  picker is simply not drawn there. */
  provider?: CodingProviderId;
  providers?: CodingProviderId[];
  /** The providers the owner connected (a subset of `providers`, never empty). Optional: a server from before the list answers without it, and the default provider reads as the one connected. */
  connectedProviders?: CodingProviderId[];
  /** The local-only AI lock (TASK-2501): runs are on the box's own engine alone and make no media. Optional: an older server answers without it. */
  cloudAiLocked?: boolean;
  /** The model a `local` run answers on, or null when the box has no engine fit for a run. */
  localEngineModel?: string | null;
  subagents: boolean;
  /** The owner's switch for the automatic review pass: one more run, in the
   *  same session, after every completed run that changed files. */
  reviewPass: boolean;
  /** The owner's switch for acceptance checks (absent from the store = on),
   *  and the files a run must change before a list its builder drafted is
   *  checked. Optional: an older server answers with neither, and the two
   *  controls are not drawn. */
  acceptanceChecks?: boolean;
  acceptanceMinFiles?: number;
  /** Which bundled skills runs get (@/lib/coding-skills). */
  skills?: Record<string, boolean>;
  /** The owner's switch for every project's finish steps (src/lib/coding-finish-steps.ts).
   *  Optional: an older server answers without it, and they were not there to switch. */
  finishSteps?: boolean;
  /** May a coding team's lead add or retire tasks while the team runs?
   *  Optional: an older server does not answer with it. OFF by default, so
   *  the fallback below is `?? false`. */
  teamDynamic?: boolean;
  /** How many coding teams may work at once, and the range offered. Optional:
   *  an older server does not answer with them, and the control is not drawn. */
  teamsAtOnce?: number;
  minTeamsAtOnce?: number;
  maxTeamsAtOnce?: number;
  /** One working team per project ("single", the default) or several ("multi"). Optional for the same reason. */
  teamsPerProject?: "single" | "multi";
  /**
   * A team's provider, model and effort per role, "auto" for the role's
   * default (src/lib/coding-role-models.ts roleModelsView). Optional: a server
   * that predates the setting answers without it, and the section is not
   * drawn there; one that predates per-role providers answers without
   * `provider`, and draws what it has.
   */
  roleModels?: Partial<Record<ModelRole, RoleModelsViewEntry>>;
  /** What each role starts on right now, whether that provider can run, and
   *  what a token costs there (coding-agent.ts TeamRoleModelMap). Optional:
   *  an older server answers without it, and the rows then say nothing more
   *  than their two selects. */
  roleModelMap?: Partial<Record<ModelRole, RoleModelMapEntry>>;
  /** Where a team's workers and reviewers run: "local", "auto" or a machine's
   *  name (src/lib/coding-machines-placement.ts). Optional: an older server
   *  answers without it, and no placement select is drawn. */
  rolePlacement?: { worker: string; reviewer: string };
  /** The owner's Remote machines switch; absent (an older server) is off. */
  machinesEnabled?: boolean;
  /** May a run have this box draw pictures (and the box draw the project's
   *  icon and favicon) and speak clips into its project? One switch since
   *  SCA C3. Optional: an older server does not answer with it. ON by
   *  default, so the fallback below is `?? true`, not `?? false`. */
  generateMedia?: boolean;
  /** Does a run verify its work in the Chromium on the box's own screen, or
   *  in an invisible one? Optional, and ON by default like the media
   *  switch — a server that predates the field is a box already driving the
   *  screen, so the fallback below is `?? true`. */
  realBrowser?: boolean;
  // The owner's standing permission rules are deliberately NOT here, though the
  // status payload carries them: CodingAgentRulesCard reads and writes its own
  // route. This panel serialises its setting writes through one chain so two
  // answers cannot land out of order, and a list with its own add and remove
  // does not belong in that chain — declaring the fields it never reads would
  // only suggest it did.
}

/** One role's stored choice as the status draws it: every half, "auto" where nothing is stored. */
export interface RoleModelsViewEntry {
  /** Absent from a server that predates per-role providers: read as "auto". */
  provider?: CodingProviderId | typeof ROLE_AUTO;
  /** "auto", a tier, or a model id of `provider`. */
  model: string;
  effort: string;
}

/** One role as its next fresh run would start (coding-agent.ts TeamRoleModel). */
export interface RoleModelMapEntry {
  provider: CodingProviderId;
  /** Null where the provider's plan decides. */
  model: string | null;
  effort: string;
  auto: boolean;
  ready: boolean;
  problems: string[];
  /** A token's cost on that model, the plan's flash tier = 1; null where nobody can say. */
  relativeCost: number | null;
}
