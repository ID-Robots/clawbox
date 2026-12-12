import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The security scan's routes (TASK-3301): "Scan now", "Repair now" and the
 * auto-fix switch are the owner's own browser's alone; the timer's tick starts
 * a scan only with the internal token. Single-flight is the lib's, and the
 * route passes its answer on.
 */

const h = vi.hoisted(() => ({
  ownerSession: true,
  personSession: true,
  sameOrigin: true,
  internal: false,
  enabled: true,
  running: false,
  repairRunning: false,
  autoFix: [] as boolean[],
  aiReview: [] as boolean[],
  repairs: 0,
}));

vi.mock("@/lib/owner-session", () => ({
  hasOwnerSession: vi.fn(async () => h.ownerSession),
  hasPersonSession: vi.fn(async () => h.personSession),
}));
vi.mock("@/lib/same-origin", () => ({ isSameOriginRequest: vi.fn(() => h.sameOrigin) }));
vi.mock("@/lib/internal-token", () => ({ isInternalRequest: vi.fn(() => h.internal) }));
vi.mock("@/lib/gateway-repair", () => ({
  runRepair: vi.fn(() => {
    const started = h.repairs === 0;
    h.repairs += 1;
    return { started, done: Promise.resolve(null) };
  }),
  isRepairRunning: vi.fn(() => h.repairRunning),
}));
vi.mock("@/lib/clawkeep", () => ({
  ClawKeepError: class ClawKeepError extends Error {},
  getStatus: vi.fn(async () => ({ paired: false })),
}));
vi.mock("@/lib/security-scan", () => ({
  getSecurityScanStatus: vi.fn(async () => ({ running: h.running, startedAtMs: null, autoFix: false, repairRunning: false, repairAvailable: true, last: null, lastRepair: null })),
  isSecurityScanEnabled: vi.fn(async () => h.enabled),
  isSecurityScanRunning: vi.fn(() => h.running),
  setAutoFix: vi.fn(async (on: boolean) => { h.autoFix.push(on); }),
  setAiReview: vi.fn(async (on: boolean) => { h.aiReview.push(on); }),
  startSecurityScan: vi.fn(() => {
    const started = !h.running;
    h.running = true;
    return { started, startedAtMs: 1 };
  }),
}));

import { GET, POST, PUT } from "@/app/setup-api/clawkeep/security-scan/route";
import { POST as TICK } from "@/app/setup-api/clawkeep/security-scan/tick/route";
import { GET as CLAWKEEP_STATUS } from "@/app/setup-api/clawkeep/route";

function req(method: string, body?: unknown): Request {
  return new Request("http://localhost/setup-api/clawkeep/security-scan", {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  h.ownerSession = true;
  h.personSession = true;
  h.sameOrigin = true;
  h.internal = false;
  h.enabled = true;
  h.running = false;
  h.repairRunning = false;
  h.autoFix = [];
  h.aiReview = [];
  h.repairs = 0;
});

describe("/setup-api/clawkeep/security-scan", () => {
  it("answers the status", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ running: false, autoFix: false });
  });

  it("starts one scan; a second press while it runs starts nothing", async () => {
    const first = await POST(req("POST", { action: "scan" }));
    expect(first.status).toBe(202);
    expect(await first.json()).toMatchObject({ started: true });
    const second = await POST(req("POST", { action: "scan" }));
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ started: false, running: true });
  });

  it("Repair now is single-flight too", async () => {
    expect((await POST(req("POST", { action: "repair" }))).status).toBe(202);
    const again = await POST(req("POST", { action: "repair" }));
    expect(await again.json()).toMatchObject({ started: false });
  });

  it("refuses the agent's bearer and other sites, before anything runs", async () => {
    h.ownerSession = false;
    h.personSession = false;
    const res = await POST(req("POST", { action: "scan" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "owner_only" });
    h.ownerSession = true;
    h.sameOrigin = false;
    expect((await PUT(req("PUT", { autoFix: true }))).status).toBe(403);
    expect(h.running).toBe(false);
    expect(h.autoFix).toEqual([]);
  });

  it("refuses another signed-in user: no scan, no repair, no auto-fix switch", async () => {
    h.ownerSession = false;
    h.personSession = true;
    expect((await POST(req("POST", { action: "scan" }))).status).toBe(403);
    expect((await POST(req("POST", { action: "repair" }))).status).toBe(403);
    expect((await PUT(req("PUT", { autoFix: true }))).status).toBe(403);
    expect(h.running).toBe(false);
    expect(h.repairs).toBe(0);
    expect(h.autoFix).toEqual([]);
  });

  it("stores the auto-fix switch, booleans only", async () => {
    expect((await PUT(req("PUT", { autoFix: true }))).status).toBe(200);
    expect((await PUT(req("PUT", { autoFix: "yes" }))).status).toBe(400);
    expect(h.autoFix).toEqual([true]);
  });

  it("stores the AI-review opt-in for the owner only, booleans only", async () => {
    expect((await PUT(req("PUT", { aiReview: true }))).status).toBe(200);
    expect((await PUT(req("PUT", { aiReview: "yes" }))).status).toBe(400);
    expect((await PUT(req("PUT", { aiReview: null }))).status).toBe(400);
    h.ownerSession = false;
    expect((await PUT(req("PUT", { aiReview: true }))).status).toBe(403);
    h.ownerSession = true;
    h.sameOrigin = false;
    expect((await PUT(req("PUT", { aiReview: true }))).status).toBe(403);
    expect(h.aiReview).toEqual([true]);
    // The auto-fix switch is not touched by it.
    expect(h.autoFix).toEqual([]);
  });

  it("refuses Scan now while the experiment switch is off (TASK-3477); Repair now is untouched", async () => {
    h.enabled = false;
    const res = await POST(req("POST", { action: "scan" }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "disabled", started: false });
    expect(h.running).toBe(false);
    expect((await POST(req("POST", { action: "repair" }))).status).toBe(202);
  });

  it("refuses an unknown action", async () => {
    expect((await POST(req("POST", { action: "reboot" }))).status).toBe(400);
  });
});

describe("/setup-api/clawkeep/security-scan/tick", () => {
  it("starts a scan only for our own timer's internal token", async () => {
    const anon = await TICK(req("POST"));
    expect(anon.status).toBe(401);
    expect(h.running).toBe(false);
    h.internal = true;
    const ok = await TICK(req("POST"));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ started: true });
  });

  it("starts nothing while the experiment switch is off (TASK-3477), the default", async () => {
    h.internal = true;
    h.enabled = false;
    const res = await TICK(req("POST"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ started: false, disabled: true });
    expect(h.running).toBe(false);
  });
});

describe("/setup-api/clawkeep — the shelf spinner's field", () => {
  it("says a scan runs only while the experiment switch is on (TASK-3477)", async () => {
    h.running = true;
    expect(await (await CLAWKEEP_STATUS()).json()).toMatchObject({ securityScanRunning: true });
    h.enabled = false;
    expect(await (await CLAWKEEP_STATUS()).json()).toMatchObject({ securityScanRunning: false });
  });

  it("still says so for an OpenClaw repair with the switch off: the repair is not part of the experiment", async () => {
    h.enabled = false;
    h.repairRunning = true;
    expect(await (await CLAWKEEP_STATUS()).json()).toMatchObject({ securityScanRunning: true });
  });
});
