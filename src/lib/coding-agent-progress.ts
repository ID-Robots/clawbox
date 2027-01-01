/**
 * What one line of a coding run's progress feed MEANS, for a card to draw.
 *
 * The run record's `progress` is written by the runner (coding-agent.ts,
 * pushProgress) in the vocabulary of the harness: a tool_use block becomes its
 * tool's name — "Write style.css", "$ node --check app.js",
 * "mcp__clawbox__browser_screenshot" — and a text block is the agent's own
 * sentence. The Coding Agent app can print that as-is; the chat card cannot.
 * "mcp__clawbox__browser_screenshot" on a chip in the owner's chat is the
 * harness leaking through, and the owner asked for it to be a good-looking
 * element instead. This module is the one place that translation lives, so the
 * card and its tests agree on it and the raw `mcp__` name can never be shown.
 *
 * Pure: a string in, a description out, nothing read from the device. The
 * English `label` is a fallback; a card with translations picks the locale's
 * word by `labelKey` and shows `detail` (a file name, a command) verbatim.
 */

export type ProgressKind = "tool" | "file" | "command" | "text";

/**
 * The translated label a chip wants. A card maps these through the labels it
 * is handed (see CodingAgentActivityPill) rather than translating here, which
 * keeps this module free of the i18n context and testable as a function.
 */
export type ProgressLabelKey =
  | "screenshot"
  | "lookingAtPage"
  | "openingPage"
  | "drivingPage"
  | "closingPage"
  | "write"
  | "edit"
  | "read"
  | "plan"
  // The runner's OWN sentences (RUNNER_STEP below). They used to reach the
  // timeline as the English the runner wrote, so a German run page read
  // "Started with deepseek-v4-flash[1m]" and "Thinking…" beside the translated
  // "Liest store.ts". A key each, so the surface can word them.
  | "started"
  | "startedWith"
  | "continuing"
  | "thinking"
  | "subagentStarted"
  | "subagentFinished"
  | "subagentRefused"
  | "workflowStarted"
  | "workflowFinished"
  | "workflowRefused"
  | "reviewPass"
  | "reviewLoopTurn"
  | "reviewLoopRound"
  | "reviewRound"
  | "resuming"
  | "reattached"
  | "outputUnread"
  | "startingFresh"
  | "startingFreshSecrets"
  | "noRepository"
  | "notRepositoryRoot"
  | "worktree"
  | "worktreeMerged"
  | "worktreeRemoved"
  | "worktreeKept"
  | "worktreeParked"
  | "evidencePruned"
  | "workingOnBranch"
  | "noPullRequest"
  | "committed"
  | "committedNewRepository"
  | "committedByRun"
  | "notCommitted"
  | "faviconCommitted"
  | "pullRequestOpened"
  | "pullRequestAdopted"
  | "merged"
  | "notMerged"
  | "autoMergeOn"
  | "autoMergeOff"
  | "onDesktop"
  | "notOnDesktop"
  | "providerSilent"
  | "paused"
  | "finished"
  | "stopRequested"
  | "pauseRequested"
  | "resumedByOwner"
  | "drafted"
  | "startedFromDraft"
  | "queued"
  | "startedFromQueue"
  | "queueCanceled"
  // Failing CI (src/lib/coding-ci.ts): what failed, and a run fixing it.
  | "ciFailed"
  | "ciFix"
  | "leftoverRunning"
  | "endedLeftovers"
  | "ownerEndedLeftovers"
  // The deliverable gate: what the box looked for when the harness said it was
  // done, and what it did about not finding it (src/lib/coding-deliverable.ts).
  | "deliverableMet"
  | "deliverableMissing"
  | "acceptanceDrafted"
  | "acceptanceDraftRefused"
  | "acceptanceSetByOwner"
  | "acceptanceSetByAssistant"
  | "acceptanceChecking"
  | "acceptanceCheckerOf"
  | "acceptancePassed"
  | "acceptanceFailed"
  | "acceptanceFixRound"
  | "acceptanceUnchecked"
  | "acceptanceBelowSize"
  | "acceptanceDraftRound"
  | "acceptedByOwner"
  | "acceptedByAssistant"
  // Finish steps (src/lib/coding-finish-steps.ts): the project's own checks,
  // run by the box once the agent says it is done.
  | "finishStepsWaiting"
  | "finishStepsStarted"
  | "finishStepPassed"
  | "finishStepFailed"
  | "finishStepNotJudged"
  | "finishStepSkipped"
  | "finishStepsPassed"
  | "finishStepsFailed"
  | "droppedSteps"
  // The owner's secret store (src/lib/project-secrets.ts): which of their
  // secrets this run was handed, and which one the box could not open.
  | "secretsInjected"
  | "secretsUnreadable"
  // The project's MCP allowlist (src/lib/project-mcp-servers.ts): which servers
  // this run starts with, and which ticked ones it could not be given.
  | "mcpServers"
  | "mcpServersMissing"
  | "anthropicAccount"
  | "accountRefused"
  | "accountMoved"
  | "accountSwitched"
  | "accountsWaiting"
  | "resumedAfterLimit"
  // The CLI carrying on by itself past a full window (TASK-2141): no stop.
  | "usageLimitContinuing"
  | "usageLimitGrace"
  // A run that outgrew its model's context window, carried on in place
  // (TASK-2203, src/lib/coding-context-window.ts).
  | "contextCompacted"
  | "contextCompactedUnsized"
  // A coding team's run speaking (src/lib/coding-team-messages.ts), on the
  // SENDER's feed; what a run receives is already there as a queued message.
  | "teamMessageToRun"
  | "teamMessageToLead"
  | "teamMessageToAssistant"
  // A single run telling the assistant that started it something mid-run
  // (src/lib/coding-run-report.ts).
  | "runMessageToAssistant"
  // A message delivered TO this run (src/lib/coding-run-messages.ts): mid-turn
  // through its inbox hook, or as its next turn / with a start.
  | "messageMidTurn"
  | "messageToRun";

export interface ProgressDescription {
  kind: ProgressKind;
  /** English rendering of the step; the card prefers its own copy for `labelKey`. */
  label: string;
  /** A Material Symbols Rounded glyph name — the app ships the full font. */
  icon: string;
  /** The file, the command, the search pattern — shown after the label, never translated. */
  detail?: string;
  labelKey?: ProgressLabelKey;
  /**
   * The plan chip's numbers, for the card to say in the owner's language
   * ("3/7 erledigt"). Numbers rather than a `detail`, because a detail is
   * shown verbatim and the runner's "7 tasks, 3 done" is English.
   */
  counts?: { total: number; done: number };
  /**
   * What fills the placeholders of `labelKey`'s translation — a model name, a
   * sha, a branch. Separate from `detail` because a translated sentence puts
   * its values INSIDE the words ("Auf {branch} für…"), where a detail can only
   * follow them; `label` is the same sentence already filled in, in English,
   * for a surface with no translation for the key.
   */
  params?: Record<string, string | number>;
}

