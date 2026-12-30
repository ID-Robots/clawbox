#!/usr/bin/env bun
/**
 * Tool-surface checker. Run it after any change to mcp/**:
 *
 *   bun run mcp/check-tools.ts
 *
 * It builds the server over SIX POSTURES per edition, without connecting a
 * transport — what this host can actually probe, every capability on, the same
 * again as the DUAL install (whose device_status description differs), every
 * capability off, the profile a delegated coding run gets, and the same
 * every-capability-on surface with CLAWBOX_MCP_CODING_TOOLS=1 (the ENV posture:
 * the coding family is registered on no edition without it, so without this
 * posture nine shipped tools would be built nowhere and reported nowhere) — and:
 *   1. asserts the tool contract (name regex, description length and banned
 *      phrases, parameter-name regex, parameter-description length,
 *      readOnly/destructive coherence) over every distinct tool SHAPE any
 *      posture produces — the length ceilings are MAX_DESCRIPTION_CHARS and
 *      MAX_PARAM_DESCRIPTION_CHARS in mcp/lib/register.ts, and a longer
 *      description fails the run;
 *   2. asserts each capability gate against its own posture, in both
 *      directions, and that the set of gated tools is the one this file names
 *      — so a family that loses its gate, or gains one nobody recorded, is a
 *      failure rather than a silent change;
 *   3. prints the registration matrix — which tools each edition gets — and
 *      fails if a Hermes device would be offered an OpenClaw-only tool or the
 *      other way round;
 *   4. reports the approximate tools/list schema size. That figure is the
 *      budget that matters on a device running a 4-8B local model, so it is
 *      printed for the posture a real box registers, with the union — a
 *      maximum that no single box ever pays — named as such, and a second line
 *      for the ENV posture, so the cost of switching the coding family back on
 *      is a figure rather than an argument.
 *
 * It is a script rather than a vitest file because the vitest projects only
 * include src/tests/**. Its COVERAGE, though, no longer depends on the device
 * probes: that is what let it become a CI step, and the note at the end says
 * out loud which probes this host could not exercise.
 */

process.env.CLAWBOX_MCP_NO_AUTOSTART = "1";

import { z } from "zod";
import { contractViolations, paramDescriptionViolations, type RegisteredToolInfo } from "./lib/register";
// The directory the probes actually spawn in — imported, not restated: a third
// copy of that path is a third thing to keep in step with the other two.
import { DEFAULT_CWD, defaultSpawnCwd } from "./lib/guard";
// The production reader, so the run fixture below cannot drift from it.
import { runMedia } from "./lib/run-context";
// The TYPE, so the postures below are checked against the interface they
// override. Excess-property checking does not apply through a variable or a
// spread, so without an annotation a renamed or misspelt field type-checks
// clean and the override goes inert; and the annotation is TOTAL rather than
// `Partial`, so the next capability added to the context cannot silently fall
// back to this host's probed value and take its tool family out of the check
// with it — `bun run typecheck:mcp`, which this workflow now runs, fails until
// both postures name it.
import type { Capabilities, McpContext } from "./lib/context";
// Where the device API probes are aimed, for the note at the end: four of the
// probes (seven on OpenClaw, eight on Hermes) answer over HTTP rather than by
// spawning, and saying they failed "because of the cwd" sends the reader to the
// wrong place.
import { API_BASE } from "./lib/api";
import type { Ed } from "./lib/register";
import { PRIME_RADIANT_TOOLS } from "./tools/prime-radiant";
import { MEMORY_SHARD_TOOLS } from "./tools/memory";
import { CLAWDLE_AGENT_TOOLS } from "./tools/clawdle";

/**
 * Everything a posture must decide: the context minus the server's identity.
 *
 * `appHarness` is part of that identity here — it is the edition being
 * simulated and is passed as an argument beside it, so a posture that also
 * named it would silently override the argument. Everything else in the context
 * is a capability, and leaving one out is what this type exists to prevent.
 *
 * `Required<…>`, not the bare `Omit<…>`: an OPTIONAL field added to McpContext
 * satisfies a plain Omit, so `canSpeak?: boolean` typechecked clean while both
 * postures silently fell back to this host's probed value — the exact silence
 * the totality was introduced against. Measured: `canSpeak: boolean` fails
 * `typecheck:mcp` with TS2741; `canSpeak?: boolean` did not, until this.
 *
 * …and `Required<>` is SHALLOW, so `capabilities` needs its own: it is a nested
 * interface, and an optional field added THERE would leave both postures
 * carrying a `capabilities` object without the key — so `ALL_CAPABILITIES`, the
 * "every capability on" posture, would silently have it off, a family gated on
 * it would register in no posture at all, and the gate equality could not see
 * it either (absent from `enabled` and `disabled` alike).
 */
type Posture = Required<Omit<McpContext, "edition" | "install" | "profile" | "appHarness">>
  & { capabilities: Required<Capabilities> };

const HERMES_ONLY = ["skill_search", "skill_list", "skill_info", "skill_install", "skill_uninstall", "ai_list_models", "ai_set_provider", "ai_set_model"];
// The SHIPPED postures only — the env gate below is a separate question, and
// the nine tools behind it are registered on NO edition until it is set, so
// naming them here would assert they are missing from OpenClaw AND that they
// are forbidden on Hermes, which is two wrong halves of one true fact.
const OPENCLAW_ONLY = ["app_search", "app_install", "list_directory", "glob", "grep"];

