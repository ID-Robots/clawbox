/**
 * POST /setup-api/trial/tunnel (TASK-3117, SPEC section 0): the pool agent's
 * hand-over of the named `.clawbox.tech` tunnel the portal's ready answer
 * gave the VM. Inert without trial.env, loopback only, the root-owned file the
 * only authority, and the switch the device heartbeat makes: the credential
 * through named-tunnel.ts, a refused token never stored, the tunnel restarted.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const trial = vi.hoisted(() => ({ isTrialBox: vi.fn(), readTrialBoxTunnelFile: vi.fn() }));
const named = vi.hoisted(() => ({
  isRefusedToken: vi.fn(),
  readNamedTunnelCredential: vi.fn(),
  writeNamedTunnelCredential: vi.fn(),
}));
const heartbeat = vi.hoisted(() => ({ restartTunnelIfRunning: vi.fn() }));
const catchAll = vi.hoisted(() => ({ GET: vi.fn(async () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 })) }));

const store = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/config-store", () => ({
  DATA_DIR: "/nonexistent/data",
  get: vi.fn(async (key: string) => store.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    store.set(key, value);
  }),
  setMany: vi.fn(async (entries: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) store.delete(key);
      else store.set(key, value);
    }
  }),
}));
vi.mock("@/lib/trial", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/trial")>()),
  isTrialBox: trial.isTrialBox,
  readTrialBoxTunnelFile: trial.readTrialBoxTunnelFile,
}));
vi.mock("@/lib/named-tunnel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/named-tunnel")>()),
  ...named,
}));
vi.mock("@/lib/portal-heartbeat", () => heartbeat);
vi.mock("@/app/[...gateway]/route", () => catchAll);

const HOST = "dev-box1.clawbox.tech";
const TOKEN = "eyJhIjoiYmNkZWYiLCJ0IjoiMTIzIn0abcdefghij";

function request(headers: Record<string, string> = { "x-clawbox-peer": "127.0.0.1" }) {
  return new Request("http://127.0.0.1/setup-api/trial/tunnel", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ hostname: HOST }),
  });
}

async function post(req: Request = request()) {
  const { POST } = await import("@/app/setup-api/trial/tunnel/route");
  const res = await POST(req);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  trial.isTrialBox.mockResolvedValue(true);
  trial.readTrialBoxTunnelFile.mockResolvedValue({ kind: "tunnel", hostname: HOST, token: TOKEN });
  named.isRefusedToken.mockResolvedValue(false);
  named.readNamedTunnelCredential.mockResolvedValue(null);
  named.writeNamedTunnelCredential.mockResolvedValue(undefined);
  heartbeat.restartTunnelIfRunning.mockResolvedValue(true);
});

describe("POST /setup-api/trial/tunnel", () => {
  it("answers as before it existed on a box without trial.env", async () => {
    trial.isTrialBox.mockResolvedValue(false);
    await expect(post()).resolves.toEqual({ status: 405, body: null });
    expect(trial.readTrialBoxTunnelFile).not.toHaveBeenCalled();
    const { GET } = await import("@/app/setup-api/trial/tunnel/route");
    const req = new Request("http://127.0.0.1/setup-api/trial/tunnel") as unknown as Parameters<typeof GET>[0];
    expect((await GET(req)).status).toBe(404);
    expect(catchAll.GET).toHaveBeenCalledWith(req);
  });

  it("takes this box's own loopback only", async () => {
    for (const headers of [{}, { "x-clawbox-peer": "192.0.2.7" }, { "x-clawbox-peer": "127.0.0.1", "cf-connecting-ip": "203.0.113.9" }] as Record<string, string>[]) {
      await expect(post(request(headers))).resolves.toEqual({ status: 403, body: { ok: false, code: "loopback_only" } });
    }
    expect(named.writeNamedTunnelCredential).not.toHaveBeenCalled();
  });

  it("takes only a file it trusts", async () => {
    trial.readTrialBoxTunnelFile.mockResolvedValueOnce({ kind: "none" });
    expect((await post()).status).toBe(404);
    trial.readTrialBoxTunnelFile.mockResolvedValueOnce({ kind: "untrusted" });
    expect((await post()).status).toBe(403);
    trial.readTrialBoxTunnelFile.mockResolvedValueOnce({ kind: "invalid" });
    expect((await post()).status).toBe(400);
    expect(named.writeNamedTunnelCredential).not.toHaveBeenCalled();
  });

  it("switches the way the heartbeat does: credential stored, running tunnel restarted", async () => {
    await expect(post()).resolves.toEqual({ status: 200, body: { ok: true, result: "switched" } });
    expect(named.writeNamedTunnelCredential).toHaveBeenCalledWith({ hostname: HOST, token: TOKEN });
    expect(heartbeat.restartTunnelIfRunning).toHaveBeenCalledTimes(1);
  });

  it("leaves a credential it already holds, and never stores a refused token", async () => {
    named.readNamedTunnelCredential.mockResolvedValueOnce({ hostname: HOST, token: TOKEN });
    await expect(post()).resolves.toEqual({ status: 200, body: { ok: true, result: "unchanged" } });
    named.isRefusedToken.mockResolvedValueOnce(true);
    await expect(post()).resolves.toEqual({ status: 409, body: { ok: false, code: "token_refused" } });
    expect(named.writeNamedTunnelCredential).not.toHaveBeenCalled();
    expect(heartbeat.restartTunnelIfRunning).not.toHaveBeenCalled();
  });

  it("does not call a switch whose tunnel restart failed done: retryable, and restarted on the next hand-over", async () => {
    heartbeat.restartTunnelIfRunning.mockResolvedValueOnce(false);
    await expect(post()).resolves.toEqual({ status: 503, body: { ok: false, code: "restart_failed" } });
    expect(named.writeNamedTunnelCredential).toHaveBeenCalledTimes(1);
    // The same credential again, now on file: the restart is tried again, not "unchanged".
    named.readNamedTunnelCredential.mockResolvedValue({ hostname: HOST, token: TOKEN });
    await expect(post()).resolves.toEqual({ status: 200, body: { ok: true, result: "switched" } });
    expect(named.writeNamedTunnelCredential).toHaveBeenCalledTimes(1);
    expect(heartbeat.restartTunnelIfRunning).toHaveBeenCalledTimes(2);
    // Done: a third hand-over changes nothing.
    await expect(post()).resolves.toEqual({ status: 200, body: { ok: true, result: "unchanged" } });
    expect(heartbeat.restartTunnelIfRunning).toHaveBeenCalledTimes(2);
  });

  it("writes the restart intent before the credential: a failed intent write leaves the old credential", async () => {
    const { set } = await import("@/lib/config-store");
    vi.mocked(set).mockRejectedValueOnce(new Error("EROFS"));
    await expect(post()).resolves.toEqual({ status: 500, body: { ok: false, code: "store_failed" } });
    expect(named.writeNamedTunnelCredential).not.toHaveBeenCalled();
    expect(heartbeat.restartTunnelIfRunning).not.toHaveBeenCalled();
    // The retry writes both and restarts the tunnel.
    await expect(post()).resolves.toEqual({ status: 200, body: { ok: true, result: "switched" } });
    expect(named.writeNamedTunnelCredential).toHaveBeenCalledTimes(1);
    expect(heartbeat.restartTunnelIfRunning).toHaveBeenCalledTimes(1);
  });
});
