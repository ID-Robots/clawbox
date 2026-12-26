"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { boxNowMs } from "@/lib/box-clock";
import { dispatchOpenSettingsSection, notifyCodingAgentChanged } from "@/lib/ui-events";
import { CODING_PROVIDERS, CODING_PROVIDER_NAME_KEY, type CodingProvider } from "@/lib/coding-provider";
import {
  MODEL_ROLES,
  ROLE_AUTO,
  ROLE_DEFAULTS,
  ROLE_MODEL_TIERS,
  roleModelOptions,
  type ModelRole,
} from "@/lib/coding-role-models";
import { codingModelName } from "@/lib/coding-model-names";
import StatusMessage from "./StatusMessage";
import DeviceCodeCard from "./DeviceCodeCard";
import CodingDecisionAnswerersCard from "./CodingDecisionAnswerersCard";
import CodingAgentRulesCard from "./CodingAgentRulesCard";
import CodingAgentSecretsCard from "./CodingAgentSecretsCard";
import CodingAgentMachinesCard from "./CodingAgentMachinesCard";
import CodingAgentJanitorSection from "./CodingAgentJanitorSection";
// The toggle lives in its own module now — the secrets card draws one too.
import Switch from "./CodingAgentSwitch";
import CodingAgentAnthropicCard from "./CodingAgentAnthropicCard";
import CodingAgentOpenAICard from "./CodingAgentOpenAICard";
import CodingRunHistoryCard from "./CodingRunHistoryCard";
import CodingAgentFolderPicker from "./CodingAgentFolderPicker";
import type { HistoryRetentionMode } from "@/lib/coding-run-history";
import type { ClaudeRepair, ClaudeRepairReason } from "@/lib/coding-harness-repair";
import type { PrBodyTaskMode } from "@/lib/coding-pr-body";
import { MAX_ACCEPTANCE_MIN_FILES, MIN_ACCEPTANCE_MIN_FILES } from "@/lib/coding-acceptance";
import { CODING_SKILL_KEYS } from "@/lib/coding-skills";
import { useCodingSkillsFlag } from "@/lib/use-box-switcher";
import HelpTip from "./HelpTip";
import { PaidPlanNotice } from "./PaidFeatureGate";
import { enableBlockedBy, type PlanGate } from "@/lib/paid-plan-gate";
import { BTN_SECONDARY, CARD, FIELD, SECTION_LABEL, SEGMENT_OFF, SEGMENT_ON, SEGMENTED_TRACK } from "./coding-agent-ui";

/**
 * Settings → Coding Agent: everything the owner DECIDES about delegated
 * Claude Code runs (src/lib/coding-agent.ts), in one place.
 *
 * The switch, the default project folder, who pays, how hard a run thinks and
 * the three switches that decide what a run does with its work sit in the
 * open; everything else — the ceilings, the pull-request details, the team
 * settings, the media switches — is behind one "Advanced" fold, closed by
 * default, because nineteen controls in one column with a paragraph behind
 * each was the page the owner called overwhelming. Under the card: the run
 * history, the allow-list, the secrets, the Anthropic account and the GitHub
 * account its work is backed up to.
 * These used to sit at the top of the Coding Agent desktop app, above the
 * run history; the owner wanted the app to be about the runs and the
 * settings to live with the other settings. The app keeps the readiness
 * header and the runs, and links here.
 *
 * The switch is the CONSENT for a feature that edits files unattended, which
 * is why the route behind it refuses the agent's own credential — see
 * src/app/setup-api/coding-agent/enable/route.ts. Like SystemProfilePanel the
 * switch is not optimistic: it renders the state the route answers with.
 *
 * The types below are the wire shapes of `/setup-api/coding-agent/status`
 * and `/setup-api/coding-agent/git`. They are exported because the app reads
 * the same two answers for its header and its Backup buttons, and one
 * definition is the only way the two surfaces cannot drift.
 */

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

/**
 * A role's model choice as ONE select value — the provider and the model are
 * one decision on screen, as they are one pair in the runner: "auto", a tier
 * on the team's own account ("standard", "economy"), or "provider/model".
 */
/** What each role DOES, on its row label ("Workers: write your code") rather than only behind the help tip. */
const ROLE_JOB_KEY: Record<ModelRole, string> = {
  planner: "codingAgent.roleModelsRoleJob.planner",
  worker: "codingAgent.roleModelsRoleJob.worker",
  reviewer: "codingAgent.roleModelsRoleJob.reviewer",
};

/** How often to ask again while the GitHub answer is one we do not trust. */
const GITHUB_REPROBE_MS = 15_000;

/** How long a two-tap confirmation stays armed before the offer is taken back. */
const CONFIRM_MS = 5_000;

/**
 * Where a refusal is shown. The typed fields carry theirs right under the
 * input that was refused; every other setting's lands at the foot of the
 * settings card, and GitHub's under the GitHub card. Before this the one
 * message sat below the GitHub card, a screen away from the field that
 * still held the refused value.
 */
type ErrorSlot = "dir" | "maxParallelRuns" | "acceptanceMinFiles" | "gitAuthor" | "history" | "settings" | "github";
// The slots that draw their refusal BESIDE the field rather than at the foot of
// the card. The rounds select is one of them: the route refuses a number
// outside its range rather than clamping it, and that sentence belongs next to
// the control that asked for it. The run history's is inside its own card.
const FIELD_SLOTS: ReadonlySet<string> = new Set(["dir", "maxParallelRuns", "acceptanceMinFiles", "gitAuthor", "history"]);

/**
 * The label of each choice for how much of the task a pull request carries,
 * in the order the select offers them. A Record over the mode type rather than
 * an import of the list, so the redactor's code stays out of the browser
 * bundle — and a mode added in @/lib/coding-pr-body without a label here still
 * fails the typecheck.
 */
const PR_BODY_TASK_LABEL_KEY: Record<PrBodyTaskMode, string> = {
  summary: "codingAgent.prBodyIncludesTaskSummary",
  "full-redacted": "codingAgent.prBodyIncludesTaskFullRedacted",
  none: "codingAgent.prBodyIncludesTaskNone",
};

/** The slowest cadence GitHub's device flow ever asks for, in seconds. */
const DEVICE_POLL_FLOOR_S = 5;

/** How often the status is re-read while the box installs `claude` again. */
const CLAUDE_INSTALL_POLL_MS = 5_000;

/**
 * How long a timed status read (the re-reads while the box installs `claude`
 * again) may hold the setting writes queued behind it before it is given up.
 * The status route reads only the box's own disk and services, a few seconds
 * at worst on a busy box; half a minute is far past that, and a setting
 * change still starts within it.
 */
const TIMED_READ_DEADLINE_MS = 30_000;

/**
 * The poll cadence the route answered, as seconds this card may use.
 *
 * Clamped to GitHub's own floor, and NOT `interval ?? 5`: a route that
 * answered `0` (or a string, or nothing) would otherwise turn into
 * `setInterval(fn, 0)` — a hot loop against the box and, through it, against
 * github.com. Exported for its test; the card is the only caller.
 */
export function devicePollSeconds(raw: unknown): number {
  const n = Number(raw);
  return Math.max(DEVICE_POLL_FLOOR_S, Number.isFinite(n) && n > 0 ? n : DEVICE_POLL_FLOOR_S);
}

// The app, this page and the wizard share one button system — see
// ./coding-agent-ui. SMALL_BUTTON is kept as the local name for the secondary
// role so the many call sites below read unchanged.
const SMALL_BUTTON = BTN_SECONDARY;

