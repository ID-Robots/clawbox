import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// A plain .mjs program run by root on a trial VM (TASK-3117). Nothing runs on
// import: scripts/trial/pool-agent.mjs guards main() on argv[1].
import {
  DEFAULTS,
  PORTAL,
  backoffMs,
  parseClaim,
  readConfig,
  readTunnelUrl,
  runAgent,
  validTunnelUrl,
} from "../../../scripts/trial/pool-agent.mjs";

const SECRET = "pool-secret-0123456789abcdef";
const LOGIN_TOKEN = "L".repeat(43);
const CLAWAI_TOKEN = "claw_abcdefghijklmnop";
const PORTAL_URL = "https://portal.example";
const TUNNEL = "https://quiet-river-1234.trycloudflare.com";
const NOW = Date.parse("2026-12-05T12:00:00Z");

function validClaim(extra: Record<string, unknown> = {}) {
  return {
    claimId: "claim_123456789",
    journeyId: "journey_abcdefgh",
    loginToken: LOGIN_TOKEN,
    loginTokenExpiresAt: new Date(NOW + 10 * 60_000).toISOString(),
    owner: { name: "  Ada  ", email: "ada@example.com" },
    clawaiToken: CLAWAI_TOKEN,
    clawaiTier: "flash",
    ...extra,
  };
}

describe("readConfig", () => {
  it("needs the bearer and the VM id, and defaults the portal", () => {
    expect(readConfig({}).ok).toBe(false);
    expect(readConfig({ CLAWBOX_TRIAL_SECRET: SECRET }).ok).toBe(false);
    expect(readConfig({ CLAWBOX_TRIAL_SECRET: SECRET, CLAWBOX_TRIAL_VM_ID: "bad id" }).ok).toBe(false);
    expect(readConfig({ CLAWBOX_TRIAL_SECRET: "a b", CLAWBOX_TRIAL_VM_ID: "vm1" }).ok).toBe(false);
    expect(readConfig({ CLAWBOX_TRIAL_SECRET: SECRET, CLAWBOX_TRIAL_VM_ID: "vm-1" })).toEqual({
      ok: true,
      config: { secret: SECRET, vmId: "vm-1", portalUrl: DEFAULTS.portalUrl },
    });
  });

  it("takes an https portal only, without a trailing slash", () => {
    const base = { CLAWBOX_TRIAL_SECRET: SECRET, CLAWBOX_TRIAL_VM_ID: "vm1" };
    expect(readConfig({ ...base, CLAWBOX_TRIAL_PORTAL_URL: "http://portal.example" }).ok).toBe(false);
    expect(readConfig({ ...base, CLAWBOX_TRIAL_PORTAL_URL: "https://u:p@portal.example" }).ok).toBe(false);
    expect(readConfig({ ...base, CLAWBOX_TRIAL_PORTAL_URL: "not a url" }).ok).toBe(false);
    expect(readConfig({ ...base, CLAWBOX_TRIAL_PORTAL_URL: "https://portal.example/base/" }))
      .toMatchObject({ ok: true, config: { portalUrl: "https://portal.example/base" } });
  });
});

describe("validTunnelUrl", () => {
  it("accepts a quick or named tunnel origin and nothing else", () => {
    expect(validTunnelUrl(TUNNEL)).toBe(true);
    expect(validTunnelUrl("https://box-1.clawbox.tech")).toBe(true);
    for (const bad of [
      "http://quiet-river.trycloudflare.com",
      "https://quiet-river.trycloudflare.com/",
      "https://quiet-river.trycloudflare.com/login",
      "https://a.b.trycloudflare.com",
      "https://evil.example",
      "https://-x.trycloudflare.com",
      "https://Quiet.trycloudflare.com",
      "root:x:0:0:root:/root:/bin/bash",
      "",
      null,
    ]) {
      expect(validTunnelUrl(bad), String(bad)).toBe(false);
    }
  });
});

