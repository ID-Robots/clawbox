import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { saveEnv } from "@/tests/helpers/env";
import { signSessionCookie } from "@/tests/helpers/session";

/** TASK-3940: how old the ClawBox is, and the birthday notice that is taken once a year. */

const clock = vi.hoisted(() => ({ synchronized: "yes" as string | Error, asked: () => {} }));
vi.mock("child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("child_process")>();
  const execFile = (_cmd: string, _args: string[], _opts: unknown, done: (err: Error | null, out?: { stdout: string }) => void) => {
    clock.asked();
    if (clock.synchronized instanceof Error) done(clock.synchronized);
    else done(null, { stdout: `${clock.synchronized}\n` });
  };
  return { ...original, default: { ...original, execFile }, execFile };
});
const harness = vi.hoisted(() => ({ active: "openclaw" }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: async () => harness.active }));

const SECRET = "system-age-test-secret-0123456789abcdef";
const URL_ = "http://localhost/setup-api/system/age";
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-system-age-"));
const CONFIG = path.join(ROOT, "data", "config.json");
const restoreEnv = saveEnv("CLAWBOX_ROOT", "SESSION_SECRET", "CLAWBOX_OPENCLAW_HOME", "CLAWBOX_USER");
const IDENTITY = path.join(ROOT, "openclaw", "workspace", "IDENTITY.md");

type Route = typeof import("@/app/setup-api/system/age/route");

// The route's import graph is large: seconds on a loaded runner.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let route: Route;
beforeAll(async () => {
  process.env.CLAWBOX_ROOT = ROOT;
  route = await import("@/app/setup-api/system/age/route");
});

/** A fresh web server: what it knew in memory is gone, data/ is not. */
async function restart(): Promise<Route> {
  vi.resetModules();
  return import("@/app/setup-api/system/age/route");
}

function request(method: "GET" | "POST"): Request {
  return new Request(URL_, { method, headers: { cookie: `clawbox_session=${signSessionCookie({ secret: SECRET })}` } });
}

const saved = (values: Record<string, unknown>) => fs.writeFileSync(CONFIG, JSON.stringify(values));
const age = async (route: Route) => (await (await route.GET(request("GET"))).json()).age;
const claim = async (route: Route) => (await (await route.POST(request("POST"))).json()).notice;

