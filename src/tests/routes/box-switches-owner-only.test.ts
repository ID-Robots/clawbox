import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { saveEnv } from "@/tests/helpers/env";

/**
 * TASK-4318: the switches of the whole box — the assistant's tools, the file
 * protection, what it does by itself, and the work Settings started — are the
 * owner's to change. Asked at the routes themselves with real session cookies,
 * so a request that got past the middleware is refused all the same; everybody
 * still reads them.
 */

const h = vi.hoisted(() => ({
  applyMcp: vi.fn(async () => ({ openclaw: true, hermes: null })),
  applyPathGuard: vi.fn(async () => ({ openclaw: true, hermes: null })),
  setJob: vi.fn(async () => ({ harness: "openclaw", degraded: false, jobs: [] })),
  restartForJob: vi.fn(async () => true),
}));

vi.mock("@/lib/clawbox-mcp-registration", () => ({
  applyClawboxMcpSwitch: h.applyMcp,
  readClawboxMcpRegistration: async () => ({ openclaw: true, hermes: null }),
}));
vi.mock("@/lib/path-guard-switch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/path-guard-switch")>()),
  applyPathGuardSwitch: h.applyPathGuard,
  readPathGuardLoaded: async () => true,
}));
vi.mock("@/lib/background-jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/background-jobs")>()),
  readBackgroundJobs: async () => ({ harness: "openclaw", degraded: false, jobs: [] }),
  setBackgroundJob: h.setJob,
  applyBackgroundJobRestart: h.restartForJob,
}));

const SECRET = "test-secret";
const USER_SV = "a1b2c3d4e5f60718";
const ADMIN_SV = "b1b2c3d4e5f60718";
const OWNER = { u: "clawbox" };
const OTHERS = [
  ["a second person", { u: "alice", sv: USER_SV }],
  ["an Admin user", { u: "bob", sv: ADMIN_SV }],
] as const;

interface Route {
  GET: (req: Request) => Promise<Response>;
  POST: (req: Request) => Promise<Response>;
}

let root: string;
let restoreEnv: () => void;
let routes: Record<string, Route>;
let taskId: string;

const configPath = () => path.join(root, "data", "config.json");

function request(route: string, claims: Record<string, unknown>, body?: unknown): Request {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600, gen: 0, ...claims })).toString("base64url");
  const sig = crypto.createHmac("sha256", SECRET).update(payload).digest("hex");
  return new Request(`http://box/setup-api/${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { cookie: `clawbox_session=${payload}.${sig}`, origin: "http://box", host: "box", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const BODIES: [string, () => unknown][] = [
  ["harness/mcp", () => ({ enabled: false })],
  ["settings/path-guard", () => ({ enabled: false })],
  ["background-jobs", () => ({ id: "checkIns", enabled: false })],
  ["background-jobs/tasks", () => ({ id: taskId, action: "cancel" })],
];

beforeAll(async () => {
  restoreEnv = saveEnv("CLAWBOX_ROOT", "CLAWBOX_USER", "SESSION_SECRET", "CLAWBOX_TEST_MODE");
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-owner-switches-"));
  process.env.CLAWBOX_ROOT = root;
  process.env.CLAWBOX_USER = "clawbox";
  process.env.SESSION_SECRET = SECRET;
  delete process.env.CLAWBOX_TEST_MODE;
  // config-store captures its root when it is imported, so the routes come after the env.
  routes = {
    "harness/mcp": (await import("@/app/setup-api/harness/mcp/route")) as Route,
    "settings/path-guard": (await import("@/app/setup-api/settings/path-guard/route")) as Route,
    "background-jobs": (await import("@/app/setup-api/background-jobs/route")) as Route,
    "background-jobs/tasks": await import("@/app/setup-api/background-jobs/tasks/route"),
  };
});

afterAll(() => {
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  vi.clearAllMocks();
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify({
    setup_complete: true,
    password_configured: true,
    clawbox_users: [
      { username: "alice", createdAt: "2026-09-27T10:00:00.000Z", sv: USER_SV },
      { username: "bob", createdAt: "2026-09-27T10:00:00.000Z", sv: ADMIN_SV, admin: true },
    ],
  }));
  const tasks = await import("@/lib/background-tasks");
  tasks.resetBackgroundTasksForTests();
  const started = tasks.startBackgroundTask({
    kind: "demo",
    title: "Demo",
    cancellable: true,
    run: (task) => new Promise((_, reject) => task.signal.addEventListener("abort", () => reject(new tasks.BackgroundTaskCancelled()))),
  });
  if (!started.started) throw new Error("not started");
  taskId = started.task.id;
  // The work itself starts a tick later, and only then hears a Cancel.
  await new Promise((resolve) => setImmediate(resolve));
});

describe.each(BODIES)("%s", (route, body) => {
  it.each(OTHERS)("refuses a POST by %s with 403 owner_only and changes nothing", async (_who, claims) => {
    const before = fs.readFileSync(configPath(), "utf-8");
    const res = await routes[route].POST(request(route, claims, body()));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "owner_only" });
    expect(fs.readFileSync(configPath(), "utf-8")).toBe(before);
    for (const change of [h.applyMcp, h.applyPathGuard, h.setJob, h.restartForJob]) expect(change).not.toHaveBeenCalled();
    const { getBackgroundTask } = await import("@/lib/background-tasks");
    expect(getBackgroundTask(taskId)).toMatchObject({ state: "running", cancelRequested: false });
  });

  it("takes the same POST from the owner", async () => {
    expect((await routes[route].POST(request(route, OWNER, body()))).status).toBe(200);
    const config = JSON.parse(fs.readFileSync(configPath(), "utf-8")) as Record<string, unknown>;
    if (route === "harness/mcp") {
      expect(config.clawbox_mcp_enabled).toBe(false);
      expect(h.applyMcp).toHaveBeenCalledWith(false);
    } else if (route === "settings/path-guard") {
      expect(config.clawbox_path_guard_enabled).toBe(false);
      expect(h.applyPathGuard).toHaveBeenCalledWith(false);
    } else if (route === "background-jobs") {
      expect(h.setJob).toHaveBeenCalledWith("checkIns", false);
    } else {
      const { getBackgroundTask } = await import("@/lib/background-tasks");
      await vi.waitFor(() => expect(getBackgroundTask(taskId)?.state).toBe("cancelled"));
    }
  });

  it.each(OTHERS)("still answers a GET by %s", async (_who, claims) => {
    expect((await routes[route].GET(request(route, claims))).status).toBe(200);
  });
});
