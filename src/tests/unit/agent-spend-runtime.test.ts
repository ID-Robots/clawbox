/**
 * Which runtime the per-agent spend and caps belong to (TASK-3706): the ACTIVE
 * harness, never "Hermes because it is installed". A dual box carries both
 * runtimes; the owner's persisted switch decides.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stored = { value: undefined as unknown, known: true };
vi.mock("@/lib/config-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config-store")>()),
  getKnown: async () => ({ ...stored }),
}));

// The PUT route, below: what the caps service answers is driven here.
const service = { savedTo: "openclaw", nowShown: "openclaw" };
vi.mock("@/lib/agent-spend-caps-server", () => ({
  saveAgentCaps: async (agentId: string, caps: unknown) => ({ runtime: service.savedTo, caps: { [agentId]: caps } }),
  capsWithState: async () => ({ runtime: service.nowShown, caps: {}, checks: { other: [] } }),
}));
vi.mock("@/lib/route-auth", () => ({ requireSession: async () => null }));
vi.mock("@/lib/same-origin", () => ({ isSameOriginRequest: () => true }));

let licenseValid = true;
vi.mock("@/lib/edition-license", () => ({
  isDualLicenseEnforced: () => true,
  verifyDualLicense: () => licenseValid,
}));

import { activeSpendRuntime } from "@/lib/agent-spend-server";
import { hasHermesHarness } from "@/lib/edition-source";
import { PUT } from "@/app/setup-api/ai-models/spend-caps/route";

// The edition is read from the environment on every call (no lock file here).
async function runtimeOn(edition: string, active?: string) {
  process.env.CLAWBOX_EDITION = edition;
  stored.value = active;
  stored.known = active !== undefined;
  return { runtime: await activeSpendRuntime(), hermesInstalled: hasHermesHarness() };
}

describe("the spend runtime is the active harness", () => {
  beforeEach(() => {
    licenseValid = true;
  });
  afterEach(() => {
    delete process.env.CLAWBOX_EDITION;
  });

  it("both runtimes installed, OpenClaw active: OpenClaw", async () => {
    expect(await runtimeOn("dual", "openclaw")).toEqual({ runtime: "openclaw", hermesInstalled: true });
  });

  it("both runtimes installed, Hermes active: Hermes", async () => {
    expect(await runtimeOn("dual", "hermes")).toEqual({ runtime: "hermes", hermesInstalled: true });
  });

  it("both runtimes installed and never switched: the default harness, OpenClaw", async () => {
    expect((await runtimeOn("dual")).runtime).toBe("openclaw");
  });

  it("one runtime: that one, whatever a stale stored choice says", async () => {
    expect((await runtimeOn("hermes", "openclaw")).runtime).toBe("hermes");
    expect((await runtimeOn("openclaw", "hermes")).runtime).toBe("openclaw");
  });
});

describe("PUT /setup-api/ai-models/spend-caps", () => {
  const put = async () => {
    const caps = { dailyUsd: 1, monthlyUsd: null, dailyCredits: null, monthlyCredits: null };
    const res = await PUT(new Request("http://box/setup-api/ai-models/spend-caps", { method: "PUT", body: JSON.stringify({ agentId: "main", caps }) }));
    return (await res.json()) as { ok: boolean; runtime: string; caps: Record<string, unknown>; checks: Record<string, unknown> };
  };

  it("answers the runtime the caps were written to", async () => {
    Object.assign(service, { savedTo: "openclaw", nowShown: "openclaw" });
    expect(await put()).toMatchObject({ ok: true, runtime: "openclaw", checks: { other: [] } });
  });

  it("still answers the written runtime, with its caps, when the harness switched right after the save", async () => {
    Object.assign(service, { savedTo: "openclaw", nowShown: "hermes" });
    const body = await put();
    expect(body.runtime).toBe("openclaw");
    expect(Object.keys(body.caps)).toEqual(["main"]);
    expect(body.checks).toEqual({});
  });
});