describe("backoffMs", () => {
  it("grows from the base and stays under the cap", () => {
    const mid = { random: () => 1 };
    expect(backoffMs(1, mid)).toBe(1000);
    expect(backoffMs(3, mid)).toBe(4000);
    expect(backoffMs(30, mid)).toBe(60_000);
    expect(backoffMs(30, { random: () => 0 })).toBe(30_000);
    expect(backoffMs(4, { random: () => 0, maxMs: 5000 })).toBe(2500);
    expect(backoffMs(1, { random: () => 0 })).toBe(1000);
  });
});

describe("parseClaim", () => {
  it("keeps only the fields the box uses", () => {
    const c = parseClaim({ ...validClaim(), extra: "dropped" }, NOW);
    expect(c).toEqual({
      claimId: "claim_123456789",
      journeyId: "journey_abcdefgh",
      loginToken: LOGIN_TOKEN,
      loginTokenExpiresAt: new Date(NOW + 10 * 60_000).toISOString(),
      clawaiToken: CLAWAI_TOKEN,
      clawaiTier: "flash",
      owner: { name: "Ada", email: "ada@example.com" },
    });
    expect(parseClaim({ claim: validClaim() }, NOW)?.claimId).toBe("claim_123456789");
  });

  it("refuses an expired, malformed or unsafe claim", () => {
    expect(parseClaim(null, NOW)).toBeNull();
    expect(parseClaim({ ...validClaim(), loginTokenExpiresAt: new Date(NOW - 1).toISOString() }, NOW)).toBeNull();
    expect(parseClaim({ ...validClaim(), loginTokenExpiresAt: "soon" }, NOW)).toBeNull();
    expect(parseClaim({ ...validClaim(), loginToken: "short" }, NOW)).toBeNull();
    expect(parseClaim({ ...validClaim(), loginToken: `${"a".repeat(40)}/../x` }, NOW)).toBeNull();
    expect(parseClaim({ ...validClaim(), claimId: "../etc" }, NOW)).toBeNull();
    expect(parseClaim({ ...validClaim(), journeyId: undefined }, NOW)).toBeNull();
    expect(parseClaim({ ...validClaim(), clawaiToken: "sk-not-ours-1234567" }, NOW)).toBeNull();
  });

  it("takes strings only: a number or a one-element array is not an id or a token", () => {
    expect(parseClaim({ ...validClaim(), claimId: 123456 }, NOW)).toBeNull();
    expect(parseClaim({ ...validClaim(), journeyId: ["journey_abcdefgh"] }, NOW)).toBeNull();
    expect(parseClaim({ ...validClaim(), loginToken: [LOGIN_TOKEN] }, NOW)).toBeNull();
    expect(parseClaim({ ...validClaim(), clawaiToken: [CLAWAI_TOKEN] }, NOW)).toBeNull();
    expect(parseClaim({ ...validClaim(), loginTokenExpiresAt: NOW + 60_000 }, NOW)).toBeNull();
  });

  it("takes a claim without ClawBox AI, and an unknown tier as none", () => {
    const c = parseClaim({ ...validClaim(), clawaiToken: undefined, clawaiTier: undefined, owner: undefined }, NOW);
    expect(c).not.toBeNull();
    expect(c).not.toHaveProperty("clawaiToken");
    expect(c).not.toHaveProperty("owner");
    expect(parseClaim({ ...validClaim(), clawaiTier: "ultra" }, NOW)).not.toHaveProperty("clawaiTier");
  });
});