beforeEach(() => {
  process.env.CLAWBOX_ROOT = ROOT;
  process.env.CLAWBOX_OPENCLAW_HOME = path.join(ROOT, "openclaw");
  delete process.env.SESSION_SECRET;
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  fs.mkdirSync(path.dirname(IDENTITY), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "data", ".session-secret"), SECRET, { mode: 0o600 });
  fs.writeFileSync(IDENTITY, "# IDENTITY.md\n\n- **Name:** Clawdia\n- **Creature:** crab\n");
  saved({ setup_complete: true, setup_completed_at: "2026-02-01T09:00:00.000Z", timezone: "Europe/Sofia" });
  clock.synchronized = "yes";
  clock.asked = () => {};
  harness.active = "openclaw";
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterAll(() => {
  vi.useRealTimers();
  restoreEnv();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const at = (iso: string) => vi.setSystemTime(new Date(iso));

describe("GET /setup-api/system/age", () => {
  it("answers the setup day and the age", async () => {
    at("2026-12-24T12:00:00Z");
    expect(await age(route)).toEqual({ since: "2026-02-01", years: 0, months: 10, days: 23, birthday: false });
  });

  it.each([
    ["never saved", { setup_complete: true }],
    ["not a date", { setup_completed_at: "soon" }],
    ["not text", { setup_completed_at: 5 }],
  ])("has no age when the date is %s", async (_what, values) => {
    at("2027-02-01T12:00:00Z");
    saved(values);
    expect(await age(route)).toBeNull();
    expect(await claim(route)).toBeNull();
  });

  it("has no age while the clock is still before the setup", async () => {
    at("2025-06-01T12:00:00Z");
    expect(await age(route)).toBeNull();
  });

  it("counts days in the box's own time zone", async () => {
    // 1 February 23:30 UTC is already the 2nd in Sofia.
    saved({ setup_completed_at: "2026-02-01T23:30:00.000Z", timezone: "Europe/Sofia" });
    at("2027-02-01T21:59:00Z");
    expect(await age(route)).toMatchObject({ since: "2026-02-02", years: 0, birthday: false });
    at("2027-02-01T22:01:00Z");
    expect(await age(route)).toMatchObject({ since: "2026-02-02", years: 1, birthday: true });
  });

  it("answers only a signed-in person", async () => {
    expect((await route.GET(new Request(URL_))).status).toBe(401);
  });
});

describe("POST /setup-api/system/age (the birthday notice)", () => {
  it("comes once on the day, also after a restart and to two desktops asking at once", async () => {
    at("2027-02-01T07:00:00Z");
    const both = await Promise.all([claim(route), claim(route)]);
    expect(both.filter(Boolean)).toEqual([{ name: "Clawdia", years: 1 }]);
    const restarted = await restart();
    expect(await age(restarted)).toMatchObject({ years: 1, birthday: false });
    expect(await claim(restarted)).toBeNull();
  });

  it("still comes when the box was off in the morning, and not on the day after", async () => {
    at("2027-02-01T21:30:00Z");
    expect(await age(route)).toMatchObject({ birthday: true });
    at("2027-02-02T07:00:00Z");
    expect(await claim(route)).toBeNull();
  });

  it("comes again the next year, and not on the first day", async () => {
    at("2026-02-01T10:00:00Z");
    expect(await claim(route)).toBeNull();
    at("2027-02-01T10:00:00Z");
    expect(await claim(route)).toEqual({ name: "Clawdia", years: 1 });
    at("2028-02-01T10:00:00Z");
    expect(await claim(route)).toEqual({ name: "Clawdia", years: 2 });
  });

  it("does not come twice when the time zone is changed that day", async () => {
    saved({ setup_completed_at: "2026-02-01T23:30:00.000Z", timezone: "Etc/UTC" });
    at("2027-02-01T12:00:00Z");
    expect(await claim(route)).toMatchObject({ years: 1 });
    saved({ ...JSON.parse(fs.readFileSync(CONFIG, "utf-8")), timezone: "Europe/Sofia" });
    at("2027-02-02T12:00:00Z");
    expect(await claim(route)).toBeNull();
  });

  it("keeps 29 February on the 28th in a year without one", async () => {
    saved({ setup_completed_at: "2028-02-29T10:00:00.000Z", timezone: "Europe/Sofia" });
    at("2029-02-28T10:00:00Z");
    expect(await claim(route)).toMatchObject({ years: 1 });
    at("2029-03-01T10:00:00Z");
    expect(await claim(route)).toBeNull();
  });

  it.each([["is not set yet", "no"], ["cannot be asked about", new Error("no timedatectl")]])("waits while the clock %s, and comes once it is set", async (_what, answer) => {
    at("2027-02-01T10:00:00Z");
    clock.synchronized = answer;
    expect(await age(route)).toMatchObject({ years: 1, birthday: false });
    expect(await claim(route)).toBeNull();
    clock.synchronized = "yes";
    expect(await claim(route)).toMatchObject({ years: 1 });
  });

  it("does not come for a day the clock leaves while it is being set", async () => {
    at("2027-02-01T10:00:00Z");
    clock.asked = () => at("2027-02-03T10:00:00Z");
    expect(await claim(route)).toBeNull();
    expect(JSON.parse(fs.readFileSync(CONFIG, "utf-8")).birthday_notice_years).toBeUndefined();
  });

  it("logs a store that turns unreadable without quoting it", async () => {
    at("2027-02-01T10:00:00Z");
    clock.asked = () => fs.writeFileSync(CONFIG, '{"token": "s3cret", "a": }');
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await route.POST(request("POST"))).status).toBe(500);
      expect(logged.mock.calls.flat().join(" ")).toContain("invalid JSON");
      expect(logged.mock.calls.flat().join(" ")).not.toContain("s3cret");
    } finally {
      logged.mockRestore();
    }
  });

  it.each([
    ["a template not filled in", "openclaw", "- **Name:**\n  _(pick something you like)_\n"],
    ["a template not filled in, on one line", "openclaw", "- **Name:** _(pick something you like)_\n"],
    ["Hermes, which keeps no name", "hermes", "- **Name:** Clawdia\n"],
  ])("says ClawBox for %s", async (_what, active, identity) => {
    at("2027-02-01T10:00:00Z");
    harness.active = active;
    fs.writeFileSync(IDENTITY, identity);
    expect(await claim(route)).toEqual({ name: "ClawBox", years: 1 });
  });

  it("is the owner's alone to take, from the box's own pages", async () => {
    at("2027-02-01T10:00:00Z");
    expect((await route.POST(new Request(URL_, { method: "POST" }))).status).toBe(403);
    // Another user of the box: signed in, sees the age, cannot take the notice.
    const alice = { username: "alice", createdAt: "2026-09-27T10:00:00.000Z", sv: "a1b2c3d4e5f60718" };
    saved({ ...JSON.parse(fs.readFileSync(CONFIG, "utf-8")), clawbox_users: [alice] });
    const { createSessionCookie } = await import("@/lib/auth");
    const cookie = `clawbox_session=${createSessionCookie(3600, SECRET, 0, { u: alice.username, sv: alice.sv })}`;
    expect((await route.GET(new Request(URL_, { headers: { cookie } }))).status).toBe(200);
    expect((await route.POST(new Request(URL_, { method: "POST", headers: { cookie } }))).status).toBe(403);
    const foreign = request("POST");
    foreign.headers.set("origin", "https://example.com");
    expect((await route.POST(foreign)).status).toBe(403);
    expect(await age(route)).toMatchObject({ birthday: true });
  });
});