/**
 * The clawbox browser family a run can call (mcp/tools/browser.ts), grouped
 * the way the owner reads them: looking, opening, driving. `browser_open` and
 * `browser_navigate` both put a page on screen; click/type/keypress/scroll
 * are all "the run is working the page" — the difference between a click and
 * a keypress is noise at chat-card size.
 */
const BROWSER_TOOLS: Record<string, { labelKey: ProgressLabelKey; label: string; icon: string }> = {
  browser_screenshot: { labelKey: "screenshot", label: "Screenshot", icon: "photo_camera" },
  browser_view_local: { labelKey: "lookingAtPage", label: "Looking at the page", icon: "visibility" },
  browser_open: { labelKey: "openingPage", label: "Opening a page", icon: "open_in_browser" },
  browser_navigate: { labelKey: "openingPage", label: "Opening a page", icon: "open_in_browser" },
  browser_click: { labelKey: "drivingPage", label: "Driving the page", icon: "touch_app" },
  browser_type: { labelKey: "drivingPage", label: "Driving the page", icon: "touch_app" },
  browser_keypress: { labelKey: "drivingPage", label: "Driving the page", icon: "touch_app" },
  browser_scroll: { labelKey: "drivingPage", label: "Driving the page", icon: "touch_app" },
  browser_close: { labelKey: "closingPage", label: "Closing the page", icon: "close" },
};

/** The file tools the runner names by verb + path (Read is named the same way). */
const FILE_TOOLS: Record<string, { labelKey: ProgressLabelKey; label: string; icon: string }> = {
  Write: { labelKey: "write", label: "Writing", icon: "edit_document" },
  Edit: { labelKey: "edit", label: "Editing", icon: "edit" },
  NotebookEdit: { labelKey: "edit", label: "Editing", icon: "edit" },
  Read: { labelKey: "read", label: "Reading", icon: "description" },
};

/**
 * "Plan: 7 tasks, 3 done" — the runner's one-line note that the run rewrote
 * its TodoWrite list. The list itself is on the record (the card draws it as a
 * checklist); the chip only marks WHEN the plan changed. The two numbers are
 * lifted out as `counts` and the English words dropped: with them as a
 * `detail`, a German card read "Aufgaben 7 tasks, 3 done" — the one chip in
 * the wrong language.
 */
const PLAN_RE = /^Plan: (\d+) tasks?, (\d+) done$/;

/**
 * A tool name as the harness reports it: `mcp__<server>__<tool>` or bare. The
 * server is any name a project's allowlist admits (src/lib/project-mcp-servers.ts):
 * a single `_` or a `-` in it (even last: `mcp__srv___tool`), never a double
 * underscore — the first `__` after the server ends it — and the tool starts
 * with a letter or digit and may hold a `-` or `_` after it.
 */
const MCP_TOOL_RE = /^mcp__[A-Za-z0-9](?:[A-Za-z0-9-]|_(?!_))*_?__([A-Za-z0-9][A-Za-z0-9_-]*)$/;
const BARE_TOOL_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;

/** Where every run's folder lives on the box; a command echoing it is all noise. */
const DEVICE_PREFIX = "/home/clawbox/clawbox/";
/** A chip's width, roughly — a longer command is cut with an ellipsis. */
const MAX_COMMAND_CHARS = 60;

function basename(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return i >= 0 ? trimmed.slice(i + 1) : trimmed;
}

