import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ClawKeep's "Repair now" route (TASK-3301): the repair is the owner's own
 * browser's alone — not another signed-in user, not the agent's bearer, not
 * another site. Single-flight is the lib's, and the route passes its answer on.
 * The status route carries `repairRunning` for the desktop's corner spinner.
 */

const h = vi.hoisted(() => ({
  ownerSession: true,
  personSession: true,
  sameOrigin: true,
  openclaw: true,
  repairRunning: false,
  lastRepair: null as unknown,
  repairs: 0,
}));

vi.mock("@/lib/owner-session", () => ({
  hasOwnerSession: vi.fn(async () => h.ownerSession),
  hasPersonSession: vi.fn(async () => h.personSession),
}));
vi.mock("@/lib/same-origin", () => ({ isSameOriginRequest: vi.fn(() => h.sameOrigin) }));
vi.mock("@/lib/gateway-repair", () => ({
  DEFAULT_REPAIR_DEPS: { isOpenclaw: vi.fn(async () => h.openclaw) },
  runRepair: vi.fn(() => {
    const started = h.repairs === 0;
    h.repairs += 1;
    return { started, done: Promise.resolve(null) };
  }),
  isRepairRunning: vi.fn(() => h.repairRunning),
  readLastRepair: vi.fn(async () => h.lastRepair),
}));
vi.mock("@/lib/clawkeep", () => ({
  ClawKeepError: class ClawKeepError extends Error {},
  getStatus: vi.fn(async () => ({ paired: false })),
}));

import { GET, POST } from "@/app/setup-api/clawkeep/repair/route";
import { GET as CLAWKEEP_STATUS } from "@/app/setup-api/clawkeep/route";

function req(method: string, body?: unknown): Request {
  return new Request("http://localhost/setup-api/clawkeep/repair", {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  h.ownerSession = true;
  h.personSession = true;
  h.sameOrigin = true;
  h.openclaw = true;
  h.repairRunning = false;
  h.lastRepair = null;
  h.repairs = 0;
});

describe("/setup-api/clawkeep/repair", () => {
  it("answers whether a repair runs, whether this box can repair, and the last report", async () => {
    h.lastRepair = { atMs: 1, trigger: "owner", healthyBefore: false, healthyAfter: true, steps: [] };
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ repairRunning: false, repairAvailable: true, lastRepair: h.lastRepair });
  });

  it("says a box that does not run OpenClaw has no repair to offer", async () => {
    h.openclaw = false;
    expect(await (await GET()).json()).toMatchObject({ repairAvailable: false });
  });

  it("starts one repair for the owner's own browser; a second press while it runs starts nothing", async () => {
    const first = await POST(req("POST", { action: "repair" }));
    expect(first.status).toBe(202);
    expect(await first.json()).toMatchObject({ started: true, running: true });
    const second = await POST(req("POST", { action: "repair" }));
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ started: false, running: true });
  });

  it("refuses the agent's bearer and every other signed-in user, before anything runs", async () => {
    h.ownerSession = false;
    h.personSession = false;
    const bearer = await POST(req("POST", { action: "repair" }));
    expect(bearer.status).toBe(403);
    expect(await bearer.json()).toMatchObject({ code: "owner_only", kind: "owner_only" });
    h.personSession = true;
    expect((await POST(req("POST", { action: "repair" }))).status).toBe(403);
    expect(h.repairs).toBe(0);
  });

  it("refuses the owner's cookie from another site", async () => {
    h.sameOrigin = false;
    expect((await POST(req("POST", { action: "repair" }))).status).toBe(403);
    expect(h.repairs).toBe(0);
  });

  it("refuses an unknown action, and a body that is not JSON, once the owner is known", async () => {
    expect((await POST(req("POST", { action: "reboot" }))).status).toBe(400);
    expect((await POST(new Request("http://localhost/setup-api/clawkeep/repair", { method: "POST", body: "nope" }))).status).toBe(400);
    expect(h.repairs).toBe(0);
  });

  it("has no scan to start any more: the old scan action is refused like any other", async () => {
    expect((await POST(req("POST", { action: "scan" }))).status).toBe(400);
    expect(h.repairs).toBe(0);
  });
});

describe("/setup-api/clawkeep — the shelf spinner's field", () => {
  it("says a repair runs only while one does", async () => {
    expect(await (await CLAWKEEP_STATUS()).json()).toMatchObject({ repairRunning: false });
    h.repairRunning = true;
    expect(await (await CLAWKEEP_STATUS()).json()).toMatchObject({ repairRunning: true });
  });
});