describe("readTunnelUrl", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "trial-tunnel-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("reads run-tunnel.sh's record and nothing that is not a tunnel URL", () => {
    const file = path.join(dir, "tunnel.url");
    fs.writeFileSync(file, `${TUNNEL}\n`);
    expect(readTunnelUrl(file)).toBe(TUNNEL);
    fs.writeFileSync(file, "root:x:0:0:root:/root:/bin/bash\n");
    expect(readTunnelUrl(file)).toBeNull();
    fs.writeFileSync(file, `${TUNNEL}${" ".repeat(600)}`);
    expect(readTunnelUrl(file)).toBeNull();
    expect(readTunnelUrl(path.join(dir, "missing"))).toBeNull();
  });

  it("follows no link and reads nothing but a regular file", () => {
    const real = path.join(dir, "real");
    fs.writeFileSync(real, TUNNEL);
    const link = path.join(dir, "tunnel.url");
    fs.symlinkSync(real, link);
    expect(readTunnelUrl(link)).toBeNull();
    const sub = path.join(dir, "a-directory");
    fs.mkdirSync(sub);
    expect(readTunnelUrl(sub)).toBeNull();
  });

  it("follows no link in the directories above it either", () => {
    const realDir = path.join(dir, "elsewhere");
    fs.mkdirSync(realDir);
    fs.writeFileSync(path.join(realDir, "tunnel.url"), TUNNEL);
    fs.symlinkSync(realDir, path.join(dir, "cloudflared"));
    expect(readTunnelUrl(path.join(realDir, "tunnel.url"))).toBe(TUNNEL);
    expect(readTunnelUrl(path.join(dir, "cloudflared", "tunnel.url"))).toBeNull();
  });
});

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
type Reply = { status: number; body?: unknown } | Error;

/** A pool VM's world: the portal, the tunnel and the local web server. */
function world(opts: {
  claims?: Reply[];
  ready?: Reply[];
  apply?: Reply[];
  ack?: Reply[];
  claimed?: boolean;
  tunnel?: (string | null)[];
  onApply?: () => void;
  markThrows?: boolean;
} = {}) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const written: unknown[] = [];
  const marked: unknown[] = [];
  let removed = 0;
  const queues = {
    claim: [...(opts.claims ?? [{ status: 200, body: validClaim() }])],
    ready: [...(opts.ready ?? [])],
    apply: [...(opts.apply ?? [])],
    ack: [...(opts.ack ?? [])],
  };
  const tunnel = [...(opts.tunnel ?? [TUNNEL])];
  const next = (q: Reply[], fallback: Reply): Reply => (q.length > 1 ? q.shift()! : q[0] ?? fallback);
  const answer = (r: Reply) => {
    if (r instanceof Error) throw r;
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
  };
  const fetch = async (url: string, init: RequestInit) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init.method ?? "GET", headers, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url === `${TUNNEL}/login`) return answer({ status: 200 });
    if (url === `${PORTAL_URL}${PORTAL.readyPath}`) return answer(next(queues.ready, { status: 200 }));
    if (url === `${PORTAL_URL}${PORTAL.claimPath}`) {
      const r = queues.claim.length ? queues.claim.shift()! : null;
      if (!r) {
        // No claim left: a long poll that never answers until the run stops.
        await new Promise((resolve) => init.signal?.addEventListener("abort", resolve, { once: true }));
        throw new DOMException("aborted", "AbortError");
      }
      return answer(r);
    }
    if (url === `${DEFAULTS.localUrl}${DEFAULTS.applyPath}`) {
      opts.onApply?.();
      return answer(next(queues.apply, { status: 200, body: { ok: true, clawai: "started" } }));
    }
    if (url === `${PORTAL_URL}${PORTAL.ackPath}`) return answer(next(queues.ack, { status: 200 }));
    throw new Error(`unexpected ${url}`);
  };
  const deps = {
    config: { secret: SECRET, vmId: "vm-1", portalUrl: PORTAL_URL },
    options: { ...DEFAULTS },
    fetch,
    log: (line: string) => logs.push(line),
    now: () => NOW,
    // Short waits pass at once; the 60 s ready interval only ends with the run.
    sleep: (ms: number, signal?: AbortSignal) => {
      sleeps.push(ms);
      if (ms < DEFAULTS.readyIntervalMs) return Promise.resolve();
      return new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    isClaimed: () => !!opts.claimed,
    markClaimed: (r: unknown) => {
      if (opts.markThrows) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      marked.push(r);
    },
    readTunnelUrl: () => (tunnel.length > 1 ? tunnel.shift()! : tunnel[0] ?? null),
    writeClaim: (c: unknown) => written.push(c),
    removeClaim: () => { removed += 1; },
    version: () => "4.4.2",
  };
  const portalCalls = (p: string) => calls.filter((c) => c.url === `${PORTAL_URL}${p}`);
  return { deps, calls, logs, sleeps, written, marked, portalCalls, removed: () => removed };
}

