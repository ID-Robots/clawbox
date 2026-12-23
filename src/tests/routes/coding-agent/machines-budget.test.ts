/**
 * /setup-api/coding-agent/machines/budget — the coding Machines' monthly cloud
 * budget (TASK-3655, src/lib/coding-machines-budget.ts).
 *
 * The properties under test: the owner's session and the MCP bearer read it; a
 * signed-in non-owner is 403 `owner_only`; only the OWNER's session changes it
 * — the box's own agent may never raise the cap (403 `owner_only`, nothing
 * saved); a value that is not a cap or a price table is 400 with its field.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import { vi } from "vitest";
import { createSessionCookie } from "@/lib/auth";
import { saveEnv } from "@/tests/helpers/env";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
const ALICE = { username: "alice", createdAt: "2026-09-27T10:00:00.000Z", sv: "a1b2c3d4e5f60718" };

let session: SessionFixture;
let restore: () => void;
let route: typeof import("@/app/setup-api/coding-agent/machines/budget/route");

type Auth = { cookie?: string; bearer?: string };

function request(method: string, auth: Auth, body?: unknown): Request {
  const headers: Record<string, string> = { host: "localhost" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (auth.cookie) headers.cookie = auth.cookie;
  if (auth.bearer) headers.authorization = `Bearer ${auth.bearer}`;
  return new Request("http://localhost/setup-api/coding-agent/machines/budget", { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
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

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN");
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  const configPath = path.join(session.root, "data", "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(configPath, "utf8")), coding_agent_machines_enabled: true }));
  vi.resetModules();
  route = await import("@/app/setup-api/coding-agent/machines/budget/route");
});

afterEach(() => {
  session.cleanup();
  restore();
});

describe("the cloud budget route", () => {
  it("is read by the owner's session and the box's own agent", async () => {
    for (const auth of [owner(), agent()]) {
      const res = await route.GET(request("GET", auth));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.budget).toMatchObject({ month: expect.stringMatching(/^\d{4}-\d{2}$/), capEur: 200, spentEur: 0, leftEur: 200, forecastEur: 0, level: "ok" });
      expect(body.prices.instanceHourEur["t3.large"]).toBeGreaterThan(0);
      expect(body.prices.ebsGbMonthEur).toBeGreaterThan(0);
    }
  });

  it("answers 409 machines_off while Remote machines are off, and changes nothing", async () => {
    const configPath = path.join(session.root, "data", "config.json");
    fs.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(configPath, "utf8")), coding_agent_machines_enabled: false }));
    for (const res of [await route.GET(request("GET", owner())), await route.POST(request("POST", agent(), { capEur: 50 }))]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ kind: "machines_off" });
    }
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).not.toHaveProperty("coding_machines_cloud_cap_eur");
  });

  it("is changed by the owner alone", async () => {
    const cookie = userCookie();
    for (const res of [await route.GET(request("GET", { cookie })), await route.POST(request("POST", { cookie }, { capEur: 1000 }))]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ kind: "owner_only" });
    }
    const byAgent = await route.POST(request("POST", agent(), { capEur: 1000 }));
    expect(byAgent.status).toBe(403);
    expect(await byAgent.json()).toMatchObject({ kind: "owner_only" });
    expect((await (await route.GET(request("GET", owner()))).json()).budget.capEur).toBe(200);

    const prices = { instanceHourEur: { "m7i.xlarge": 0.22 }, ebsGbMonthEur: 0.1 };
    const saved = await route.POST(request("POST", owner(), { capEur: 75.5, prices }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ budget: { capEur: 75.5, leftEur: 75.5, level: "ok" }, prices });
    expect(await (await route.GET(request("GET", agent()))).json()).toMatchObject({ budget: { capEur: 75.5 }, prices });
  });

  it("refuses what is not a cap or a price table, naming the field", async () => {
    const cases: [unknown, string][] = [
      [{ capEur: -5 }, "capEur"],
      [{ capEur: "200" }, "capEur"],
      [{}, "capEur"],
      [{ prices: { instanceHourEur: { "t3.large": 0 } } }, "prices.instanceHourEur"],
      [{ prices: { instanceHourEur: { "rm -rf": 1 } } }, "prices.instanceHourEur"],
      [{ prices: { instanceHourEur: { "t3.large": 0.1 }, ebsGbMonthEur: -1 } }, "prices.ebsGbMonthEur"],
    ];
    for (const [body, field] of cases) {
      const res = await route.POST(request("POST", owner(), body));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ kind: "invalid", field });
    }
    expect((await (await route.GET(request("GET", owner()))).json()).budget.capEur).toBe(200);
  });
});
