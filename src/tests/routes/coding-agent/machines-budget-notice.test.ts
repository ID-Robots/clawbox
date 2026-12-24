/**
 * /setup-api/coding-agent/machines/budget/notice — the cloud budget notice that
 * no Telegram message and no desktop has shown yet (TASK-3655,
 * src/lib/coding-machines-budget.ts).
 *
 * The properties under test: the owner's desktop is handed the pending notice
 * and shows it once — its acknowledgement is the end of it, and repeated sweeps
 * raise nothing more; a notice Telegram confirmed leaves nothing for the
 * desktop; only the OWNER's session can acknowledge it (a signed-in non-owner,
 * the box's own agent and a cross-origin page cannot, and the notice stays
 * pending); a non-owner is told there is none.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { createSessionCookie } from "@/lib/auth";
import { saveEnv } from "@/tests/helpers/env";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
const ALICE = { username: "alice", createdAt: "2026-09-27T10:00:00.000Z", sv: "a1b2c3d4e5f60718" };

// Telegram: no bot on this box until a test says there is one.
const notify = vi.hoisted(() => ({
  announceCloudBudget: vi.fn(async (): Promise<boolean> => false),
  buildCloudBudgetNotice: vi.fn((status: { level: string; spentEur: number; capEur: number }) => `Cloud budget ${status.level}: EUR ${status.spentEur} of EUR ${status.capEur}.`),
}));
vi.mock("@/lib/coding-agent-notify", () => notify);

let session: SessionFixture;
let restore: () => void;
let route: typeof import("@/app/setup-api/coding-agent/machines/budget/notice/route");
let budget: typeof import("@/lib/coding-machines-budget");

type Auth = { cookie?: string; bearer?: string; origin?: string };

function request(method: string, auth: Auth, body?: unknown): Request {
  const headers: Record<string, string> = { host: "localhost" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (auth.cookie) headers.cookie = auth.cookie;
  if (auth.bearer) headers.authorization = `Bearer ${auth.bearer}`;
  if (auth.origin) headers.origin = auth.origin;
  return new Request("http://localhost/setup-api/coding-agent/machines/budget/notice", { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

function userCookie(): string {
  const dataDir = path.join(session.root, "data");
  const configPath = path.join(dataDir, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
  config.clawbox_users = [ALICE];
  fs.writeFileSync(configPath, JSON.stringify(config));
  const secret = fs.readFileSync(path.join(dataDir, ".session-secret"), "utf8");
  return `clawbox_session=${createSessionCookie(3600, secret, 0, { u: ALICE.username, sv: ALICE.sv })}`;
}

const owner = () => ({ cookie: session.cookie });
const agent = () => ({ bearer: MCP_TOKEN });

/** A month's spending past 80% of a EUR 0.20 cap: one minute of a EUR 10-an-hour instance from the month's start. */
async function pastEighty() {
  await budget.setCloudBudgetConfig({ capEur: 0.2, prices: { instanceHourEur: { "t3.large": 10 }, ebsGbMonthEur: 0 } });
  const { start } = budget.cloudMonthOf(Date.now());
  await budget.ledgerStarted({ instanceId: "i-0123456789abcdef0", machineId: "m-abcd1234", type: "t3.large", volumeGb: 0, at: start });
  await budget.ledgerStopped("i-0123456789abcdef0", start + 60_000);
}

const noticeOf = async (auth: Auth) => (await (await route.GET(request("GET", auth))).json()).notice;

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN");
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  notify.announceCloudBudget.mockReset();
  notify.announceCloudBudget.mockResolvedValue(false);
  vi.resetModules();
  route = await import("@/app/setup-api/coding-agent/machines/budget/notice/route");
  budget = await import("@/lib/coding-machines-budget");
});

afterEach(() => {
  session.cleanup();
  restore();
});