function expectNoSecretsIn(lines: string[]) {
  const text = lines.join("\n");
  for (const secret of [SECRET, LOGIN_TOKEN, CLAWAI_TOKEN]) expect(text).not.toContain(secret);
}

describe("runAgent", () => {
  it("tunnel up, ready, claim, apply, ack — then done", async () => {
    const w = world({ claims: [{ status: 204 }, { status: 204 }, { status: 200, body: { claim: validClaim() } }] });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");

    const order = w.calls.map((c) => c.url.replace(PORTAL_URL, "portal:").replace(TUNNEL, "tunnel:"));
    expect(order[0]).toBe("tunnel:/login");
    expect(order[1]).toBe(`portal:${PORTAL.readyPath}`);
    expect(order.filter((u) => u === `portal:${PORTAL.claimPath}`)).toHaveLength(3);
    expect(order.indexOf(`portal:${PORTAL.claimPath}`)).toBeGreaterThan(order.indexOf(`portal:${PORTAL.readyPath}`));
    expect(order.slice(-2)).toEqual([`${DEFAULTS.localUrl}${DEFAULTS.applyPath}`, `portal:${PORTAL.ackPath}`]);

    // The bearer goes to the portal and nowhere else.
    for (const c of w.calls) {
      const portal = c.url.startsWith(PORTAL_URL);
      expect(c.headers.Authorization, c.url).toBe(portal ? `Bearer ${SECRET}` : undefined);
    }
    expect(w.portalCalls(PORTAL.readyPath)[0].body).toEqual({ vmId: "vm-1", tunnelUrl: TUNNEL, version: "4.4.2" });
    expect(w.portalCalls(PORTAL.claimPath)[0].body).toEqual({ vmId: "vm-1", waitSeconds: 25 });

    expect(w.written).toEqual([{ ...parseClaim(validClaim(), NOW), portalUrl: PORTAL_URL, receivedAt: new Date(NOW).toISOString() }]);
    expect(w.calls.find((c) => c.url.endsWith(DEFAULTS.applyPath))?.body).toEqual({ claimId: "claim_123456789" });
    expect(w.portalCalls(PORTAL.ackPath)[0].body).toEqual({
      vmId: "vm-1", claimId: "claim_123456789", journeyId: "journey_abcdefgh", ok: true, error: null, appliedMs: 0, tunnelUrl: TUNNEL, clawai: "started",
    });
    expect(w.removed()).toBe(1);
    // Down before the ack, so a restart cannot take a second claim; then acked.
    expect(w.marked).toEqual([
      { claimId: "claim_123456789", ok: true, acked: false, at: new Date(NOW).toISOString() },
      { claimId: "claim_123456789", ok: true, acked: true, at: new Date(NOW).toISOString() },
    ]);
    // A long poll that came back at once is not asked again at once.
    expect(w.sleeps).toContain(DEFAULTS.minClaimSpacingMs);
    expectNoSecretsIn(w.logs);
  });

  it("does nothing on a VM an earlier run finished", async () => {
    const w = world({ claimed: true });
    await expect(runAgent(w.deps)).resolves.toBe("already-claimed");
    expect(w.calls).toEqual([]);
  });

  it("waits for the tunnel's record before it says ready", async () => {
    const w = world({ tunnel: [null, null, TUNNEL] });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    expect(w.sleeps.filter((ms) => ms === DEFAULTS.tunnelRetryMs)).toHaveLength(2);
    expect(w.calls[0].url).toBe(`${TUNNEL}/login`);
  });

  it("polls for no claim until the portal has taken a ready ping, backing off on refusals", async () => {
    const w = world({ ready: [{ status: 401 }, new Error("ECONNRESET"), { status: 200 }] });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    const urls = w.calls.map((c) => c.url);
    const firstClaim = urls.indexOf(`${PORTAL_URL}${PORTAL.claimPath}`);
    expect(urls.slice(0, firstClaim).filter((u) => u.endsWith(PORTAL.readyPath))).toHaveLength(3);
    expect(w.logs).toContain("ready ping refused: HTTP 401");
    expect(w.logs.some((l) => l.startsWith("ready ping failed"))).toBe(true);
    expectNoSecretsIn(w.logs);
  });

  it("backs off on a failed or refused poll and goes on", async () => {
    const w = world({ claims: [new Error("ETIMEDOUT"), { status: 503 }, { status: 403 }, { status: 200, body: validClaim() }] });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    expect(w.logs).toContain("claim poll answered HTTP 503");
    expect(w.logs).toContain("claim poll answered HTTP 403");
    // Three failures in a row: three growing waits.
    const waits = w.sleeps.filter((ms) => ms >= DEFAULTS.backoffBaseMs && ms !== DEFAULTS.minClaimSpacingMs);
    expect(waits.length).toBeGreaterThanOrEqual(2);
  });

  it("tells the portal about a claim it cannot take and stays in the pool", async () => {
    const expired = validClaim({ claimId: "claim_expired1", loginTokenExpiresAt: new Date(NOW - 1000).toISOString() });
    const w = world({ claims: [{ status: 200, body: expired }, { status: 200, body: validClaim() }] });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    const acks = w.portalCalls(PORTAL.ackPath).map((c) => c.body as Record<string, unknown>);
    expect(acks[0]).toMatchObject({ claimId: "claim_expired1", ok: false, error: "invalid_claim" });
    expect(acks[1]).toMatchObject({ claimId: "claim_123456789", ok: true });
    expect(w.written).toHaveLength(1);
  });

  it("acks a failed apply and leaves the pool", async () => {
    const w = world({ apply: [{ status: 500, body: { ok: false } }] });
    await expect(runAgent(w.deps)).resolves.toBe("failed");
    expect(w.calls.filter((c) => c.url.endsWith(DEFAULTS.applyPath))).toHaveLength(2);
    expect(w.portalCalls(PORTAL.ackPath)[0].body).toMatchObject({ ok: false, error: "http_500", clawai: null });
    expect(w.marked.at(-1)).toMatchObject({ ok: false, acked: true });
  });

  it("names the route's refusal in the ack without retrying it", async () => {
    const w = world({ apply: [{ status: 409, body: { ok: false, code: "already_claimed" } }] });
    await expect(runAgent(w.deps)).resolves.toBe("failed");
    expect(w.calls.filter((c) => c.url.endsWith(DEFAULTS.applyPath))).toHaveLength(1);
    expect(w.portalCalls(PORTAL.ackPath)[0].body).toMatchObject({ ok: false, error: "already_claimed" });
  });

  it("retries the ack while the portal cannot take it", async () => {
    const w = world({ ack: [{ status: 503 }, new Error("ECONNRESET"), { status: 200 }] });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    expect(w.portalCalls(PORTAL.ackPath)).toHaveLength(3);
    expect(w.marked.at(-1)).toMatchObject({ ok: true, acked: true });
  });

  it("tells the portal how ClawBox AI went", async () => {
    const w = world({ apply: [{ status: 200, body: { ok: true, clawai: "busy" } }] });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    expect(w.portalCalls(PORTAL.ackPath)[0].body).toMatchObject({ ok: true, clawai: "busy" });
  });

  it("settles a claim in hand even when the unit is stopped meanwhile", async () => {
    const controller = new AbortController();
    const w = world({ onApply: () => controller.abort() });
    await expect(runAgent(w.deps, controller.signal)).resolves.toBe("claimed");
    expect(w.portalCalls(PORTAL.ackPath)).toHaveLength(1);
    expect(w.portalCalls(PORTAL.ackPath)[0].body).toMatchObject({ ok: true });
    expect(w.marked.at(-1)).toMatchObject({ acked: true });
  });

  it("ends normally when the marker cannot be written", async () => {
    const w = world({ markThrows: true });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    expect(w.logs).toContain("could not record the claim: ENOSPC");
  });

  it("stops polling when the unit is stopped", async () => {
    const w = world({ claims: [] });
    const controller = new AbortController();
    const run = runAgent(w.deps, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await expect(run).resolves.toBe("stopped");
    expect(w.written).toEqual([]);
    expect(w.marked).toEqual([]);
  });
});