/** The env that widens the coding family, read at REGISTRATION time. */
const CODING_TOOLS_ENV = "CLAWBOX_MCP_CODING_TOOLS";

/**
 * The coding family's two groups, and the gate between them.
 *
 * `CODING_GATED` is registered on no edition until CLAWBOX_MCP_CODING_TOOLS=1;
 * `CODING_ALWAYS_OPENCLAW` is the guarded read-only trio, which OpenClaw always
 * gets and Hermes gets only under the same override. So what APPEARS when the
 * env is set differs per edition — nine names on OpenClaw, twelve on Hermes —
 * and that is what `ENV_GATED_CODING` records.
 *
 * An EQUALITY, like every other gate in this file: a tool that quietly loses
 * the gate and a tool that quietly gains one both fail here, in whichever
 * direction they moved.
 */
const CODING_GATED = [
  "bash", "job_status", "job_stop",
  "read_file", "write_file", "edit_file", "notebook_edit",
  "web_fetch", "web_search",
];
const CODING_ALWAYS_OPENCLAW = ["list_directory", "glob", "grep"];
const ENV_GATED_CODING: Record<Ed, readonly string[]> = {
  openclaw: CODING_GATED,
  hermes: [...CODING_GATED, ...CODING_ALWAYS_OPENCLAW],
};

/** The real tools/list payload: what the model actually pays for. */
function schemaBytes(tools: RegisteredToolInfo[]): number {
  const listing = tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: z.toJSONSchema(z.object(t.shape), { io: "input" }),
    annotations: {
      readOnlyHint: t.opts.readOnly === true,
      destructiveHint: t.opts.destructive === true,
      openWorldHint: t.opts.openWorld === true,
    },
  }));
  return JSON.stringify({ tools: listing }).length;
}

/** The tools/list schema this tool would emit, as a string. */
function emittedSchema(tool: RegisteredToolInfo): string {
  return JSON.stringify(z.toJSONSchema(z.object(tool.shape), { io: "input" }));
}

/** Emitted JSON Schema must stay flat: no $ref, no anyOf, no oneOf/allOf. */
function schemaShapeViolations(tool: RegisteredToolInfo, emitted: string): string[] {
  return ["$ref", "anyOf", "oneOf", "allOf", "definitions", "$defs"]
    .filter((bad) => emitted.includes(`"${bad}"`))
    .map((bad) => `${tool.name}: emitted JSON Schema contains ${bad}`);
}

/**
 * Every capability on.
 *
 * The registrars gate whole tool families on a device probe — `du`,
 * `journalctl`, a screen grabber, a readable mailbox, the coding harness, an
 * image backend, the Hermes provider list. Off a real box MOST of those answer
 * false — there is no device API to ask, and a runner has no scrot and no
 * ImageMagick — so building the server the ordinary way here would examine a
 * FRACTION of the surface and print "Tool contract OK" over the rest. That is a
 * false success, and the reason CI could not run this job as it stood.
 *
 * It used to be every probe, for a reason that was not about this host at all:
 * the spawns ran in CLAWBOX_ROOT, and a missing directory made `hasBinary()`
 * answer false for binaries that were installed (TASK-722). That is fixed in
 * mcp/lib/guard.ts, so `du` and `journalctl` now probe true here — which
 * narrows what the postures below are covering for, and does not remove the
 * need for them.
 *
 * So the contract is checked over the DECLARED postures rather than over the
 * probed one alone — the full surface a real box registers, that surface as the
 * dual install, the surface with every capability off, and a delegated run's
 * profile — exactly as the unit guard in src/tests/unit/mcp-tool-honesty.test.ts
 * does.
 */
const ALL_CAPABILITIES: Posture = {
  capabilities: { screenGrabber: "scrot", imageConvert: true, journal: true, du: true },
  emailCanRead: true,
  codingAgent: true,
  // Not narrowed: the coding tools name every provider this build knows — the
  // widest `provider` enum, and the `model` parameter, which a box narrowed to
  // its own engine does not register (mcp/tools/coding-agent.ts).
  codingProviders: null,
  canGenerateImages: true,
  connections: { microsoft: true, slack: true },
  providers: ["anthropic", "openai"],
};

/**
 * Every capability on, under the local-only AI lock: the device offers its own
 * engine alone (TASK-2501), so `coding_agent_run` carries a different
 * `provider` description and no `model`, and the role settings a narrower enum.
 * Those are shipped shapes no other posture builds, so this one feeds the
 * contract set — like the dual install, and for the same reason.
 */
const LOCAL_ONLY: Posture = { ...ALL_CAPABILITIES, codingProviders: ["local"] };

/**
 * Every capability off — the other end of each gate, spelled out rather than
 * inferred from this host.
 *
 * The all-capabilities posture alone cannot tell a working gate from a tool
 * that lost its gate: a family that became unconditional registers in it just
 * the same. And the ordinary probed posture is no substitute, because ON A
 * DEVICE the probes answer TRUE — the checker is meant to be run there too, and
 * a negative assertion that only holds off a box is not an assertion.
 */
