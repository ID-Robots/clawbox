/**
 * coding-settings-shape.ts restates two lists the runner owns so the MCP
 * server can name them without importing it (the same arrangement
 * coding-role-models.ts has with EFFORT_LEVELS). These pins are what make the
 * copies safe: a change to either side fails here.
 */
import { describe, expect, it } from "vitest";
import { HISTORY_RETENTION_MODES, MAX_TEAMS_AT_ONCE, OFFERED_EFFORT_LEVELS, TEAMS_PER_PROJECT_MODES, type CodingAgentStatus } from "@/lib/coding-agent";
import { MAX_FIX_ROUNDS } from "@/lib/coding-fix-rounds";
import { MAX_REVIEW_BOTS } from "@/lib/coding-review-state";
import { ROLE_AUTO } from "@/lib/coding-role-models";
import { PROOF_PUBLISH_MODES } from "@/lib/coding-proof-pack";
import * as shape from "@/lib/coding-settings-shape";
import {
  AGENT_EFFORT_LEVELS,
  AGENT_HISTORY_RETENTION_MODES,
  AGENT_MAX_FIX_ROUNDS,
  AGENT_MAX_REVIEW_BOTS,
  AGENT_MAX_TEAMS_AT_ONCE,
  AGENT_SETTABLE_FIELDS,
  AGENT_TEAMS_PER_PROJECT_MODES,
  OWNER_ONLY_FIELDS,
  ROLE_RESET_WORDS,
} from "@/lib/coding-settings-shape";
import { readCodingSettings, settingsViewFrom } from "@/lib/coding-settings-patch";

describe("the restated lists", () => {
  it("offers exactly the effort levels the panel offers", () => {
    expect([...AGENT_EFFORT_LEVELS]).toEqual([...OFFERED_EFFORT_LEVELS]);
  });

  it("offers exactly the history modes the box keeps", () => {
    expect([...AGENT_HISTORY_RETENTION_MODES]).toEqual([...HISTORY_RETENTION_MODES]);
  });

  it("offers exactly the teams-per-project modes and the teams-at-once ceiling the box has", () => {
    expect([...AGENT_TEAMS_PER_PROJECT_MODES]).toEqual([...TEAMS_PER_PROJECT_MODES]);
    expect(AGENT_MAX_TEAMS_AT_ONCE).toBe(MAX_TEAMS_AT_ONCE);
  });

  it("offers exactly the fix-round ceiling and review-bot list size the box has, and lets the assistant set both (TASK-3448)", () => {
    expect(AGENT_MAX_FIX_ROUNDS).toBe(MAX_FIX_ROUNDS);
    expect(AGENT_MAX_REVIEW_BOTS).toBe(MAX_REVIEW_BOTS);
    for (const field of ["fixRounds", "fixRoundsByProject", "reviewBots"]) expect(AGENT_SETTABLE_FIELDS, field).toContain(field);
  });

  it("offers exactly the proof pack's publish modes, and lets the assistant read and set a project's proof pack", () => {
    expect(shape.AGENT_PROOF_PUBLISH_MODES).toEqual(PROOF_PUBLISH_MODES);
    expect(AGENT_SETTABLE_FIELDS).toContain("projectProofPack");
  });

  it("lets the assistant set where a team's runs go, as a field of its own beside the role models (TASK-3655)", () => {
    expect(AGENT_SETTABLE_FIELDS.indexOf("rolePlacement")).toBe(AGENT_SETTABLE_FIELDS.indexOf("roleModels") + 1);
  });

  it("lets the assistant set the Remote machines switch, read off the status, off when the status says so (TASK-3655)", () => {
    expect(AGENT_SETTABLE_FIELDS).toContain("machinesEnabled");
    const view = (machinesEnabled: boolean) => settingsViewFrom({ connectedProviders: [], machinesEnabled } as unknown as CodingAgentStatus).machinesEnabled;
    expect(view(false)).toBe(false);
    expect(view(true)).toBe(true);
  });

  it("maps its reset words onto the panel's auto", () => {
    expect(ROLE_RESET_WORDS).toContain(ROLE_AUTO);
  });

  it("keeps the settable set and the owner-only set apart", () => {
    const settable = new Set<string>(AGENT_SETTABLE_FIELDS);
    for (const field of OWNER_ONLY_FIELDS) expect(settable.has(field), field).toBe(false);
    // The consent surfaces, by name: a change to this list is a change to
    // what the assistant may grant itself, and wants a reviewer's eye.
    expect([...OWNER_ONLY_FIELDS]).toEqual([
      "enabled", "defaultDirectory", "provider", "providers", "realBrowser",
      "allowRules", "injectSecrets", "secrets", "setupComplete", "clearHarnessFault",
    ]);
  });

  it("lets the assistant read and set acceptance checks — the switch and the size — in the enable route's order, after the review pass", () => {
    const fields = [...AGENT_SETTABLE_FIELDS] as string[];
    expect(fields).toContain("acceptanceChecks");
    expect(fields).toContain("acceptanceMinFiles");
    expect(fields.indexOf("acceptanceChecks")).toBe(fields.indexOf("reviewPass") + 1);
    expect(fields.indexOf("acceptanceMinFiles")).toBe(fields.indexOf("acceptanceChecks") + 1);
  });

  it("the seam exports its reader and view builder", () => {
    expect(typeof readCodingSettings).toBe("function");
    expect(typeof settingsViewFrom).toBe("function");
  });
});