describe("the cloud budget notice route", () => {
  it("has nothing to show on a box that was never past 80%", async () => {
    expect(await noticeOf(owner())).toBeNull();
    const res = await route.POST(request("POST", owner(), { month: "2026-12", level: "warn", capEur: 200 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ acknowledged: false });
  });

  it("hands the owner's desktop a pending notice, and its acknowledgement is the end of it", async () => {
    await pastEighty();
    // No Telegram and no desktop: the sweep could tell nobody.
    expect(await budget.announceCloudBudgetIfDue()).toBe(false);
    const notice = await noticeOf(owner());
    expect(notice).toEqual({ month: budget.cloudMonthOf(Date.now()).month, level: "warn", capEur: 0.2, message: expect.stringContaining("Cloud budget warn") });
    // A desktop that is opened again before it acknowledged is shown it again; nothing more is raised.
    expect(await noticeOf(owner())).toEqual(notice);
    const acknowledged = await route.POST(request("POST", owner(), { month: notice.month, level: notice.level, capEur: notice.capEur }));
    expect(acknowledged.status).toBe(200);
    expect(await acknowledged.json()).toEqual({ acknowledged: true });
    expect(await noticeOf(owner())).toBeNull();
    // Repeated sweeps, a second acknowledgement and a reload: gone, and Telegram was asked once.
    expect(await budget.announceCloudBudgetIfDue(Date.now() + 3_600_000)).toBe(false);
    expect(await budget.announceCloudBudgetIfDue(Date.now() + 7_200_000)).toBe(false);
    expect(await (await route.POST(request("POST", owner(), { month: notice.month, level: notice.level, capEur: notice.capEur }))).json()).toEqual({ acknowledged: false });
    expect(await noticeOf(owner())).toBeNull();
    expect(notify.announceCloudBudget).toHaveBeenCalledTimes(1);
  });

  it("leaves nothing for the desktop once Telegram confirmed it", async () => {
    await pastEighty();
    notify.announceCloudBudget.mockResolvedValue(true);
    expect(await budget.announceCloudBudgetIfDue()).toBe(true);
    expect(await noticeOf(owner())).toBeNull();
  });

  it("is acknowledged by the owner alone, and the notice stays pending for them", async () => {
    await pastEighty();
    await budget.announceCloudBudgetIfDue();
    const notice = await noticeOf(owner());
    const body = { month: notice.month, level: notice.level, capEur: notice.capEur };
    const refused: Auth[] = [{ cookie: userCookie() }, agent(), {}];
    for (const auth of refused) {
      const res = await route.POST(request("POST", auth, body));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ kind: "owner_only" });
    }
    // A page of another origin, carrying the owner's cookie, is not the owner's desktop.
    const crossOrigin = await route.POST(request("POST", { ...owner(), origin: "https://elsewhere.example" }, body));
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.json()).toMatchObject({ kind: "cross_origin" });
    expect(await noticeOf(owner())).toEqual(notice);
  });

  it("tells a non-owner and the box's own agent that there is none", async () => {
    await pastEighty();
    await budget.announceCloudBudgetIfDue();
    for (const auth of [{ cookie: userCookie() }, agent(), {}]) {
      const res = await route.GET(request("GET", auth));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ notice: null });
    }
  });

  it("acknowledges only the notice it names, and refuses a body that is not one", async () => {
    await pastEighty();
    await budget.announceCloudBudgetIfDue();
    const notice = await noticeOf(owner());
    const named = { month: notice.month, level: notice.level, capEur: notice.capEur };
    for (const body of [{ ...named, level: "capped" }, { ...named, month: "2020-01" }, { ...named, capEur: 999 }]) {
      const res = await route.POST(request("POST", owner(), body));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ acknowledged: false });
    }
    for (const body of [{ ...named, month: 5 }, { ...named, level: "info" }, { month: notice.month, level: notice.level }, {}]) {
      const res = await route.POST(request("POST", owner(), body));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ kind: "invalid" });
    }
    expect(await noticeOf(owner())).toEqual(notice);
    const malformed = await route.POST(new Request("http://localhost/setup-api/coding-agent/machines/budget/notice", {
      method: "POST",
      headers: { host: "localhost", cookie: session.cookie, "content-type": "application/json" },
      body: "{not json",
    }));
    expect(malformed.status).toBe(400);
    expect(await noticeOf(owner())).toEqual(notice);
  });
});