const NO_CAPABILITIES: Posture = {
  capabilities: { screenGrabber: null, imageConvert: false, journal: false, du: false },
  emailCanRead: false,
  codingAgent: false,
  codingProviders: null,
  canGenerateImages: false,
  connections: { microsoft: false, slack: false },
  providers: [],
};

/**
 * The tools that exist ONLY where a device probe says the box can do the thing.
 *
 * Not a checklist to satisfy — an EQUALITY. The set is computed from the two
 * postures (present with every capability on, absent with every one off) and
 * compared with this list, so a family that quietly loses its gate and a family
 * that gains one nobody recorded both fail here. A hand-maintained "each of
 * these must be present" list could see neither; a count could see less still,
 * measured — with one context field renamed away, three coding_agent tools
 * disappeared and the total went UP.
 */
const PROBE_GATED_COMMON = [
  "coding_agent_run", "coding_agent_status", "coding_agent_stop",
  // Steering a live run is the same gate as starting and stopping one: it
  // reaches the same delegated shell, and a box whose coding agent is off has
  // no run to tell anything to.
  "coding_run_message",
  // The owner's secret store, read-only and names-only: registered under the
  // coding agent's own gate, because what it answers about is what a RUN will
  // find in its environment.
  "coding_secret_list",
  // Importing a project (a GitHub repository or a folder on the box) is the
  // app's Import panel as a tool (2026-10-30), under the coding agent's gate
  // like the runs it exists for.
  "coding_project_import",
  // Multi-folder projects (TASK-2757): which repositories a project's runs
  // get a copy of — the coding agent's own gate, like the runs they are for.
  "coding_project_create", "coding_project_folder_add", "coding_project_folder_remove", "coding_project_folders",
  // The coding team's settings, read and changed (2026-10-30): the owner's
  // preferences about the agent, behind the agent's own gate — a box whose
  // coding agent is off has no team to tune, and the route admits the bearer
  // for the settable set alone.
  "coding_settings_get", "coding_settings_set",
  // Deploying what a run built is the other half of handing it the task, so it
  // is behind the same switch: a box whose coding agent is off has nothing the
  // Following every run, resuming one, and the project matrix: the same family
  // and the same switch — a box whose coding agent is off has no run to list
  // or resume, and its routes refuse the call anyway.
  "coding_run_list", "coding_agent_resume", "coding_project_status",
  "coding_team_run", "coding_team_status", "coding_team_stop",
  // The machines a team may run on (TASK-3655): the team's own gate.
  "coding_machine_list", "coding_machine_add", "coding_machine_remove", "coding_machine_test",
  // Publishing a project to the ClawBox Store: a project is the coding
  // agent's, so the tool is behind the same switch.
  "app_publish",
  "disk_cleanup", "disk_usage", "email_list", "email_read",
  "logs_tail", "screen_capture",
  // A connected account's tools (TASK-4097, TASK-4098): the owner's sign-in is the gate.
  "microsoft_event_add", "microsoft_events_list", "microsoft_file_find", "microsoft_file_read", "microsoft_mail_read", "microsoft_mail_search",
  "slack_channels", "slack_post", "slack_read", "slack_search",
];

/**
 * …PER EDITION, because a gate is an edition-specific fact.
 *
 * Every family here happens to be gated on both today, so both entries name
 * the same list. The dimension exists because without it the only way to record
 * a family that becomes gated on one edition — `coding_agent_run` going
 * Hermes-only, an ordinary change — was to WEAKEN the assertion for both.
 */
const PROBE_GATED_TOOLS: Record<Ed, readonly string[]> = {
  openclaw: PROBE_GATED_COMMON,
  hermes: PROBE_GATED_COMMON,
};

/**
 * Tools that must be registered on BOTH editions whatever the box can do —
 * present with every capability on AND with every capability off.
 *
 * The other half of the gate equality above. That one catches a family that
 * GAINS a gate; this catches one that silently stops registering at all, which
 * no other assertion here would see (a tool that exists nowhere is in neither
 * posture, so `only(enabled, disabled)` cannot name it). Each of these answers
 * every state the device can be in — "switched off", "not linked", "not
 * installed" — as a plain answer, so none of them may be gated: the route never
 * refuses, and the agent needs them precisely on the box where the feature is
 * off, to say so.
 */