function shorten(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// ── The runner's own sentences ───────────────────────────────────────────────

/**
 * Every fixed line the runner (coding-agent.ts) writes into a run's progress
 * feed, written HERE so the reader below can never drift from the writer.
 *
 * They lived as English literals at their thirty-odd call sites, and the run
 * page drew them verbatim: a German desktop read "Started with
 * deepseek-v4-flash[1m]", "Thinking…" and "Committed as 4f21a…" beside chips
 * that were properly translated. A surface can only word a step in the
 * owner's language if it can tell WHICH step it is, and the only handle on a
 * line is its text — so a reworded sentence here would silently stop matching
 * and fall back to English, which is why the two halves are one module and
 * one test pins them together.
 *
 * The wording is frozen for a second reason: runs already on disk carry these
 * exact strings, and the reader has to go on recognising them.
 */
/** How the progress line of a run that ended with its own work still live starts; the chat notice looks for it. */
export const ENDED_WITH_LIVE_WORK = "Ended with its own work still running";
/** The same for a run that ended a job of its own, which may not have been done yet. */
export const STOPPED_OWN_WORK = "Told a job it had started to stop";

export const RUNNER_STEP = {
  thinking: "Thinking…",
  continuing: "Continuing after a background helper finished",
  resuming: "Resuming the previous session",
  // The web server restarted and this run outlived it in its own systemd scope.
  reattached: "The web server restarted; this run kept going and was picked back up",
  // The same, without every secret value it holds (a one-run secret is never
  // read back), so nothing more of its output is read (TASK-3663).
  outputUnread: "The web server restarted without every secret value this run holds, so the rest of its output is not read",
  noRepository:
    "Not a git repository yet: the work is committed into a new one when the run settles, and there is no pull request to open.",
  /** The folder is inside a repository that is not its own (a project under a parent checkout): no branch in that repository, no pull request. */
  notRepositoryRoot: (root: string) =>
    `Part of the repository at ${root}, not a repository of its own: no branch is made there and there is no pull request to open`,
  merged: "Merged into the base branch",
  providerSilent: "The provider did not answer; starting over in a fresh session",
  paused: "Paused — resume to continue",
  stopRequested: "Stop requested",
  pauseRequested: "Pause requested",
  resumedByOwner: "Resumed by the owner",
  resumedBy: (name: string) => `Resumed by ${name}`,
  drafted: "Drafted — start it when ready",
  startedFromDraft: "Started from a draft",
  // The run queue (coding-agent.ts startOrQueueRun): every slot was taken.
  queued: (position: number) => `Queued — number ${position} in line for a slot`,
  startedFromQueue: "Started from the queue",
  queueCanceled: "Canceled by the owner before it started",
  ciFix: (runId: string, attempt: number, max: number) => `Fixing the failed CI of ${runId} (attempt ${attempt} of ${max})`,
  keptAlive: (n: number) => `The stop guard kept the run working ${n === 1 ? "once" : `${n} times`} while work it had started was still running`,
  endedWithLiveWork: (what: string) => `${ENDED_WITH_LIVE_WORK}, so a job was cut off and work may be missing: ${what}`,
  stoppedOwnWork: (what: string) => `${STOPPED_OWN_WORK}. If that job was not done yet, it was cut off and work may be missing: ${what}`,
  leftoverRunning:
    "Something this run started is still running — a server it left listening? The run's page can end it.",
  endedLeftovers: "Ended what the run had left running",
  ownerEndedLeftovers: "The owner ended what the run had left running",
  /** The deliverable the run was held to was there, so "completed" is honest. */
  deliverableMet: "The deliverable is there",

  started: (model: string | null | undefined) => (model ? `Started with ${model}` : "Started"),
  /**
   * A team message this run sent. Three sentences rather than one with the
   * addressee in it, because "the lead" travelling as a
   * parameter is an English word no locale can translate. The text is the
   * run's own words and goes last, where the reader can take the rest of the
   * line for it.
   */
  teamMessageToRun: (runId: string, text: string) => `Team message to ${runId}: ${text}`,
  teamMessageToLead: (text: string) => `Team message to the lead: ${text}`,
  teamMessageToAssistant: (text: string) => `Team message to the assistant: ${text}`,
  runMessageToAssistant: (kind: string, text: string) => `Message to the assistant (${kind}): ${text}`,
  reviewPass: (id: string) => `Automatic review pass of ${id}`,
  /** On the FOLLOW-UP run: whose pull request it was started to fix, and which
   *  round of that loop it is — the round is what makes a fix run readable on
   *  its own card, where the loop's own counter is not. */
  reviewLoopTurn: (id: string, round: number | null) =>
    (round ? `Review round ${round} for ${id}` : `Review round for ${id}`),
  /** On the ORIGIN run: which round of the loop has just gone out. */
  reviewRound: (round: number, max: number) => `Review round ${round} of ${max} handed to the coding agent`,
  /** On the ORIGIN run: a fix round something other than the review loop counted against the change's cap (TASK-3448). */
  fixRound: (round: number, max: number, source: string) => `Fix round ${round} of ${max} (${source.replace(/_/g, " ")})`,
  /** On the ORIGIN run: the cap stopped the change, which now waits for help: the assistant's first (TASK-4088). */
  fixCapStopped: (rounds: number, max: number) => `Stopped at the fix-round cap (${rounds} of ${max}): waiting for help`,
  startingFresh: (id: string) => `Starting fresh: ${id} did not fail in a way a resume can fix`,
  /** The session was there, but the box can no longer hide everything it knows (startRun). */
  startingFreshSecrets: (id: string) => `Starting fresh: a secret ${id} used has changed or is gone, so its session was left behind`,
  workingOnBranch: (branch: string, base: string) => `Working on ${branch}, for a pull request into ${base}`,
  /** The run has a working tree of its own — which is what lets another run work in this project at the same time. */
  worktree: (branch: string, base: string) => `Working in its own copy of the project on ${branch}, forked from ${base}`,
  /** One repository of a multi-folder project (TASK-2757): its copy, side by side with the others in the run's folder. */
  folderWorktree: (folder: string, branch: string, base: string) => `Working in its own copy of ${folder} on ${branch}, forked from ${base}`,
  folderCommitted: (folder: string, sha: string) => `${folder}: committed as ${sha}`,
  folderPullRequest: (folder: string, url: string) => `${folder}: pull request ${url}`,
  folderNoPullRequest: (folder: string, reason: string) => `${folder}: no pull request: ${reason}`,
  worktreeMerged: (base: string) => `Merged into ${base} and the run's copy of the project removed`,
  worktreeRemoved: "The run's copy of the project was removed; it left nothing on its branch",
  /** Why the copy is still on disk: it could not be removed, or git could not say what is on its branch. */
  worktreeKept: (reason: string) => `The run's copy of the project was kept: ${reason}`,
  /** The files went, the branch did not: the work was not merged home (a dirty project, a conflict, a pull request that owns the branch), so the branch is where it stays. */
  worktreeParked: (branch: string, reason: string) => `The run's copy of the project was removed; its work is kept on ${branch} — ${reason}`,
  /**
   * What the settle took out of the run's evidence folder (pruneArtifacts in
   * coding-agent-artifacts.ts): an environment a run built there, or a link
   * leading out of it. `paths` are relative to the folder — names, not words.
   */
  evidencePruned: (paths: string) => `Removed from the evidence folder, where environments and links out of it do not belong: ${paths}`,
  noPullRequest: (reason: string) => `No pull request: ${reason}`,
  committed: (sha: string, newRepository: boolean) => `Committed as ${sha}${newRepository ? " (new repository)" : ""}`,
  committedByRun: (sha: string) => `Committed by the run itself as ${sha}`,
  notCommitted: (reason: string) => `Not committed: ${reason}`,
  /** A run in a worktree wrote that temporary folder's path into its files; the box said it in the project's folder (coding-worktree-heal.ts). */
  pathsRewritten: (files: readonly string[]) =>
    `Rewrote the run's temporary folder path to the project's own in ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}`,
  faviconCommitted: (sha: string) => `Added the generated favicon, committed as ${sha}`,
  // `base` is the run record's, which the type allows to be null; rendered the
  // way the template literal it replaced rendered it, so a record already on
  // disk still matches.
  pullRequestOpened: (num: number, base: string | null) => `Opened pull request #${num} into ${base}`,
  /** The run opened its own pull request, and the settle found it on the run's
   *  branch. Said out loud because "who opened this" is what decides whether
   *  the loop was ever going to watch it — see PrFoundBy. */
  pullRequestAdopted: (num: number, base: string | null) => `Picked up pull request #${num} into ${base}, opened by the run itself`,
  notMerged: (reason: string) => `Not merged: ${reason}`,
  /** The project folder sat on a finished coding team's branch; the box put it back on the base to bring the run's work home (mergeRunBranch). */
  checkoutReturned: (from: string, base: string) => `The project folder was on ${from}, a coding team's branch; it is back on ${base} so this run's work could be merged`,
  /** A pull request merged on GitHub was brought into the project folder, fast-forward only (bringBaseHome). */
  baseHome: (base: string, sha: string) => `The project folder is on the merged ${base} now (${sha})`,
  /** ...the folder is on another branch: only the base's own ref moved. */
  baseRefHome: (base: string) => `${base} in the project folder is on the merged work now; the folder is on another branch and was left as it is`,
  /** ...or could not be: the reason is git's, or the box's own (uncommitted changes, a base that went its own way). */
  /** What to do comes BEFORE the reason: a feed line is cut at 160 characters, and git's own words can be long. */
  baseNotHome: (base: string, reason: string) => `The merged ${base} is not in the project folder yet — run git pull there: ${reason}`,
  /** The box handed the merge to GitHub's auto-merge (reconcileAutoMerge). */
  autoMergeOn: (num: number) => `Turned on GitHub's auto-merge for pull request #${num}: it merges the moment its required checks pass`,
  /** ...and took it back; `reason` is the box's own words (decideAutoMerge). */
  autoMergeOff: (reason: string) => `Turned off GitHub's auto-merge: ${reason}`,
  onDesktop: (name: string, id: string, port: number) => `On the desktop as "${name}", served at /apps/${id}/ from port ${port}`,
  notOnDesktop: (port: number, reason: string) => `Not on the desktop yet: clawbox.json names port ${port}, but ${reason}`,
  finished: (status: string) => `Finished: ${status}`,
  /** What the harness reported done did not include; `reason` is the box's own
   *  sentence, except for a command deliverable, where it ends in a bounded
   *  tail of that command's output. */
  deliverableMissing: (reason: string) => `Not finished yet: ${reason}`,
  // Acceptance checks (src/lib/coding-acceptance.ts): the list that defines
  // done, its checker, and what came of it. Written here so a surface can word
  // them; the reader's rows and the app's labels come with the app's half.
  /** The builder's draft, read onto the record. */
  acceptanceDrafted: (count: number) => `Acceptance checks drafted: ${count}`,
  /** A draft the box could not take; `reason` is the reader's own sentence. */
  acceptanceDraftRefused: (reason: string) => `Acceptance checks not taken from the draft: ${reason}`,
  /** The owner or the assistant set the list. */
  acceptanceSet: (count: number, by: "owner" | "assistant") => `Acceptance checks set by the ${by}: ${count}`,
  /** On the checked run: its checker is at work. */
  acceptanceChecking: (checkerId: string) => `Acceptance checks handed to the checker ${checkerId}`,
  /** On the checker's own feed, the way a review pass names its run. */
  acceptanceCheckerOf: (id: string) => `Acceptance check of ${id}`,
  /** The checker answered and nothing failed (an unverified check never fails a run). */
  acceptancePassed: (passed: number, total: number) => `No acceptance check failed: ${passed} of ${total} passed`,
  acceptanceFailed: (failed: number, total: number) => `Acceptance checks failed: ${failed} of ${total}`,
  /** The failed checks handed back to the builder, in its own session. */
  acceptanceFixRound: (round: number, max: number) => `Fix round ${round} of ${max} for the failed acceptance checks`,
  /** Neither pass nor fail: the checker could not start, gave no answer, or the run ended first. */
  acceptanceUnchecked: (reason: string) => `Acceptance checks not checked: ${reason}`,
  /** A drafted list on a run smaller than the owner's size. */
  acceptanceBelowSize: (files: number, min: number) => `Acceptance checks not run: the run changed ${files} files, fewer than ${min}`,
  /** A run that will be checked and holds no list, asked for one in its own session (TASK-3514). */
  acceptanceDraftRound: (round: number, max: number) => `Acceptance checks asked for: round ${round} of ${max}`,
  /** A run that gave up on its checks, taken as it is (TASK-4087). */
  acceptedAsIs: (by: "owner" | "assistant") => `Accepted as it is by the ${by}`,
  /** A run's finish steps waiting their turn: `running` other runs' are running, at most `max` at a time box-wide. */
  finishStepsWaiting: (running: number, max: number) => `Finish steps waiting: ${running} other run${running === 1 ? "" : "s"} running theirs (${max} at a time)`,
  /** The box running the project's finish steps (src/lib/coding-finish-steps.ts), and what each did. */
  finishStepsStarted: (count: number) => `Running ${count} finish step${count === 1 ? "" : "s"}`,
  finishStepPassed: (name: string, seconds: number) => `Finish step passed: ${name} (${seconds} s)`,
  finishStepFailed: (name: string, reason: string) => `Finish step failed: ${name} — ${reason}`,
  finishStepNotJudged: (name: string, reason: string) => `Finish step not judged: ${name} — ${reason}`,
  finishStepSkipped: (name: string, reason: string) => `Finish step skipped: ${name} — ${reason}`,
  finishStepsPassed: "The finish steps passed",
  /** Advisory: the run is not held to them, nor sent back to work on them. */
  finishStepsFailed: (names: string) => `Finish steps failed (advisory): ${names}`,
  /** Going back in for another go at the deliverable, same record, same session. */
  /** A helper going out: the type in parentheses, its own description after a colon. */
  helperStarted: (opts: { workflow: boolean; type: string; what: string }) =>
    opts.workflow
      ? `Workflow started${opts.what ? `: ${opts.what}` : ""}`
      : `Sub-agent started${opts.type ? ` (${opts.type})` : ""}${opts.what ? `: ${opts.what}` : ""}`,
  /** A helper back: "sub-agent" is the untyped one, and naming its type twice reads as noise. */
  helperSettled: (opts: { workflow: boolean; type: string; refused: boolean }) => {
    const noun = opts.workflow ? "Workflow" : "Sub-agent";
    const kind = opts.workflow || opts.type === "sub-agent" ? "" : ` (${opts.type})`;
    return `${noun} ${opts.refused ? "refused" : "finished"}${kind}`;
  },
  /**
   * The one line that stands where a long run's middle steps were dropped.
   * It is a STEP in the feed rather than a flag on the record because the
   * record's `progress` is the only thing the surfaces are handed, and a gap
   * nothing marks is a run whose history quietly lies.
   */
  dropped: (count: number) => `… ${count} earlier steps are not kept`,
  /**
   * The owner's secrets this run holds — NAMES only, which is all that may ever
   * be written here: the feed is persisted on the run record and answered by a
   * route the MCP bearer reaches. The values are scrubbed out of everything
   * else the run says (src/lib/secret-redact.ts); this line is the one place
   * they are mentioned at all, and it mentions only what they are called.
   */
  secretsInjected: (names: readonly string[]) => `Secrets in this run's environment: ${names.join(", ")}`,
  /**
   * A ticked entry this box could not decrypt — the session secret it was
   * sealed under is gone. Said in the run's own feed and not only in the log,
   * because a run working without a credential it was meant to have fails in a
   * way that looks like anything else.
   */
  secretsUnreadable: (names: readonly string[]) => `Could not read these secrets: ${names.join(", ")}`,
  /**
   * The MCP servers this run's project opted into, by name — never a value.
   * What makes "the run can read the board" visible in the run's own feed.
   */
  mcpServers: (names: readonly string[]) => `MCP servers in this run: ${names.join(", ")}`,
  /**
   * A ticked server this run could not be given: no longer configured in the
   * harness, configured in a way a run cannot reproduce, or the ClawBox MCP
   * switch is off. Said here, because the run's failure without it would read
   * like any other.
   */
  mcpServersMissing: (names: readonly string[]) => `Not available to this run: ${names.join(", ")}`,
  /**
   * Which of the owner's Anthropic accounts this spawn is on (TASK-902). Said
   * only when it CHANGES, so a run that stays on one account says it once.
   * The owner's own label, never an email and never a credential.
   */
  anthropicAccount: (label: string) => `On Anthropic account "${label}"`,
  /** The account hit its usage limit and the run was moved to the next one, in place. */
  accountSwitched: (from: string, to: string, clock: string) =>
    `Anthropic account "${from}" hit its usage limit (back at ${clock}); carrying on with "${to}" in the same session`,
  /** Anthropic refused the account's credential and the run was moved to the active account, in place (TASK-1260). */
  accountRefused: (from: string, to: string) =>
    `Anthropic refused the credential of account "${from}"; carrying on with "${to}" in the same session`,
  /** Another consumer's limit moved the box's active account; this run followed it, in place (TASK-1260). */
  accountMoved: (from: string, to: string) =>
    `Anthropic account "${from}" can no longer answer; carrying on with "${to}" in the same session`,
  /** Every account is limited: the run waits, paused, instead of failing. */
  accountsWaiting: (clock: string) => `Every Anthropic account is at its usage limit; waiting for the reset at ${clock}`,
  /** The box resumed a run that was waiting for a reset — nobody pressed anything. */
  resumedAfterLimit: "The usage limit reset; carrying on where it left off",
  /**
   * The provider refused a request past the model's context window and the
   * run is carried on in its own session, compacted (TASK-2203). The numbers
   * are the provider's, when it gave them; plain digits so the line reads back.
   */
  contextCompacted: (attempt: number, max: number, context: number | null, window: number | null) =>
    (context !== null && window !== null
      ? `The conversation outgrew the model's context window (${context} of ${window} tokens); compacting it and carrying on in the same session (attempt ${attempt} of ${max})`
      : `The conversation outgrew the model's context window; compacting it and carrying on in the same session (attempt ${attempt} of ${max})`),
  /**
   * The CLI said a usage window is full and that it carries on by itself
   * (TASK-2141): "continuing automatically", or inside its grace window. Not a
   * stop — the run goes on, on the same account; this only says so.
   */
  usageLimitCarriesOn: (how: "continuing" | "grace") => how === "grace"
    ? "Anthropic usage limit reached; Claude Code is in its grace window and carries on on the same account"
    : "Anthropic usage limit reached; Claude Code is continuing automatically on the same account",
} as const;

/** One recognisable runner sentence: what it looks like, and what it means. */
interface RunnerPattern {
  re: RegExp;
  labelKey: ProgressLabelKey;
  icon: string;
  /** The translation's placeholders, filled from the captures. */
  params?: (m: RegExpExecArray) => Record<string, string | number>;
  /** A capture shown verbatim after the label — a type name, never a sentence. */
  detail?: (m: RegExpExecArray) => string | undefined;
}

/**
 * The reader for RUNNER_STEP. Ordered: nothing here overlaps, but a pattern
 * that could swallow another must come after it.
 *
 * TODO(next release): `pathsRewritten`, `checkoutReturned`, `baseHome`,
 * `baseRefHome` and `baseNotHome` have no row here and no label key yet, so
 * the timeline shows them in English whatever language the desktop is in.
 */
const RUNNER_PATTERNS: RunnerPattern[] = [
  { re: /^Started$/, labelKey: "started", icon: "play_arrow" },
  // The model id, never a sentence: an agent text block that opens "Started
  // with a look at the tests" is the run's own words, not this step.
  { re: /^Started with (\S+)$/, labelKey: "startedWith", icon: "play_arrow", params: (m) => ({ model: m[1] }) },
  { re: /^Continuing after a background helper finished$/, labelKey: "continuing", icon: "sync" },
  { re: /^Thinking…$/, labelKey: "thinking", icon: "psychology" },
  {
    re: /^Sub-agent started(?: \(([^)]*)\))?(?::\s*(.*))?$/,
    labelKey: "subagentStarted",
    icon: "group_add",
    detail: (m) => [m[1] ? `(${m[1]})` : "", m[2] ?? ""].filter(Boolean).join(" ") || undefined,
  },
  { re: /^Sub-agent finished(?: \(([^)]*)\))?$/, labelKey: "subagentFinished", icon: "group", detail: (m) => m[1] },
  { re: /^Sub-agent refused(?: \(([^)]*)\))?$/, labelKey: "subagentRefused", icon: "block", detail: (m) => m[1] },
  { re: /^Workflow started(?::\s*(.*))?$/, labelKey: "workflowStarted", icon: "account_tree", detail: (m) => m[1] || undefined },
  { re: /^Workflow finished$/, labelKey: "workflowFinished", icon: "account_tree" },
  { re: /^Workflow refused$/, labelKey: "workflowRefused", icon: "block" },
  { re: /^Automatic review pass of (\S+)$/, labelKey: "reviewPass", icon: "rate_review", params: (m) => ({ id: m[1] }) },
  // The numbered form first: the unnumbered one is what records written before
  // the round was carried on the fix run still say, and it must go on matching.
  { re: /^Review round (\d+) for (\S+)$/, labelKey: "reviewLoopRound", icon: "rate_review", params: (m) => ({ round: Number(m[1]), id: m[2] }) },
  { re: /^Review round for (\S+)$/, labelKey: "reviewLoopTurn", icon: "rate_review", params: (m) => ({ id: m[1] }) },
  { re: /^Review round (\d+) of (\d+) handed to the coding agent$/, labelKey: "reviewRound", icon: "loop", params: (m) => ({ round: Number(m[1]), max: Number(m[2]) }) },
  { re: /^Resuming the previous session$/, labelKey: "resuming", icon: "history" },
  { re: /^The web server restarted; this run kept going and was picked back up$/, labelKey: "reattached", icon: "link" },
  { re: /^The web server restarted without every secret value this run holds, so the rest of its output is not read$/, labelKey: "outputUnread", icon: "visibility_off" },
  { re: /^Starting fresh: (\S+) did not fail in a way a resume can fix$/, labelKey: "startingFresh", icon: "restart_alt", params: (m) => ({ id: m[1] }) },
  { re: /^Starting fresh: a secret (\S+) used has changed or is gone, so its session was left behind$/, labelKey: "startingFreshSecrets", icon: "restart_alt", params: (m) => ({ id: m[1] }) },
  { re: /^Not a git repository yet: .*$/, labelKey: "noRepository", icon: "folder_off" },
  { re: /^Part of the repository at (.+), not a repository of its own: .*$/, labelKey: "notRepositoryRoot", icon: "folder_off", params: (m) => ({ root: m[1] }) },
  { re: /^Working in its own copy of the project on (.+), forked from (.+)$/, labelKey: "worktree", icon: "account_tree", params: (m) => ({ branch: m[1], base: m[2] }) },
  { re: /^Merged into (.+) and the run's copy of the project removed$/, labelKey: "worktreeMerged", icon: "merge", params: (m) => ({ base: m[1] }) },
  { re: /^The run's copy of the project was removed; it left nothing on its branch$/, labelKey: "worktreeRemoved", icon: "delete_sweep" },
  { re: /^The run's copy of the project was kept: (.+)$/, labelKey: "worktreeKept", icon: "inventory_2", params: (m) => ({ reason: m[1] }) },
  { re: /^The run's copy of the project was removed; its work is kept on (\S+) — (.+)$/, labelKey: "worktreeParked", icon: "account_tree", params: (m) => ({ branch: m[1], reason: m[2] }) },
  { re: /^Removed from the evidence folder, where environments and links out of it do not belong: (.+)$/, labelKey: "evidencePruned", icon: "delete_sweep", params: (m) => ({ paths: m[1] }) },
  { re: /^Working on (.+), for a pull request into (.+)$/, labelKey: "workingOnBranch", icon: "call_split", params: (m) => ({ branch: m[1], base: m[2] }) },
  { re: /^No pull request: (.+)$/, labelKey: "noPullRequest", icon: "block", params: (m) => ({ reason: m[1] }) },
  { re: /^Committed as (\S+) \(new repository\)$/, labelKey: "committedNewRepository", icon: "commit", params: (m) => ({ sha: m[1] }) },
  { re: /^Committed as (\S+)$/, labelKey: "committed", icon: "commit", params: (m) => ({ sha: m[1] }) },
  { re: /^Committed by the run itself as (\S+)$/, labelKey: "committedByRun", icon: "commit", params: (m) => ({ sha: m[1] }) },
  { re: /^Not committed: (.+)$/, labelKey: "notCommitted", icon: "error", params: (m) => ({ reason: m[1] }) },
  { re: /^Added the generated favicon, committed as (\S+)$/, labelKey: "faviconCommitted", icon: "commit", params: (m) => ({ sha: m[1] }) },
  { re: /^Opened pull request #(\d+) into (.+)$/, labelKey: "pullRequestOpened", icon: "merge", params: (m) => ({ number: Number(m[1]), base: m[2] }) },
  { re: /^Picked up pull request #(\d+) into (.+), opened by the run itself$/, labelKey: "pullRequestAdopted", icon: "merge", params: (m) => ({ number: Number(m[1]), base: m[2] }) },
  { re: /^Merged into the base branch$/, labelKey: "merged", icon: "merge" },
  { re: /^Not merged: (.+)$/, labelKey: "notMerged", icon: "error", params: (m) => ({ reason: m[1] }) },
  { re: /^Turned on GitHub's auto-merge for pull request #(\d+): it merges the moment its required checks pass$/, labelKey: "autoMergeOn", icon: "merge", params: (m) => ({ number: Number(m[1]) }) },
  { re: /^Turned off GitHub's auto-merge: (.+)$/, labelKey: "autoMergeOff", icon: "pause_circle", params: (m) => ({ reason: m[1] }) },
  { re: /^On the desktop as "(.*)", served at \/apps\/(\S+)\/ from port (\d+)$/, labelKey: "onDesktop", icon: "desktop_windows", params: (m) => ({ name: m[1], id: m[2], port: Number(m[3]) }) },
  { re: /^Not on the desktop yet: clawbox\.json names port (\d+), but (.+)$/, labelKey: "notOnDesktop", icon: "error", params: (m) => ({ port: Number(m[1]), reason: m[2] }) },
  { re: /^The provider did not answer; starting over in a fresh session$/, labelKey: "providerSilent", icon: "sync_problem" },
  { re: /^Paused — resume to continue$/, labelKey: "paused", icon: "pause" },
  { re: /^Finished: (\w+)$/, labelKey: "finished", icon: "flag", params: (m) => ({ status: m[1] }) },
  { re: /^Stop requested$/, labelKey: "stopRequested", icon: "stop_circle" },
  { re: /^Pause requested$/, labelKey: "pauseRequested", icon: "pause_circle" },
  { re: /^Resumed by the owner$/, labelKey: "resumedByOwner", icon: "play_circle" },
  { re: /^Drafted — start it when ready$/, labelKey: "drafted", icon: "draft" },
  { re: /^Started from a draft$/, labelKey: "startedFromDraft", icon: "play_arrow" },
  { re: /^Queued — number (\d+) in line for a slot$/, labelKey: "queued", icon: "hourglass_top", params: (m) => ({ n: Number(m[1]) }) },
  { re: /^Started from the queue$/, labelKey: "startedFromQueue", icon: "play_arrow" },
  { re: /^Canceled by the owner before it started$/, labelKey: "queueCanceled", icon: "cancel" },
  // ciFailureLine (src/lib/coding-ci.ts).
  { re: /^CI failed on pull request #(\d+): (.+)$/, labelKey: "ciFailed", icon: "error", params: (m) => ({ n: Number(m[1]), what: m[2] }) },
  { re: /^Fixing the failed CI of (run-[a-z0-9]{8}) \(attempt (\d+) of (\d+)\)$/, labelKey: "ciFix", icon: "build", params: (m) => ({ run: m[1], n: Number(m[2]), max: Number(m[3]) }) },
  { re: /^Something this run started is still running .*$/, labelKey: "leftoverRunning", icon: "dns" },
  { re: /^Ended what the run had left running$/, labelKey: "endedLeftovers", icon: "power_settings_new" },
  { re: /^The owner ended what the run had left running$/, labelKey: "ownerEndedLeftovers", icon: "power_settings_new" },
  { re: /^The deliverable is there$/, labelKey: "deliverableMet", icon: "task_alt" },
  { re: /^Not finished yet: (.+)$/, labelKey: "deliverableMissing", icon: "pending", params: (m) => ({ reason: m[1] }) },
  // Acceptance checks (RUNNER_STEP.acceptance*, src/lib/coding-acceptance.ts).
  { re: /^Acceptance checks drafted: (\d+)$/, labelKey: "acceptanceDrafted", icon: "checklist", params: (m) => ({ n: Number(m[1]) }) },
  { re: /^Acceptance checks not taken from the draft: (.+)$/, labelKey: "acceptanceDraftRefused", icon: "rule", params: (m) => ({ reason: m[1] }) },
  // Two keys rather than the English word as a value: "owner" is not a word
  // the other languages can take as it is.
  { re: /^Acceptance checks set by the owner: (\d+)$/, labelKey: "acceptanceSetByOwner", icon: "checklist", params: (m) => ({ n: Number(m[1]) }) },
  { re: /^Acceptance checks set by the assistant: (\d+)$/, labelKey: "acceptanceSetByAssistant", icon: "checklist", params: (m) => ({ n: Number(m[1]) }) },
  { re: /^Acceptance checks handed to the checker (run-[a-z0-9]{8})$/, labelKey: "acceptanceChecking", icon: "fact_check", params: (m) => ({ id: m[1] }) },
  { re: /^Acceptance check of (run-[a-z0-9]{8})$/, labelKey: "acceptanceCheckerOf", icon: "fact_check", params: (m) => ({ id: m[1] }) },
  { re: /^No acceptance check failed: (\d+) of (\d+) passed$/, labelKey: "acceptancePassed", icon: "task_alt", params: (m) => ({ passed: Number(m[1]), total: Number(m[2]) }) },
  { re: /^Acceptance checks failed: (\d+) of (\d+)$/, labelKey: "acceptanceFailed", icon: "cancel", params: (m) => ({ failed: Number(m[1]), total: Number(m[2]) }) },
  { re: /^Fix round (\d+) of (\d+) for the failed acceptance checks$/, labelKey: "acceptanceFixRound", icon: "build", params: (m) => ({ round: Number(m[1]), max: Number(m[2]) }) },
  { re: /^Acceptance checks not checked: (.+)$/, labelKey: "acceptanceUnchecked", icon: "help", params: (m) => ({ reason: m[1] }) },
  { re: /^Acceptance checks not run: the run changed (\d+) files, fewer than (\d+)$/, labelKey: "acceptanceBelowSize", icon: "low_priority", params: (m) => ({ files: Number(m[1]), min: Number(m[2]) }) },
  { re: /^Acceptance checks asked for: round (\d+) of (\d+)$/, labelKey: "acceptanceDraftRound", icon: "edit_note", params: (m) => ({ round: Number(m[1]), max: Number(m[2]) }) },
  { re: /^Accepted as it is by the owner$/, labelKey: "acceptedByOwner", icon: "task_alt" },
  { re: /^Accepted as it is by the assistant$/, labelKey: "acceptedByAssistant", icon: "task_alt" },
  { re: /^Finish steps waiting: (\d+) other runs? running theirs \((\d+) at a time\)$/, labelKey: "finishStepsWaiting", icon: "hourglass_top", params: (m) => ({ count: Number(m[1]), max: Number(m[2]) }) },
  { re: /^Running (\d+) finish steps?$/, labelKey: "finishStepsStarted", icon: "checklist", params: (m) => ({ count: Number(m[1]) }) },
  { re: /^Finish step passed: (.+) \((\d+) s\)$/, labelKey: "finishStepPassed", icon: "check_circle", params: (m) => ({ name: m[1], seconds: Number(m[2]) }) },
  { re: /^Finish step failed: (.+?) — (.+)$/, labelKey: "finishStepFailed", icon: "error", params: (m) => ({ name: m[1], reason: m[2] }) },
  { re: /^Finish step not judged: (.+?) — (.+)$/, labelKey: "finishStepNotJudged", icon: "help", params: (m) => ({ name: m[1], reason: m[2] }) },
  { re: /^Finish step skipped: (.+?) — (.+)$/, labelKey: "finishStepSkipped", icon: "skip_next", params: (m) => ({ name: m[1], reason: m[2] }) },
  { re: /^The finish steps passed$/, labelKey: "finishStepsPassed", icon: "task_alt" },
  { re: /^Finish steps failed \(advisory\): (.+)$/, labelKey: "finishStepsFailed", icon: "report", params: (m) => ({ names: m[1] }) },
  { re: /^… (\d+) earlier steps are not kept$/, labelKey: "droppedSteps", icon: "more_horiz", params: (m) => ({ count: Number(m[1]) }) },
  { re: /^Secrets in this run's environment: (.+)$/, labelKey: "secretsInjected", icon: "key", params: (m) => ({ names: m[1] }) },
  { re: /^Could not read these secrets: (.+)$/, labelKey: "secretsUnreadable", icon: "key_off", params: (m) => ({ names: m[1] }) },
  { re: /^MCP servers in this run: (.+)$/, labelKey: "mcpServers", icon: "hub", params: (m) => ({ names: m[1] }) },
  { re: /^Not available to this run: (.+)$/, labelKey: "mcpServersMissing", icon: "link_off", params: (m) => ({ names: m[1] }) },
  { re: /^On Anthropic account "(.*)"$/, labelKey: "anthropicAccount", icon: "account_circle", params: (m) => ({ label: m[1] }) },
  {
    re: /^Anthropic account "(.*)" hit its usage limit \(back at (\d{1,2}:\d{2})\); carrying on with "(.*)" in the same session$/,
    labelKey: "accountSwitched",
    icon: "swap_horiz",
    params: (m) => ({ from: m[1], time: m[2], to: m[3] }),
  },
  {
    re: /^Anthropic refused the credential of account "(.*)"; carrying on with "(.*)" in the same session$/,
    labelKey: "accountRefused",
    icon: "key_off",
    params: (m) => ({ from: m[1], to: m[2] }),
  },
  {
    re: /^Anthropic account "(.*)" can no longer answer; carrying on with "(.*)" in the same session$/,
    labelKey: "accountMoved",
    icon: "swap_horiz",
    params: (m) => ({ from: m[1], to: m[2] }),
  },
  { re: /^Every Anthropic account is at its usage limit; waiting for the reset at (\d{1,2}:\d{2})$/, labelKey: "accountsWaiting", icon: "hourglass_top", params: (m) => ({ time: m[1] }) },
  { re: /^The usage limit reset; carrying on where it left off$/, labelKey: "resumedAfterLimit", icon: "play_circle" },
  {
    re: /^The conversation outgrew the model's context window \((\d+) of (\d+) tokens\); compacting it and carrying on in the same session \(attempt (\d+) of (\d+)\)$/,
    labelKey: "contextCompacted",
    icon: "compress",
    params: (m) => ({ context: Number(m[1]), window: Number(m[2]), n: Number(m[3]), max: Number(m[4]) }),
  },
  {
    re: /^The conversation outgrew the model's context window; compacting it and carrying on in the same session \(attempt (\d+) of (\d+)\)$/,
    labelKey: "contextCompactedUnsized",
    icon: "compress",
    params: (m) => ({ n: Number(m[1]), max: Number(m[2]) }),
  },
  { re: /^Anthropic usage limit reached; Claude Code is continuing automatically on the same account$/, labelKey: "usageLimitContinuing", icon: "fast_forward" },
  { re: /^Anthropic usage limit reached; Claude Code is in its grace window and carries on on the same account$/, labelKey: "usageLimitGrace", icon: "fast_forward" },
  { re: /^Team message to (run-[a-z0-9]{8}): (.+)$/, labelKey: "teamMessageToRun", icon: "forum", params: (m) => ({ run: m[1], text: m[2] }) },
  { re: /^Team message to the lead: (.+)$/, labelKey: "teamMessageToLead", icon: "forum", params: (m) => ({ text: m[1] }) },
  { re: /^Team message to the assistant: (.+)$/, labelKey: "teamMessageToAssistant", icon: "forum", params: (m) => ({ text: m[1] }) },
  { re: /^Message to the assistant \((question|blocker|milestone)\): (.+)$/, labelKey: "runMessageToAssistant", icon: "forum", params: (m) => ({ kind: m[1], text: m[2] }) },
  // runMessageProgressLine — the mid-turn shape first: the other is its prefix.
  { re: /^Message to the run, mid-turn: (.+)$/, labelKey: "messageMidTurn", icon: "mark_chat_read", params: (m) => ({ text: m[1] }) },
  { re: /^Message to the run: (.+)$/, labelKey: "messageToRun", icon: "chat", params: (m) => ({ text: m[1] }) },
];

export function describeProgressLine(raw: string): ProgressDescription {
  const line = (raw ?? "").replace(/\s+/g, " ").trim();

  // "$ node --check …" — the runner's own prefix for a Bash tool_use.
  if (line.startsWith("$")) {
    const command = line.slice(1).trim().split(DEVICE_PREFIX).join("");
    return { kind: "command", label: shorten(command, MAX_COMMAND_CHARS), icon: "terminal" };
  }

  // "Write style.css" / "Edit src/app.js" / "Read index.html" / a bare "Write"
  // when the run passed no path (the runner writes the verb and nothing else).
  const fileMatch = /^(Write|Edit|NotebookEdit|Read)(?:\s+(.*))?$/.exec(line);
  if (fileMatch) {
    const tool = FILE_TOOLS[fileMatch[1]];
    const target = (fileMatch[2] ?? "").trim();
    return {
      kind: "file",
      label: tool.label,
      labelKey: tool.labelKey,
      icon: tool.icon,
      ...(target ? { detail: basename(target) } : {}),
    };
  }

  const plan = PLAN_RE.exec(line);
  if (plan) {
    return {
      kind: "tool",
      label: "Plan",
      labelKey: "plan",
      icon: "checklist",
      counts: { total: Number(plan[1]), done: Number(plan[2]) },
    };
  }

  // A tool called by name and nothing else: the MCP form the harness reports
  // ("mcp__clawbox__browser_screenshot") or the bare name.
  const mcp = MCP_TOOL_RE.exec(line);
  const toolName = mcp ? mcp[1] : BARE_TOOL_RE.test(line) ? line : null;
  if (toolName) {
    const known = BROWSER_TOOLS[toolName];
    if (known) return { kind: "tool", ...known };
    // Not one of ours — still never the raw mcp__ name; the tool's own words
    // with the underscores taken out is the most honest label left.
    return { kind: "tool", label: toolName.replace(/[_-]+/g, " ").trim(), icon: "extension" };
  }

  // The runner's own vocabulary, last: a sentence the agent happens to write
  // that reads like one of these is drawn the same way either way, while an
  // agent sentence that merely STARTS with "Read" must not become a file step
  // — which is why the file verbs above are anchored and these are too.
  for (const p of RUNNER_PATTERNS) {
    const m = p.re.exec(line);
    if (!m) continue;
    const detail = p.detail?.(m);
    return {
      // Not a kind of its own: `ProgressDescription["kind"]` picks the chip's
      // tone on three surfaces, and these have always been drawn as the run's
      // own words. Only the wording changes here, never the look.
      kind: "text",
      // The English the runner wrote, kept as the floor for a surface with no
      // translation for `labelKey` — a locale pack that predates the key, or
      // the chat card, which words only the tool chips.
      label: line,
      icon: p.icon,
      labelKey: p.labelKey,
      ...(p.params ? { params: p.params(m) } : {}),
      ...(detail ? { detail } : {}),
    };
  }

  return { kind: "text", label: line, icon: "notes" };
}

// ── How far along a run is, honestly ─────────────────────────────────────────

export interface RunProgressEstimate {
  /** 0..1, or null when there is nothing honest to draw. */
  fraction: number | null;
  /** Milliseconds the run likely still needs, or null when unknowable. */
  etaMs: number | null;
}

/**
 * A fraction and a remaining-time guess for a run card's progress bar.
 *
 * One basis: the run's own TodoWrite plan. The agent said what it intends to
 * do, and done-over-planned is real progress. A steps-over-ceiling fallback
 * was tried and withdrawn: the live event count measured ~7x the CLI's own
 * turn number (291 events vs 38 turns, run-5vt51ppv), so a bar drawn from it
 * lied. No plan, no bar.
 *
 * The ETA extrapolates elapsed time through the fraction and is suppressed
 * early (fraction < 0.1) where extrapolation is mostly noise. Pure: the
 * caller passes `now`, so a card can tick and a test can pin values.
 */
export function estimateRunProgress(
  run: {
    status: string;
    startedAt: number;
    todos?: { status?: string }[];
  },
  now: number,
): RunProgressEstimate {
  if (run.status !== "running") {
    return { fraction: run.status === "completed" ? 1 : null, etaMs: null };
  }
  const todos = run.todos ?? [];
  if (todos.length < 2) return { fraction: null, etaMs: null };
  const done = todos.filter((t) => t.status === "completed").length;
  const active = todos.filter((t) => t.status === "in_progress").length;
  // Visible but never finished-looking while alive.
  const fraction = Math.min(0.97, Math.max(0.02, (done + active * 0.5) / todos.length));
  const elapsed = Math.max(0, now - run.startedAt);
  const etaMs = fraction >= 0.1 && elapsed > 30_000
    ? Math.round((elapsed * (1 - fraction)) / fraction)
    : null;
  return { fraction, etaMs };
}

/** "≈ 12 min left" material: a compact minutes/hours word, never seconds-precise. */
export function formatEta(etaMs: number): string {
  const min = Math.max(1, Math.round(etaMs / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return `${h} h ${min % 60} min`;
}
