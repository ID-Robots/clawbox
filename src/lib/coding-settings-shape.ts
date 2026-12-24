/**
 * THE SHAPE OF THE CODING TEAM'S AGENT-SETTABLE SETTINGS — pure, no Node
 * imports, so the MCP server (mcp/tools/coding-agent.ts) and the seam that
 * validates and applies them (src/lib/coding-settings-patch.ts, which pulls
 * the whole runner in) read one list and cannot drift apart. Same pattern as
 * project-secrets-shape.ts beside the secret store.
 *
 * What the set is and why each exclusion is one: coding-settings-patch.ts.
 */

/** The fields the assistant may change, in the order the enable route applies them. */
export const AGENT_SETTABLE_FIELDS = [
  "gitAuthorName",
  "gitAuthorEmail",
  "effort",
  "roleModels",
  // Where a team's workers and reviewers run: the box, any free machine, or
  // one the OWNER added (src/lib/coding-machines-placement.ts). Adding a
  // machine and its key stays the owner's, on the Machines list.
  "rolePlacement",
  // The owner's Remote machines switch (src/lib/coding-machines-placement.ts):
  // off by default; off, a placement is refused and every run is on the box.
  // The assistant may only switch it OFF (coding-settings-patch.ts).
  "machinesEnabled",
  "reviewPass",
  "acceptanceChecks",
  "acceptanceMinFiles",
  "autoPr",
  "prBodyIncludesTask",
  "autoMerge",
  "maxParallelRuns",
  "historyRetention",
  "generateMedia",
  "teamDynamic",
  "teamsAtOnce",
  "teamsPerProject",
  "fixRounds",
  "fixRoundsByProject",
  "reviewBots",
  // The finish steps (src/lib/coding-finish-steps.ts): the owner's switch for
  // every project, and one project's steps — where a COMMAND is the owner's
  // alone, and switching a step off or on is anyone's who may be here.
  "finishSteps",
  "projectFinishSteps",
  // One project's proof pack (src/lib/coding-proof-pack.ts): what its pull
  // requests publish, its screenshots, its own proof command. The command,
  // its time limit and publishing the detailed part are the owner's alone;
  // switching screenshots, publishing less and clearing the command are
  // anyone's who may be here.
  "projectProofPack",
] as const;
export type AgentSettableField = (typeof AGENT_SETTABLE_FIELDS)[number];

/**
 * The enable route's fields the settings door refuses BY NAME: the owner's
 * consent surfaces. Named, rather than left to "unknown field", so the
 * refusal can say where the owner changes it instead of implying a typo.
 */
export const OWNER_ONLY_FIELDS = [
  "enabled",
  "defaultDirectory",
  "provider",
  "providers",
  "realBrowser",
  "allowRules",
  "injectSecrets",
  "secrets",
  "setupComplete",
  "clearHarnessFault",
] as const;

/** Where the owner changes what the door refuses — the sentence every such refusal ends with. */
export const SETTINGS_PAGE_SENTENCE = "The owner changes it on the Coding Agent app's Settings page.";

/** The refusal `kind` for a field the assistant may never change (400, beside `invalid` for a bad value). */
export const OWNER_SETTING_KIND = "owner_setting";

/**
 * The effort levels the settings door offers for the owner's own effort —
 * coding-agent.ts's OFFERED_EFFORT_LEVELS, restated here so the MCP schema
 * can name them without importing the runner; `coding-settings-shape.test.ts`
 * pins the two lists equal, the way coding-role-models.ts pins its copy.
 */
export const AGENT_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max", "ultracode"] as const;

/** coding-run-history.ts's HISTORY_RETENTION_MODES, restated for the same reason and pinned by the same test. */
export const AGENT_HISTORY_RETENTION_MODES = ["standard", "everything"] as const;

/** coding-agent.ts's TEAMS_PER_PROJECT_MODES and MAX_TEAMS_AT_ONCE, restated for the same reason and pinned by the same test. */
export const AGENT_TEAMS_PER_PROJECT_MODES = ["single", "multi"] as const;
export const AGENT_MAX_TEAMS_AT_ONCE = 4;

/** coding-fix-rounds.ts's MAX_FIX_ROUNDS and coding-review-state.ts's MAX_REVIEW_BOTS, restated for the same reason and pinned by the same test. */
export const AGENT_MAX_FIX_ROUNDS = 6;
export const AGENT_MAX_REVIEW_BOTS = 20;

/** coding-proof-pack.ts's PROOF_PUBLISH_MODES, restated for the same reason and pinned by the same test. */
export const AGENT_PROOF_PUBLISH_MODES = ["summary", "detailed", "none"] as const;

/** The MCP tool's way of saying "the role's default" for a half — either word maps to `ROLE_AUTO`. */
export const ROLE_RESET_WORDS = ["auto", "default"] as const;