const UNGATED_COMMON = [
  "memory_shard_status", "local_ai_status", "clawbox_ai_usage",
  // The docs shipped with the install (TASK-2177): a box whose docs folder is
  // missing answers "not installed" from the tool, never with a missing tool —
  // the agent needs them most on the box where something has gone wrong.
  "docs_search", "docs_read",
  // The Anthropic account pool's state (TASK-902): "no account connected" is
  // an answer, and a queue needs it most on the box where every one is limited.
  "anthropic_accounts",
  // Prime Radiant's family: a box with no vault yet answers "open the app
  // once", never a refusal to register — the vault is ClawBox's on both editions.
  ...PRIME_RADIANT_TOOLS,
  // Memory Shard's management tools: a box with it switched off answers
  // "switched off", never a missing tool. Search is Hermes-only (the index on
  // an OpenClaw box is OpenClaw's), so it is not common.
  ...MEMORY_SHARD_TOOLS.filter((name) => name !== "memory_shard_status" && name !== "memory_shard_search"),
  // Clawdle, the shared canvas (TASK-2881): the canvas is ClawBox's on both
  // editions, and a box that cannot render a picture answers with the object
  // list (clawdle_view) or says so (clawdle_export), never with a missing tool.
  ...CLAWDLE_AGENT_TOOLS,
  // Acting on a page and on the backups (TASK-3992): Hermes's own browser
  // toolset is off on a ClawBox, and ClawKeep archives either agent.
  "browser_click", "browser_type", "browser_fill", "browser_keypress", "browser_scroll",
  "backup_list", "backup_now",
];

/** The gate that points the OTHER way: it exists where the box cannot draw. */
const INVERSE_GATED_TOOLS: Record<Ed, readonly string[]> = {
  openclaw: ["image_generate"],
  hermes: ["image_generate"],
};

/**
 * The tools a delegated coding run gets, and nothing else does.
 *
 * `registerMediaTools` and `browser_view_local` are gated on the RUN CONTEXT —
 * the environment triple the runner sets (`mcp/lib/run-context.ts`) — not on
 * `McpContext`, so no capability posture reaches them and the checker printed
 * "Tool contract OK" over three shipped tools it had never built. They are the
 * ones most in need of the check, too: their descriptions are the longest in
 * the tree and they only ever run on a customer's device, where the registrar's
 * contract complaint goes to a stdio server's stderr that nobody reads.
 * `team_message` is gated the same way, on the team half of that environment
 * (a coding team's run), which RUN_ENV below carries as a worker's.
 */
const RUN_ONLY_TOOLS = ["browser_view_local", "generate_audio", "generate_image", "team_message"];

/**
 * Which probes SPAWN a binary and which ask the device's own HTTP API.
 *
 * The note at the end used to blame the spawn cwd for every probe, including
 * the ones that never spawn anything.
 */
const SPAWN_PROBES = ["du", "journal", "screen", "imageConvert"];
const API_PROBES = ["email", "codingAgent", "images", "connections", "providers"];

/** The environment the coding-agent runner sets around a run's MCP server. */
const RUN_ENV = {
  CLAWBOX_RUN_DIR: "/home/clawbox/projects/example",
  CLAWBOX_RUN_ARTIFACTS_DIR: "/home/clawbox/clawbox/data/coding-agent-artifacts/example",
  CLAWBOX_RUN_MEDIA: "images,audio",
  // A worker of a coding team, so the team's own tool is built and checked
  // too (mcp/lib/run-context.ts `teamRunContext`).
  CLAWBOX_RUN_ID: "run-ab12cd34",
  CLAWBOX_TEAM_ID: "team-ab12cd34",
  CLAWBOX_TEAM_ROLE: "worker",
  CLAWBOX_TEAM_TASK: "t1",
};

/** Names present in `a` and absent from `b`, sorted. */
function only(a: RegisteredToolInfo[], b: RegisteredToolInfo[]): string[] {
  const other = new Set(b.map((t) => t.name));
  return a.filter((t) => !other.has(t.name)).map((t) => t.name).sort();
}

/**
 * How the measured set differs from the recorded one, or null when it does not.
 *
 * SETS, not joined strings. Comparing `a.join(",")` with `b.join(",")` made a
 * REORDER of the constant — the same twelve names, moved — fail with "a family
 * changed its gate", over a change that changed nothing; and it reported the
 * disagreement as two twelve-name lists for a reader to diff by eye. Only the
 * difference is printed, which is the whole of what a reader has to act on.
 */
function setDelta(measured: string[], recorded: readonly string[]): string | null {
  const have = new Set(measured);
  const want = new Set(recorded);
  const extra = measured.filter((n) => !want.has(n));
  const missing = [...recorded].filter((n) => !have.has(n)).sort();
  if (extra.length === 0 && missing.length === 0) return null;
  return [
    extra.length ? `not recorded: [${extra.join(", ")}]` : "",
    missing.length ? `recorded but no longer so: [${missing.join(", ")}]` : "",
  ].filter(Boolean).join("; ");
}

/** Put the run-context variables back exactly as they were, absent included. */
function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