// No props: the Run history card's "Open run history" button went with the
// owner's "delete useless UI" (the rail's Run history entry opens the same
// page), and `onOpenHistory`, `onReset` and `onStatus` went with it.
export default function CodingAgentSettingsPanel() {
  const { t } = useT();
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [github, setGithub] = useState<GitHubState | null>(null);
  /** True after a GitHub read that did not answer — the fetch threw, or the
   *  route answered non-2xx. Kept apart from `github === null`, which is also
   *  what the card holds before the first read has come back. */
  const [githubUnread, setGithubUnread] = useState(false);
  const [loading, setLoading] = useState(true);
  /** Which control's write is in flight — for that control's spinner. */
  const [busy, setBusy] = useState<string | null>(null);
  /** Setting writes queued or in flight. Every setting control is disabled
   *  while this is above zero, so no second write can be started by hand. */
  const [pendingWrites, setPendingWrites] = useState(0);
  /** The roles a disconnect put back on their default, named under the providers until the next change. */
  const [rolesReset, setRolesReset] = useState<{ roles: ModelRole[]; provider: CodingProviderId } | null>(null);
  /** The coding machines' names, as the Machines card read them — what a role's placement may name. Null until it has. */
  const [machineNames, setMachineNames] = useState<string[] | null>(null);
  const [error, setError] = useState<{ slot: ErrorSlot; message: string } | null>(null);
  // Sign-out is two taps, like clearing history. The offer is taken back on
  // its own after CONFIRM_MS: an armed red button found minutes later is a
  // mis-tap waiting to happen. A timer rather than blur alone, because iOS
  // Safari does not focus a button on tap, so on a phone a blur never comes.
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const confirmSignOutTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disarmSignOut = () => {
    if (confirmSignOutTimer.current) clearTimeout(confirmSignOutTimer.current);
    confirmSignOutTimer.current = null;
    setConfirmSignOut(false);
  };
  const armSignOut = () => {
    if (confirmSignOutTimer.current) clearTimeout(confirmSignOutTimer.current);
    confirmSignOutTimer.current = setTimeout(() => {
      confirmSignOutTimer.current = null;
      setConfirmSignOut(false);
    }, CONFIRM_MS);
    setConfirmSignOut(true);
  };
  useEffect(() => () => { if (confirmSignOutTimer.current) clearTimeout(confirmSignOutTimer.current); }, []);

  /** A device-flow login in flight: the code the card shows and how often to
   *  ask github.com whether it was entered. */
  const [deviceLogin, setDeviceLogin] = useState<{ userCode: string; verificationUri: string; interval: number } | null>(null);
  // The typed fields are DRAFTS until saved, so typing does not fight the
  // status the route keeps returning.
  /** The folder picker is up (the 2026-10-30 redesign: the folder is chosen,
   *  never typed — see CodingAgentFolderPicker). */
  const [picking, setPicking] = useState(false);
  const [authorNameDraft, setAuthorNameDraft] = useState<string | null>(null);
  const [authorEmailDraft, setAuthorEmailDraft] = useState<string | null>(null);
  /** The acceptance size while it is typed; null shows the saved number. */
  const [minFilesDraft, setMinFilesDraft] = useState<string | null>(null);
  const skillsOn = useCodingSkillsFlag(true);

  // `load` must not re-run because a translation function was re-created: a
  // refetch on every render would overwrite a freshly toggled switch with the
  // stale status it read a moment earlier. Read it through a ref instead,
  // synchronised after commit so a discarded render never leaks into it.
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  /** The switch and the settings — the half of the panel that must render
   *  whatever GitHub is doing. */
  const loadStatus = useCallback(async (signal?: AbortSignal) => {
    try {
      const s = await fetch("/setup-api/coding-agent/status", { cache: "no-store", signal });
      if (!s.ok) throw new Error("status");
      const next = await s.json() as AgentStatus;
      // Past its deadline (a timed read, below) the answer sets nothing.
      if (signal?.aborted) throw new Error("status");
      setStatus(next);
      setAuthorNameDraft(prev => (prev === null ? (next.gitAuthorName ?? "") : prev));
      setAuthorEmailDraft(prev => (prev === null ? (next.gitAuthorEmail ?? "") : prev));
    } catch {
      setError({ slot: "settings", message: tRef.current("codingAgent.loadFailed") });
    } finally {
      setLoading(false);
    }
  }, []);

  /** The GitHub card's answer, on its own: the re-probe below wants this one
   *  refreshed and nothing else — re-running the status load on a timer would
   *  fight the folder draft for no reason. */
  const loadGithub = useCallback(async () => {
    try {
      const g = await fetch("/setup-api/coding-agent/git", { cache: "no-store" });
      if (!g.ok) throw new Error(`HTTP ${g.status}`);
      setGithub(await g.json() as GitHubState);
      setGithubUnread(false);
    } catch {
      // Not new information about the account — the card keeps what it last
      // knew. It IS a reason to ask again: before anything is known, this flag
      // is what makes the re-probe below run at all.
      setGithubUnread(true);
    }
  }, []);

  // Two reads, each on its own. They used to share one `Promise.all`, so a
  // GitHub read that threw took the switch down with it — the panel sat
  // disabled over a perfectly good status because gh could not be asked.
  useEffect(() => {
    // The panel's first read: it has no other moment to ask, and each answer
    // is one render.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadStatus();
    void loadGithub();
  }, [loadStatus, loadGithub]);

  /** The setting write in flight, if any; the next one waits behind it. */
  const writeChain = useRef<Promise<unknown>>(Promise.resolve());
  /** A timed status read (below) queued or out: the next tick adds none behind it. */
  const timedReadOut = useRef(false);
  const timedRead = useCallback(() => {
    if (timedReadOut.current) return;
    timedReadOut.current = true;
    // On the chain, so a setting saved after it was asked is never undone by
    // it; with a deadline, so a read the box never answers does not hold
    // every setting change queued behind it.
    writeChain.current = writeChain.current.then(() => {
      const abort = new AbortController();
      const deadline = setTimeout(() => abort.abort(), TIMED_READ_DEADLINE_MS);
      return loadStatus(abort.signal).finally(() => clearTimeout(deadline));
    }).finally(() => { timedReadOut.current = false; });
  }, [loadStatus]);

  // The box is installing a missing `claude` again (TASK-3412): about a
  // minute, and nothing else would re-read the status, so the "installing"
  // line would outlive the install. Re-read until it is gone; a hidden page
  // waits. Behind any write in flight (`writeChain`), as `refreshStatus`:
  // a read answered before a save landed must not undo it on screen.
  const claudeInstalling = status?.readiness?.claudeRepair?.state === "installing";
  useEffect(() => {
    if (!claudeInstalling) return;
    const id = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      timedRead();
    }, CLAUDE_INSTALL_POLL_MS);
    return () => clearInterval(id);
  }, [claudeInstalling, timedRead]);
  // After a failed attempt the box tries again on the first status read past
  // `retryAt`, and nothing else re-reads this panel: one read then, a beat
  // late. Each answer re-arms it, so a box clock behind this one's is waited
  // out a beat at a time; a hidden page asks again a beat later. So does a
  // read that failed, which changes nothing and so re-arms nothing: an answer
  // replaces `claudeRepair`, and this effect's cleanup clears that timer.
  const claudeRepair = status?.readiness?.claudeRepair;
  useEffect(() => {
    if (claudeRepair?.state !== "failed") return;
    let id: ReturnType<typeof setTimeout>;
    const read = () => {
      id = setTimeout(read, CLAUDE_INSTALL_POLL_MS);
      if (document.visibilityState === "hidden") return;
      timedRead();
    };
    // `retryAt` is the box's time: measured against the box's clock.
    id = setTimeout(read, Math.max(claudeRepair.retryAt - boxNowMs(), 0) + CLAUDE_INSTALL_POLL_MS);
    return () => clearTimeout(id);
  }, [claudeRepair, timedRead]);

  // `githubStatus()` refuses to cache an `unreachable` answer, and says why:
  // "caching one would outlive the outage that produced it and go on refusing
  // backups after the uplink came back". Holding it in React state and never
  // asking again is that same cache one layer out — the card went on saying
  // "GitHub unreachable" for as long as the panel stayed mounted, with no
  // refresh affordance, long after the uplink was back.
  //
  // Two states re-probe. "unreachable" is inconclusive by nature. "Not
  // connected" with no settled reason is the other one that changes behind
  // the card's back: the owner logs in from a terminal (`gh auth login`) or
  // from a phone, and the card kept saying "not connected" until a reload —
  // which reads as the login having failed. "not_installed" and
  // "not_runnable" are properties of the box, not of this moment, and
  // polling them would be a timer with nothing to learn.
  //
  // A read that never answered is inconclusive too: `github` stays null after
  // a 500 or a dropped connection, and null used to be excluded here — so the
  // card asked once, got nothing, and never asked again.
  const githubInconclusive = (github === null && githubUnread)
    || github?.reason === "unreachable"
    || (github !== null && github.installed && !github.connected && !github.reason);
  useEffect(() => {
    if (!githubInconclusive) return;
    const id = setInterval(() => { void loadGithub(); }, GITHUB_REPROBE_MS);
    return () => clearInterval(id);
  }, [githubInconclusive, loadGithub]);

  // While a device login is showing its code, ask github.com (through the
  // box) whether it was entered. A transient fetch failure keeps polling —
  // the code is still valid; only a verdict ends the wait.
  //
  // The cadence is the ROUTE's: every pending answer carries the interval
  // github.com currently allows, which grows when it says slow_down. The box
  // refuses to ask github.com early whatever this timer does, but a timer that
  // kept the old cadence would spend most of its ticks being told "not yet"
  // from memory — so the interval is re-read from each answer, and a change
  // reschedules the timer through the state it hangs off.
  useEffect(() => {
    if (!deviceLogin) return;
    let alive = true;
    const id = setInterval(async () => {
      try {
        const res = await fetch("/setup-api/coding-agent/github-login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "poll" }),
        });
        if (!res.ok || !alive) return;
        const out = await res.json() as { status?: string; detail?: string; interval?: unknown };
        if (!alive) return;
        if (out.status === "pending" && out.interval !== undefined) {
          const interval = devicePollSeconds(out.interval);
          setDeviceLogin(prev => (prev && prev.interval !== interval ? { ...prev, interval } : prev));
        } else if (out.status === "connected") {
          setDeviceLogin(null);
          void loadGithub();
          // A run's Backup button exists only for a connected account; the
          // app that shows it has to hear that one now exists.
          notifyCodingAgentChanged();
        } else if (out.status === "failed") {
          setDeviceLogin(null);
          setError({ slot: "github", message: out.detail || tRef.current("codingAgent.githubStartFailed") });
        }
      } catch {
        // Transient; keep polling.
      }
    }, deviceLogin.interval * 1000);
    return () => { alive = false; clearInterval(id); };
  }, [deviceLogin, loadGithub]);

  const readError = async (res: Response, fallback: string) => {
    try {
      const data = await res.json() as { error?: string };
      return typeof data.error === "string" && data.error ? data.error : fallback;
    } catch {
      return fallback;
    }
  };

  /**
   * One writer for every setting — the route takes any one field and answers
   * the whole re-read status — and ONE AT A TIME. The route answers the
   * status as of its own write, so two writes in flight at once could land in
   * either order, and the older answer would then overwrite the newer state
   * on screen. The controls are
   * disabled while a write is pending, and a write that slips in anyway (a
   * blur and a click in the same tick) is queued, not raced.
   *
   * `key` names the control, for its spinner — and, for the three typed
   * fields, the slot its refusal is shown in.
   */
  const saveSetting = (patch: Record<string, unknown>, key: string, failMsg: string): Promise<AgentStatus | null> => {
    setPendingWrites((n) => n + 1);
    const write = async (): Promise<AgentStatus | null> => {
      setBusy(key);
      setError(null);
      try {
        const res = await fetch("/setup-api/coding-agent/enable", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        });
        if (!res.ok) throw new Error(await readError(res, failMsg));
        const next = await res.json() as AgentStatus;
        setStatus(next);
        // The Coding Agent app is another window; its On/Off chip and its
        // readiness checklist follow what was just saved.
        notifyCodingAgentChanged();
        return next;
      } catch (err) {
        const slot = FIELD_SLOTS.has(key) ? key as ErrorSlot : "settings";
        setError({ slot, message: err instanceof Error ? err.message : failMsg });
        return null;
      } finally {
        setBusy(null);
        setPendingWrites((n) => n - 1);
      }
    };
    // `write` settles on its own (it catches), so the chain never poisons.
    const next = writeChain.current.then(write);
    writeChain.current = next;
    return next;
  };

  /**
   * A status re-read, behind whatever write is in flight.
   *
   * `loadStatus` ends in the same `setStatus` the writes do, so it is a writer
   * of the panel's state in every sense that matters here.
   * Fired straight from the Anthropic card while a provider write was still
   * on the wire, its GET could be ANSWERED from before that write landed and
   * then overwrite the newer provider on screen — the exact ordering
   * `writeChain` exists to prevent, arriving through the one path that was
   * not on it. `loadStatus` catches its own failures, so the chain cannot be
   * poisoned by queueing this.
   */
  const refreshStatus = (): Promise<unknown> => {
    const next = writeChain.current.then(() => loadStatus());
    writeChain.current = next;
    return next;
  };

  const toggle = (next: boolean) => saveSetting({ enabled: next }, "switch", t("codingAgent.toggleFailed"));

  /**
   * The folder the picker chose, saved at once: there is no draft to keep,
   * and the row redraws from the route's answer — a symlink comes back as the
   * folder it actually leads to, which is what the row then shows.
   */
  const pickDirectory = (path: string) => {
    setPicking(false);
    void saveSetting({ defaultDirectory: path }, "dir", t("codingAgent.folderFailed"));
  };

  /**
   * The commit identity, saved as a PAIR.
   *
   * Both halves go in one request because the resolver uses them as one: a
   * name with no address (or an address with no name) is not an identity, and
   * it falls through to the placeholder exactly as an empty pair does. Saving
   * them separately would leave the owner looking at one saved field and a
   * device still committing as nobody.
   */
  const saveGitAuthor = async () => {
    const name = (authorNameDraft ?? "").trim();
    const email = (authorEmailDraft ?? "").trim();
    const next = await saveSetting(
      { gitAuthorName: name === "" ? null : name, gitAuthorEmail: email === "" ? null : email },
      "gitAuthor",
      t("codingAgent.commitAuthorFailed"),
    );
    if (next) {
      setAuthorNameDraft(next.gitAuthorName ?? "");
      setAuthorEmailDraft(next.gitAuthorEmail ?? "");
    }
  };

  /** The GitHub device flow, driven by this card so it works from a phone:
   *  show the one-time code with a tappable github.com link and poll until
   *  the owner approves. The token never reaches the browser — the route
   *  hands it straight to gh's stdin. */
  const connectGithub = async () => {
    setBusy("gh-connect");
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/github-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "start" }),
      });
      if (!res.ok) throw new Error(await readError(res, t("codingAgent.githubStartFailed")));
      const data = await res.json() as { userCode: string; verificationUri: string; interval?: unknown };
      setDeviceLogin({ userCode: data.userCode, verificationUri: data.verificationUri, interval: devicePollSeconds(data.interval) });
    } catch (err) {
      setError({ slot: "github", message: err instanceof Error ? err.message : t("codingAgent.githubStartFailed") });
    } finally {
      setBusy(null);
    }
  };

  const cancelGithubLogin = () => {
    setDeviceLogin(null);
    void fetch("/setup-api/coding-agent/github-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "cancel" }),
    }).catch(() => { /* the pending code simply expires */ });
  };

  /** The terminal fallback — the flow this card ran before it grew its own. */
  const connectGithubTerminal = () => {
    cancelGithubLogin();
    const cmd = github?.loginCommand ?? "gh auth login --hostname github.com";
    window.dispatchEvent(new CustomEvent("clawbox:open-terminal", { detail: { command: cmd } }));
  };

  /** Disconnect GitHub. Two taps, like clearing history (see `armSignOut`):
   *  it is not destructive — pushed repositories stay — but it is not what
   *  anyone means to do by brushing a button. */
  const disconnectGithub = async () => {
    setBusy("gh-out");
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/git", { method: "DELETE" });
      if (!res.ok) throw new Error(await readError(res, t("codingAgent.githubOutFailed")));
      setGithub(await res.json() as GitHubState);
      notifyCodingAgentChanged();
    } catch (err) {
      setError({ slot: "github", message: err instanceof Error ? err.message : t("codingAgent.githubOutFailed") });
      // A logout that failed leaves the row showing whatever it showed
      // before, which may no longer be true.
      void loadGithub();
    } finally {
      setBusy(null);
    }
  };

  /**
   * The owner's Retry after the box failed to install a missing `claude`
   * again. Its answer is the whole status, so it waits its turn on
   * `writeChain` like a save: it settles on its own (it catches).
   */
  const retryQueued = useRef(false);
  const retryClaudeInstall = (): Promise<unknown> => {
    // One Retry in the queue at a time: a second press would start a second
    // forced attempt the moment the first one failed.
    if (retryQueued.current) return writeChain.current;
    retryQueued.current = true;
    const next = writeChain.current.then(async () => {
      setBusy("claude-install");
      setError(null);
      try {
        const res = await fetch("/setup-api/coding-agent/claude-install", { method: "POST" });
        if (!res.ok) throw new Error(await readError(res, t("codingAgent.claudeInstallRetryFailed")));
        setStatus(await res.json() as AgentStatus);
        notifyCodingAgentChanged();
      } catch (err) {
        setError({ slot: "settings", message: err instanceof Error ? err.message : t("codingAgent.claudeInstallRetryFailed") });
      } finally {
        setBusy(null);
        retryQueued.current = false;
      }
    });
    writeChain.current = next;
    return next;
  };

  if (loading) {
    return (
      <div className="w-full" data-testid="coding-agent-settings-panel">
        <div className={`${CARD} h-24 motion-safe:animate-pulse`} data-testid="coding-agent-settings-loading" />
      </div>
    );
  }

  const readiness = status?.readiness;
  const saving = pendingWrites > 0;
  // The per-role section's accounts: the ones this build knows, and of those
  // the ones that cannot run now. The box's own missing pieces are in
  // `readiness.problems` beside the default account's, and in no account's
  // own list — so they are what the top list has that none of those has.
  // A server from before the list: the cloud accounts it knew. The box's own
  // engine (`local`) is offered only by a server that says so.
  const roleProviders: CodingProviderId[] = status?.providers?.length ? [...status.providers] : CODING_PROVIDERS.filter((id) => id !== "local");
  // The accounts a role may be pinned to: the ones the owner connected. A
  // server from before the list answers without it — its default provider is
  // then the one connected, which is exactly what it ran on.
  const connectedProviders: CodingProviderId[] = status?.connectedProviders?.length
    ? status.connectedProviders.filter((id) => roleProviders.includes(id))
    : status?.provider ? [status.provider] : roleProviders;
  const providerVerdicts = readiness?.providers ?? [];
  const unreadyProviders = providerVerdicts.filter((v) => !v.ready && connectedProviders.includes(v.id));
  /** Disconnect an account, and say which roles the box put back on their default because they were pinned to it. */
  const disconnectProvider = async (id: CodingProviderId) => {
    const pinned = MODEL_ROLES.filter((role) => status?.roleModels?.[role]?.provider === id);
    const after = await saveSetting({ providers: connectedProviders.filter((p) => p !== id) }, "providers", t("codingAgent.providerFailed"));
    const reset = after ? pinned.filter((role) => after.roleModels?.[role]?.provider === ROLE_AUTO) : [];
    setRolesReset(reset.length > 0 ? { roles: reset, provider: id } : null);
  };
  const sharedProblems = (readiness?.problems ?? []).filter((p) => !providerVerdicts.some((v) => v.problems.includes(p)));
  const providerName = (id: CodingProviderId) => t(CODING_PROVIDER_NAME_KEY[id]);
  /** The refusal shown in one slot, if that is where it belongs. */
  const errorIn = (slot: ErrorSlot) => (
    error?.slot === slot ? <StatusMessage type="error" message={error.message} /> : null
  );

  return (
    <div className="w-full space-y-5" data-testid="coding-agent-settings-panel">
      <div className={CARD}>
        {/* One row: what this is, and whether it is on. */}
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="material-symbols-rounded text-[var(--coral-bright)]" style={{ fontSize: 18 }} aria-hidden="true">smart_toy</span>
              <label className="text-[10px] font-semibold text-[var(--text-muted)] uppercase tracking-widest">
                {t("settings.codingAgent")}
              </label>
            </div>
            <p className="text-[11px] text-[var(--text-muted)] mt-1 leading-relaxed">{t("settings.codingAgentHint")}</p>
            {/* The plan the box is on does not cover this. Said here, beside
                the switch, rather than left for the owner to discover as a
                402 when they press it. An already-enabled box is never
                auto-disabled, so this line can perfectly well sit over a
                switch that is on — which is exactly the state worth naming. */}
            <PaidPlanNotice gate={status?.planGate} />
          </div>
          <Switch
            checked={status?.enabled ?? false}
            busy={busy === "switch"}
            // A switch that posts a request the box will answer 402 is not a
            // switch. Only the OFF-to-ON move is held: an already-enabled box
            // whose plan lapsed must still be switchable off, which is the
            // whole shape of this gate.
            disabled={!status || saving || enableBlockedBy(status?.planGate, status?.enabled ?? false)}
            label={t("codingAgent.switchLabel")}
            onChange={(next) => void toggle(next)}
          />
        </div>

        {/* A switch that is on over a harness that cannot run is the one
            state worth a sentence here; the app's header carries the full
            checklist. */}
        {/* Except while the box installs a missing `claude` again by itself
            (TASK-3412): one calm line for that minute, and after a failed
            attempt the sentence with a Retry beside it. */}
        {status?.enabled && readiness && !readiness.ready && claudeInstalling && (
          <div className="mt-3 flex items-center gap-2" data-testid="coding-agent-settings-claude-installing">
            <span className="material-symbols-rounded text-[var(--text-muted)] animate-spin shrink-0" style={{ fontSize: 14 }} aria-hidden="true">progress_activity</span>
            <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed" role="status">{t("codingAgent.claudeInstalling")}</p>
          </div>
        )}
        {status?.enabled && readiness && !readiness.ready && !claudeInstalling && readiness.problems.length > 0 && (
          <p className="text-[11px] text-amber-400 mt-3 leading-relaxed" role="alert">
            {readiness.problems.join(" ")}
          </p>
        )}
        {status?.enabled && readiness && !readiness.ready && readiness.claudeRepair?.state === "failed" && (
          <button
            type="button"
            onClick={() => void retryClaudeInstall()}
            disabled={busy === "claude-install"}
            data-testid="coding-agent-settings-claude-retry"
            className={`${SMALL_BUTTON} mt-2`}
          >
            {busy === "claude-install" ? t("codingAgent.claudeInstallRetrying") : t("codingAgent.claudeInstallRetry")}
          </button>
        )}

        {/* Where work goes when the assistant does not name a project. The
            path is TEXT and the choice is made in the picker (2026-10-30:
            typing a path is not a thing an owner does on a phone); the id
            stays on the element that carries the value, so the e2e reads it
            with toHaveText. Browse stays live during a write — opening a
            listing writes nothing — and a pick made meanwhile queues behind
            the write like every other setting. */}
        <div className="mt-4 flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-[var(--text-secondary)]">{t("codingAgent.folderLabel")}</p>
            <p
              className={`mt-1 font-mono text-[12px] break-all ${status?.defaultDirectory ? "text-[var(--text-primary)]" : "text-[var(--text-muted)]"}`}
              data-testid="coding-agent-folder"
              data-value={status?.defaultDirectory ?? ""}
            >
              {status?.defaultDirectory ?? t("codingAgent.folderUnset")}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setPicking(true)}
            disabled={!status}
            data-testid="coding-agent-folder-browse"
            className={BTN_SECONDARY}
          >
            <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">folder_open</span>
            {t("codingAgent.browse")}
          </button>
        </div>
        {errorIn("dir")}
        {picking && (
          <CodingAgentFolderPicker
            initialDir={status?.defaultDirectory ?? null}
            onPick={pickDirectory}
            onClose={() => setPicking(false)}
            testId="coding-agent-folder-picker"
          />
        )}

        {/* WHICH ACCOUNT PAYS. Drawn only by a server that answers with the
            list, so an older box shows nothing rather than a picker with one
            option in it. Switching to a provider that is not connected is
            allowed on purpose — the owner may pick it and then paste the key
            below — so this says what is missing instead of refusing, and the
            run route is what actually holds the line. */}
        {(status?.providers?.length ?? 0) > 0 && (
          <div className="mt-4" data-testid="coding-agent-providers">
            <div className="flex items-center gap-1.5">
              <span id="coding-agent-provider-label" className="text-xs font-medium text-[var(--text-secondary)]">
                {t("codingAgent.providerLabel")}
              </span>
              <HelpTip text={t("codingAgent.providers.hint")} label={t("codingAgent.providerLabel")} testId="coding-agent-providers-help" />
            </div>
            <ul className="mt-1.5 space-y-1.5" role="group" aria-labelledby="coding-agent-provider-label" data-testid="coding-agent-provider">
              {(status?.providers ?? []).map((id) => {
                const connected = connectedProviders.includes(id);
                const verdict = providerVerdicts.find((v) => v.id === id);
                // Set up = its own credential is there. The box's shared
                // problems (the harness, the wrapper) stop every account alike
                // and are said at the top; they do not grey one account.
                const setUp = !verdict || verdict.problems.length === 0;
                const last = connected && connectedProviders.length === 1;
                return (
                  <li key={id} className="flex flex-wrap items-center gap-x-2 gap-y-1" data-testid={`coding-agent-provider-${id}`} data-connected={connected}>
                    <span className="text-xs text-[var(--text-primary)] min-w-[7rem]">{t(CODING_PROVIDER_NAME_KEY[id])}</span>
                    {connected && (
                      <span className="text-[10px] font-semibold uppercase tracking-wider border rounded-full px-2 py-0.5 text-emerald-300 border-emerald-400/40" data-testid={`coding-agent-provider-${id}-connected`}>
                        {t("codingAgent.providers.connected")}
                      </span>
                    )}
                    {/* Which connected account a solo run, and a role left on
                        Default, runs on: the stored default provider, chosen
                        here now that the "Runs on" choice is gone. */}
                    {connected && (
                      <button
                        type="button"
                        onClick={() => void saveSetting({ provider: id }, "providers", t("codingAgent.providerFailed"))}
                        disabled={saving || status?.provider === id}
                        aria-pressed={status?.provider === id}
                        data-testid={`coding-agent-provider-default-${id}`}
                        className={status?.provider === id
                          ? "text-[10px] font-semibold uppercase tracking-wider border rounded-full px-2 py-0.5 text-sky-300 border-sky-400/40"
                          : "text-[10px] font-semibold uppercase tracking-wider border rounded-full px-2 py-0.5 text-[var(--text-muted)] border-white/20 hover:text-[var(--text-primary)]"}
                      >
                        {status?.provider === id ? t("codingAgent.providers.default") : t("codingAgent.providers.makeDefault")}
                      </button>
                    )}
                    <span className="ml-auto" />
                    {connected ? (
                      <button
                        type="button"
                        onClick={() => void disconnectProvider(id)}
                        disabled={saving || last}
                        title={last ? t("codingAgent.providers.lastOne") : undefined}
                        data-testid={`coding-agent-provider-disconnect-${id}`}
                        className={BTN_SECONDARY}
                      >
                        {t("codingAgent.providers.disconnect")}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void saveSetting({ providers: [...connectedProviders, id] }, "providers", t("codingAgent.providerFailed"))}
                        disabled={saving || !setUp}
                        data-testid={`coding-agent-provider-connect-${id}`}
                        className={BTN_SECONDARY}
                      >
                        {t("codingAgent.providers.connect")}
                      </button>
                    )}
                    {!setUp && verdict && (
                      <p className="w-full text-[11px] text-amber-400 leading-relaxed" data-testid={`coding-agent-provider-${id}-not-set-up`}>
                        {t("codingAgent.providers.notSetUp", { provider: t(CODING_PROVIDER_NAME_KEY[id]), reason: verdict.problems.join(" ") })}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
            {/* Under the local-only AI lock the box's engine is the one
                account: said in words, with the model it serves, so the owner
                knows why the cloud accounts are not in the list. */}
            {status?.cloudAiLocked && (
              <p className="mt-1.5 text-[11px] text-[var(--text-muted)] leading-relaxed" data-testid="coding-agent-providers-locked">
                {status.localEngineModel
                  ? t("codingAgent.providers.locked", { model: status.localEngineModel })
                  : t("codingAgent.providers.lockedNoEngine")}
              </p>
            )}
            <button
              type="button"
              onClick={() => dispatchOpenSettingsSection("ai")}
              data-testid="coding-agent-providers-setup"
              className={`${BTN_SECONDARY} mt-2`}
            >
              <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">tune</span>
              {t("codingAgent.providers.setUp")}
            </button>
            {rolesReset && (
              <p className="mt-1.5 text-[11px] text-amber-400" data-testid="coding-agent-providers-roles-reset">
                {t("codingAgent.providers.rolesReset", { roles: rolesReset.roles.map((role) => t(`codingAgent.roleModels.${role}`)).join(", "), provider: t(CODING_PROVIDER_NAME_KEY[rolesReset.provider]) })}
              </p>
            )}
          </div>
        )}

        {/* How hard a run thinks — Claude Code's own --effort. */}
        <div className="mt-4">
          <label className="text-xs font-medium text-[var(--text-secondary)]">
            {t("codingAgent.effortLabel")}
          </label>
          {/* Six levels: on a phone-width panel they wrap onto a second row rather than push the card sideways. */}
          <div className={`${SEGMENTED_TRACK} flex-wrap mt-1.5`} data-testid="coding-agent-effort">
            {(status?.effortLevels ?? []).map((level) => {
              const active = status?.effort === level;
              return (
                <button
                  key={level}
                  type="button"
                  onClick={() => void saveSetting({ effort: level }, "effort", t("codingAgent.effortFailed"))}
                  disabled={saving}
                  aria-pressed={active}
                  data-testid={`coding-agent-effort-${level}`}
                  className={active ? SEGMENT_ON : SEGMENT_OFF}
                >
                  {t(`codingAgent.effort.${level}`)}
                </button>
              );
            })}
          </div>
        </div>

        {/* The automatic review pass: one more run, in the same session, after
            every completed run that changed files. It used to be reachable
            only by POSTing the field — an owner could neither find it nor
            see that it was on. Not optimistic, like the main switch. */}
        <div className="flex items-start justify-between gap-4 mt-4">
          <div className="min-w-0 flex items-center gap-1.5">
            {/* A span, not a label: the switch is a button, which no label can
                name, and it carries its own aria-label. */}
            <span className="text-xs font-medium text-[var(--text-secondary)]">
              {t("codingAgent.reviewPassLabel")}
            </span>
            <HelpTip
              text={t("codingAgent.reviewPassHint")}
              label={t("codingAgent.reviewPassLabel")}
              testId="coding-agent-review-pass-help"
            />
          </div>
          <Switch
            checked={status?.reviewPass ?? false}
            busy={busy === "review"}
            disabled={!status || saving}
            label={t("codingAgent.reviewPassLabel")}
            testId="coding-agent-review-pass"
            onChange={(next) => void saveSetting({ reviewPass: next }, "review", t("codingAgent.reviewPassFailed"))}
          />
        </div>

        {/* Acceptance checks (@/lib/coding-acceptance): a list that defines
            done before a run builds, a separate checker after it. Beside the
            review pass because it is the same kind of decision — one more run
            after the work, on the reviewer role's model and effort. ON unless
            the owner switched it off, so `?? true` is NOT used: a server that
            does not answer the field has no such feature, and nothing is drawn.
            The size is a number the switch governs, inactive while it is off. */}
        {typeof status?.acceptanceChecks === "boolean" && (
          <>
            <div className="flex items-start justify-between gap-4 mt-4">
              <div className="min-w-0 flex items-center gap-1.5">
                <span className="text-xs font-medium text-[var(--text-secondary)]">
                  {t("codingAgent.acceptanceChecksLabel")}
                </span>
                <HelpTip
                  text={t("codingAgent.acceptanceChecksHint")}
                  label={t("codingAgent.acceptanceChecksLabel")}
                  testId="coding-agent-acceptance-checks-help"
                />
              </div>
              <Switch
                checked={status.acceptanceChecks}
                busy={busy === "acceptance"}
                disabled={saving}
                label={t("codingAgent.acceptanceChecksLabel")}
                testId="coding-agent-acceptance-checks"
                onChange={(next) => void saveSetting({ acceptanceChecks: next }, "acceptance", t("codingAgent.acceptanceChecksFailed"))}
              />
            </div>
            {typeof status.acceptanceMinFiles === "number" && (
              <>
                <div className="flex items-start justify-between gap-4 mt-3">
                  <div className="min-w-0 flex items-center gap-1.5">
                    <label htmlFor="coding-agent-acceptance-min-files" className={`text-xs font-medium ${status.acceptanceChecks ? "text-[var(--text-secondary)]" : "text-[var(--text-muted)]"}`}>
                      {t("codingAgent.acceptanceMinFilesLabel")}
                    </label>
                    <HelpTip
                      text={t("codingAgent.acceptanceMinFilesHint")}
                      label={t("codingAgent.acceptanceMinFilesLabel")}
                      testId="coding-agent-acceptance-min-files-help"
                    />
                  </div>
                  <input
                    id="coding-agent-acceptance-min-files"
                    type="number"
                    inputMode="numeric"
                    min={MIN_ACCEPTANCE_MIN_FILES}
                    max={MAX_ACCEPTANCE_MIN_FILES}
                    step={1}
                    value={minFilesDraft ?? String(status.acceptanceMinFiles)}
                    disabled={saving || !status.acceptanceChecks}
                    data-testid="coding-agent-acceptance-min-files"
                    onChange={(e) => setMinFilesDraft(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
                    onBlur={() => {
                      const draft = minFilesDraft;
                      if (draft === null || draft.trim() === String(status.acceptanceMinFiles)) { setMinFilesDraft(null); return; }
                      // Sent as typed: the route refuses a number outside its
                      // range in words, shown beside this field.
                      void saveSetting({ acceptanceMinFiles: Number(draft) }, "acceptanceMinFiles", t("codingAgent.acceptanceMinFilesFailed"))
                        .then((next) => { if (next) setMinFilesDraft(null); });
                    }}
                    className={`text-base sm:text-xs ${FIELD} w-28`}
                  />
                </div>
                {errorIn("acceptanceMinFiles")}
              </>
            )}
          </>
        )}

        {/* The finish steps: the project's own lint, tests and build, run by
            the box once a single run says it is done. On unless switched off;
            each project's steps are on its page. Drawn only by a server that
            has them. */}
        {typeof status?.finishSteps === "boolean" && (
          <div className="flex items-start justify-between gap-4 mt-4">
            <div className="min-w-0 flex items-center gap-1.5">
              <span className="text-xs font-medium text-[var(--text-secondary)]">
                {t("codingAgent.finishStepsLabel")}
              </span>
              <HelpTip
                text={t("codingAgent.finishStepsHint")}
                label={t("codingAgent.finishStepsLabel")}
                testId="coding-agent-finish-steps-help"
              />
            </div>
            <Switch
              checked={status.finishSteps}
              busy={busy === "finishSteps"}
              disabled={saving}
              label={t("codingAgent.finishStepsLabel")}
              testId="coding-agent-finish-steps"
              onChange={(next) => void saveSetting({ finishSteps: next }, "finishSteps", t("codingAgent.finishStepsFailed"))}
            />
          </div>
        )}

        {/* Which browser a run checks its work in. In the open rather than in
            the fold because it puts a window on the owner's SCREEN — and ON
            unless the owner says otherwise: `?? true`, since
            a server that predates the field is a box that IS driving the
            screen, and rendering it off would invite the owner to switch on
            something that was never off. Off is not a loss of browsing: the
            route uses an invisible Chromium instead. */}
        <div className="flex items-start justify-between gap-4 mt-4">
          <div className="min-w-0 flex items-center gap-1.5">
            <span className="text-xs font-medium text-[var(--text-secondary)]">
              {t("codingAgent.realBrowserLabel")}
            </span>
            <HelpTip
              text={t("codingAgent.realBrowserHint")}
              label={t("codingAgent.realBrowserLabel")}
              testId="coding-agent-real-browser-help"
            />
          </div>
          <Switch
            checked={status?.realBrowser ?? true}
            busy={busy === "realBrowser"}
            disabled={!status || saving}
            label={t("codingAgent.realBrowserLabel")}
            testId="coding-agent-real-browser"
            onChange={(next) => void saveSetting({ realBrowser: next }, "realBrowser", t("codingAgent.realBrowserFailed"))}
          />
        </div>

        {/* Branch -> pull request -> wait for Actions -> merge. Under the
            review pass because it runs after it, and the review's verdict is
            one of the things that gates the merge. The switch stays in the
            open; what the pull request then carries, how many review rounds
            it gets and whether it is merged are in the fold below. */}
        <div className="flex items-start justify-between gap-4 mt-4">
          <div className="min-w-0 flex items-center gap-1.5">
            <span className="text-xs font-medium text-[var(--text-secondary)]">
              {t("codingAgent.autoPrLabel")}
            </span>
            <HelpTip
              text={t("codingAgent.autoPrHint")}
              label={t("codingAgent.autoPrLabel")}
              testId="coding-agent-auto-pr-help"
            />
          </div>
          <Switch
            checked={status?.autoPr ?? false}
            busy={busy === "autoPr"}
            disabled={!status || saving}
            label={t("codingAgent.autoPrLabel")}
            testId="coding-agent-auto-pr"
            onChange={(next) => void saveSetting({ autoPr: next }, "autoPr", t("codingAgent.autoPrFailed"))}
          />
        </div>

        {/* The bundled skills a run may load (@/lib/coding-skills): an
            experiment, so nothing is drawn until its switch in System update →
            Advanced options is on. */}
        {skillsOn === true && status?.skills && Object.keys(status.skills).length > 0 && (
          <div className="mt-5 border-t border-white/[0.07] pt-4" data-testid="coding-agent-skills">
            <p className={SECTION_LABEL}>{t("codingAgent.skills.title")}</p>
            <p className="mt-1 text-[11px] text-[var(--text-muted)] leading-relaxed">{t("codingAgent.skills.intro")}</p>
            {Object.entries(status.skills).filter(([id]) => CODING_SKILL_KEYS[id]).map(([id, on]) => (
              <div key={id} className="flex items-start justify-between gap-4 mt-4">
                <div className="min-w-0">
                  <span className="text-xs font-medium text-[var(--text-secondary)]">{t(CODING_SKILL_KEYS[id].name)}</span>
                  <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">{t(CODING_SKILL_KEYS[id].about)}</p>
                </div>
                <Switch
                  checked={on}
                  busy={busy === `skill:${id}`}
                  disabled={saving}
                  label={t(CODING_SKILL_KEYS[id].name)}
                  testId={`coding-agent-skill-${id}`}
                  onChange={(next) => void saveSetting({ skills: { [id]: next } }, `skill:${id}`, t("codingAgent.skills.failed"))}
                />
              </div>
            ))}
          </div>
        )}

        {/* Everything else, folded. The card had nineteen controls stacked
            with no grouping, each behind a paragraph of help; the owner asked
            for less. What stays above is what a box is set up with — the
            switch, the folder, who pays, how hard, and the three switches
            that decide what a run DOES with its work. The ceilings, the
            pull-request details, the team settings and the media switches
            are here, closed by default, in four short groups. A native
            <details>, so the fold costs no state and a find-in-page still
            opens it. The settings error line is drawn OUTSIDE it, below, so
            a refusal from a folded control is seen whether or not the fold
            is open. */}
        <details className="group mt-5 border-t border-white/[0.07] pt-4" data-testid="coding-agent-settings-advanced">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--coral-ring)] [&::-webkit-details-marker]:hidden">
            <span className="material-symbols-rounded transition-transform group-open:rotate-180" style={{ fontSize: 16 }} aria-hidden="true">expand_more</span>
            {t("codingAgent.settingsAdvanced")}
          </summary>
          <div className="mt-5">
            <p className={SECTION_LABEL}>{t("codingAgent.settingsGroupCeilings")}</p>
            {/* No step field since SCA3: the step ceiling is a safety net
                (DEFAULT_MAX_TURNS, 2,000 for a writing run; a reading role's
                cap is 100) rather than a setting, and a run that reaches it
                offers Continue. There is no time limit, no price limit and
                (since SCA A2) no token limit either: a run ends when it
                finishes, hits the net, or goes quiet. */}
            {/* How many runs at once. Each one works in a copy of the project on
                a branch of its own, so this is a question about the box's memory
                rather than about the filesystem — which is why it is a number the
                owner may raise and not a switch. Hidden on a server that answers
                with no field. */}
            {typeof status?.maxParallelRuns === "number" && (
              <>
                <div className="flex items-start justify-between gap-4 mt-4">
                  <div className="min-w-0 flex items-center gap-1.5">
                    <label htmlFor="coding-agent-max-parallel-runs" className="text-xs font-medium text-[var(--text-secondary)]">
                      {t("codingAgent.maxParallelRunsLabel")}
                    </label>
                    <HelpTip
                      text={t("codingAgent.maxParallelRunsHint")}
                      label={t("codingAgent.maxParallelRunsLabel")}
                      testId="coding-agent-max-parallel-runs-help"
                    />
                  </div>
                  <select
                    id="coding-agent-max-parallel-runs"
                    value={String(status.maxParallelRuns)}
                    disabled={saving}
                    data-testid="coding-agent-max-parallel-runs"
                    onChange={(e) => void saveSetting({ maxParallelRuns: Number(e.target.value) }, "maxParallelRuns", t("codingAgent.maxParallelRunsFailed"))}
                    className={`text-base sm:text-xs ${FIELD} w-28`}
                  >
                    {Array.from(
                      { length: (status.maxMaxParallelRuns ?? 4) - (status.minMaxParallelRuns ?? 1) + 1 },
                      (_, i) => (status.minMaxParallelRuns ?? 1) + i,
                    ).map((n) => (
                      <option key={n} value={n}>{String(n)}</option>
                    ))}
                  </select>
                </div>
                {errorIn("maxParallelRuns")}
              </>
            )}
          </div>
          <div className="mt-5">
            <p className={SECTION_LABEL}>{t("codingAgent.settingsGroupPullRequest")}</p>
            {/* How much of the task that pull request shows (TASK-1366). Its
                sentence is on the card rather than behind a help tip: it is the
                one place the owner learns the box takes their paths, addresses
                and tokens out before publishing. Hidden on a server that does not
                answer with the field, like the counted settings above. */}
            {typeof status?.prBodyIncludesTask === "string" && (
              <div className="mt-4">
                <div className="flex items-start justify-between gap-4">
                  <label htmlFor="coding-agent-pr-body-task" className="min-w-0 text-xs font-medium text-[var(--text-secondary)]">
                    {t("codingAgent.prBodyIncludesTaskLabel")}
                  </label>
                  <select
                    id="coding-agent-pr-body-task"
                    value={status.prBodyIncludesTask}
                    disabled={saving}
                    data-testid="coding-agent-pr-body-task"
                    onChange={(e) => void saveSetting({ prBodyIncludesTask: e.target.value }, "prBodyIncludesTask", t("codingAgent.prBodyIncludesTaskFailed"))}
                    className={`text-base sm:text-xs ${FIELD} w-44 shrink-0`}
                  >
                    {(Object.keys(PR_BODY_TASK_LABEL_KEY) as PrBodyTaskMode[]).map((id) => (
                      <option key={id} value={id}>{t(PR_BODY_TASK_LABEL_KEY[id])}</option>
                    ))}
                  </select>
                </div>
                <p className="mt-1.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
                  {t("codingAgent.prBodyIncludesTaskHint")}
                </p>
              </div>
            )}

            {/* May the box merge a pull request its own review loop cleared? A
                consent, off until the owner says so. (The loop's round count
                is no longer a setting since SCA C3: every pull request gets
                DEFAULT_REVIEW_ROUNDS.) Hidden on a server that does not
                answer with the field — a control over a setting the box has
                no route for would save nothing. */}
            {typeof status?.autoMerge === "boolean" && (
              <>
                <div className="flex items-start justify-between gap-4 mt-4">
                  <div className="min-w-0 flex items-center gap-1.5">
                    <span className="text-xs font-medium text-[var(--text-secondary)]">
                      {t("codingAgent.autoMergeLabel")}
                    </span>
                    <HelpTip
                      text={t("codingAgent.autoMergeHint")}
                      label={t("codingAgent.autoMergeLabel")}
                      testId="coding-agent-auto-merge-help"
                    />
                  </div>
                  <Switch
                    checked={status?.autoMerge ?? false}
                    busy={busy === "autoMerge"}
                    disabled={!status || saving}
                    label={t("codingAgent.autoMergeLabel")}
                    testId="coding-agent-auto-merge"
                    onChange={(next) => void saveSetting({ autoMerge: next }, "autoMerge", t("codingAgent.autoMergeFailed"))}
                  />
                </div>
              </>
            )}

            {/* WHO THE BOX COMMITS AS. Drawn only by a server that answers with the
                limit, so an older box shows nothing rather than two fields whose
                Save it would refuse as an unknown body.

                Left blank, a project's own git config decides and the placeholder
                catches what is left — which is what every box did before this
                existed. It is worth filling in for one concrete reason, and the
                hint says it: a host's GitHub integration refuses a deployment
                whose git author cannot deploy the project, so the box's own
                bookkeeping commits fail the check on a pull request it opened. */}
            {typeof status?.maxGitAuthorChars === "number" && (
              <div className="mt-4" data-testid="coding-agent-commit-author">
                <span className="text-xs font-medium text-[var(--text-secondary)]">
                  {t("codingAgent.commitAuthorTitle")}
                </span>
                <div className="grid gap-2 mt-1.5 sm:grid-cols-2">
                  <div>
                    <label htmlFor="coding-agent-author-name" className="sr-only">
                      {t("codingAgent.commitAuthorNameLabel")}
                    </label>
                    <input
                      id="coding-agent-author-name"
                      type="text"
                      value={authorNameDraft ?? ""}
                      onChange={(e) => setAuthorNameDraft(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") void saveGitAuthor(); }}
                      placeholder={t("codingAgent.commitAuthorNamePlaceholder")}
                      aria-label={t("codingAgent.commitAuthorNameLabel")}
                      maxLength={status.maxGitAuthorChars}
                      spellCheck={false}
                      data-testid="coding-agent-author-name"
                      className={`w-full min-w-0 text-base sm:text-xs ${FIELD}`}
                    />
                  </div>
                  <div>
                    <label htmlFor="coding-agent-author-email" className="sr-only">
                      {t("codingAgent.commitAuthorEmailLabel")}
                    </label>
                    <input
                      id="coding-agent-author-email"
                      type="email"
                      value={authorEmailDraft ?? ""}
                      onChange={(e) => setAuthorEmailDraft(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") void saveGitAuthor(); }}
                      placeholder={t("codingAgent.commitAuthorEmailPlaceholder")}
                      aria-label={t("codingAgent.commitAuthorEmailLabel")}
                      maxLength={status.maxGitAuthorChars}
                      spellCheck={false}
                      autoComplete="off"
                      data-testid="coding-agent-author-email"
                      className={`w-full min-w-0 text-base sm:text-xs ${FIELD}`}
                    />
                  </div>
                </div>
                <div className="flex items-center gap-2 mt-2">
                  <button
                    type="button"
                    onClick={() => void saveGitAuthor()}
                    disabled={saving
                      || ((authorNameDraft ?? "") === (status?.gitAuthorName ?? "")
                        && (authorEmailDraft ?? "") === (status?.gitAuthorEmail ?? ""))}
                    data-testid="coding-agent-author-save"
                    className={BTN_SECONDARY}
                  >
                    {t("codingAgent.commitAuthorSave")}
                  </button>
                </div>
                <p className="mt-1.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
                  {t("codingAgent.commitAuthorHint")}
                </p>
                {errorIn("gitAuthor")}
              </div>
            )}
          </div>
          <div className="mt-5">
            <p className={SECTION_LABEL}>{t("codingAgent.settingsGroupTeams")}</p>
            {/* The coding team's lead: after each worker settles, one short
                read-only run may add a task or retire a pending one. Off by
                default — each turn is a paid run, and the plan the owner saw
                posted then moves under a running team. Read when a team starts,
                so it never changes a team already at work. */}
            <div className="flex items-start justify-between gap-4 mt-4">
              <div className="min-w-0 flex items-center gap-1.5">
                <span className="text-xs font-medium text-[var(--text-secondary)]">
                  {t("codingAgent.teamDynamicLabel")}
                </span>
                <HelpTip
                  text={t("codingAgent.teamDynamicHint")}
                  label={t("codingAgent.teamDynamicLabel")}
                  testId="coding-agent-team-dynamic-help"
                />
              </div>
              <Switch
                checked={status?.teamDynamic ?? false}
                busy={busy === "teamDynamic"}
                disabled={!status || saving}
                label={t("codingAgent.teamDynamicLabel")}
                testId="coding-agent-team-dynamic"
                onChange={(next) => void saveSetting({ teamDynamic: next }, "teamDynamic", t("codingAgent.teamDynamicFailed"))}
              />
            </div>

            {/* How many teams work at once, and whether two may work in one
                project — each extra one then in a copy of its own. Read when a
                team would start, so a change never stops a team at work. Hidden
                on a server that answers with no field. */}
            {typeof status?.teamsAtOnce === "number" && (
              <div className="flex items-start justify-between gap-4 mt-4">
                <div className="min-w-0 flex items-center gap-1.5">
                  <label htmlFor="coding-agent-teams-at-once" className="text-xs font-medium text-[var(--text-secondary)]">
                    {t("codingAgent.teamsAtOnceLabel")}
                  </label>
                  <HelpTip
                    text={t("codingAgent.teamsAtOnceHint")}
                    label={t("codingAgent.teamsAtOnceLabel")}
                    testId="coding-agent-teams-at-once-help"
                  />
                </div>
                <select
                  id="coding-agent-teams-at-once"
                  value={String(status.teamsAtOnce)}
                  disabled={saving}
                  data-testid="coding-agent-teams-at-once"
                  onChange={(e) => void saveSetting({ teamsAtOnce: Number(e.target.value) }, "teamsAtOnce", t("codingAgent.teamsAtOnceFailed"))}
                  className={`text-base sm:text-xs ${FIELD} w-32`}
                >
                  {Array.from(
                    { length: (status.maxTeamsAtOnce ?? 4) - (status.minTeamsAtOnce ?? 1) + 1 },
                    (_, i) => (status.minTeamsAtOnce ?? 1) + i,
                  ).map((n) => (
                    <option key={n} value={n}>{String(n)}</option>
                  ))}
                </select>
              </div>
            )}
            {status?.teamsPerProject && (
              <div className="flex items-start justify-between gap-4 mt-4">
                <div className="min-w-0 flex items-center gap-1.5">
                  <label htmlFor="coding-agent-teams-per-project" className="text-xs font-medium text-[var(--text-secondary)]">
                    {t("codingAgent.teamsPerProjectLabel")}
                  </label>
                  <HelpTip
                    text={t("codingAgent.teamsPerProjectHint")}
                    label={t("codingAgent.teamsPerProjectLabel")}
                    testId="coding-agent-teams-per-project-help"
                  />
                </div>
                <select
                  id="coding-agent-teams-per-project"
                  value={status.teamsPerProject}
                  disabled={saving}
                  data-testid="coding-agent-teams-per-project"
                  onChange={(e) => void saveSetting({ teamsPerProject: e.target.value }, "teamsPerProject", t("codingAgent.teamsPerProjectFailed"))}
                  className={`text-base sm:text-xs ${FIELD} w-32`}
                >
                  <option value="single">{t("codingAgent.teamsPerProjectSingle")}</option>
                  <option value="multi">{t("codingAgent.teamsPerProjectMulti")}</option>
                </select>
              </div>
            )}

            {/* What each role of a team runs on: the account that pays, the
                model there, and the effort. A planner reads and plans (and
                comes back as the lead), a reviewer reads and judges; only
                workers write the code — so the planner defaults to the
                provider's best model, workers and reviewers to its middle one
                (ROLE_DEFAULT_MODELS), and the first two to at most Extra high
                effort. "Default" stores nothing: a box that never opens this
                runs on the defaults, and the older standard/economy choices
                read back as the same two options. */}
            {status?.roleModels && (
              <div className="mt-4" data-testid="coding-agent-role-models">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-medium text-[var(--text-secondary)]">{t("codingAgent.roleModelsLabel")}</span>
                  <HelpTip
                    text={t("codingAgent.roleModelsHint")}
                    label={t("codingAgent.roleModelsLabel")}
                    testId="coding-agent-role-models-help"
                  />
                </div>
                {/* One row per role: the account, the model there, the effort.
                    Three selects that share the width and wrap under the
                    name in a narrow window. No price beside any of them (the
                    owner's ruling, 2026-10-28): the planner keeps its own
                    reckoning server-side, the screen says what runs where. */}
                <div className="mt-1.5 space-y-2.5">
                  {MODEL_ROLES.filter((role) => status.roleModels![role]).map((role) => {
                    const current = status.roleModels![role]!;
                    const defaults = ROLE_DEFAULTS[role];
                    const roleName = t(`codingAgent.roleModels.${role}`);
                    const levels = status.effortLevels.includes(current.effort as Effort) || current.effort === ROLE_AUTO
                      ? status.effortLevels
                      : [...status.effortLevels, current.effort as Effort];
                    const pinned = current.provider && current.provider !== ROLE_AUTO ? current.provider : null;
                    // A pinned account that is no longer connected (or that
                    // this build does not know) still reads back as itself —
                    // greyed, with the word — rather than as a blank select.
                    const strayProvider = pinned && !connectedProviders.includes(pinned) ? pinned : null;
                    const offered = pinned ? roleModelOptions(pinned) : [];
                    const strayModel = pinned && current.model !== ROLE_AUTO && !offered.includes(current.model) && !(ROLE_MODEL_TIERS as readonly string[]).includes(current.model) ? current.model : null;
                    const resolved = status.roleModelMap?.[role];
                    const about = resolved
                      ? t("codingAgent.roleModelNow", {
                        model: resolved.model ? codingModelName(resolved.model) : t("codingAgent.roleModelPlanDecides"),
                        provider: providerName(resolved.provider),
                      })
                      : null;
                    // Where the role runs (TASK-3655): drawn while Remote machines
                    // are on, once the box has a machine or a role already points away from this box.
                    const placement = status.machinesEnabled === true ? status.rolePlacement : undefined;
                    const placed = placement && ((machineNames?.length ?? 0) > 0 || placement.worker !== "local" || placement.reviewer !== "local") ? placement : null;
                    const where = placed && (role === "worker" || role === "reviewer") ? placed[role] : null;
                    // A machine the list does not name: gone once the list is
                    // read, still unknown before (named plainly until then).
                    const strayMachine = where && where !== "local" && where !== "auto" && !(machineNames ?? []).includes(where) ? where : null;
                    return (
                      <div key={role} className="flex flex-wrap items-center gap-x-2 gap-y-1" data-testid={`coding-agent-role-${role}`}>
                        {/* The role and its job on one label line ("Workers:
                            write your code"), the three selects under it. */}
                        <p className="w-full text-[11px] text-[var(--text-secondary)]" data-testid={`coding-agent-role-${role}-label`}>
                          {roleName}<span className="text-[var(--text-muted)]">: {t(ROLE_JOB_KEY[role])}</span>
                        </p>
                        <select
                          value={current.provider}
                          disabled={saving}
                          aria-label={t("codingAgent.roleProviderFor", { role: roleName })}
                          data-testid={`coding-agent-role-${role}-provider`}
                          // A new account drops a model only the old one
                          // offered (the route does that on its own); a tier
                          // or Auto rides along.
                          onChange={(e) => void saveSetting({ roleModels: { [role]: { provider: e.target.value } } }, `roleModels.${role}`, t("codingAgent.roleModelsFailed"))}
                          className={`text-base sm:text-xs ${FIELD} flex-1 min-w-[9rem]`}
                        >
                          <option value={ROLE_AUTO}>{t("codingAgent.roleProvider.auto")}</option>
                          {connectedProviders.map((p) => (
                            <option key={p} value={p}>{providerName(p)}</option>
                          ))}
                          {strayProvider && (
                            <option value={strayProvider}>{t("codingAgent.roleProvider.notConnected", { provider: providerName(strayProvider) })}</option>
                          )}
                        </select>
                        <select
                          value={current.model}
                          disabled={saving}
                          aria-label={t("codingAgent.roleModelFor", { role: roleName })}
                          data-testid={`coding-agent-role-${role}-model`}
                          onChange={(e) => void saveSetting({ roleModels: { [role]: { model: e.target.value } } }, `roleModels.${role}`, t("codingAgent.roleModelsFailed"))}
                          className={`text-base sm:text-xs ${FIELD} flex-1 min-w-[9rem]`}
                        >
                          {/* Which model the default is depends on the role
                              and the account: the "Now:" line under the row
                              names it. */}
                          <option value={ROLE_AUTO}>{t("codingAgent.roleModel.autoForProvider")}</option>
                          {/* On the team's own account the older two choices
                              stand; pinned to an account, that account's
                              models. */}
                          {!pinned && ROLE_MODEL_TIERS.map((tier) => (
                            <option key={tier} value={tier}>{t(`codingAgent.roleModel.${tier}`)}</option>
                          ))}
                          {pinned && (ROLE_MODEL_TIERS as readonly string[]).includes(current.model) && (
                            <option value={current.model}>{t(`codingAgent.roleModel.${current.model}`)}</option>
                          )}
                          {offered.map((id) => (
                            <option key={id} value={id}>{codingModelName(id)}</option>
                          ))}
                          {strayModel && <option value={strayModel}>{codingModelName(strayModel)}</option>}
                        </select>
                        <select
                          value={current.effort}
                          disabled={saving}
                          aria-label={t("codingAgent.roleEffortFor", { role: roleName })}
                          data-testid={`coding-agent-role-${role}-effort`}
                          onChange={(e) => void saveSetting({ roleModels: { [role]: { effort: e.target.value } } }, `roleModels.${role}`, t("codingAgent.roleModelsFailed"))}
                          className={`text-base sm:text-xs ${FIELD} w-[9.5rem]`}
                        >
                          <option value={ROLE_AUTO}>
                            {defaults.effortCap
                              ? t("codingAgent.roleEffort.autoCapped", { level: t(`codingAgent.effort.${defaults.effortCap}`) })
                              : t("codingAgent.roleEffort.autoOwner")}
                          </option>
                          {levels.map((level) => (
                            <option key={level} value={level}>{t(`codingAgent.effort.${level}`)}</option>
                          ))}
                        </select>
                        {where !== null && (
                          <div className="w-full flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span className="text-[11px] text-[var(--text-muted)]">{t("codingAgent.placement.label")}</span>
                            <select
                              value={where}
                              disabled={saving}
                              aria-label={t("codingAgent.placement.for", { role: roleName })}
                              data-testid={`coding-agent-role-${role}-placement`}
                              onChange={(e) => void saveSetting({ rolePlacement: { [role]: e.target.value } }, `rolePlacement.${role}`, t("codingAgent.placement.failed"))}
                              className={`text-base sm:text-xs ${FIELD} flex-1 min-w-[9rem]`}
                            >
                              <option value="local">{t("codingAgent.placement.local")}</option>
                              <option value="auto">{t("codingAgent.placement.auto")}</option>
                              {(machineNames ?? []).map((name) => (
                                <option key={name} value={name}>{name}</option>
                              ))}
                              {strayMachine && <option value={strayMachine}>{machineNames ? t("codingAgent.placement.removed", { name: strayMachine }) : strayMachine}</option>}
                            </select>
                          </div>
                        )}
                        {placed && role === "planner" && (
                          <p className="w-full text-[10px] text-[var(--text-muted)] leading-relaxed" data-testid="coding-agent-role-planner-placement">
                            {t("codingAgent.placement.plannerStays")}
                          </p>
                        )}
                        {/* What the role starts on right now — the answer the
                            runner gives, so "Default" is never a mystery. */}
                        {about && (
                          <p className="w-full text-[10px] text-[var(--text-muted)] leading-relaxed" data-testid={`coding-agent-role-${role}-about`}>
                            {about}
                          </p>
                        )}
                        {resolved && !resolved.ready && (
                          <p className="w-full text-[10px] text-amber-400 leading-relaxed" data-testid={`coding-agent-role-${role}-unready`}>
                            {t("codingAgent.roleModelCannotStart", { provider: providerName(resolved.provider) })}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
                {/* Why a connected account cannot run right now, once per
                    account rather than once per row: its own missing pieces,
                    and the box's, in the readiness check's own words. */}
                {unreadyProviders.length > 0 && (
                  <ul className="mt-2 space-y-0.5" data-testid="coding-agent-role-providers-unready">
                    {unreadyProviders.map((v) => {
                      const reason = [...sharedProblems, ...v.problems].join(" ");
                      return (
                        <li key={v.id} className="text-[11px] text-amber-400 leading-relaxed" data-testid={`coding-agent-role-provider-${v.id}-unready`}>
                          {reason
                            ? t("codingAgent.roleProviderNotReady", { provider: providerName(v.id), reason })
                            : t("codingAgent.roleProviderGroupNotReady", { provider: providerName(v.id) })}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>
          <div className="mt-5">
            <p className={SECTION_LABEL}>{t("codingAgent.settingsGroupMedia")}</p>
            {/* The media switch: pictures and speech together (SCA C3; it was
                two). In the fold because it is about what a run may SPEND
                rather than how it works, and on unless the owner says
                otherwise — it also draws the project's own icon and favicon. */}
            <div className="flex items-start justify-between gap-4 mt-4">
              <div className="min-w-0 flex items-center gap-1.5">
                <span className="text-xs font-medium text-[var(--text-secondary)]">
                  {t("codingAgent.genMediaLabel")}
                </span>
                <HelpTip
                  text={t("codingAgent.genMediaHint")}
                  label={t("codingAgent.genMediaLabel")}
                  testId="coding-agent-gen-media-help"
                />
              </div>
              <Switch
                checked={status?.generateMedia ?? true}
                busy={busy === "genMedia"}
                disabled={!status || saving || status.cloudAiLocked === true}
                label={t("codingAgent.genMediaLabel")}
                testId="coding-agent-gen-media"
                onChange={(next) => void saveSetting({ generateMedia: next }, "genMedia", t("codingAgent.genMediaFailed"))}
              />
            </div>
            {status?.cloudAiLocked && (
              <p className="mt-1 text-[11px] text-[var(--text-muted)] leading-relaxed" data-testid="coding-agent-gen-media-locked">
                {t("codingAgent.genMediaLocked")}
              </p>
            )}
          </div>
          <div className="mt-5">
            <p className={SECTION_LABEL}>{t("codingAgent.janitorGroup")}</p>
            {/* The folder janitor: worktrees and copies runs left behind
                (src/lib/coding-folder-janitor.ts). Its own state and route,
                read once when the panel opens, never on the status poll. */}
            <CodingAgentJanitorSection />
          </div>
        </details>

        {errorIn("settings")}
      </div>

      {/* What the box keeps of finished runs, what that weighs, and the
          whole-history actions. The setting itself goes through this panel's
          write chain like every other; the figures are the card's own read. */}
      {status?.historyRetention && (
        <CodingRunHistoryCard
          mode={status.historyRetention}
          liveKept={status.historyLiveKept ?? 30}
          saving={saving}
          onSave={(patch) => saveSetting(patch, "history", t("codingAgent.history.saveFailed"))}
          error={errorIn("history")}
        />
      )}

      {/* Who else may answer the decision inbox. The owner's alone, on a box
          with other users: the card draws nothing otherwise. */}
      <CodingDecisionAnswerersCard />

      {/* What the owner has allowed a run BEYOND the defaults. Its own card and
          its own route: the list is mostly filled from the other end — "Allow
          next time" on a refused action, on the run's own page — and this is
          where it is read whole and taken back. */}
      <CodingAgentRulesCard />

      {/* The owner's stored secrets, and the one consent that lets a run have
          any of them. Its own card and its own routes, like the rules card
          above and for the same reason: the panel serialises its setting
          writes through one chain, and a list with its own add, remove and
          per-row tick does not belong in that chain. */}
      <CodingAgentSecretsCard />

      {/* Where a team's workers and reviewers may run besides this box, and
          the monthly cloud budget (TASK-3655). Its own card and routes, like
          the secrets card; it hands the machines' names up for the placement
          selects in the role rows above. Its switch (Remote machines, off by
          default) is saved through this panel's chain like every other one. */}
      <CodingAgentMachinesCard
        onMachines={setMachineNames}
        enabled={status?.machinesEnabled === true}
        toggle={(
          <Switch
            checked={status?.machinesEnabled === true}
            busy={busy === "machinesEnabled"}
            disabled={!status || saving}
            label={t("codingAgent.machines.title")}
            testId="coding-agent-machines-enabled"
            onChange={(next) => void saveSetting({ machinesEnabled: next }, "machinesEnabled", t("codingAgent.machines.switchFailed"))}
          />
        )}
      />

      {/* The owner's own Anthropic account — the credential half of the
          picker above. Drawn on any server that knows the selector at all,
          whichever provider is currently chosen: connecting it is what a box
          has to do BEFORE switching, so hiding it behind the switch would
          leave the owner nothing to press. */}
      {(status?.providers?.length ?? 0) > 1 && (
        <CodingAgentAnthropicCard onChanged={() => void refreshStatus()} />
      )}

      {/* The owner's own OpenAI account — an API key or a ChatGPT sign-in —
          for runs on OpenAI, which run on the Codex CLI. Drawn on a server
          that offers the provider at all, for the Anthropic card's reason.
          The server offers it (status.providers, `offeredProviders`) only
          where the Codex CLI is installed or the account is already set up,
          so a box without the CLI has neither this card nor the row above. */}
      {(status?.providers ?? []).includes("openai") && (
        <CodingAgentOpenAICard onChanged={() => void refreshStatus()} />
      )}

      {/* GitHub. gh keeps the token and lends it to git; ClawBox never
          handles it. Shown only when gh is on the box at all. */}
      {github?.installed && (
        <div className={CARD} data-testid="coding-agent-github-card">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <span className="material-symbols-rounded text-[var(--text-muted)]" style={{ fontSize: 16 }} aria-hidden="true">cloud_upload</span>
              <span className="text-xs text-[var(--text-secondary)]">GitHub</span>
              {github.connected ? (
                <span className="text-[11px] text-emerald-400 truncate" data-testid="coding-agent-github-login">
                  {github.login}
                </span>
              ) : github.reason === "unreachable" ? (
                // Not "not connected": we do not know whether an account is
                // connected, only that github.com could not be asked.
                <span className="text-[11px] text-amber-400" data-testid="coding-agent-github-unreachable">
                  {t("codingAgent.githubUnreachable")}
                </span>
              ) : github.reason === "not_runnable" ? (
                // gh is on the box and would not start. "Not connected" is not
                // what was found, and Connect — which ends by handing a token
                // to that very binary — is the one remedy that cannot work.
                <span className="text-[11px] text-amber-400" data-testid="coding-agent-github-not-runnable">
                  {t("codingAgent.githubNotRunnable")}
                </span>
              ) : (
                <span className="text-[11px] text-[var(--text-muted)]">{t("codingAgent.githubOff")}</span>
              )}
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {/* Not offered to a gh that would not start: the flow ends by
                  handing the token to that very binary. The badge beside it
                  says what to fix. */}
              {github.reason !== "not_runnable" && (
                <button
                  type="button"
                  onClick={() => void connectGithub()}
                  disabled={busy === "gh-connect" || deviceLogin !== null}
                  data-testid="coding-agent-github-connect"
                  className={SMALL_BUTTON}
                >
                  {github.connected ? t("codingAgent.githubReconnect") : t("codingAgent.githubConnect")}
                </button>
              )}
              {github.connected && (
                <button
                  type="button"
                  onClick={() => { if (confirmSignOut) { disarmSignOut(); void disconnectGithub(); } else armSignOut(); }}
                  onBlur={disarmSignOut}
                  disabled={busy === "gh-out"}
                  data-testid="coding-agent-github-signout"
                  className={`text-[11px] px-2.5 py-1 rounded-lg border transition-colors disabled:opacity-50 ${
                    confirmSignOut
                      ? "border-red-400/40 text-red-300 hover:bg-red-400/10"
                      : "border-white/10 text-[var(--text-muted)] hover:bg-white/5"
                  }`}
                >
                  {confirmSignOut ? t("codingAgent.githubOutConfirm") : t("codingAgent.githubOut")}
                </button>
              )}
            </div>
          </div>

          {/* A device login in flight: the code, big and selectable, and a
              TAPPABLE link — this flow exists because `gh auth login` in a
              terminal on a phone tries xdg-open on the box and buries the URL.
              The card polls; nothing else to type on this device. */}
          {deviceLogin && (
            <div className="mt-3" data-testid="coding-agent-github-device">
              <p className="text-[11px] text-[var(--text-secondary)] mb-2">{t("codingAgent.githubDeviceIntro")}</p>
              {/* The same card the ClawBox AI subscription shows. It used to be
                  its own smaller look with no Copy button at all, so the owner
                  hand-selected eight characters on a touch screen. */}
              <DeviceCodeCard
                code={deviceLogin.userCode}
                verificationUrl={deviceLogin.verificationUri}
                polling
                onNewCode={() => void connectGithub()}
                testId="coding-agent-github-device-code"
                actions={
                  <>
                    <button
                      type="button"
                      onClick={cancelGithubLogin}
                      data-testid="coding-agent-github-device-cancel"
                      className="text-[11px] text-[var(--text-muted)] underline decoration-white/20 hover:text-white"
                    >
                      {t("codingAgent.githubDeviceCancel")}
                    </button>
                    <button
                      type="button"
                      onClick={connectGithubTerminal}
                      className="text-[11px] text-[var(--text-muted)] underline decoration-white/20 hover:text-white"
                    >
                      {t("codingAgent.githubDeviceTerminal")}
                    </button>
                  </>
                }
              />
            </div>
          )}
          {errorIn("github")}
        </div>
      )}

    </div>
  );
}
