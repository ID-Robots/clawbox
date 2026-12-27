/**
 * `coding_settings_get` / `coding_settings_set` (mcp/tools/coding-agent.ts):
 * the owner's coding-team preferences, read with the valid choices beside
 * each and changed any subset at a time, through
 * /setup-api/coding-agent/settings (src/lib/coding-settings-patch.ts).
 *
 * What the agent sees: one readable block with every value and its choices;
 * a body carrying ONLY the fields it named, `default`/`auto` mapped to the
 * panel's `auto`; the route's own sentence on a refused value; and a refusal
 * it must not retry — with the Settings page named — for the fields that are
 * the owner's alone.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { apiGet, apiPost } = vi.hoisted(() => ({ apiGet: vi.fn(), apiPost: vi.fn() }));

vi.mock("../../../mcp/lib/api", async () => {
  const { ApiError, matchRule } = await import("../../../mcp/lib/errors");
  const withRules =
    (fn: (...a: unknown[]) => unknown) =>
    async (path: string, ...rest: unknown[]) => {
      try {
        return await fn(path, ...rest);
      } catch (err) {
        const opts = (rest[rest.length - 1] ?? {}) as { rules?: Parameters<typeof matchRule>[1] };
        if (err instanceof ApiError) throw matchRule(err, opts?.rules) ?? err;
        throw err;
      }
    };
  return {
    apiGet: withRules(apiGet),
    apiPost: withRules(apiPost),
    apiTry: async () => null,
    API_BASE: "http://127.0.0.1:80",
    CLAWBOX_ROOT: "/home/clawbox/clawbox",
  };
});

import { z } from "zod";
import { captureRegistrar } from "../helpers/mcp-registrar";
import { registerCodingAgentTools, settingsBodyFrom } from "../../../mcp/tools/coding-agent";
import { ApiError } from "../../../mcp/lib/errors";
import { BANNED_DESCRIPTION_RE, MAX_DESCRIPTION_CHARS, paramDescriptionViolations } from "../../../mcp/lib/register";
import { PARAM_NAME_RE } from "../../../mcp/lib/schema";
import { AGENT_SETTABLE_FIELDS } from "../../../src/lib/coding-settings-shape";

function harness(edition: "openclaw" | "hermes" = "openclaw") {
  const h = captureRegistrar(edition);
  registerCodingAgentTools(h.reg, { codingAgent: true });
  return h;
}

const SETTINGS = {
  effort: "xhigh",
  effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"],
  roleModels: {
    planner: { provider: "anthropic", model: "claude-sonnet-5", effort: "auto" },
    worker: { provider: "auto", model: "standard", effort: "auto" },
    reviewer: { provider: "auto", model: "auto", effort: "auto" },
  },
  roleModelMap: {
    planner: { provider: "anthropic", model: "claude-sonnet-5", effort: "xhigh", auto: false, ready: true, problems: [], relativeCost: 10 },
    worker: { provider: "clawbox-ai", model: null, effort: "xhigh", auto: false, ready: true, problems: [], relativeCost: null },
    reviewer: { provider: "clawbox-ai", model: "deepseek-v4-flash", effort: "xhigh", auto: true, ready: false, problems: ["ClawBox AI is not connected."], relativeCost: 1 },
  },
  roleModelTiers: ["standard", "economy"],
  roleEffortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"],
  connectedProviders: ["clawbox-ai", "anthropic"],
  providerModels: { "clawbox-ai": ["deepseek-v4-flash"], anthropic: ["claude-opus-5-5", "claude-sonnet-5"] },
  reviewPass: false,
  acceptanceChecks: true,
  acceptanceMinFiles: 3,
  minAcceptanceMinFiles: 1,
  maxAcceptanceMinFiles: 100,
  autoPr: true,
  autoMerge: false,
  prBodyIncludesTask: "summary",
  prBodyTaskModes: ["summary", "full-redacted", "none"],
  teamDynamic: false,
  maxParallelRuns: 2,
  minMaxParallelRuns: 1,
  maxMaxParallelRuns: 4,
  historyRetention: "standard",
  historyRetentionModes: ["standard", "everything"],
  generateMedia: true,
  gitAuthorName: null,
  gitAuthorEmail: null,
};

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  apiGet.mockResolvedValue(SETTINGS);
  apiPost.mockImplementation(async (_path: string, body: Record<string, unknown>) => ({
    changed: Object.keys(body),
    transcripts: [],
    settings: SETTINGS,
  }));
});

describe("registration", () => {
  it("registers both on both editions behind the coding agent's switch, and keeps the description contract", () => {
    for (const edition of ["openclaw", "hermes"] as const) {
      const h = harness(edition);
      const get = h.get("coding_settings_get");
      const set = h.get("coding_settings_set");
      expect(get.opts.readOnly).toBe(true);
      expect(set.opts.readOnly).toBe(false);
      for (const tool of [get, set]) {
        expect(tool.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
        expect(tool.description).not.toMatch(BANNED_DESCRIPTION_RE);
        expect(paramDescriptionViolations({ name: tool.name, description: tool.description, params: Object.keys(tool.shape), shape: tool.shape, opts: tool.opts })).toEqual([]);
        for (const param of Object.keys(tool.shape)) expect(param).toMatch(PARAM_NAME_RE);
      }
      // One optional parameter: the project whose finish steps to add.
      expect(Object.keys(get.shape)).toEqual(["project"]);
    }
    const off = captureRegistrar("openclaw");
    registerCodingAgentTools(off.reg, { codingAgent: false });
    expect(off.has("coding_settings_get")).toBe(false);
    expect(off.has("coding_settings_set")).toBe(false);
  });

  it("offers one optional parameter per settable field, every one optional, and tells the assistant to confirm cost-bearing changes", () => {
    const set = harness().get("coding_settings_set");
    expect(Object.keys(set.shape).sort()).toEqual([
      "acceptance_checks", "acceptance_min_files",
      "auto_merge", "auto_pr", "effort", "finish_steps", "finish_steps_off", "finish_steps_on",
      "fix_rounds", "fix_rounds_project", "fix_rounds_project_rounds",
      "generate_media", "git_author_email", "git_author_name", "history_retention",
      "machines_enabled", "max_parallel_runs",
      "planner_effort", "planner_model", "planner_provider",
      "pr_body_includes_task", "project", "proof_command_clear", "proof_publish", "proof_screens", "review_bots", "review_pass",
      "reviewer_effort", "reviewer_machine", "reviewer_model", "reviewer_provider",
      "team_dynamic", "teams_at_once", "teams_per_project",
      "worker_effort", "worker_machine", "worker_model", "worker_provider",
    ]);
    // Every parameter optional: an empty call parses (the handler then refuses it).
    expect(z.object(set.shape).safeParse({}).success).toBe(true);
    expect(set.description).toMatch(/owner's preferences/);
    expect(set.description).toMatch(/confirm before changing effort, a model or runs at once/i);
    // The schema names the choices the route takes.
    expect(z.object(set.shape).safeParse({ effort: "turbo" }).success).toBe(false);
    expect(z.object(set.shape).safeParse({ effort: "max", planner_provider: "default", worker_effort: "auto", history_retention: "everything" }).success).toBe(true);
    expect(z.object(set.shape).safeParse({ planner_provider: "nobody" }).success).toBe(false);
  });

  it("covers every field of the agent-settable set and nothing the owner keeps", () => {
    // The flat parameters map onto the seam's field list: the three role
    // halves are `roleModels`, everything else is one field each.
    const body = settingsBodyFrom({
      effort: "low", planner_provider: "anthropic", worker_model: "economy", reviewer_effort: "low",
      worker_machine: "auto", machines_enabled: true,
      review_pass: true, auto_pr: true, auto_merge: true, pr_body_includes_task: "none", team_dynamic: true,
      acceptance_checks: false, acceptance_min_files: 5,
      teams_at_once: 2, teams_per_project: "multi",
      max_parallel_runs: 1, history_retention: "everything", generate_media: false, git_author_name: "Box", git_author_email: "box@example.com",
      fix_rounds: 3, fix_rounds_project: "shop", fix_rounds_project_rounds: 1, review_bots: ["sourcery-ai"],
      finish_steps: false, project: "site", finish_steps_off: "node-build, python-ruff", finish_steps_on: "node-lint",
      proof_screens: false,
    });
    expect(Object.keys(body).sort()).toEqual([...AGENT_SETTABLE_FIELDS].sort());
    for (const key of ["enabled", "defaultDirectory", "provider", "providers", "realBrowser", "allowRules", "setupComplete"]) {
      expect(body).not.toHaveProperty(key);
    }
  });
});

describe("where a team's runs go (TASK-3655)", () => {
  it("maps worker_machine and reviewer_machine onto rolePlacement, either alone, and never onto the role models", () => {
    expect(settingsBodyFrom({ worker_machine: "build-pc" })).toEqual({ rolePlacement: { worker: "build-pc" } });
    expect(settingsBodyFrom({ worker_machine: "auto", reviewer_machine: "local" })).toEqual({ rolePlacement: { worker: "auto", reviewer: "local" } });
    expect(settingsBodyFrom({ worker_model: "economy", reviewer_machine: "auto" })).toEqual({ roleModels: { worker: { model: "economy" } }, rolePlacement: { reviewer: "auto" } });
  });

  it("shows the placement with its choices, and leaves the line out for an older server", async () => {
    apiGet.mockResolvedValue({ ...SETTINGS, rolePlacement: { worker: "auto", reviewer: "local" } });
    const text = (await harness().call("coding_settings_get", {}) as { text: string }).text;
    expect(text).toContain("worker_machine: auto · reviewer_machine: local (local: this box; auto: a free healthy machine; or a machine's name from coding_machine_list; the planner always runs on the box)");
    apiGet.mockResolvedValue(SETTINGS);
    expect((await harness().call("coding_settings_get", {}) as { text: string }).text).not.toContain("worker_machine");
  });

  it("maps machines_enabled onto the owner's switch, says it, and leaves the placement out while it is off", async () => {
    expect(settingsBodyFrom({ machines_enabled: false })).toEqual({ machinesEnabled: false });
    apiGet.mockResolvedValue({ ...SETTINGS, machinesEnabled: false, rolePlacement: { worker: "auto", reviewer: "local" } });
    let text = (await harness().call("coding_settings_get", {}) as { text: string }).text;
    expect(text).toContain("- machines_enabled: off (Remote machines;");
    expect(text).not.toContain("worker_machine: auto");
    apiGet.mockResolvedValue({ ...SETTINGS, machinesEnabled: true, rolePlacement: { worker: "auto", reviewer: "local" } });
    text = (await harness().call("coding_settings_get", {}) as { text: string }).text;
    expect(text).toContain("- machines_enabled: on");
    expect(text).toContain("worker_machine: auto · reviewer_machine: local");
  });

  it("turns a placement refused while Remote machines are off into CONFLICT that sends the user to Settings -> Coding Agent", async () => {
    apiPost.mockRejectedValue(new ApiError(409, JSON.stringify({ error: "Remote machines are off on this ClawBox.", kind: "machines_off" })));
    const err = (await harness().call("coding_settings_set", { worker_machine: "auto" }) as { error: { code: string; message: string; next: string } }).error;
    expect(err.code).toBe("CONFLICT");
    expect(err.message).toContain("Remote machines are off");
    expect(err.next).toContain("turns on Remote machines in the Coding Agent app -> Settings");
  });
});

describe("coding_settings_get", () => {
  it("answers one readable block: every value with its choices, each role's choice and what it runs on, and the words a role takes", async () => {
    const out = await harness().call("coding_settings_get", {});
    expect(out.isError).toBe(false);
    expect(apiGet).toHaveBeenCalledWith("/setup-api/coding-agent/settings", expect.objectContaining({ timeoutMs: 15_000 }));
    const text = (out as { text: string }).text;
    expect(text).toContain("effort: xhigh — choices: low, medium, high, xhigh, max, ultracode");
    expect(text).toContain("planner: provider anthropic, model claude-sonnet-5, effort auto → runs on anthropic claude-sonnet-5 at xhigh");
    expect(text).toContain("worker: provider auto, model standard, effort auto → runs on clawbox-ai at xhigh");
    expect(text).toContain("reviewer: provider auto, model auto, effort auto → runs on clawbox-ai deepseek-v4-flash at xhigh (NOT READY: ClawBox AI is not connected.)");
    expect(text).toContain("review_pass: off · auto_pr: on · auto_merge: off · pr_body_includes_task: summary (summary, full-redacted, none)");
    expect(text).toContain("max_parallel_runs: 2 (1–4 on this box)");
    expect(text).toContain("history_retention: standard (standard, everything)");
    expect(text).toContain("git_author: not set");
    expect(text).toContain("provider: auto or a connected account (clawbox-ai, anthropic)");
    expect(text).toContain("clawbox-ai: deepseek-v4-flash; anthropic: claude-opus-5-5, claude-sonnet-5");
    expect(text).toContain("never runs above xhigh");
    expect(text).toContain("owner's, in the Coding Agent app's Settings");
  });

  it("reads the acceptance checks switch and size with the size's range, and says the checker runs on the reviewer role's model and effort", async () => {
    const text = (await harness().call("coding_settings_get", {}) as { text: string }).text;
    expect(text).toContain("acceptance_checks: on · acceptance_min_files: 3 (1–100)");
    expect(text).toContain("on the reviewer role's model and effort");
    // An older server answers without the fields: no line rather than an invented value.
    const { acceptanceChecks: _on, acceptanceMinFiles: _n, ...older } = SETTINGS;
    apiGet.mockResolvedValue(older);
    const old = (await harness().call("coding_settings_get", {}) as { text: string }).text;
    expect(old).not.toContain("acceptance_checks");
  });

  it("shows the fix-round cap, the projects with one of their own and the review bots (TASK-3448)", async () => {
    apiGet.mockResolvedValue({
      ...SETTINGS,
      fixRounds: 2, minFixRounds: 0, maxFixRounds: 6, fixRoundsByProject: { shop: 1 },
      reviewBots: ["coderabbitai", "coderabbit"], defaultReviewBots: ["coderabbitai", "coderabbit"],
    });
    const text = (await harness().call("coding_settings_get", {}) as { text: string }).text;
    expect(text).toContain("fix_rounds: 2 (0–6; 0 turns it off;");
    expect(text).toContain("per project: shop: 1");
    expect(text).toContain("review_bots: coderabbitai, coderabbit (");
  });

  it("shows a set commit identity", async () => {
    apiGet.mockResolvedValue({ ...SETTINGS, gitAuthorName: "Ada", gitAuthorEmail: "ada@example.com" });
    const text = (await harness().call("coding_settings_get", {}) as { text: string }).text;
    expect(text).toContain("git_author: Ada <ada@example.com>");
  });

  it("reads one project's finish steps when it names the project, and lists each by id", async () => {
    apiGet.mockResolvedValue({
      ...SETTINGS,
      finishSteps: true,
      projectFinishSteps: {
        project: "site",
        steps: [
          { id: "node-lint", name: "Lint", command: "npm run lint", source: "detected", enabled: true, detectedCommand: null },
          { id: "node-test", name: "Tests", command: "npm run test:ci", source: "detected", enabled: false, detectedCommand: "npm test" },
          { id: "custom-smoke", name: "Smoke", command: "./smoke.sh", source: "custom", enabled: true, detectedCommand: null },
        ],
      },
    });
    const text = (await harness().call("coding_settings_get", { project: "site" }) as { text: string }).text;
    expect(apiGet).toHaveBeenCalledWith("/setup-api/coding-agent/settings?project=site", expect.anything());
    expect(text).toContain("finish_steps: on");
    expect(text).toContain("node-lint: Lint — npm run lint");
    expect(text).toContain("node-test: Tests — npm run test:ci (off; detected: npm test)");
    expect(text).toContain("custom-smoke: Smoke — ./smoke.sh (custom)");
  });
});

describe("coding_settings_set — finish steps", () => {
  it("switches a project's steps off and on by id, and the owner's switch, never a command", () => {
    expect(settingsBodyFrom({ finish_steps: false })).toEqual({ finishSteps: false });
    expect(settingsBodyFrom({ project: "site", finish_steps_off: "node-build, python-ruff", finish_steps_on: "node-lint" })).toEqual({
      projectFinishSteps: { project: "site", steps: { "node-lint": { off: false }, "node-build": { off: true }, "python-ruff": { off: true } } },
    });
    // Ids without the project they are about say nothing.
    expect(settingsBodyFrom({ finish_steps_off: "node-build" })).toEqual({});
  });
});

describe("the proof pack", () => {
  it("reads one project's proof pack with its defaults: the safe summary published, screenshots on, no command", async () => {
    apiGet.mockResolvedValue({
      ...SETTINGS,
      projectProofPack: { project: "site", publish: "summary", screens: true, command: null, timeoutSec: 300, publishModes: ["summary", "detailed", "none"], minTimeoutSec: 10, maxTimeoutSec: 900, maxCommandChars: 300 },
    });
    const text = (await harness().call("coding_settings_get", { project: "site" }) as { text: string }).text;
    expect(apiGet).toHaveBeenCalledWith("/setup-api/coding-agent/settings?project=site", expect.anything());
    expect(text).toContain("Proof pack of site");
    expect(text).toContain("proof_publish: summary (summary, detailed, none;");
    expect(text).toContain("proof_screens: on");
    expect(text).toContain("proof command: none");
  });

  it("shows a project's own proof command with its time limit", async () => {
    apiGet.mockResolvedValue({ ...SETTINGS, projectProofPack: { project: "site", publish: "none", screens: false, command: "./prove.sh", timeoutSec: 120, minTimeoutSec: 10, maxTimeoutSec: 900 } });
    const text = (await harness().call("coding_settings_get", { project: "site" }) as { text: string }).text;
    expect(text).toContain("proof_publish: none");
    expect(text).toContain("proof_screens: off");
    expect(text).toContain("proof command: ./prove.sh (time limit 120 s, 10–900)");
  });

  it("switches screenshots, publishes less and clears the command for a named project — and has no way to set a command", async () => {
    const set = harness().get("coding_settings_set");
    for (const param of Object.keys(set.shape)) expect(param).not.toMatch(/^proof_(command|timeout)$/);
    expect(z.object(set.shape).safeParse({ proof_publish: "everything" }).success).toBe(false);
    expect(settingsBodyFrom({ project: "site", proof_publish: "none", proof_screens: false, proof_command_clear: true })).toEqual({
      projectProofPack: { project: "site", publish: "none", screens: false, command: null },
    });
    // Without the project they are about, the proof fields say nothing; false clears nothing.
    expect(settingsBodyFrom({ proof_screens: false })).toEqual({});
    expect(settingsBodyFrom({ project: "site", proof_command_clear: false })).toEqual({});
    const out = await harness().call("coding_settings_set", { project: "site", proof_screens: false });
    expect(out.isError).toBe(false);
    expect(apiPost.mock.calls[0][1]).toEqual({ projectProofPack: { project: "site", screens: false } });
  });

  it("passes the box's refusal of the detailed part on as the owner's setting, never to retry", async () => {
    apiPost.mockRejectedValue(new ApiError(400, JSON.stringify({ error: "Only the owner can publish the detailed proof pack.", kind: "owner_setting" })));
    const out = await harness().call("coding_settings_set", { project: "site", proof_publish: "detailed" });
    expect(out.isError).toBe(true);
    const err = (out as { error: { code: string; next: string } }).error;
    expect(err.code).toBe("CONFLICT");
    expect(err.next).toContain("Do not retry");
  });
});

describe("coding_settings_set", () => {
  it("sets the acceptance checks switch and size as the route's fields, and the schema bounds the size to 1-100", async () => {
    const set = harness().get("coding_settings_set");
    expect(z.object(set.shape).safeParse({ acceptance_min_files: 0 }).success).toBe(false);
    expect(z.object(set.shape).safeParse({ acceptance_min_files: 101 }).success).toBe(false);
    expect(z.object(set.shape).safeParse({ acceptance_min_files: 2.5 }).success).toBe(false);
    expect(z.object(set.shape).safeParse({ acceptance_checks: "off" }).success).toBe(false);
    const out = await harness().call("coding_settings_set", { acceptance_checks: false, acceptance_min_files: 8 });
    expect(out.isError).toBe(false);
    expect(apiPost.mock.calls[0][1]).toEqual({ acceptanceChecks: false, acceptanceMinFiles: 8 });
    expect((out as { text: string }).text).toMatch(/^Changed: acceptanceChecks, acceptanceMinFiles\./);
  });

  it("posts only the fields given, with default/auto mapped to the panel's auto, and answers what changed plus the final values", async () => {
    const out = await harness().call("coding_settings_set", {
      effort: "max",
      planner_provider: "anthropic",
      planner_model: "claude-sonnet-5",
      worker_effort: "default",
      reviewer_model: "AUTO",
      review_pass: true,
      max_parallel_runs: 3,
    });
    expect(out.isError).toBe(false);
    expect(apiPost).toHaveBeenCalledTimes(1);
    const [path, body, opts] = apiPost.mock.calls[0] as [string, unknown, { timeoutMs: number }];
    expect(path).toBe("/setup-api/coding-agent/settings");
    expect(body).toEqual({
      effort: "max",
      roleModels: {
        planner: { provider: "anthropic", model: "claude-sonnet-5" },
        worker: { effort: "auto" },
        reviewer: { model: "auto" },
      },
      reviewPass: true,
      maxParallelRuns: 3,
    });
    expect(opts.timeoutMs).toBe(30_000);
    const text = (out as { text: string }).text;
    expect(text).toMatch(/^Changed: effort, roleModels, reviewPass, maxParallelRuns\./);
    expect(text).toContain("Coding team settings");
  });

  it("sets the fix-round cap box-wide and per project, and the review-bot list, with default taking each back (TASK-3448)", async () => {
    await harness().call("coding_settings_set", { fix_rounds: 1, fix_rounds_project: "shop", fix_rounds_project_rounds: 4, review_bots: ["sourcery-ai", "Sourcery"] });
    expect(apiPost.mock.calls[0][1]).toEqual({ fixRounds: 1, fixRoundsByProject: { shop: 4 }, reviewBots: ["sourcery-ai", "Sourcery"] });
    await harness().call("coding_settings_set", { fix_rounds_project: "shop", fix_rounds_project_rounds: "default", review_bots: ["default"] });
    expect(apiPost.mock.calls[1][1]).toEqual({ fixRoundsByProject: { shop: null }, reviewBots: null });
    await harness().call("coding_settings_set", { review_bots: [] });
    expect(apiPost.mock.calls[2][1]).toEqual({ reviewBots: [] });
    const set = harness().get("coding_settings_set");
    expect(z.object(set.shape).safeParse({ fix_rounds: 7 }).success).toBe(false);
    expect(z.object(set.shape).safeParse({ fix_rounds: 0 }).success).toBe(true);
    expect(z.object(set.shape).safeParse({ fix_rounds_project_rounds: 7 }).success).toBe(false);
    expect(JSON.stringify(z.toJSONSchema(z.object(set.shape), { io: "input" }))).not.toContain("anyOf");
  });

  it("sends an empty string through, so a commit-identity half can be cleared", async () => {
    await harness().call("coding_settings_set", { git_author_email: "" });
    expect(apiPost.mock.calls[0][1]).toEqual({ gitAuthorEmail: "" });
  });

  it("says what happened to Claude Code's transcript period when the history setting moved", async () => {
    apiPost.mockResolvedValue({ changed: ["historyRetention"], transcripts: [{ file: "/x/settings.json", state: "pinned" }], settings: SETTINGS });
    const text = (await harness().call("coding_settings_set", { history_retention: "everything" }) as { text: string }).text;
    expect(text).toContain("Changed: historyRetention.");
    expect(text).toContain("transcript period was pinned");
  });

  it("refuses an empty call as BAD_ARGUMENT without a request", async () => {
    const out = await harness().call("coding_settings_set", {});
    expect(out.isError).toBe(true);
    expect((out as { error: { code: string; next: string } }).error.code).toBe("BAD_ARGUMENT");
    expect((out as { error: { next: string } }).error.next).toContain("coding_settings_get");
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("passes the route's own sentence through on a refused value, as BAD_ARGUMENT with no retry of the same value", async () => {
    apiPost.mockRejectedValue(new ApiError(400, JSON.stringify({ error: "The number of runs at once must be a whole number between 1 and 4.", kind: "invalid" })));
    const out = await harness().call("coding_settings_set", { max_parallel_runs: 9 });
    expect(out.isError).toBe(true);
    const err = (out as { error: { code: string; message: string; next: string } }).error;
    expect(err.code).toBe("BAD_ARGUMENT");
    expect(err.message).toContain("between 1 and 4");
    expect(err.next).toContain("Do not retry the same value");
  });

  it("turns an owner-only field's refusal into CONFLICT naming the Settings page, never to retry", async () => {
    apiPost.mockRejectedValue(new ApiError(400, JSON.stringify({ error: '"enabled" is not a setting the assistant may change.', kind: "owner_setting" })));
    const out = await harness().call("coding_settings_set", { review_pass: true });
    expect(out.isError).toBe(true);
    const err = (out as { error: { code: string; message: string; next: string } }).error;
    expect(err.code).toBe("CONFLICT");
    expect(err.message).toContain("owner's alone");
    expect(err.next).toContain("Do not retry");
    expect(err.next).toContain("Settings page");
  });

  it("turns a 403 into CONFLICT with the Settings page named", async () => {
    apiPost.mockRejectedValue(new ApiError(403, JSON.stringify({ error: "no", kind: "owner_only" })));
    const err = (await harness().call("coding_settings_set", { review_pass: true }) as { error: { code: string; next: string } }).error;
    expect(err.code).toBe("CONFLICT");
    expect(err.next).toContain("Settings page");
  });
});
