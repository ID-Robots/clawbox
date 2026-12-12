/**
 * POST /setup-api/trial/apply (TASK-3117): the pool agent's hand-over of a
 * claim. Inert on a box without trial.env, loopback only, the root-owned claim
 * file the only authority, ClawBox AI started as the device-code poll's own
 * sign-in task, all inside the 3 s the owner waits.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => new Map<string, unknown>());
const storeState = vi.hoisted(() => ({ unreadable: false }));
const trial = vi.hoisted(() => ({ isTrialBox: vi.fn(), readTrialClaimFile: vi.fn() }));
const configure = vi.hoisted(() => ({ POST: vi.fn() }));
const tasks = vi.hoisted(() => ({ startProviderSignInTask: vi.fn(), runningProviderAuthTask: vi.fn() }));
const harness = vi.hoisted(() => ({ getActiveHarness: vi.fn() }));
const hermes = vi.hoisted(() => ({ applyClawaiToHermes: vi.fn() }));
const defaults = vi.hoisted(() => ({ runTrialClaimDefaults: vi.fn(), prepareTrialDefaults: vi.fn(), connectTrialClawkeep: vi.fn(), clawkeepUnpairMark: vi.fn() }));

vi.mock("@/lib/config-store", () => ({
  // An unreadable store: get() forgives it as empty, getKnown() says so.
  get: vi.fn(async (key: string) => (storeState.unreadable ? undefined : store.get(key))),
  getKnown: vi.fn(async (key: string) => (storeState.unreadable ? { value: undefined, known: false } : { value: store.get(key), known: true })),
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
import { parseTrialClaim } from "@/lib/trial";

vi.mock("@/lib/trial", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/trial")>()),
  isTrialBox: trial.isTrialBox,
  readTrialClaimFile: trial.readTrialClaimFile,
}));
vi.mock("@/app/setup-api/ai-models/configure/route", () => configure);
vi.mock("@/lib/provider-auth-tasks", () => tasks);
vi.mock("@/lib/harness", () => harness);
vi.mock("@/lib/hermes-clawai", () => hermes);
vi.mock("@/lib/trial-defaults", () => defaults);
const prep = vi.hoisted(() => ({
  saveOpenclawApiKey: vi.fn(),
  readGatewayProviderAuth: vi.fn(),
  deepseekPluginOnDisk: vi.fn(),
  installDeepseekProviderPlugin: vi.fn(),
  restartGateway: vi.fn(),
  gatewayIsAbsent: vi.fn(() => false),
}));
vi.mock("@/lib/openclaw-auth-ops", () => ({ saveOpenclawApiKey: prep.saveOpenclawApiKey }));
vi.mock("@/lib/openclaw-auth-store", () => ({ readGatewayProviderAuth: prep.readGatewayProviderAuth }));
vi.mock("@/lib/openclaw-deepseek-plugin", () => ({
  deepseekPluginOnDisk: prep.deepseekPluginOnDisk,
  installDeepseekProviderPlugin: prep.installDeepseekProviderPlugin,
}));
vi.mock("@/lib/openclaw-config", () => ({
  OPENCLAW_HOME: "/home/clawbox/.openclaw",
  gatewayIsAbsent: prep.gatewayIsAbsent,
  openclawSkillsAgentArgs: vi.fn(async () => []),
  restartGateway: prep.restartGateway,
}));
const catchAll = vi.hoisted(() => ({ GET: vi.fn(async () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 })) }));
vi.mock("@/app/[...gateway]/route", () => catchAll);

const NOW = Date.now();
const TOKEN = "k".repeat(43);
const CLAWAI = "claw_abcdefghijklmnop";
const CLAWKEEP = "claw_trialclawkeepplaceholder01";

function claim(extra: Record<string, unknown> = {}) {
  return {
    claimId: "claim_1",
    journeyId: "journey_1",
    loginToken: TOKEN,
    loginTokenExpiresAt: new Date(NOW + 15 * 60_000).toISOString(),
    portalUrl: "https://portal.example",
    clawaiToken: CLAWAI,
    clawaiTier: "pro",
    ...extra,
  };
}

function request(headers: Record<string, string> = { "x-clawbox-peer": "127.0.0.1" }, body?: unknown) {
  return new Request("http://127.0.0.1/setup-api/trial/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function apply(req: Request = request(undefined, { claimId: "claim_1" })) {
  const mod = await import("@/app/setup-api/trial/apply/route");
  const res = await mod.POST(req);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

beforeEach(() => {
  store.clear();
  storeState.unreadable = false;
  vi.clearAllMocks();
  trial.isTrialBox.mockResolvedValue(true);
  trial.readTrialClaimFile.mockResolvedValue({ kind: "claim", claim: claim() });
  harness.getActiveHarness.mockResolvedValue("openclaw");
  tasks.startProviderSignInTask.mockReturnValue({ ok: true, started: true, task: { id: "task-1" } });
  configure.POST.mockResolvedValue(new Response(JSON.stringify({ success: true, gatewayRestarting: true }), { status: 200 }));
  defaults.connectTrialClawkeep.mockResolvedValue("none");
  defaults.clawkeepUnpairMark.mockReturnValue(7);
  tasks.runningProviderAuthTask.mockReturnValue(null);
});

describe("POST /setup-api/trial/apply", () => {
  it("answers as before it existed on a box without trial.env", async () => {
    trial.isTrialBox.mockResolvedValue(false);
    // Next's bare 405, as for a POST to any path only the GET catch-all answered.
    await expect(apply()).resolves.toEqual({ status: 405, body: null });
    expect(trial.readTrialClaimFile).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
    expect(tasks.startProviderSignInTask).not.toHaveBeenCalled();
    expect(defaults.runTrialClaimDefaults).not.toHaveBeenCalled();
    expect(defaults.connectTrialClawkeep).not.toHaveBeenCalled();
  });

  it("answers a GET through the catch-all, as before it existed", async () => {
    const { GET } = await import("@/app/setup-api/trial/apply/route");
    const req = new Request("http://127.0.0.1/setup-api/trial/apply") as unknown as Parameters<typeof GET>[0];
    const res = await GET(req);
    expect(res.status).toBe(404);
    expect(catchAll.GET).toHaveBeenCalledWith(req);
  });

  it("takes this box's own loopback only, never the tunnel or a LAN peer", async () => {
    const refused: Record<string, string>[] = [
      {},
      { "x-clawbox-peer": "192.0.2.7" },
      { "x-clawbox-peer": "127.0.0.1", "cf-connecting-ip": "203.0.113.9" },
    ];
    for (const headers of refused) {
      await expect(apply(request(headers))).resolves.toEqual({ status: 403, body: { ok: false, code: "loopback_only" } });
    }
    expect(store.size).toBe(0);
    await expect(apply(request({ "x-clawbox-peer": "::1" }))).resolves.toMatchObject({ status: 200 });
  });

  it("applies only a claim file it trusts", async () => {
    trial.readTrialClaimFile.mockResolvedValueOnce({ kind: "none" });
    await expect(apply()).resolves.toEqual({ status: 404, body: { ok: false, code: "no_claim" } });
    trial.readTrialClaimFile.mockResolvedValueOnce({ kind: "untrusted" });
    await expect(apply()).resolves.toEqual({ status: 403, body: { ok: false, code: "untrusted_claim" } });
    trial.readTrialClaimFile.mockResolvedValueOnce({ kind: "invalid" });
    await expect(apply()).resolves.toEqual({ status: 400, body: { ok: false, code: "invalid_claim" } });
    await expect(apply(request(undefined, { claimId: "claim_other" }))).resolves.toEqual({ status: 409, body: { ok: false, code: "claim_mismatch" } });
    expect(store.size).toBe(0);
  });

  it("stores the claim and starts ClawBox AI in the background, inside the owner's 3 s", async () => {
    const started = Date.now();
    const { status, body } = await apply();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, claimId: "claim_1", already: false, clawai: "started" });
    expect(body.appliedMs).toBeLessThan(3000);
    expect(store.get("trial")).toMatchObject({ claimId: "claim_1", journeyId: "journey_1" });
    expect(store.get("trial_password_pending")).toBe(true);
    expect(JSON.stringify([...store.entries()])).not.toContain(TOKEN);

    // Started, not awaited: the configure (and its gateway restart) runs in the task.
    expect(configure.POST).not.toHaveBeenCalled();
    expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(1);
    const spec = tasks.startProviderSignInTask.mock.calls[0][0];
    expect(spec).toMatchObject({ provider: "clawai", label: "ClawBox AI", ask: { trialClaim: "claim_1" } });

    // The task's save is the poll's: the configure route, as a subscription.
    await expect(spec.save({ id: "task-1" })).resolves.toMatchObject({ ok: true, body: { success: true } });
    const sent = configure.POST.mock.calls[0][0] as Request;
    expect(new URL(sent.url).pathname).toBe("/setup-api/ai-models/configure");
    expect(await sent.json()).toEqual({ scope: "primary", provider: "clawai", apiKey: CLAWAI, authMode: "subscription", clawaiTier: "pro" });
  });

  it("starts the trial's claim defaults once the sign-in task ended well, never holding the task for them (TASK-3374)", async () => {
    await apply();
    const spec = tasks.startProviderSignInTask.mock.calls[0][0];
    expect(defaults.runTrialClaimDefaults).not.toHaveBeenCalled();
    // Never awaited: a defaults run that never settles still lets the task end.
    defaults.runTrialClaimDefaults.mockReturnValue(new Promise(() => {}));
    expect(spec.onEnd({ ok: true, result: { success: true } })).toBeUndefined();
    expect(defaults.runTrialClaimDefaults).toHaveBeenCalledWith(CLAWAI);
    // A sign-in that failed has no ClawBox AI to set anything up on.
    defaults.runTrialClaimDefaults.mockClear();
    spec.onEnd({ ok: false, error: "nope" });
    expect(defaults.runTrialClaimDefaults).not.toHaveBeenCalled();
  });

  it("connects ClawKeep on the claim's own token before ClawBox AI's save starts, and says so (TASK-3381)", async () => {
    const withClawkeep = claim({ clawkeepToken: CLAWKEEP });
    trial.readTrialClaimFile.mockResolvedValue({ kind: "claim", claim: withClawkeep });
    defaults.connectTrialClawkeep.mockResolvedValue("connected");
    await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, clawai: "started", clawkeep: "connected" } });
    expect(defaults.connectTrialClawkeep).toHaveBeenCalledWith(withClawkeep);
    expect(defaults.connectTrialClawkeep.mock.invocationCallOrder[0]).toBeLessThan(tasks.startProviderSignInTask.mock.invocationCallOrder[0]);
    // Never in the trial record.
    expect(JSON.stringify([...store.entries()])).not.toContain(CLAWKEEP);

    // After the save — which unpairs ClawKeep when a previous ClawBox AI token
    // differs — it is connected again, whatever the save's end, never awaited.
    const spec = tasks.startProviderSignInTask.mock.calls[0][0];
    defaults.connectTrialClawkeep.mockReturnValueOnce(new Promise(() => {}));
    expect(spec.onEnd({ ok: false, error: "nope" })).toBeUndefined();
    expect(defaults.connectTrialClawkeep).toHaveBeenCalledTimes(2);
    // The pairing only: the schedule is the apply's, and an owner's switch-off since stays;
    // and only after the save's own account-switch unpair since the task started.
    expect(defaults.connectTrialClawkeep).toHaveBeenLastCalledWith(withClawkeep, { pairingOnly: true, afterAccountSwitchSince: 7 });

    // The same claim again: asked again (it changes nothing twice) and answered;
    // the sign-in that ended not ok is started again.
    await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, already: true, clawai: "started", clawkeep: "connected" } });
    expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(2);
  });

  it("applies the claim when ClawKeep could not be connected, and without the field (TASK-3381)", async () => {
    defaults.connectTrialClawkeep.mockResolvedValueOnce("failed");
    await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, already: false, clawai: "started", clawkeep: "failed" } });
    expect(store.get("trial")).toMatchObject({ claimId: "claim_1" });
    store.clear();
    await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, clawkeep: "none" } });
  });

  it("names a configure that failed as the task's failure", async () => {
    await apply();
    configure.POST.mockResolvedValueOnce(new Response(JSON.stringify({ error: "nope" }), { status: 500 }));
    const spec = tasks.startProviderSignInTask.mock.calls[0][0];
    await expect(spec.save({ id: "task-1" })).resolves.toMatchObject({ ok: false, httpStatus: 500 });
  });

  it("sets ClawBox AI up through Hermes' own apply on a Hermes box", async () => {
    harness.getActiveHarness.mockResolvedValue("hermes");
    await apply();
    const spec = tasks.startProviderSignInTask.mock.calls[0][0];
    await expect(spec.save({ id: "task-1" })).resolves.toMatchObject({ ok: true });
    expect(hermes.applyClawaiToHermes).toHaveBeenCalledWith(CLAWAI, expect.anything());
    expect(configure.POST).not.toHaveBeenCalled();
  });

  it("applies a claim without ClawBox AI, and one while another provider change runs", async () => {
    trial.readTrialClaimFile.mockResolvedValueOnce({ kind: "claim", claim: claim({ clawaiToken: undefined, clawaiTier: undefined }) });
    await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, clawai: "none" } });
    expect(tasks.startProviderSignInTask).not.toHaveBeenCalled();

    expect(store.has("trial_clawai_pending")).toBe(false);
  });

  it("queues ClawBox AI behind another provider change and starts it once that has ended", async () => {
    vi.useFakeTimers();
    try {
      tasks.startProviderSignInTask.mockReturnValueOnce({ ok: false, running: { id: "other" } });
      tasks.runningProviderAuthTask.mockReturnValue({ id: "other" });
      await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, clawai: "queued" } });
      expect(store.get("trial_clawai_pending")).toBe("claim_1");
      // What claimClawaiState (src/lib/trial-clawai-state.ts) answers "starting" on.
      const queued = Symbol.for("clawbox.trial.clawaiQueued");
      expect((globalThis as unknown as Record<symbol, unknown>)[queued]).toBe("claim_1");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(1);
      tasks.runningProviderAuthTask.mockReturnValue(null);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(2);
      expect(tasks.startProviderSignInTask.mock.calls[1][0]).toMatchObject({ provider: "clawai", ask: { trialClaim: "claim_1" } });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(2);
      expect((globalThis as unknown as Record<symbol, unknown>)[queued]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts the sign-in once on a replay after another provider change outlasted the 15 min queue", async () => {
    // The file read as the box reads it: the claim's 15 min login link has expired by the replay.
    trial.readTrialClaimFile.mockImplementation(async (_dir?: string, now = Date.now()) => {
      const parsed = parseTrialClaim(claim(), now);
      return parsed ? { kind: "claim", claim: parsed } : { kind: "invalid" };
    });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      tasks.startProviderSignInTask.mockReturnValue({ ok: false, running: { id: "other" } });
      tasks.runningProviderAuthTask.mockReturnValue({ id: "other" });
      await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, clawai: "queued" } });
      const queued = Symbol.for("clawbox.trial.clawaiQueued");
      // The other change holds the box past the queue's 15 min: the queue gives up, nothing started, still owed.
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      expect((globalThis as unknown as Record<symbol, unknown>)[queued]).toBeUndefined();
      expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(1);
      expect(store.get("trial_clawai_pending")).toBe("claim_1");
      // The agent's replay (it kept the claim file) queues the sign-in again while the box is still held.
      await expect(apply(request(undefined, { claimId: "claim_1", clawaiOnly: true }))).resolves.toMatchObject({ status: 200, body: { ok: true, already: true, clawai: "queued" } });
      expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(2);
      expect((globalThis as unknown as Record<symbol, unknown>)[queued]).toBe("claim_1");
      // The other change ends: the sign-in starts, once.
      tasks.runningProviderAuthTask.mockReturnValue(null);
      tasks.startProviderSignInTask.mockReturnValue({ ok: true, started: true, task: { id: "task-1" } });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(3);
      expect(tasks.startProviderSignInTask.mock.calls[2][0]).toMatchObject({ provider: "clawai", ask: { trialClaim: "claim_1" } });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(3);
      expect(tasks.startProviderSignInTask.mock.results.filter((r) => (r.value as { ok: boolean }).ok)).toHaveLength(1);
      expect((globalThis as unknown as Record<symbol, unknown>)[queued]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts ClawBox AI on a replay of the claim until its sign-in ran to its end", async () => {
    await apply();
    expect(store.get("trial_clawai_pending")).toBe("claim_1");
    // The server stopped before the task ran, or it is still running: asked again (one task per ask).
    await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, already: true, clawai: "started" } });
    expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(2);
    tasks.startProviderSignInTask.mock.calls[0][0].onEnd({ ok: true, result: { success: true } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.has("trial_clawai_pending")).toBe(false);
    await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, already: true, clawai: "none" } });
    expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(2);
  });

  it("answers the same claim again without doing it twice, and refuses another", async () => {
    await apply();
    tasks.startProviderSignInTask.mock.calls[0][0].onEnd({ ok: true, result: { success: true } });
    await new Promise((resolve) => setImmediate(resolve));
    await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, already: true, clawai: "none" } });
    expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(1);
    trial.readTrialClaimFile.mockResolvedValueOnce({ kind: "claim", claim: claim({ claimId: "claim_2" }) });
    await expect(apply(request())).resolves.toEqual({ status: 409, body: { ok: false, code: "already_claimed" } });
  });

  it("(b) starts the claim's ClawBox AI sign-in again on a replay after it ended not ok", async () => {
    await apply();
    tasks.startProviderSignInTask.mock.calls[0][0].onEnd({ ok: false, error: "ClawBox AI could not be set up on this box." });
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.get("trial_clawai_pending")).toBe("claim_1");
    // A store that cannot be read is asked again (the agent keeps its file), never read as "no claim".
    storeState.unreadable = true;
    await expect(apply()).resolves.toEqual({ status: 503, body: { ok: false, code: "claim_state_unknown" } });
    storeState.unreadable = false;
    await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, already: true, clawai: "started" } });
    expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(2);
    expect(tasks.startProviderSignInTask.mock.calls[1][0]).toMatchObject({ provider: "clawai", ask: { trialClaim: "claim_1" } });
  });

  it("(c) gives the sign-in up 30 min after the claim: pending cleared, `none` for the agent", async () => {
    // The file read as the box reads it: the claim's 15 min login link has expired by the replays.
    trial.readTrialClaimFile.mockImplementation(async (_dir?: string, now = Date.now()) => {
      const parsed = parseTrialClaim(claim(), now);
      return parsed ? { kind: "claim", claim: parsed } : { kind: "invalid" };
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(NOW);
      await apply();
      tasks.startProviderSignInTask.mock.calls[0][0].onEnd({ ok: false, error: "nope" });
      await new Promise((resolve) => setImmediate(resolve));
      vi.setSystemTime(NOW + 20 * 60_000);
      await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, already: true, clawai: "started" } });
      // Past the time, a sign-in still running is waited for; the replay after it gives up.
      vi.setSystemTime(NOW + 31 * 60_000);
      tasks.runningProviderAuthTask.mockReturnValueOnce({ id: "task-2" });
      await expect(apply()).resolves.toMatchObject({ status: 200, body: { clawai: "started" } });
      await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, already: true, clawai: "none" } });
      expect(store.has("trial_clawai_pending")).toBe(false);
      expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
    // What the visitor reads then: src/tests/unit/coding-agent-provider.test.ts "(c)".
  });

  it("leaves ClawKeep as the owner has it on the agent's ClawBox AI replay, and still starts a failed sign-in again", async () => {
    const withClawkeep = claim({ clawkeepToken: CLAWKEEP });
    trial.readTrialClaimFile.mockResolvedValue({ kind: "claim", claim: withClawkeep });
    defaults.connectTrialClawkeep.mockResolvedValue("connected");
    const replay = () => apply(request(undefined, { claimId: "claim_1", clawaiOnly: true }));
    // A claim not applied yet is a first apply, flag or not: ClawKeep connected.
    await expect(replay()).resolves.toMatchObject({ status: 200, body: { ok: true, already: false, clawai: "started", clawkeep: "connected" } });
    expect(defaults.connectTrialClawkeep).toHaveBeenCalledWith(withClawkeep);
    tasks.startProviderSignInTask.mock.calls[0][0].onEnd({ ok: false, error: "nope" });
    await new Promise((resolve) => setImmediate(resolve));
    defaults.connectTrialClawkeep.mockClear();

    // The owner unpaired ClawKeep or switched auto-backup off since: the replay does not connect it again.
    await expect(replay()).resolves.toMatchObject({ status: 200, body: { ok: true, already: true, clawai: "started", clawkeep: "none" } });
    expect(defaults.connectTrialClawkeep).not.toHaveBeenCalled();
    expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(2);

    // An apply without the flag still connects it.
    await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, already: true, clawkeep: "connected" } });
    expect(defaults.connectTrialClawkeep).toHaveBeenCalledTimes(1);
    expect(defaults.connectTrialClawkeep).toHaveBeenCalledWith(withClawkeep);
  });

  it("(e) never starts a sign-in that completed again, also when the server stopped before its end was written", async () => {
    await apply();
    // The save answered ok (it stored the claim's token); the task's end never ran.
    store.set("clawai_token", CLAWAI);
    await tasks.startProviderSignInTask.mock.calls[0][0].save();
    expect(store.has("trial_clawai_pending")).toBe(false);
    await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, already: true, clawai: "none" } });
    await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, already: true, clawai: "none" } });
    expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(1);

    // Nor over a token the owner signed in with after the claim's sign-in failed.
    store.set("trial_clawai_pending", "claim_1");
    store.set("clawai_token", "claw_ownersowntoken01");
    await expect(apply()).resolves.toMatchObject({ status: 200, body: { clawai: "none" } });
    expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(1);
  });

  it("starts the sign-in again when its save stored the claim's token and then failed", async () => {
    await apply();
    // The configure route wrote the token, then its openclaw.json commit failed.
    store.set("clawai_token", CLAWAI);
    configure.POST.mockResolvedValueOnce(new Response(JSON.stringify({ error: "commit failed" }), { status: 500 }));
    await expect(tasks.startProviderSignInTask.mock.calls[0][0].save()).resolves.toMatchObject({ ok: false });
    tasks.startProviderSignInTask.mock.calls[0][0].onEnd({ ok: false, error: "ClawBox AI could not be set up on this box." });
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.get("trial_clawai_pending")).toBe("claim_1");
    await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, already: true, clawai: "started" } });
    expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(2);
    expect(store.get("clawai_token")).toBe(CLAWAI);
  });

  it("does not start a queued sign-in over a token the owner saved while it waited", async () => {
    vi.useFakeTimers();
    try {
      tasks.startProviderSignInTask.mockReturnValueOnce({ ok: false, running: { id: "other" } });
      tasks.runningProviderAuthTask.mockReturnValue({ id: "other" });
      await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, clawai: "queued" } });
      // The owner's own ClawBox AI sign-in ends; the trial's pending key is still set.
      store.set("clawai_token", "claw_ownersowntoken01");
      tasks.runningProviderAuthTask.mockReturnValue(null);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(1);
      expect((globalThis as unknown as Record<symbol, unknown>)[Symbol.for("clawbox.trial.clawaiQueued")]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start a queued sign-in when the queue's last wait ended past its deadline", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      tasks.startProviderSignInTask.mockReturnValueOnce({ ok: false, running: { id: "other" } });
      tasks.runningProviderAuthTask.mockReturnValue({ id: "other" });
      await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, clawai: "queued" } });
      // The other change ends after the queue's last look before its 15 min limit.
      await vi.advanceTimersByTimeAsync(15 * 60_000 - 1_000);
      tasks.runningProviderAuthTask.mockReturnValue(null);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(tasks.startProviderSignInTask).toHaveBeenCalledTimes(1);
      expect((globalThis as unknown as Record<symbol, unknown>)[Symbol.for("clawbox.trial.clawaiQueued")]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stores the time it read the claim at, so a replay still reads a claim whose login link expired meanwhile", async () => {
    const expiresAt = NOW + 15 * 60_000;
    trial.readTrialClaimFile.mockImplementation(async (_dir?: string, now = Date.now()) => {
      const parsed = parseTrialClaim(claim({ loginTokenExpiresAt: new Date(expiresAt).toISOString() }), now);
      // The first read takes until just past the login link's expiry (a busy box, the trial lock).
      if (Date.now() < expiresAt) vi.setSystemTime(expiresAt + 5);
      return parsed ? { kind: "claim", claim: parsed } : { kind: "invalid" };
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(expiresAt - 5);
      await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, already: false } });
      tasks.startProviderSignInTask.mock.calls[0][0].onEnd({ ok: false, error: "nope" });
      await new Promise((resolve) => setImmediate(resolve));
      await expect(apply()).resolves.toMatchObject({ status: 200, body: { ok: true, already: true, clawai: "started" } });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("POST /setup-api/trial/apply {prepare: true}", () => {
  const prepare = (headers?: Record<string, string>) => apply(request(headers, { prepare: true }));

  beforeEach(() => {
    prep.deepseekPluginOnDisk.mockResolvedValue(false);
    prep.installDeepseekProviderPlugin.mockResolvedValue({ installed: "clawhub:@openclaw/deepseek-provider@2026.12.2", failures: [] });
    prep.readGatewayProviderAuth.mockReturnValue({ kind: "no-store" });
    prep.saveOpenclawApiKey.mockResolvedValue({ via: "cli", profileId: "deepseek:default" });
    prep.restartGateway.mockResolvedValue(undefined);
    prep.gatewayIsAbsent.mockReturnValue(false);
    defaults.prepareTrialDefaults.mockResolvedValue({ memory: "prepared" });
  });

  it("prepares Memory Shard's cloud embedder and empty index with the pool's placeholder key, after ClawBox AI (TASK-3378)", async () => {
    await expect(prepare()).resolves.toMatchObject({ status: 200, body: { ok: true, prepared: "prepared", memory: "prepared" } });
    expect(defaults.prepareTrialDefaults).toHaveBeenCalledWith(prep.saveOpenclawApiKey.mock.calls[0][2]);
    expect(prep.saveOpenclawApiKey.mock.invocationCallOrder[0]).toBeLessThan(defaults.prepareTrialDefaults.mock.invocationCallOrder[0]);
    expect(defaults.prepareTrialDefaults.mock.calls[0][0]).not.toBe(CLAWAI);

    defaults.prepareTrialDefaults.mockRejectedValueOnce(new Error("the memory index could not be cleared"));
    await expect(prepare()).resolves.toEqual({ status: 500, body: { ok: false, code: "prepare_failed" } });
  });

  it("installs the provider plugin and holds deepseek:default before any claim, so the claim swaps only the token", async () => {
    await expect(prepare()).resolves.toMatchObject({ status: 200, body: { ok: true, prepared: "prepared" } });
    expect(prep.installDeepseekProviderPlugin).toHaveBeenCalledTimes(1);
    // A placeholder in the shape of a ClawBox AI token, never a claim's: no claim is read.
    expect(prep.saveOpenclawApiKey).toHaveBeenCalledWith("deepseek", "deepseek:default", expect.stringMatching(/^claw_/), undefined);
    expect(prep.saveOpenclawApiKey.mock.calls[0][2]).not.toBe(CLAWAI);
    expect(trial.readTrialClaimFile).not.toHaveBeenCalled();
    expect(prep.restartGateway).not.toHaveBeenCalled();
    expect(tasks.startProviderSignInTask).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it("does nothing more on a box already prepared, and restarts for a plugin installed beside a held profile", async () => {
    prep.deepseekPluginOnDisk.mockResolvedValue(true);
    prep.readGatewayProviderAuth.mockReturnValue({ kind: "present", profiles: [{ profileId: "deepseek:default" }] });
    await expect(prepare()).resolves.toMatchObject({ status: 200, body: { ok: true, prepared: "already" } });
    expect(prep.installDeepseekProviderPlugin).not.toHaveBeenCalled();
    expect(prep.saveOpenclawApiKey).not.toHaveBeenCalled();
    expect(prep.restartGateway).not.toHaveBeenCalled();

    prep.deepseekPluginOnDisk.mockResolvedValue(false);
    await expect(prepare()).resolves.toMatchObject({ status: 200, body: { ok: true, prepared: "prepared" } });
    expect(prep.saveOpenclawApiKey).not.toHaveBeenCalled();
    expect(prep.restartGateway).toHaveBeenCalledTimes(1);
  });

  it("restarts the gateway again for a plugin installed by a prepare whose restart failed", async () => {
    prep.readGatewayProviderAuth.mockReturnValue({ kind: "present", profiles: [{ profileId: "deepseek:default" }] });
    prep.restartGateway.mockRejectedValueOnce(new Error("gateway did not come back"));
    await expect(prepare()).resolves.toEqual({ status: 500, body: { ok: false, code: "prepare_failed" } });
    // The plugin is on disk now; the restart is still owed.
    prep.deepseekPluginOnDisk.mockResolvedValue(true);
    await expect(prepare()).resolves.toMatchObject({ status: 200, body: { ok: true, prepared: "prepared" } });
    expect(prep.restartGateway).toHaveBeenCalledTimes(2);
    await expect(prepare()).resolves.toMatchObject({ status: 200, body: { ok: true, prepared: "already" } });
    expect(prep.restartGateway).toHaveBeenCalledTimes(2);
  });

  it("leaves a claimed box, a Hermes box and a box without a gateway alone", async () => {
    await apply();
    // The claim's ids, so an agent without its marker reports this claim and polls for no other.
    await expect(prepare()).resolves.toMatchObject({ status: 200, body: { ok: true, prepared: "claimed", claimId: "claim_1", journeyId: "journey_1", claimedAt: expect.any(String) } });
    store.clear();
    harness.getActiveHarness.mockResolvedValue("hermes");
    await expect(prepare()).resolves.toMatchObject({ status: 200, body: { ok: true, prepared: "skipped" } });
    harness.getActiveHarness.mockResolvedValue("openclaw");
    prep.gatewayIsAbsent.mockReturnValue(true);
    await expect(prepare()).resolves.toMatchObject({ status: 200, body: { ok: true, prepared: "skipped" } });
    expect(prep.installDeepseekProviderPlugin).not.toHaveBeenCalled();
    expect(prep.saveOpenclawApiKey).not.toHaveBeenCalled();
    expect(defaults.prepareTrialDefaults).not.toHaveBeenCalled();
  });

  it("answers a retryable claim_state_unknown, and does nothing else, while the store cannot be read", async () => {
    await apply();
    storeState.unreadable = true;
    for (const harnessName of ["openclaw", "hermes"]) {
      harness.getActiveHarness.mockResolvedValue(harnessName);
      await expect(prepare()).resolves.toEqual({ status: 503, body: { ok: false, code: "claim_state_unknown" } });
    }
    expect(prep.deepseekPluginOnDisk).not.toHaveBeenCalled();
    expect(prep.installDeepseekProviderPlugin).not.toHaveBeenCalled();
    expect(prep.saveOpenclawApiKey).not.toHaveBeenCalled();
    expect(defaults.prepareTrialDefaults).not.toHaveBeenCalled();
    // Readable again: the held claim is reported.
    storeState.unreadable = false;
    await expect(prepare()).resolves.toMatchObject({ status: 200, body: { ok: true, prepared: "claimed", claimId: "claim_1", journeyId: "journey_1" } });
  });

  it("answers a failure, and is the loopback's alone and absent without trial.env, like the apply", async () => {
    prep.installDeepseekProviderPlugin.mockResolvedValue({ installed: null, failures: ["clawhub: timeout"] });
    await expect(prepare()).resolves.toEqual({ status: 500, body: { ok: false, code: "prepare_failed" } });
    expect(prep.saveOpenclawApiKey).not.toHaveBeenCalled();

    await expect(prepare({ "x-clawbox-peer": "127.0.0.1", "cf-connecting-ip": "203.0.113.9" })).resolves.toMatchObject({ status: 403 });
    trial.isTrialBox.mockResolvedValue(false);
    await expect(prepare()).resolves.toEqual({ status: 405, body: null });
    expect(prep.installDeepseekProviderPlugin).toHaveBeenCalledTimes(1);
    expect(defaults.prepareTrialDefaults).not.toHaveBeenCalled();
  });
});