async function check(): Promise<void> {
  const { buildServer } = await import("./clawbox-mcp");
  const problems: string[] = [];
  const byEdition: Record<string, RegisteredToolInfo[]> = {};
  const byEditionReal: Record<string, RegisteredToolInfo[]> = {};
  // The ENV posture's list, kept for the size line and the extra matrix rows.
  const byEditionCodingOn: Record<string, RegisteredToolInfo[]> = {};
  // PER EDITION. A single map overwritten each pass described only the LAST
  // edition's probes, which was harmless only while every probe was
  // edition-independent — and `providers` is not: it is a Hermes-only question
  // (mcp/lib/context.ts), and it is the probe whose answer picks the enum or the
  // free-text `ai_set_provider` parameter.
  const probeResults: Record<string, Record<string, boolean>> = {};
  // Hoisted OUT of the edition loop: the key is edition-independent, so a
  // dual-edition contract violation was reported twice and the "N problem(s)"
  // headline ran about 2x over.
  const seen = new Set<string>();

  for (const edition of ["openclaw", "hermes"] as const) {
    // The app harness is the edition being simulated: this walks each
    // edition's tool list, so an app gate resolving to anything else would
    // describe a box that does not exist.
    const { reg: probedReg, ctx } = await buildServer(edition, "full", edition);
    const probed = probedReg.list();
    // Each probe SEPARATELY. A single OR let one true answer — `emailCanRead`
    // on a dev PC with the setup API up — silence the note about the other six,
    // and the run then looked like it had exercised the device probes.
    probeResults[edition] = {
      du: ctx.capabilities.du,
      journal: ctx.capabilities.journal,
      screen: ctx.capabilities.screenGrabber !== null,
      imageConvert: ctx.capabilities.imageConvert,
      email: ctx.emailCanRead,
      codingAgent: ctx.codingAgent,
      images: ctx.canGenerateImages,
      connections: Object.values(ctx.connections ?? {}).includes(true),
      // Asked on Hermes only, so it is recorded on Hermes only — an entry that
      // is always false on OpenClaw would report a probe that never ran.
      ...(edition === "hermes" ? { providers: ctx.providers.length > 0 } : {}),
    };

    const { reg: fullReg } = await buildServer(edition, "full", edition, ALL_CAPABILITIES);
    const enabled = fullReg.list();

    // The DUAL install, whose tool DESCRIPTIONS differ: `device_status` says
    // the device's default provider is "not necessarily the one answering this
    // chat" there and "which is also what the chat runs" elsewhere
    // (mcp/tools/orientation.ts). Description length and banned phrases are
    // exactly what `contractViolations` checks, so until `install` became an
    // argument that variant could only be built on a box that already had the
    // dual SKU installed — i.e. nowhere this check runs. Same hole the two
    // `ai_set_provider` variants had; it feeds the contract set below and
    // nothing else, because the gate and matrix questions are about a single
    // resolved edition.
    const { reg: dualReg } = await buildServer(edition, "full", edition, ALL_CAPABILITIES, "dual");
    const dual = dualReg.list();

    // A box under the local-only AI lock: the coding tools' schemas there are
    // shapes no other posture builds. Contract set only, like `dual`.
    const { reg: lockedReg } = await buildServer(edition, "full", edition, LOCAL_ONLY);
    const localOnly = lockedReg.list();

    // Every gate the other way round. It carries the one tool that registers
    // where the box CANNOT do the thing (`image_generate`), and it is what the
    // negative half of each assertion below is made against.
    const { reg: bareReg } = await buildServer(edition, "full", edition, NO_CAPABILITIES);
    const disabled = bareReg.list();

    // The ENV posture: `enabled` again, with CLAWBOX_MCP_CODING_TOOLS=1.
    //
    // Same shape as the run posture below — the variable is read at
    // REGISTRATION time (mcp/tools/coding.ts), so it is set around this one
    // build and put back immediately, and `main()` has already cleared whatever
    // the invoking shell had so the other six postures cannot see it either.
    // Without this posture the nine gated tools are built by NO posture at all:
    // the contract check would print "Tool contract OK" over nine shipped
    // descriptions and schemas it had never looked at, which is the same
    // silence RUN_ONLY_TOOLS exists against.
    const savedGate = { [CODING_TOOLS_ENV]: process.env[CODING_TOOLS_ENV] };
    process.env[CODING_TOOLS_ENV] = "1";
    let codingOn: RegisteredToolInfo[];
    try {
      const { reg: codingReg } = await buildServer(edition, "full", edition, ALL_CAPABILITIES);
      codingOn = codingReg.list();
    } finally {
      restoreEnv(savedGate);
    }
    byEditionCodingOn[edition] = codingOn;

    // The posture a delegated coding run gets: the `browser` profile, with the
    // runner's environment around the build. Restored immediately — the
    // variables are read at REGISTRATION time, so nothing outside this call
    // may see them.
    const savedEnv = Object.fromEntries(Object.keys(RUN_ENV).map((k) => [k, process.env[k]]));
    Object.assign(process.env, RUN_ENV);
    let inRun: RegisteredToolInfo[];
    try {
      // The fixture has to enable every media word the production reader knows,
      // or a family gated on a word it does not name is absent from `inRun`
      // (never built) AND from `enabled` (run-only), so `runExtra` is empty and
      // the checker prints OK over a shipped tool it has never seen — verbatim
      // the silence RUN_ONLY_TOOLS was introduced against. Asked of `runMedia`
      // itself rather than restated here.
      const off = Object.entries(runMedia()).filter(([, on]) => !on).map(([word]) => word);
      if (off.length) {
        problems.push(
          `${edition}: RUN_ENV.CLAWBOX_RUN_MEDIA does not enable [${off.join(", ")}], so the run `
          + "posture never builds the tools gated on them — add the word to RUN_ENV",
        );
      }
      const { reg: runReg } = await buildServer(edition, "browser", edition, ALL_CAPABILITIES);
      inRun = runReg.list();
    } finally {
      restoreEnv(savedEnv);
    }

    // The CONTRACT check runs over every distinct tool SHAPE any posture
    // produces, not over one entry per name. `ai_set_provider` takes an enum
    // parameter when the Hermes catalogue answered at startup and a free-text
    // one when it did not (mcp/tools/ai.ts) — de-duplicating by name alone
    // examined whichever variant happened to be pushed first and left the one a
    // box with an unreachable dashboard actually ships unchecked.
    //
    // The key is the EMITTED SCHEMA and the description, not the parameter
    // names: both `ai_set_provider` variants declare one parameter called
    // `provider`, so a name-based key collapses them just as a bare name does.
    // Measured — with the degraded branch made to emit an `anyOf`, the thing
    // `schemaShapeViolations` exists to catch, a name-keyed run still printed
    // "Tool contract OK". One `toJSONSchema` per tool per posture; the whole
    // run is about a second.
    for (const tool of [...enabled, ...disabled, ...probed, ...inRun, ...dual, ...localOnly, ...codingOn]) {
      const emitted = emittedSchema(tool);
      const key = `${tool.name}\u0000${tool.description}\u0000${emitted}`;
      if (seen.has(key)) continue;
      seen.add(key);
      problems.push(
        ...contractViolations(tool),
        ...paramDescriptionViolations(tool),
        ...schemaShapeViolations(tool, emitted),
      );
    }

    // The matrix and the edition gating are about what a BOX gets, so they read
    // the union of the postures a box can be in — a gate can point either way,
    // and both halves ship.
    const tools = [...enabled];
    for (const tool of [...probed, ...disabled]) {
      if (!tools.some((t) => t.name === tool.name)) tools.push(tool);
    }
    byEdition[edition] = tools;
    byEditionReal[edition] = enabled;

    // Each gate against ITS OWN posture, and as an EQUALITY. The union cannot
    // tell a working gate from a tool that lost it — a family that became
    // unconditional is in the union just the same — and a "these must all be
    // present" list cannot see a family that gained a gate nobody recorded.
    const gatedDelta = setDelta(only(enabled, disabled), PROBE_GATED_TOOLS[edition]);
    if (gatedDelta) {
      problems.push(
        `${edition}: capability-gated tools — ${gatedDelta} — a family changed its gate; check it `
        + `is deliberate and update PROBE_GATED_TOOLS.${edition}`,
      );
    }
    const inverseDelta = setDelta(only(disabled, enabled), INVERSE_GATED_TOOLS[edition]);
    if (inverseDelta) {
      problems.push(
        `${edition}: tools that exist only where the capability is OFF — ${inverseDelta} — update `
        + `INVERSE_GATED_TOOLS.${edition}`,
      );
    }

    // The ENV gate, the same way: an equality against its own posture rather
    // than a checklist. `codingOn` is `enabled` rebuilt with the override, so
    // the difference between them IS the gate — the nine shell/file/web tools
    // on OpenClaw, and those nine plus the guarded read-only trio on Hermes,
    // which never had the trio without the override either.
    const codingDelta = setDelta(only(codingOn, enabled), ENV_GATED_CODING[edition]);
    if (codingDelta) {
      problems.push(
        `${edition}: tools registered only with ${CODING_TOOLS_ENV}=1 — ${codingDelta} — the coding `
        + `family's gate moved; check it is deliberate and update ENV_GATED_CODING.${edition}`,
      );
    }
    // The override WIDENS. A tool that disappears when it is set would be a
    // shipped box losing a tool the moment an owner switched the family on, and
    // no delta above points that way.
    const codingLost = only(enabled, codingOn);
    if (codingLost.length) {
      problems.push(
        `${edition}: ${CODING_TOOLS_ENV}=1 REMOVES [${codingLost.join(", ")}] — the override may only `
        + "widen the surface",
      );
    }
    // …and the half that is NOT behind it. Said out loud because the way this
    // regresses is one edit sweeping the trio into the gated group: on OpenClaw
    // they are what filters credential stores out of a listing, a glob and a
    // grep, which no harness's own search does.
    if (edition === "openclaw") {
      const missingTrio = CODING_ALWAYS_OPENCLAW.filter((n) => !enabled.some((t) => t.name === n));
      if (missingTrio.length) {
        problems.push(
          `openclaw: the guarded read-only trio [${missingTrio.join(", ")}] must be registered with `
          + `${CODING_TOOLS_ENV} unset, and is not — update CODING_ALWAYS_OPENCLAW only if that is `
          + "deliberate",
        );
      }
    }

    for (const name of UNGATED_COMMON) {
      const missingFrom = [
        enabled.some((t) => t.name === name) ? null : "every capability on",
        disabled.some((t) => t.name === name) ? null : "every capability off",
      ].filter(Boolean);
      if (missingFrom.length) {
        problems.push(
          `${edition}: "${name}" must be registered on every box and is missing with ${missingFrom.join(" and ")} — `
          + "it lost its registration or gained a gate; update UNGATED_COMMON only if that is deliberate",
        );
      }
    }

    // The run-only family, both ways round: present inside a run, and absent
    // from every posture that is not one.
    const runExtra = only(inRun, enabled).filter((n) => !RUN_ONLY_TOOLS.includes(n));
    for (const name of RUN_ONLY_TOOLS) {
      if (!inRun.some((t) => t.name === name)) {
        problems.push(
          `${edition}: "${name}" is registered only inside a coding run and did not appear in the `
          + "run posture — the run-context override is not reaching the registrars",
        );
      }
      if (tools.some((t) => t.name === name)) {
        problems.push(`${edition}: "${name}" is registered outside a coding run`);
      }
    }
    if (runExtra.length) {
      problems.push(
        `${edition}: the run profile registers [${runExtra.join(", ")}], which nothing outside a run `
        + "gets and this file does not name — record them in RUN_ONLY_TOOLS",
      );
    }

    const names = new Set(tools.map((t) => t.name));
    const forbidden = edition === "hermes" ? OPENCLAW_ONLY : HERMES_ONLY;
    for (const name of forbidden) {
      if (names.has(name)) problems.push(`${edition}: "${name}" must not be registered on this edition`);
    }
    const required = edition === "hermes" ? HERMES_ONLY : OPENCLAW_ONLY;
    for (const name of required) {
      if (!names.has(name)) problems.push(`${edition}: "${name}" should be registered here but is missing`);
    }
    if (new Set(tools.map((t) => t.name)).size !== tools.length) {
      problems.push(`${edition}: duplicate tool name registered`);
    }
  }

  for (const [edition, tools] of Object.entries(byEdition)) {
    // TWO figures, because they answer different questions. The headline is
    // what a real box registers — the tools/list payload a 4-8B local model
    // actually pays for — and the union beside it is a maximum no single box
    // is ever in, since `image_generate` exists only where the others do not.
    const real = byEditionReal[edition];
    const bytes = schemaBytes(real);
    console.log(
      `\n${edition}: ${real.length} tools, ${(bytes / 1024).toFixed(1)} KB of tools/list payload`
      + ` (union of all postures: ${tools.length} tools, ${(schemaBytes(tools) / 1024).toFixed(1)} KB)`,
    );
    // The cost of the override, as a figure. The headline above is what a
    // shipped box pays; this is what it would pay with the coding family
    // switched back on, and the difference is the whole argument for the gate.
    const codingOn = byEditionCodingOn[edition];
    const codingBytes = schemaBytes(codingOn);
    console.log(
      `  with ${CODING_TOOLS_ENV}=1: ${codingOn.length} tools, ${(codingBytes / 1024).toFixed(1)} KB`
      + ` (+${((codingBytes - bytes) / 1024).toFixed(1)} KB, the coding family)`,
    );
    // The rows are the UNION, while the headline counts what a real box gets, so
    // the two disagree by however many tools exist only in another posture
    // (`image_generate` today, and the env-gated family). Marked rather than
    // left for a reader to rediscover by counting.
    const realNames = new Set(real.map((t) => t.name));
    const unionNames = new Set(tools.map((t) => t.name));
    const envOnly = codingOn.filter((t) => !unionNames.has(t.name));
    for (const t of [...tools, ...envOnly]) {
      const flags = [
        t.opts.readOnly ? "read-only" : "writes",
        t.opts.destructive ? "destructive" : "",
        t.opts.profile === "core" ? "core" : "",
        !unionNames.has(t.name)
          ? `(${CODING_TOOLS_ENV}=1 only)`
          : realNames.has(t.name) ? "" : "(other posture only)",
      ].filter(Boolean).join(" ");
      console.log(`  ${t.name.padEnd(22)} ${flags}`);
    }
  }

  const onlyOpenclaw = byEdition.openclaw.filter((t) => !byEdition.hermes.some((h) => h.name === t.name)).map((t) => t.name);
  const onlyHermes = byEdition.hermes.filter((t) => !byEdition.openclaw.some((o) => o.name === t.name)).map((t) => t.name);
  console.log(`\nOpenClaw only: ${onlyOpenclaw.join(", ")}`);
  console.log(`Hermes only:   ${onlyHermes.join(", ")}`);
  // The third axis, printed beside the other two so the matrix names the gate
  // rather than leaving the family missing from it. Both lines, because the
  // override adds a different set per edition.
  for (const edition of ["openclaw", "hermes"] as const) {
    const adds = only(byEditionCodingOn[edition], byEditionReal[edition]);
    console.log(`${CODING_TOOLS_ENV}=1 adds on ${edition.padEnd(8)} ${adds.join(", ") || "(nothing)"}`);
  }

  // Said out loud, every time, PER PROBE and PER EDITION — and split by what a
  // probe actually DOES. `email`, `codingAgent`, `images` and `providers` are
  // HTTP calls to the device's own API, not spawns, so naming the spawn cwd
  // beside them sent the reader to look at the wrong thing: they answer false
  // here because there is no dashboard at API_BASE.
  // …and the two lists are held against what was actually recorded, because a
  // note is only honest if it cannot go quiet. Every other set comparison in
  // this file became an equality; a probe added to `probeResults` and forgotten
  // in both constants would be reported nowhere, and the run would read as if
  // this host had exercised it — a false success inside the paragraph written
  // to prevent one.
  const declaredProbes = new Set([...SPAWN_PROBES, ...API_PROBES]);
  for (const [edition, results] of Object.entries(probeResults)) {
    const unnamed = Object.keys(results).filter((n) => !declaredProbes.has(n));
    if (unnamed.length) {
      problems.push(
        `${edition}: probe(s) [${unnamed.join(", ")}] are recorded but named in neither SPAWN_PROBES `
        + "nor API_PROBES, so the note below could never mention them",
      );
    }
  }
  // The other direction, over every edition at once: `providers` is recorded on
  // Hermes only by design, so a per-edition check here would false-fail.
  const everRecorded = new Set(Object.values(probeResults).flatMap((r) => Object.keys(r)));
  const stale = [...declaredProbes].filter((n) => !everRecorded.has(n));
  if (stale.length) {
    problems.push(`probe(s) [${stale.join(", ")}] are named in SPAWN_PROBES/API_PROBES but no edition records them`);
  }

  const noteLines = Object.entries(probeResults).flatMap(([edition, results]) => {
    const failed = (names: readonly string[]) => names.filter((n) => results[n] === false);
    const spawns = failed(SPAWN_PROBES);
    const api = failed(API_PROBES);
    return [
      spawns.length ? `      ${edition} — spawn probes false: ${spawns.join(", ")}` : "",
      api.length ? `      ${edition} — device API probes false: ${api.join(", ")}` : "",
    ].filter(Boolean);
  });
  if (noteLines.length) {
    // The contract above WAS checked over every posture; what this host could
    // not do is tell you whether these particular probes work.
    const cwd = defaultSpawnCwd();
    // The POLICY, not a claim about where each probe ran: the fallback to `/`
    // is also taken on the spawn's own refusal, which this side never sees. A
    // note that named this directory outright would be wrong about exactly the
    // host it is written for — one whose root exists and cannot be entered.
    // "CLAWBOX_ROOT=<path>" over an UNSET variable is the same kind of false
    // statement this whole note is being corrected for: on a shipped box the
    // variable is not set at all (clawbox-setup.service's Environment= carries
    // NODE_ENV, BUN_ENV, PORT, HOSTNAME and CLAWBOX_EDITION, and nothing else),
    // so the path being reported is the module's hard-coded fallback and saying
    // otherwise sends an operator looking for a setting that does not exist.
    // Three states, not two: set to a path, set to the EMPTY string (which
    // `DEFAULT_CWD`'s `||` treats as absent, so the fallback applies while the
    // variable is very much present), and unset. An operator told "unset" about
    // a variable something exported as empty would go looking in the wrong
    // place.
    const configured = process.env.CLAWBOX_ROOT;
    const rootLabel = configured
      ? `CLAWBOX_ROOT=${configured}`
      : configured === undefined
        ? `CLAWBOX_ROOT is unset, so the default ${DEFAULT_CWD} applies`
        : `CLAWBOX_ROOT is set but empty, so the default ${DEFAULT_CWD} applies`;
    const rootNote = cwd === DEFAULT_CWD
      ? `${rootLabel}; a directory refusal retries in /`
      : `${rootLabel}, and it cannot be entered — so the probes were NOT affected by it`;
    console.log(
      `\nnote: probes that answered false on this host. Spawns default to ${cwd} (${rootNote});`
      + `\n      device API probes call ${API_BASE}.`
      + `\n${noteLines.join("\n")}`
      + "\n      The contract and the matrix above come from the declared postures, which are the"
      + "\n      surface a real box registers. Run this on a device to exercise the probes too.",
    );
  }

  if (problems.length) {
    console.error(`\n${problems.length} problem(s):`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log("\nTool contract OK.");
}

async function main(): Promise<void> {
  // The run posture is the ONLY one allowed to see the runner's environment
  // triple, and the ENV posture the only one allowed to see
  // CLAWBOX_MCP_CODING_TOOLS, so the ambient shell's copy of all four is
  // cleared for the whole check and put back afterwards.
  //
  // The gate variable is here for the same reason as the other three, pointing
  // the other way: a developer debugging the coding family with it exported
  // would build every posture with the family ON, so the gate equality would
  // measure an empty delta and this check would pass while reporting that nine
  // tools are not gated at all — the exact false success the paragraph below is
  // about.
  //
  // Not tidiness: with CLAWBOX_RUN_DIR and CLAWBOX_RUN_ARTIFACTS_DIR exported in
  // any shell, the three non-run postures registered the run-only tools too and
  // this BLOCKING step exited 1 with `"browser_view_local" is registered outside
  // a coding run` — a false failure blaming the code for the environment it was
  // invoked in, which is exactly the kind of check that gets switched off. It
  // also removes the hazard in making the fourteen builds concurrent: the run
  // posture's variables are no longer the only thing separating it from the
  // others.
  const ambientKeys = [...Object.keys(RUN_ENV), CODING_TOOLS_ENV];
  const ambient = Object.fromEntries(ambientKeys.map((k) => [k, process.env[k]]));
  for (const key of ambientKeys) delete process.env[key];
  try {
    await check();
  } finally {
    restoreEnv(ambient);
  }
}

main().catch((err) => {
  console.error("check-tools failed:", err);
  process.exit(1);
});
