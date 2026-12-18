import { getEventListeners } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// A plain .mjs program run by root on a trial VM (TASK-3117). Nothing runs on
// import: scripts/trial/pool-agent.mjs guards main() on argv[1].
import {
  DEFAULTS,
  PORTAL,
  activateClawaiEnv,
  backoffMs,
  clawaiEnvActive,
  clawaiEnvActiveFile,
  clawaiEnvPendingFile,
  clawaiEnvFor,
  markClawaiEnvActive,
  parseClaim,
  parseLoginRefresh,
  prepareClawai,
  readConfig,
  readBuildSha,
  readTunnelUrl,
  runAgent,
  runClaimed,
  systemDeps,
  validTunnelUrl,
  writeClawaiEnv,
} from "../../../scripts/trial/pool-agent.mjs";

const SECRET = "pool-secret-0123456789abcdef";
const LOGIN_TOKEN = "L".repeat(43);
const CLAWAI_TOKEN = "claw_abcdefghijklmnop";
const CLAWKEEP_TOKEN = "claw_trialclawkeepplaceholder01";
const PORTAL_URL = "https://portal.example";
const TUNNEL = "https://quiet-river-1234.trycloudflare.com";
const NOW = Date.parse("2026-12-05T12:00:00Z");

function validClaim(extra: Record<string, unknown> = {}) {
  return {
    claimId: "claim_123456789",
    journeyId: "journey_abcdefgh",
    loginToken: LOGIN_TOKEN,
    loginTokenExpiresAt: new Date(NOW + 10 * 60_000).toISOString(),
    owner: { name: "  Ada  ", email: "ada@example.com", locale: "de" },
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
    expect(readConfig({ ...base, CLAWBOX_TRIAL_PORTAL: "http://portal.example" }).ok).toBe(false);
    expect(readConfig({ ...base, CLAWBOX_TRIAL_PORTAL: "https://u:p@portal.example" }).ok).toBe(false);
    expect(readConfig({ ...base, CLAWBOX_TRIAL_PORTAL: "not a url" }).ok).toBe(false);
    expect(readConfig({ ...base, CLAWBOX_TRIAL_PORTAL: "https://portal.example/base/" }))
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
      owner: { name: "Ada", email: "ada@example.com", locale: "de" },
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

  it("keeps ClawKeep's own token, and refuses a malformed one as it does ClawBox AI's (TASK-3381)", () => {
    expect(parseClaim(validClaim({ clawkeepToken: CLAWKEEP_TOKEN }), NOW)).toMatchObject({ clawkeepToken: CLAWKEEP_TOKEN });
    expect(parseClaim(validClaim({ clawaiToken: undefined, clawkeepToken: CLAWKEEP_TOKEN }), NOW)).toMatchObject({ clawkeepToken: CLAWKEEP_TOKEN });
    for (const none of [undefined, null, ""]) {
      expect(parseClaim(validClaim({ clawkeepToken: none }), NOW)).not.toHaveProperty("clawkeepToken");
    }
    for (const bad of ["sk-not-ours-1234567", "claw_short", [CLAWKEEP_TOKEN], 12345678]) {
      expect(parseClaim(validClaim({ clawkeepToken: bad }), NOW)).toBeNull();
    }
  });

  it("takes a claim without ClawBox AI, and an unknown tier as none", () => {
    const c = parseClaim({ ...validClaim(), clawaiToken: undefined, clawaiTier: undefined, owner: undefined }, NOW);
    expect(c).not.toBeNull();
    expect(c).not.toHaveProperty("clawaiToken");
    expect(c).not.toHaveProperty("owner");
    expect(parseClaim({ ...validClaim(), clawaiTier: "ultra" }, NOW)).not.toHaveProperty("clawaiTier");
  });
});

describe("parseLoginRefresh (TASK-3657)", () => {
  const good = { claimId: "claim_123456789", refreshId: "refresh_abcdefgh", loginTokenSha256: "AB".repeat(32), loginTokenExpiresAt: new Date(NOW + 10 * 60_000).toISOString() };

  it("keeps only the fields the box uses, the hash in lower case", () => {
    expect(parseLoginRefresh({ ...good, loginToken: LOGIN_TOKEN, extra: 1 }, NOW)).toEqual({ ...good, loginTokenSha256: "ab".repeat(32) });
  });

  it("refuses a missing or malformed field and a link already expired", () => {
    for (const bad of [
      null, "x", {},
      { ...good, claimId: "" }, { ...good, claimId: "bad id" }, { ...good, refreshId: undefined }, { ...good, refreshId: "r".repeat(129) },
      { ...good, loginTokenSha256: "ab".repeat(31) }, { ...good, loginTokenSha256: "zz".repeat(32) }, { ...good, loginTokenSha256: LOGIN_TOKEN },
      { ...good, loginTokenExpiresAt: "soon" }, { ...good, loginTokenExpiresAt: new Date(NOW).toISOString() }, { ...good, loginTokenExpiresAt: NOW + 60_000 },
    ]) {
      expect(parseLoginRefresh(bad, NOW), JSON.stringify(bad)).toBeNull();
    }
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

// The token a trial claim carries was minted by the trial's portal, so every
// ClawBox AI endpoint the box uses is on that portal's origin (dev E2E 05.12).
describe("clawaiEnvFor / writeClawaiEnv", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "trial-clawai-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("puts every ClawBox AI override on the portal's origin, never its path", () => {
    expect(clawaiEnvFor("https://dev.clawbox.com/some/path").split("\n")).toEqual([
      "CLAWBOX_AI_PROXY_URL=https://dev.clawbox.com/api/ai",
      "CLAWBOX_AI_DEVICE_INFO_URL=https://dev.clawbox.com/api/clawbox-ai/device-info",
      "CLAWBOX_AI_DEVICE_START_URL=https://dev.clawbox.com/api/clawbox-ai/device-start",
      "CLAWBOX_AI_DEVICE_POLL_URL=https://dev.clawbox.com/api/clawbox-ai/device-poll",
      "CLAWBOX_AI_VERIFICATION_URL=https://dev.clawbox.com/portal/connect",
      "CLAWBOX_AI_USAGE_URL=https://dev.clawbox.com/api/portal/usage",
      "",
    ]);
  });

  it("names the variables the box's ClawBox AI callers read", () => {
    const read = [
      "src/lib/hermes-clawai.ts",
      "src/app/setup-api/ai-models/configure/route.ts",
      "src/lib/clawbox-ai-portal-tier.ts",
      "src/lib/subscription-link.ts",
      "src/app/setup-api/ai-models/clawai/start/route.ts",
      "src/app/setup-api/ai-models/clawai/poll/route.ts",
      "src/lib/clawai-usage-portal.ts",
    ].map((f) => fs.readFileSync(path.join(__dirname, "../../..", f), "utf-8")).join("\n");
    for (const line of clawaiEnvFor(PORTAL_URL).trim().split("\n")) {
      expect(read).toContain(`process.env.${line.split("=")[0]}`);
    }
  });

  it("writes the file 0644 once, and reports a change only when it has one", () => {
    const file = path.join(dir, "trial-clawai.env");
    expect(writeClawaiEnv(file, PORTAL_URL)).toBe(true);
    expect(fs.readFileSync(file, "utf-8")).toBe(clawaiEnvFor(PORTAL_URL));
    expect(fs.statSync(file).mode & 0o777).toBe(0o644);
    expect(writeClawaiEnv(file, PORTAL_URL)).toBe(false);
    expect(writeClawaiEnv(file, "https://other.example")).toBe(true);
    expect(fs.readFileSync(file, "utf-8")).toContain("CLAWBOX_AI_PROXY_URL=https://other.example/api/ai");
    expect(fs.readdirSync(dir)).toEqual(["trial-clawai.env"]);
  });

  it("tells a file the services were restarted onto from one only written", () => {
    const file = path.join(dir, "trial-clawai.env");
    writeClawaiEnv(file, PORTAL_URL);
    // Written, then the agent was stopped before the restarts: not active.
    expect(clawaiEnvActive(file, PORTAL_URL)).toBe(false);
    markClawaiEnvActive(file, PORTAL_URL);
    expect(clawaiEnvActive(file, PORTAL_URL)).toBe(true);
    expect(fs.readFileSync(clawaiEnvActiveFile(file), "utf-8")).toBe(clawaiEnvFor(PORTAL_URL));
    // Another portal: the file changes, and is not active until noted again.
    writeClawaiEnv(file, "https://other.example");
    expect(clawaiEnvActive(file, "https://other.example")).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(["trial-clawai.env"]);
  });

  it("drops the note before the file changes: A noted, B written, A written again is not active", () => {
    const file = path.join(dir, "trial-clawai.env");
    writeClawaiEnv(file, PORTAL_URL);
    markClawaiEnvActive(file, PORTAL_URL);
    // B written and the services restarted onto it; stopped before the note.
    writeClawaiEnv(file, "https://other.example");
    // A again; stopped before the restarts: the services still run on B.
    writeClawaiEnv(file, PORTAL_URL);
    expect(clawaiEnvActive(file, PORTAL_URL)).toBe(false);
  });

  it("notes the file active only once the gateway's restart has ended well, not when it was queued", () => {
    const file = path.join(dir, "trial-clawai.env");
    const marker = path.join(dir, "trial-claimed");
    const calls: string[][] = [];
    const failing = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (args.includes("clawbox-gateway.service")) throw new Error("Job for clawbox-gateway.service failed");
    };
    expect(() => activateClawaiEnv(file, PORTAL_URL, marker, failing as never)).toThrow();
    expect(calls).toEqual([
      ["systemctl", "try-restart", "clawbox-setup.service"],
      ["systemctl", "try-restart", "clawbox-gateway.service"],
    ]);
    expect(clawaiEnvActive(file, PORTAL_URL)).toBe(false);

    // The next start: the file is unchanged but not active, so both are restarted again.
    calls.length = 0;
    expect(activateClawaiEnv(file, PORTAL_URL, marker, ((cmd: string, args: string[]) => { calls.push([cmd, ...args]); }) as never)).toBe(true);
    expect(calls).toHaveLength(2);
    expect(clawaiEnvActive(file, PORTAL_URL)).toBe(true);
    calls.length = 0;
    expect(activateClawaiEnv(file, PORTAL_URL, marker, ((cmd: string, args: string[]) => { calls.push([cmd, ...args]); }) as never)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("restarts nothing on a claimed VM whose file is unchanged, and notes it active", () => {
    const file = path.join(dir, "trial-clawai.env");
    const marker = path.join(dir, "trial-claimed");
    writeClawaiEnv(file, PORTAL_URL);
    fs.writeFileSync(marker, "{}");
    const calls: string[][] = [];
    expect(activateClawaiEnv(file, PORTAL_URL, marker, ((cmd: string, args: string[]) => { calls.push([cmd, ...args]); }) as never)).toBe(false);
    expect(calls).toEqual([]);
    expect(clawaiEnvActive(file, PORTAL_URL)).toBe(true);
    expect(fs.existsSync(clawaiEnvPendingFile(file))).toBe(false);
  });

  it("restarts a claimed VM whose file it changed before being stopped, and clears the pending note only then", () => {
    const file = path.join(dir, "trial-clawai.env");
    const marker = path.join(dir, "trial-claimed");
    const other = "https://other.example";
    writeClawaiEnv(file, PORTAL_URL);
    markClawaiEnvActive(file, PORTAL_URL);
    fs.writeFileSync(marker, "{}");
    const calls: string[][] = [];
    const record = ((cmd: string, args: string[]) => { calls.push([cmd, ...args]); }) as never;

    // Another portal: the file changes, and the gateway's restart throws (an
    // agent stopped there is the same): the pending note stays.
    const failing = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (args.includes("clawbox-gateway.service")) throw new Error("stopped");
    };
    expect(() => activateClawaiEnv(file, other, marker, failing as never)).toThrow();
    expect(calls).toHaveLength(2);
    expect(fs.readFileSync(file, "utf-8")).toBe(clawaiEnvFor(other));
    expect(fs.existsSync(clawaiEnvPendingFile(file))).toBe(true);
    expect(clawaiEnvActive(file, other)).toBe(false);

    // The next start: claimed, the file unchanged, the note pending: both restarted.
    calls.length = 0;
    expect(activateClawaiEnv(file, other, marker, record)).toBe(true);
    expect(calls).toEqual([
      ["systemctl", "try-restart", "clawbox-setup.service"],
      ["systemctl", "try-restart", "clawbox-gateway.service"],
    ]);
    expect(clawaiEnvActive(file, other)).toBe(true);
    expect(fs.existsSync(clawaiEnvPendingFile(file))).toBe(false);

    // And the start after that restarts nothing.
    calls.length = 0;
    expect(activateClawaiEnv(file, other, marker, record)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("has the pending note down by the time a claimed VM's new file is restarted onto", () => {
    const file = path.join(dir, "trial-clawai.env");
    const marker = path.join(dir, "trial-claimed");
    fs.writeFileSync(marker, "{}");
    const seen: boolean[] = [];
    // Stopped at the first restart: the file is already new, the note is there.
    const stopped = (() => {
      seen.push(fs.existsSync(clawaiEnvPendingFile(file)) && fs.readFileSync(file, "utf-8") === clawaiEnvFor(PORTAL_URL));
      throw new Error("stopped");
    }) as never;
    expect(() => activateClawaiEnv(file, PORTAL_URL, marker, stopped)).toThrow();
    expect(seen).toEqual([true]);
    expect(fs.existsSync(clawaiEnvPendingFile(file))).toBe(true);
  });

  it("changes no file when the pending note cannot be written, and replaces a link instead of following it", () => {
    const file = path.join(dir, "trial-clawai.env");
    const marker = path.join(dir, "trial-claimed");
    writeClawaiEnv(file, PORTAL_URL);
    markClawaiEnvActive(file, PORTAL_URL);
    fs.writeFileSync(marker, "{}");
    const calls: string[][] = [];
    const record = ((cmd: string, args: string[]) => { calls.push([cmd, ...args]); }) as never;

    // The note goes down first: when it cannot, the file still says the old portal.
    fs.mkdirSync(path.join(clawaiEnvPendingFile(file), "x"), { recursive: true });
    expect(() => activateClawaiEnv(file, "https://other.example", marker, record)).toThrow();
    expect(fs.readFileSync(file, "utf-8")).toBe(clawaiEnvFor(PORTAL_URL));
    expect(calls).toEqual([]);

    // A link where the note goes is replaced; what it points at is left as it was.
    fs.rmSync(clawaiEnvPendingFile(file), { recursive: true });
    const victim = path.join(dir, "victim");
    fs.writeFileSync(victim, "keep\n");
    fs.symlinkSync(victim, clawaiEnvPendingFile(file));
    expect(activateClawaiEnv(file, "https://other.example", marker, record)).toBe(true);
    expect(fs.readFileSync(victim, "utf-8")).toBe("keep\n");
    expect(fs.existsSync(clawaiEnvPendingFile(file))).toBe(false);
  });
});

describe("systemDeps markClaimed", () => {
  it("replaces the marker whole, and leaves the previous one when a write fails", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trial-marker-"));
    try {
      const marker = path.join(dir, "trial-claimed");
      const deps = systemDeps({ secret: SECRET, vmId: "vm-1", portalUrl: PORTAL_URL }, { claimedMarker: marker });
      deps.markClaimed({ claimId: "claim_1", ok: true, acked: false });
      // The next write cannot be made (its temporary path is taken by a directory).
      fs.mkdirSync(`${marker}.${process.pid}.tmp`);
      expect(() => deps.markClaimed({ claimId: "claim_1", ok: true, acked: true })).toThrow();
      expect(deps.readClaimed()).toEqual({ claimId: "claim_1", ok: true, acked: false });
      fs.rmdirSync(`${marker}.${process.pid}.tmp`);
      deps.markClaimed({ claimId: "claim_1", ok: true, acked: true });
      expect(deps.readClaimed()).toEqual({ claimId: "claim_1", ok: true, acked: true });
      expect(fs.readdirSync(dir)).toEqual(["trial-claimed"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("systemDeps sleep", () => {
  it("leaves no abort listener behind once a sleep ends", async () => {
    const { sleep } = systemDeps({ secret: SECRET, vmId: "vm-1", portalUrl: PORTAL_URL });
    const controller = new AbortController();
    for (let i = 0; i < 5; i += 1) await sleep(1, controller.signal);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    const pending = sleep(60_000, controller.signal);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    controller.abort();
    await pending;
  });
});

describe("readBuildSha", () => {
  it("reads the served build's commit and nothing else", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trial-build-"));
    const file = path.join(dir, "build-info.json");
    fs.writeFileSync(file, JSON.stringify({ commit: "a".repeat(40), branch: "beta" }));
    expect(readBuildSha(file)).toBe("a".repeat(40));
    fs.writeFileSync(file, JSON.stringify({ commit: "not a sha" }));
    expect(readBuildSha(file)).toBeNull();
    expect(readBuildSha(path.join(dir, "missing"))).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
type Reply = { status: number; body?: unknown } | Error;

const SHA = "b".repeat(40);
const NAMED = "https://dev-box1.clawbox.tech";
const NAMED_TOKEN = "eyJhIjoiYmNkZWYiLCJ0IjoiMTIzIn0abcdefghij";

/** A pool VM's world: the portal, the tunnel and the local web server. */
function world(opts: {
  claims?: Reply[];
  ready?: Reply[];
  apply?: Reply[];
  ack?: Reply[];
  journey?: Reply[];
  tunnelRoute?: Reply[];
  /** The relogin route: GET (passwordPending) and POST (the hand-over), TASK-3569. */
  pending?: Reply[];
  relogin?: Reply[];
  /** The login-refresh long-poll's answers; when they run out it holds until the run stops. */
  refreshes?: Reply[];
  refreshRoute?: Reply[];
  refreshAck?: Reply[];
  claimed?: boolean;
  record?: Record<string, unknown> | null;
  tunnel?: (string | null)[];
  onApply?: () => void;
  onAck?: () => void;
  markThrows?: boolean;
  desktop?: boolean;
} = {}) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const written: unknown[] = [];
  const handed: unknown[] = [];
  const relogins: unknown[] = [];
  let reloginsRemoved = 0;
  const marked: Record<string, unknown>[] = [];
  let removed = 0;
  let current = 0;
  const queues = {
    claim: [...(opts.claims ?? [{ status: 200, body: validClaim() }])],
    ready: [...(opts.ready ?? [])],
    apply: [...(opts.apply ?? [])],
    ack: [...(opts.ack ?? [])],
    journey: [...(opts.journey ?? [])],
    tunnelRoute: [...(opts.tunnelRoute ?? [])],
    pending: [...(opts.pending ?? [])],
    relogin: [...(opts.relogin ?? [])],
    refresh: [...(opts.refreshes ?? [])],
    refreshRoute: [...(opts.refreshRoute ?? [])],
    refreshAck: [...(opts.refreshAck ?? [])],
  };
  let tunnel = [...(opts.tunnel ?? [TUNNEL])];
  const next = (q: Reply[], fallback: Reply): Reply => (q.length > 1 ? q.shift()! : q[0] ?? fallback);
  const answer = (r: Reply) => {
    if (r instanceof Error) throw r;
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
  };
  const fetch = async (url: string, init: RequestInit) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init.method ?? "GET", headers, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith("/login") && (url.startsWith(TUNNEL) || url.startsWith(NAMED))) return answer({ status: 200 });
    if (url === `${PORTAL_URL}${PORTAL.readyPath}`) return answer(next(queues.ready, { status: 200, body: { ok: true, state: "ready" } }));
    if (url === `${PORTAL_URL}${PORTAL.claimPath}?vmId=vm-1`) {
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
      return answer(next(queues.apply, { status: 200, body: { ok: true, clawai: "none" } }));
    }
    if (url === `${DEFAULTS.localUrl}${DEFAULTS.tunnelPath}`) {
      const r = next(queues.tunnelRoute, { status: 200, body: { ok: true, result: "switched" } });
      // The web server switched: run-tunnel.sh now records the named hostname.
      if (!(r instanceof Error) && r.status === 200) tunnel = [NAMED];
      return answer(r);
    }
    if (url === `${DEFAULTS.localUrl}${DEFAULTS.reloginPath}`) {
      if ((init.method ?? "GET") === "GET") return answer(next(queues.pending, { status: 200, body: { ok: true, passwordPending: false } }));
      return answer(next(queues.relogin, { status: 200, body: { ok: true } }));
    }
    if (url === `${PORTAL_URL}${PORTAL.ackPath}`) {
      opts.onAck?.();
      return answer(next(queues.ack, { status: 200 }));
    }
    if (url === `${PORTAL_URL}${PORTAL.journeyPath}`) return answer(next(queues.journey, { status: 200, body: { ok: true } }));
    if (url === `${PORTAL_URL}${PORTAL.loginRefreshPath}?vmId=vm-1`) {
      const r = queues.refresh.shift();
      if (!r) {
        await new Promise((resolve) => init.signal?.addEventListener("abort", resolve, { once: true }));
        throw new DOMException("aborted", "AbortError");
      }
      return answer(r);
    }
    if (url === `${DEFAULTS.localUrl}${DEFAULTS.loginRefreshPath}`) return answer(next(queues.refreshRoute, { status: 200, body: { ok: true, already: false } }));
    if (url === `${PORTAL_URL}${PORTAL.loginRefreshAckPath}`) return answer(next(queues.refreshAck, { status: 200, body: { ok: true } }));
    throw new Error(`unexpected ${url}`);
  };
  const deps = {
    config: { secret: SECRET, vmId: "vm-1", portalUrl: PORTAL_URL },
    options: { ...DEFAULTS },
    fetch,
    log: (line: string) => logs.push(line),
    now: () => NOW + current,
    // Short waits pass at once (and move the clock); the 60 s ready interval only ends with the run.
    sleep: (ms: number, signal?: AbortSignal) => {
      sleeps.push(ms);
      if (ms < DEFAULTS.readyIntervalMs) {
        current += ms;
        return new Promise<void>((resolve) => setImmediate(resolve));
      }
      return new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    isClaimed: () => !!opts.claimed,
    readClaimed: () => (opts.record === undefined ? marked.at(-1) ?? null : opts.record),
    markClaimed: (r: Record<string, unknown>) => {
      if (opts.markThrows) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      marked.push(r);
    },
    readTunnelUrl: () => (tunnel.length > 1 ? tunnel.shift()! : tunnel[0] ?? null),
    writeClaim: (c: unknown) => written.push(c),
    removeClaim: () => { removed += 1; },
    writeBoxTunnel: (t: unknown) => handed.push(t),
    removeBoxTunnel: () => undefined,
    writeRelogin: (r: unknown) => relogins.push(r),
    removeRelogin: () => { reloginsRemoved += 1; },
    desktopReached: () => !!opts.desktop,
    version: () => "4.4.2",
    sha: () => SHA,
  };
  const portalCalls = (p: string) => calls.filter((c) => c.url === `${PORTAL_URL}${p}` || c.url.startsWith(`${PORTAL_URL}${p}?`));
  return { deps, calls, logs, sleeps, written, handed, relogins, marked, portalCalls, removed: () => removed, reloginsRemoved: () => reloginsRemoved };
}

/** A refreshed login link's SHA-256 (TASK-3657): it never reaches a log either. */
const REFRESH_HASH = "4f".repeat(32);

function expectNoSecretsIn(lines: string[]) {
  const text = lines.join("\n");
  for (const secret of [SECRET, LOGIN_TOKEN, CLAWAI_TOKEN, CLAWKEEP_TOKEN, NAMED_TOKEN, REFRESH_HASH]) expect(text).not.toContain(secret);
}

describe("runAgent", () => {
  it("tunnel up, ready, claim, apply, ack — then done", async () => {
    const markedAtAck: number[] = [];
    const w = world({ claims: [{ status: 204 }, { status: 204 }, { status: 200, body: validClaim() }], onAck: () => markedAtAck.push(w.marked.length) });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");

    const order = w.calls.map((c) => c.url.replace(PORTAL_URL, "portal:").replace(TUNNEL, "tunnel:"));
    expect(order[0]).toBe("tunnel:/login");
    expect(order[1]).toBe(`portal:${PORTAL.readyPath}`);
    expect(order.filter((u) => u === `portal:${PORTAL.claimPath}?vmId=vm-1`)).toHaveLength(3);
    expect(order.slice(-2)).toEqual([`${DEFAULTS.localUrl}${DEFAULTS.applyPath}`, `portal:${PORTAL.ackPath}`]);

    // The bearer goes to the portal and nowhere else.
    for (const c of w.calls) {
      const portal = c.url.startsWith(PORTAL_URL);
      expect(c.headers.Authorization, c.url).toBe(portal ? `Bearer ${SECRET}` : undefined);
    }
    expect(w.portalCalls(PORTAL.readyPath)[0].body).toEqual({
      vmId: "vm-1", tunnelUrl: TUNNEL, version: "4.4.2", sha: SHA, state: "ready", requestBoxTunnelToken: true,
    });
    // The claim is a GET long-poll with the VM in the query and no body.
    const poll = w.portalCalls(PORTAL.claimPath)[0];
    expect(poll.method).toBe("GET");
    expect(poll.url).toBe(`${PORTAL_URL}${PORTAL.claimPath}?vmId=vm-1`);
    expect(poll.body).toBeUndefined();

    const applied = w.written[0] as Record<string, unknown>;
    expect(applied).toMatchObject({ ...parseClaim(validClaim(), NOW), portalUrl: PORTAL_URL });
    expect(w.calls.find((c) => c.url.endsWith(DEFAULTS.applyPath))?.body).toEqual({ claimId: "claim_123456789" });
    const ack = w.portalCalls(PORTAL.ackPath)[0].body as { timings: { receivedMs: number; appliedMs: number } };
    expect(ack).toEqual({ vmId: "vm-1", claimId: "claim_123456789", ok: true, timings: { receivedMs: expect.any(Number), appliedMs: expect.any(Number) } });
    expect(ack.timings.appliedMs).toBeGreaterThanOrEqual(ack.timings.receivedMs);
    expect(w.removed()).toBe(1);
    // Down before the ack, so a restart cannot take a second claim; then acked.
    expect(markedAtAck).toEqual([1]);
    expect(w.marked.map((m) => [m.claimId, m.journeyId, m.ok, m.acked])).toEqual([
      ["claim_123456789", "journey_abcdefgh", true, false],
      ["claim_123456789", "journey_abcdefgh", true, true],
    ]);
    // A long poll that came back at once is not asked again at once.
    expect(w.sleeps).toContain(DEFAULTS.minClaimSpacingMs);
    expectNoSecretsIn(w.logs);
  });

  it("hands ClawKeep's own token to the box in the claim file, never in a log (TASK-3381)", async () => {
    const w = world({ claims: [{ status: 200, body: validClaim({ clawkeepToken: CLAWKEEP_TOKEN }) }] });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    expect(w.written[0]).toMatchObject({ clawkeepToken: CLAWKEEP_TOKEN, portalUrl: PORTAL_URL });
    expectNoSecretsIn(w.logs);
  });

  it("does nothing more in the pool on a VM an earlier run claimed", async () => {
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

  it("switches to the named tunnel the ready answer hands over, then reports that hostname", async () => {
    const w = world({
      ready: [{ status: 200, body: { ok: true, state: "booting", boxTunnel: { hostname: "dev-box1.clawbox.tech", token: NAMED_TOKEN } } }, { status: 200, body: { ok: true, state: "ready", boxTunnel: { hostname: "dev-box1.clawbox.tech" } } }],
    });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    expect(w.handed).toEqual([{ hostname: "dev-box1.clawbox.tech", token: NAMED_TOKEN }]);
    expect(w.calls.find((c) => c.url.endsWith(DEFAULTS.tunnelPath))?.body).toEqual({ hostname: "dev-box1.clawbox.tech" });
    const pings = w.portalCalls(PORTAL.readyPath).map((c) => c.body as Record<string, unknown>);
    expect(pings[0]).toMatchObject({ tunnelUrl: TUNNEL, requestBoxTunnelToken: true });
    expect(pings[1]).toMatchObject({ tunnelUrl: NAMED, state: "ready" });
    expect(pings[1]).not.toHaveProperty("requestBoxTunnelToken");
    // Claims are asked for only after the ping that reported the hostname.
    const urls = w.calls.map((c) => c.url);
    const namedPing = w.calls.findIndex((c) => c.url === `${PORTAL_URL}${PORTAL.readyPath}` && (c.body as { tunnelUrl: string }).tunnelUrl === NAMED);
    expect(namedPing).toBeGreaterThan(0);
    expect(urls.findIndex((u) => u.startsWith(`${PORTAL_URL}${PORTAL.claimPath}?`))).toBeGreaterThan(namedPing);
    expectNoSecretsIn(w.logs);
  });

  it("keeps the quick tunnel when the web server does not take the named one", async () => {
    const w = world({
      ready: [{ status: 200, body: { ok: true, boxTunnel: { hostname: "dev-box1.clawbox.tech", token: NAMED_TOKEN } } }, { status: 200, body: { ok: true, boxTunnel: { hostname: "dev-box1.clawbox.tech", token: NAMED_TOKEN } } }],
      tunnelRoute: [{ status: 409, body: { ok: false, code: "token_refused" } }],
    });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    // Handed over once: the same token is not handed again.
    expect(w.handed).toHaveLength(1);
    expect(w.portalCalls(PORTAL.readyPath).map((c) => (c.body as { tunnelUrl: string }).tunnelUrl)).not.toContain(NAMED);
  });

  it("polls for no claim until the portal has taken a ready ping, backing off on refusals", async () => {
    const w = world({ ready: [{ status: 401 }, new Error("ECONNRESET"), { status: 200, body: { ok: true } }] });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    const urls = w.calls.map((c) => c.url);
    const firstClaim = urls.findIndex((u) => u.startsWith(`${PORTAL_URL}${PORTAL.claimPath}?`));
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
  });

  it("tells the portal about a claim it cannot take and stays in the pool", async () => {
    const expired = validClaim({ claimId: "claim_expired1", loginTokenExpiresAt: new Date(NOW - 1000).toISOString() });
    const w = world({ claims: [{ status: 200, body: expired }, { status: 200, body: validClaim() }] });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    const acks = w.portalCalls(PORTAL.ackPath).map((c) => c.body as Record<string, unknown>);
    expect(acks[0]).toMatchObject({ vmId: "vm-1", claimId: "claim_expired1", ok: false, error: "invalid_claim", timings: { receivedMs: expect.any(Number) } });
    expect(acks[1]).toMatchObject({ claimId: "claim_123456789", ok: true });
    expect(w.written).toHaveLength(1);
  });

  it("acks a failed apply and leaves the pool", async () => {
    const w = world({ apply: [{ status: 500, body: { ok: false } }] });
    const start = w.deps.now();
    await expect(runAgent(w.deps)).resolves.toBe("failed");
    // No answer is asked again while the settle window leaves the ack its time.
    const applies = w.calls.filter((c) => c.url.endsWith(DEFAULTS.applyPath));
    expect(applies.length).toBeGreaterThan(2);
    expect(applies.every((c) => JSON.stringify(c.body) === JSON.stringify({ claimId: "claim_123456789" }))).toBe(true);
    expect(w.portalCalls(PORTAL.ackPath)[0].body).toMatchObject({ ok: false, error: "http_500" });
    expect(w.marked.at(-1)).toMatchObject({ ok: false, acked: true });
    expect(w.deps.now() - start).toBeLessThanOrEqual(DEFAULTS.settleDeadlineMs);
  });

  it("asks again after applies that got no answer, and reports a claim the box holds as applied", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    // The route committed the claim before the agent heard back: the same apply answers `already`.
    const held = { status: 200, body: { ok: true, already: true, clawai: "started", clawkeep: "connected" } };
    const w = world({ apply: [timeout, timeout, held] });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    // Plain applies each time (not the ClawBox AI-only replay): ClawKeep is connected by them.
    expect(w.calls.filter((c) => c.url.endsWith(DEFAULTS.applyPath)).map((c) => c.body)).toEqual(Array(3).fill({ claimId: "claim_123456789" }));
    expect(w.portalCalls(PORTAL.ackPath)[0].body).toMatchObject({ claimId: "claim_123456789", ok: true });
    expect(w.portalCalls(PORTAL.ackPath)[0].body).not.toHaveProperty("error");
    // Its ClawBox AI part is the replays': the claim file stays for them.
    expect(w.marked.at(-1)).toMatchObject({ ok: true, acked: true, clawaiReplayUntil: expect.any(Number) });
    expect(w.removed()).toBe(0);

    // A success whose body was lost is no answer either.
    const lost = world({ apply: [{ status: 200 }, { status: 200, body: { ok: true, already: true, clawai: "none" } }] });
    await expect(runAgent(lost.deps)).resolves.toBe("claimed");
    expect(lost.calls.filter((c) => c.url.endsWith(DEFAULTS.applyPath))).toHaveLength(2);
    expect(lost.portalCalls(PORTAL.ackPath)[0].body).toMatchObject({ ok: true });
  });

  it("acks a failure when no answer came within the settle window, and at once on a refusal after one", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const w = world({ apply: [timeout] });
    const start = w.deps.now();
    await expect(runAgent(w.deps)).resolves.toBe("failed");
    expect(w.calls.filter((c) => c.url.endsWith(DEFAULTS.applyPath)).length).toBeGreaterThan(2);
    expect(w.portalCalls(PORTAL.ackPath)[0].body).toMatchObject({ ok: false, error: "apply_unreachable" });
    expect(w.marked.at(-1)).toMatchObject({ ok: false, acked: true });
    expect(w.deps.now() - start).toBeLessThanOrEqual(DEFAULTS.settleDeadlineMs);
    expect(w.removed()).toBe(1);

    const refused = world({ apply: [timeout, { status: 404, body: { ok: false, code: "no_claim" } }] });
    await expect(runAgent(refused.deps)).resolves.toBe("failed");
    expect(refused.calls.filter((c) => c.url.endsWith(DEFAULTS.applyPath))).toHaveLength(2);
    expect(refused.portalCalls(PORTAL.ackPath)[0].body).toMatchObject({ ok: false, error: "no_claim" });
  });

  it("names the route's refusal in the ack without retrying it", async () => {
    const w = world({ apply: [{ status: 409, body: { ok: false, code: "already_claimed" } }] });
    await expect(runAgent(w.deps)).resolves.toBe("failed");
    expect(w.calls.filter((c) => c.url.endsWith(DEFAULTS.applyPath))).toHaveLength(1);
    expect(w.portalCalls(PORTAL.ackPath)[0].body).toMatchObject({ ok: false, error: "already_claimed" });
  });

  it("retries the ack while the portal cannot take it, and not after a 409", async () => {
    const w = world({ ack: [{ status: 503 }, new Error("ECONNRESET"), { status: 200 }] });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    expect(w.portalCalls(PORTAL.ackPath)).toHaveLength(3);
    expect(w.marked.at(-1)).toMatchObject({ ok: true, acked: true });
    const late = world({ ack: [{ status: 409, body: { error: "too_late" } }] });
    await expect(runAgent(late.deps)).resolves.toBe("claimed");
    expect(late.portalCalls(PORTAL.ackPath)).toHaveLength(1);
  });

  it("settles a claim in hand even when the unit is stopped meanwhile", async () => {
    const controller = new AbortController();
    const w = world({ onApply: () => controller.abort() });
    await expect(runAgent(w.deps, controller.signal)).resolves.toBe("claimed");
    expect(w.portalCalls(PORTAL.ackPath)).toHaveLength(1);
    expect(w.portalCalls(PORTAL.ackPath)[0].body).toMatchObject({ ok: true });
    expect(w.marked.at(-1)).toMatchObject({ acked: true });
  });

  it("ends normally when the marker cannot be written, and keeps reporting the claim it holds", async () => {
    const opts = { markThrows: true, record: undefined };
    const w = world(opts);
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    expect(w.logs).toContain("could not record the claim: ENOSPC");
    // No marker on disk: the live process still knows it is claimed.
    await expect(runAgent(w.deps)).resolves.toBe("already-claimed");
    const controller = new AbortController();
    const run = runClaimed(w.deps, controller.signal);
    for (let i = 0; i < 100 && w.portalCalls(PORTAL.readyPath).every((c) => (c.body as { state: string }).state !== "claimed"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // The disk takes it again: the marker is written then.
    opts.markThrows = false;
    for (let i = 0; i < 100 && !w.marked.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await expect(run).resolves.toBe("stopped");
    expect(w.portalCalls(PORTAL.readyPath).at(-1)?.body).toMatchObject({ state: "claimed" });
    expect(w.marked.at(-1)).toMatchObject({ claimId: "claim_123456789", ok: true, acked: true });
  });

  it("settles within its deadline and keeps an unanswered ack in the marker", async () => {
    const w = world({ ack: [{ status: 503 }] });
    w.deps.options.settleDeadlineMs = 5_000;
    const start = w.deps.now();
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    expect(w.deps.now() - start).toBeLessThanOrEqual(5_000);
    expect(w.portalCalls(PORTAL.ackPath).length).toBeLessThan(DEFAULTS.ackAttempts);
    expect(w.marked.at(-1)).toMatchObject({ ok: true, acked: false, ack: { claimId: "claim_123456789", ok: true } });
    expect(w.logs).toContain("the portal did not take the ack yet: it is sent again");
  });

  it("does not keep an ack the portal refused for good", async () => {
    const w = world({ ack: [{ status: 409, body: { error: "too_late" } }] });
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    expect(w.marked.at(-1)).toMatchObject({ acked: false, ackRefused: true });
    expect(w.marked.at(-1)).not.toHaveProperty("ack");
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

describe("runClaimed", () => {
  const record = { claimId: "claim_123456789", journeyId: "journey_abcdefgh", ok: true, acked: true };

  async function runFor(w: ReturnType<typeof world>, until: () => boolean) {
    const controller = new AbortController();
    const run = runClaimed(w.deps, controller.signal);
    for (let i = 0; i < 200 && !until(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    return run;
  }

  it("keeps the ready ping going with state claimed", async () => {
    const w = world({ record });
    await expect(runFor(w, () => w.portalCalls(PORTAL.readyPath).length > 0)).resolves.toBe("stopped");
    expect(w.portalCalls(PORTAL.readyPath)[0].body).toMatchObject({ vmId: "vm-1", tunnelUrl: TUNNEL, sha: SHA, state: "claimed" });
    expect(w.portalCalls(PORTAL.claimPath)).toEqual([]);
    expect(w.portalCalls(PORTAL.journeyPath)).toEqual([]);
  });

  it("reports the owner's first desktop once, with the bearer, when the web server left the request", async () => {
    const w = world({ record, desktop: true, journey: [{ status: 503 }, { status: 200, body: { ok: true } }] });
    await runFor(w, () => w.marked.some((m) => m.journeyAt));
    const journeys = w.portalCalls(PORTAL.journeyPath);
    expect(journeys).toHaveLength(2);
    expect(journeys[1].body).toEqual({ vmId: "vm-1", journeyId: "journey_abcdefgh", event: "desktop" });
    expect(journeys[1].headers.Authorization).toBe(`Bearer ${SECRET}`);
    expect(w.marked.at(-1)).toMatchObject({ ...record, journeyAt: expect.any(String) });
  });

  it("does not report a journey twice, and takes the portal's 409 as an answer", async () => {
    const done = world({ record: { ...record, journeyAt: new Date(NOW).toISOString() }, desktop: true });
    await runFor(done, () => done.portalCalls(PORTAL.readyPath).length > 0);
    expect(done.portalCalls(PORTAL.journeyPath)).toEqual([]);
    const mismatch = world({ record, desktop: true, journey: [{ status: 409, body: { error: "journey_mismatch" } }] });
    await runFor(mismatch, () => mismatch.marked.some((m) => m.journeyAt));
    expect(mismatch.portalCalls(PORTAL.journeyPath)).toHaveLength(1);
  });

  it("sends an ack the pool phase could not deliver, then reports", async () => {
    const ack = { claimId: "claim_123456789", ok: true, timings: { receivedMs: NOW, appliedMs: NOW + 900 } };
    const w = world({ record: { ...record, acked: false, ack }, ack: [{ status: 503 }, new Error("ECONNRESET"), { status: 200 }] });
    await runFor(w, () => w.marked.some((m) => m.acked === true));
    const acks = w.portalCalls(PORTAL.ackPath);
    expect(acks).toHaveLength(3);
    expect(acks[2].body).toEqual({ vmId: "vm-1", ...ack });
    expect(acks[2].headers.Authorization).toBe(`Bearer ${SECRET}`);
    expect(w.marked.at(-1)).toMatchObject({ claimId: "claim_123456789", acked: true });
    expect(w.marked.at(-1)).not.toHaveProperty("ack");
  });

  it("keeps sending an owed ack while it waits for the tunnel", async () => {
    const ack = { claimId: "claim_123456789", ok: true, timings: { receivedMs: NOW, appliedMs: NOW + 900 } };
    const w = world({ record: { ...record, acked: false, ack }, tunnel: [null], ack: [{ status: 503 }, { status: 200 }] });
    await expect(runFor(w, () => w.marked.some((m) => m.acked === true))).resolves.toBe("stopped");
    expect(w.portalCalls(PORTAL.ackPath)).toHaveLength(2);
    expect(w.portalCalls(PORTAL.readyPath)).toEqual([]);
    expect(w.marked.at(-1)).toMatchObject({ claimId: "claim_123456789", acked: true });
  });

  it("sends a failed claim's owed ack, then retires", async () => {
    const ack = { claimId: "claim_123456789", ok: false, error: "http_500", timings: { receivedMs: NOW, appliedMs: NOW + 900 } };
    const w = world({ record: { ...record, ok: false, acked: false, ack }, ack: [{ status: 502 }, { status: 200 }] });
    await expect(runClaimed(w.deps)).resolves.toBe("retired");
    expect(w.portalCalls(PORTAL.ackPath)).toHaveLength(2);
    expect(w.portalCalls(PORTAL.readyPath)).toEqual([]);
  });

  it("keeps the desktop event pending through a long outage, slower", async () => {
    const outage = Array.from({ length: 12 }, () => ({ status: 503 }));
    const w = world({ record, desktop: true, journey: [...outage, { status: 200, body: { ok: true } }] });
    await runFor(w, () => w.marked.some((m) => m.journeyAt));
    expect(w.portalCalls(PORTAL.journeyPath)).toHaveLength(13);
    expect(w.marked.at(-1)).toMatchObject({ journeyAt: expect.any(String) });
    expect(w.logs).toContain("journey: the portal did not take the desktop event yet: trying again, slower");
  });

  it("reports only a tunnel URL that answers: it waits while the record is missing or moving", async () => {
    const OTHER = "https://silent-lake-9999.trycloudflare.com";
    const w = world({ record, tunnel: [TUNNEL, null, null, OTHER, OTHER, NAMED] });
    await runFor(w, () => w.portalCalls(PORTAL.readyPath).length > 0);
    const urls = w.portalCalls(PORTAL.readyPath).map((c) => (c.body as { tunnelUrl: string }).tunnelUrl);
    expect(urls[0]).toBe(NAMED);
    expect(urls).not.toContain(TUNNEL);
    expect(urls).not.toContain(OTHER);
    expect(w.logs).toContain("the tunnel is moving: ready pings wait until it answers");
  });

  it("hands the named tunnel over again after a failure on the way, and not after the web server took it", async () => {
    const offer = { status: 200, body: { ok: true, boxTunnel: { hostname: "dev-box1.clawbox.tech", token: NAMED_TOKEN } } };
    const w = world({ record, ready: [offer, offer, offer], tunnelRoute: [{ status: 503 }, { status: 200, body: { ok: true, result: "switched" } }] });
    w.deps.options.readyIntervalMs = 1_000;
    await runFor(w, () => w.portalCalls(PORTAL.readyPath).some((c) => (c.body as { tunnelUrl: string }).tunnelUrl === NAMED));
    // Once on the 503, once more on the next ready answer; never after it was taken.
    expect(w.handed).toHaveLength(2);
    expect(w.calls.filter((c) => c.url.endsWith(DEFAULTS.tunnelPath))).toHaveLength(2);
    expect(w.logs).toContain("the web server did not take the named tunnel: HTTP 503");
    expectNoSecretsIn(w.logs);
  });

  it("is quiet on a VM whose claim failed", async () => {
    const w = world({ record: { ...record, ok: false } });
    await expect(runClaimed(w.deps)).resolves.toBe("retired");
    expect(w.calls).toEqual([]);
  });

  describe("a new sign-in link (TASK-3657)", () => {
    const refresh = (extra: Record<string, unknown> = {}) => ({
      claimId: "claim_123456789",
      refreshId: "refresh_abcdefgh",
      loginTokenSha256: REFRESH_HASH,
      loginTokenExpiresAt: new Date(NOW + 15 * 60_000).toISOString(),
      ...extra,
    });
    // Its journey reported and the next ready ping an hour off: the claimed loop stays parked, so the clock moves only with the refresh loop.
    const settled = { ...record, journeyAt: new Date(NOW).toISOString() };
    const claimedWorld = (opts: Parameters<typeof world>[0] = {}) => {
      const w = world({ record: settled, ...opts });
      w.deps.options.readyIntervalMs = 3_600_000;
      return w;
    };
    const polls = (w: ReturnType<typeof world>) => w.portalCalls(PORTAL.loginRefreshPath);
    const handOvers = (w: ReturnType<typeof world>) => w.calls.filter((c) => c.url === `${DEFAULTS.localUrl}${DEFAULTS.loginRefreshPath}`);
    const acks = (w: ReturnType<typeof world>) => w.portalCalls(PORTAL.loginRefreshAckPath);

    it("long-polls with the bearer, hands the hash to the web server, acks it, and asks again", async () => {
      const w = claimedWorld({ refreshes: [{ status: 204 }, { status: 200, body: refresh() }] });
      await expect(runFor(w, () => polls(w).length >= 3)).resolves.toBe("stopped");
      for (const poll of polls(w)) {
        expect(poll.url).toBe(`${PORTAL_URL}${PORTAL.loginRefreshPath}?vmId=vm-1`);
        expect(poll.method).toBe("GET");
        expect(poll.headers.Authorization).toBe(`Bearer ${SECRET}`);
      }
      // A 204 is asked again at once, never more than once a second.
      expect(w.sleeps).toContain(DEFAULTS.minClaimSpacingMs);
      expect(handOvers(w)).toHaveLength(1);
      expect(handOvers(w)[0].body).toEqual({ claimId: "claim_123456789", loginTokenSha256: REFRESH_HASH, loginTokenExpiresAt: new Date(NOW + 15 * 60_000).toISOString() });
      // The bearer goes to the portal alone.
      expect(handOvers(w)[0].headers.Authorization).toBeUndefined();
      expect(acks(w)).toHaveLength(1);
      expect(acks(w)[0].body).toEqual({ vmId: "vm-1", refreshId: "refresh_abcdefgh", ok: true });
      expect(acks(w)[0].headers.Authorization).toBe(`Bearer ${SECRET}`);
      expect(w.logs).toContain("login refresh refresh_…: the new sign-in link is in place");
      expectNoSecretsIn(w.logs);
      // The claim's own flow is untouched.
      expect(w.portalCalls(PORTAL.claimPath)).toEqual([]);
      expect(w.portalCalls(PORTAL.ackPath)).toEqual([]);
    });

    it("acks only once the web server answered, and asks again only once the portal took the ack", async () => {
      const w = claimedWorld({ refreshes: [{ status: 204 }, { status: 200, body: refresh() }] });
      // Each call is recorded when it starts; the web server's answer and the portal's ack answer are held until released.
      const held = (url: string) => {
        let release = () => {};
        const answered = new Promise<void>((resolve) => { release = resolve; });
        return { url, answered, release: () => release() };
      };
      const local = held(`${DEFAULTS.localUrl}${DEFAULTS.loginRefreshPath}`);
      const ack = held(`${PORTAL_URL}${PORTAL.loginRefreshAckPath}`);
      const fetch = w.deps.fetch;
      w.deps.fetch = async (url: string, init: RequestInit) => {
        const res = await fetch(url, init);
        for (const h of [local, ack]) if (url === h.url) await h.answered;
        return res;
      };
      const ticks = async (n = 20) => {
        for (let i = 0; i < n; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      };
      const reach = async (done: () => boolean) => {
        for (let i = 0; i < 200 && !done(); i += 1) await ticks(1);
        expect(done()).toBe(true);
      };
      const controller = new AbortController();
      const run = runClaimed(w.deps, controller.signal);
      try {
        await reach(() => handOvers(w).length === 1);
        await ticks();
        // The web server has not answered: no ack, no next ask.
        expect(acks(w)).toHaveLength(0);
        expect(polls(w)).toHaveLength(2);
        local.release();
        await reach(() => acks(w).length === 1);
        await ticks();
        // The portal has not answered the ack: no next ask.
        expect(acks(w)).toHaveLength(1);
        expect(polls(w)).toHaveLength(2);
        ack.release();
        await reach(() => polls(w).length === 3);
        expect(handOvers(w)).toHaveLength(1);
        expect(acks(w)[0].body).toEqual({ vmId: "vm-1", refreshId: "refresh_abcdefgh", ok: true });
      } finally {
        local.release();
        ack.release();
        controller.abort();
      }
      await expect(run).resolves.toBe("stopped");
    });

    it("acks the web server's refusal with its code, at once", async () => {
      const w = claimedWorld({ refreshes: [{ status: 200, body: refresh() }], refreshRoute: [{ status: 409, body: { ok: false, code: "claim_mismatch" } }] });
      await runFor(w, () => acks(w).length > 0 && polls(w).length >= 2);
      expect(handOvers(w)).toHaveLength(1);
      expect(acks(w)[0].body).toEqual({ vmId: "vm-1", refreshId: "refresh_abcdefgh", ok: false, error: "claim_mismatch" });
      // A body that names no code of its own is its status.
      const odd = claimedWorld({ refreshes: [{ status: 200, body: refresh() }], refreshRoute: [{ status: 400, body: { ok: false, code: "Bearer abc" } }] });
      await runFor(odd, () => acks(odd).length > 0);
      expect(acks(odd)[0].body).toMatchObject({ ok: false, error: "http_400" });
    });

    it("asks a web server that gave no answer again, then acks what it got", async () => {
      const w = claimedWorld({ refreshes: [{ status: 200, body: refresh() }], refreshRoute: [{ status: 503 }, { status: 200, body: { ok: true, already: true } }] });
      await runFor(w, () => acks(w).length > 0);
      expect(handOvers(w)).toHaveLength(2);
      expect(acks(w)[0].body).toEqual({ vmId: "vm-1", refreshId: "refresh_abcdefgh", ok: true });
      const down = claimedWorld({ refreshes: [{ status: 200, body: refresh() }], refreshRoute: [new TypeError("fetch failed")] });
      await runFor(down, () => acks(down).length > 0);
      expect(handOvers(down)).toHaveLength(DEFAULTS.loginRefreshAttempts);
      // It may have stored it before it failed to answer: unconfirmed, not refused.
      expect(acks(down)[0].body).toEqual({ vmId: "vm-1", refreshId: "refresh_abcdefgh", ok: false, error: "refresh_unconfirmed" });
    });

    it("gives a web server that times out every try all its tries, and the ack its time", async () => {
      const slow = claimedWorld({ refreshes: [{ status: 200, body: refresh() }], refreshRoute: [new DOMException("timed out", "TimeoutError")] });
      let lag = 0;
      const now = slow.deps.now;
      slow.deps.now = () => now() + lag;
      const fetch = slow.deps.fetch;
      slow.deps.fetch = async (url: string, init: RequestInit) => {
        if (url.endsWith(DEFAULTS.loginRefreshPath)) lag += DEFAULTS.requestTimeoutMs;
        return fetch(url, init);
      };
      await runFor(slow, () => acks(slow).length > 0);
      expect(handOvers(slow)).toHaveLength(DEFAULTS.loginRefreshAttempts);
      expect(acks(slow)[0].body).toMatchObject({ ok: false, error: "refresh_unconfirmed" });
      expect(slow.logs).toContain("login refresh refresh_…: the web server did not answer: TimeoutError");
      // A 5xx that names its code answered: nothing was stored.
      const coded = claimedWorld({ refreshes: [{ status: 200, body: refresh() }], refreshRoute: [{ status: 503, body: { ok: false, code: "claim_state_unknown" } }] });
      await runFor(coded, () => acks(coded).length > 0);
      expect(acks(coded)[0].body).toMatchObject({ ok: false, error: "claim_state_unknown" });
    });

    it("never acks a refusal as the answer once a try that got no answer may have stored the link", async () => {
      for (const later of [
        [{ status: 503, body: { ok: false, code: "claim_state_unknown" } }],
        [{ status: 400, body: { ok: false, code: "invalid_login_expiry" } }],
        [{ status: 503, body: { ok: false, code: "claim_state_unknown" } }, { status: 400, body: { ok: false, code: "invalid_login_expiry" } }],
      ] as Reply[][]) {
        const w = claimedWorld({ refreshes: [{ status: 200, body: refresh() }], refreshRoute: [new TypeError("fetch failed"), ...later] });
        await runFor(w, () => acks(w).length > 0);
        // (a 503 is asked again until the tries run out; the last answer repeats)
        expect(handOvers(w).length).toBeGreaterThanOrEqual(1 + later.length);
        expect(acks(w)[0].body).toEqual({ vmId: "vm-1", refreshId: "refresh_abcdefgh", ok: false, error: "refresh_unconfirmed" });
        const code = (later.at(-1) as { body: { code: string } }).body.code;
        expect(w.logs).toContain(`login refresh refresh_…: a later try answered ${code}, but an earlier one may have stored it`);
      }
    });

    it("sends an ack the portal did not take again, with backoff, and goes on polling", async () => {
      const w = claimedWorld({ refreshes: [{ status: 200, body: refresh() }], refreshAck: [{ status: 503 }, new Error("ECONNRESET"), { status: 200 }] });
      await runFor(w, () => acks(w).length >= 3 && polls(w).length >= 2);
      expect(acks(w).map((a) => a.body)).toEqual(Array(3).fill({ vmId: "vm-1", refreshId: "refresh_abcdefgh", ok: true }));
      expect(handOvers(w)).toHaveLength(1);
      expect(w.logs).toContain("login refresh ack answered HTTP 503");
    });

    it("hands nothing over from a refresh with a bad field, and tells the portal when it names itself", async () => {
      const w = claimedWorld({ refreshes: [{ status: 200, body: refresh({ loginTokenSha256: "not-a-hash" }) }, { status: 200, body: { loginTokenSha256: REFRESH_HASH } }] });
      await runFor(w, () => polls(w).length >= 3);
      expect(handOvers(w)).toEqual([]);
      expect(acks(w)).toHaveLength(1);
      expect(acks(w)[0].body).toEqual({ vmId: "vm-1", refreshId: "refresh_abcdefgh", ok: false, error: "invalid_refresh" });
      expect(w.logs.filter((l) => l === "login refresh refused by this box: missing or invalid fields")).toHaveLength(2);
      expectNoSecretsIn(w.logs);
    });

    it("backs off on failures as the claim poll does: a refusal slower", async () => {
      const w = claimedWorld({ refreshes: [{ status: 503 }, new TypeError("fetch failed"), { status: 401 }, { status: 204 }] });
      await runFor(w, () => polls(w).length >= 5);
      expect(w.logs).toEqual(expect.arrayContaining([
        "login refresh poll answered HTTP 503",
        "login refresh poll failed: TypeError",
        "login refresh poll answered HTTP 401",
      ]));
      // Each failure waited, longer each time; the 204 after them reset it to the spacing.
      const waits = w.sleeps.filter((ms) => ms < DEFAULTS.readyIntervalMs);
      expect(waits).toHaveLength(4);
      expect(waits[0]).toBe(1_000);
      expect(waits[1]).toBeGreaterThanOrEqual(1_000);
      expect(waits[1]).toBeLessThanOrEqual(2_000);
      expect(waits[2]).toBeGreaterThanOrEqual(2_000);
      expect(waits[2]).toBeLessThanOrEqual(4_000);
      expect(waits[3]).toBe(DEFAULTS.minClaimSpacingMs);
      expect(handOvers(w)).toEqual([]);
    });

    it("waits for the tunnel (the web server) before it polls", async () => {
      const w = world({ record, tunnel: [null] });
      await expect(runFor(w, () => w.sleeps.length > 3)).resolves.toBe("stopped");
      expect(polls(w)).toEqual([]);
    });
  });

  /**
   * The pool phase, then the claimed phase until the claim file went and a few
   * ready pings more, its loop waking every `stepMs` (the ready interval and
   * the journey check; under the 60 s that the fake sleep holds until the stop).
   */
  async function claimThenReplay(w: ReturnType<typeof world>, stepMs = 1_000) {
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    const removedInPool = w.removed();
    const markedInPool = w.marked.at(-1);
    w.deps.options.readyIntervalMs = stepMs;
    w.deps.options.journeyCheckMs = stepMs;
    const pingsAt = () => w.portalCalls(PORTAL.readyPath).length;
    let pingsWhenRemoved = Infinity;
    await runFor(w, () => {
      if (w.removed() && pingsWhenRemoved === Infinity) pingsWhenRemoved = pingsAt();
      return pingsAt() >= pingsWhenRemoved + 3;
    });
    return { removedInPool, markedInPool, applies: w.calls.filter((c) => c.url.endsWith(DEFAULTS.applyPath)) };
  }

  it("(a) keeps the claim file while ClawBox AI is queued past the box's wait, replays the apply until it started and ended, then removes it", async () => {
    const w = world({
      apply: [
        { status: 200, body: { ok: true, already: false, clawai: "queued" } },
        { status: 200, body: { ok: true, already: true, clawai: "queued" } },
        { status: 200, body: { ok: true, already: true, clawai: "started" } },
        { status: 200, body: { ok: true, already: true, clawai: "none" } },
      ],
    });
    const { removedInPool, markedInPool, applies } = await claimThenReplay(w);
    expect(removedInPool).toBe(0);
    expect(markedInPool).toMatchObject({ ok: true, acked: true, clawaiReplayUntil: expect.any(Number) });
    // The first apply is the claim's; each replay asks for ClawBox AI only (ClawKeep stays as the owner has it).
    expect(applies.map((c) => c.body)).toEqual([{ claimId: "claim_123456789" }, ...Array(3).fill({ claimId: "claim_123456789", clawaiOnly: true })]);
    expect(w.removed()).toBe(1);
    expect(w.marked.at(-1)).toMatchObject({ ok: true, acked: true });
    expect(w.marked.at(-1)).not.toHaveProperty("clawaiReplayUntil");
    expectNoSecretsIn(w.logs);
  });

  it("(d) keeps the claim file through a web-server restart mid sign-in, and replays it until the box resumed and ended it", async () => {
    const w = world({
      apply: [
        { status: 200, body: { ok: true, already: false, clawai: "started" } },
        Object.assign(new TypeError("fetch failed"), { name: "TypeError" }),
        { status: 503 },
        { status: 200, body: { ok: true, already: true, clawai: "started" } },
        { status: 200, body: { ok: true, already: true, clawai: "none" } },
      ],
    });
    const { removedInPool, applies } = await claimThenReplay(w);
    expect(removedInPool).toBe(0);
    expect(applies.map((c) => c.body)).toEqual([{ claimId: "claim_123456789" }, ...Array(4).fill({ claimId: "claim_123456789", clawaiOnly: true })]);
    expect(w.removed()).toBe(1);
    expect(w.logs).toContain("apply replay failed: TypeError");
  });

  it("removes a kept claim file once the box refuses the claim, the portal refuses its ack, or the replay time is over", async () => {
    const refused = world({ apply: [{ status: 200, body: { ok: true, clawai: "started" } }, { status: 404, body: { ok: false, code: "no_claim" } }] });
    await expect(claimThenReplay(refused)).resolves.toMatchObject({ removedInPool: 0 });
    expect(refused.removed()).toBe(1);

    const released = world({ apply: [{ status: 200, body: { ok: true, clawai: "started" } }], ack: [{ status: 409, body: { error: "too_late" } }] });
    await expect(runAgent(released.deps)).resolves.toBe("claimed");
    expect(released.removed()).toBe(1);
    expect(released.marked.at(-1)).not.toHaveProperty("clawaiReplayUntil");

    // The box never answers: the file goes at clawaiReplayUntil all the same.
    // 30 s steps: the 40 min replay window in about 80 loops, not 2,400 that
    // runFor's wall-clock budget may not hold on a slow machine.
    const silent = world({ apply: [{ status: 200, body: { ok: true, clawai: "started" } }, { status: 503 }] });
    // When the file went, not only when the run stopped: the stop comes some steps after it.
    let removedAt = NaN;
    const removeClaim = silent.deps.removeClaim;
    silent.deps.removeClaim = () => {
      removedAt = silent.deps.now();
      removeClaim();
    };
    const { applies } = await claimThenReplay(silent, 30_000);
    expect(silent.removed()).toBe(1);
    expect(silent.deps.now() - NOW).toBeGreaterThanOrEqual(DEFAULTS.clawaiReplayMs);
    expect(removedAt - NOW).toBeGreaterThanOrEqual(DEFAULTS.clawaiReplayMs);
    expect(applies.length).toBeGreaterThan(2);
  });

  it("keeps the claim file when a replay's success lost its body, and asks again", async () => {
    const w = world({
      apply: [
        { status: 200, body: { ok: true, already: false, clawai: "started" } },
        { status: 200 },
        { status: 200, body: { ok: true, already: true, clawai: "none" } },
      ],
    });
    const { applies } = await claimThenReplay(w);
    expect(applies).toHaveLength(3);
    expect(w.removed()).toBe(1);
    expect(w.marked.at(-1)).not.toHaveProperty("clawaiReplayUntil");
  });

  /** A claim file /run will not let go of until `release()`. */
  function stuckClaimFile(w: ReturnType<typeof world>) {
    let stuck = true;
    let removed = 0;
    w.deps.removeClaim = () => {
      if (stuck) throw Object.assign(new Error("read-only"), { code: "EROFS" });
      removed += 1;
    };
    return { release: () => { stuck = false; }, removed: () => removed };
  }

  it("removes a claim file whose removal failed again later, without another apply", async () => {
    // At settlement (nothing owed for ClawBox AI).
    const w = world();
    const file = stuckClaimFile(w);
    await expect(runAgent(w.deps)).resolves.toBe("claimed");
    expect(w.marked.at(-1)).toMatchObject({ ok: true, acked: true, claimFileLeft: true });
    expect(w.logs).toContain("could not remove the claim file: EROFS");
    w.deps.options.readyIntervalMs = 1_000;
    let pings = 0;
    await runFor(w, () => {
      pings = w.portalCalls(PORTAL.readyPath).length;
      if (pings >= 2) file.release();
      return file.removed() > 0 && w.marked.at(-1)?.claimFileLeft === undefined;
    });
    expect(file.removed()).toBe(1);
    expect(w.marked.at(-1)).toMatchObject({ ok: true, acked: true });
    expect(w.marked.at(-1)).not.toHaveProperty("claimFileLeft");
    expect(w.calls.filter((c) => c.url.endsWith(DEFAULTS.applyPath))).toHaveLength(1);

    // At the end of the replays.
    const r = world({ apply: [{ status: 200, body: { ok: true, clawai: "started" } }, { status: 200, body: { ok: true, already: true, clawai: "none" } }] });
    const rFile = stuckClaimFile(r);
    await expect(runAgent(r.deps)).resolves.toBe("claimed");
    r.deps.options.readyIntervalMs = 1_000;
    await runFor(r, () => {
      if (r.marked.at(-1)?.claimFileLeft === true) rFile.release();
      return rFile.removed() > 0;
    });
    expect(rFile.removed()).toBe(1);
    expect(r.marked.at(-1)).not.toHaveProperty("claimFileLeft");
    expect(r.marked.at(-1)).not.toHaveProperty("clawaiReplayUntil");
    expect(r.calls.filter((c) => c.url.endsWith(DEFAULTS.applyPath))).toHaveLength(2);

    // A failed claim's file too: its claimed phase goes on until it is removed.
    const f = world({ apply: [{ status: 409, body: { ok: false, code: "already_claimed" } }] });
    const fFile = stuckClaimFile(f);
    await expect(runAgent(f.deps)).resolves.toBe("failed");
    expect(f.marked.at(-1)).toMatchObject({ ok: false, acked: true, claimFileLeft: true });
    f.deps.options.readyIntervalMs = 1_000;
    const done = runClaimed(f.deps);
    for (let i = 0; i < 20 && fFile.removed() === 0; i += 1) {
      if (i === 3) fFile.release();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await expect(done).resolves.toBe("retired");
    expect(fFile.removed()).toBe(1);
    expect(f.marked.at(-1)).not.toHaveProperty("claimFileLeft");
  });

  it("tries a stuck claim file again once a ready interval, not at every desktop check", async () => {
    const w = world({ record: { ...record, claimFileLeft: true } });
    w.deps.options.readyIntervalMs = 5_000;
    let tries = 0;
    w.deps.removeClaim = () => {
      tries += 1;
      throw Object.assign(new Error("read-only"), { code: "EROFS" });
    };
    await runFor(w, () => w.portalCalls(PORTAL.readyPath).length >= 4);
    const pings = w.portalCalls(PORTAL.readyPath).length;
    expect(tries).toBeGreaterThan(0);
    expect(tries).toBeLessThanOrEqual(pings + 1);
    expect(w.logs.filter((l) => l.startsWith("could not remove the claim file")).length).toBe(tries);
  });

  it("does not report a tunnel URL that moved again while it was probed", async () => {
    const OTHER = "https://silent-lake-9999.trycloudflare.com";
    const w = world({ record });
    w.deps.options.readyIntervalMs = 1_000;
    let tunnel = TUNNEL;
    let namedProbed = false;
    w.deps.readTunnelUrl = () => tunnel;
    const fetch = w.deps.fetch;
    w.deps.fetch = async (url: string, init: RequestInit) => {
      // The first ready ping went out on TUNNEL: the record moves to NAMED,
      // and moves on to OTHER while NAMED is being probed.
      if (url === `${PORTAL_URL}${PORTAL.readyPath}` && tunnel === TUNNEL) tunnel = NAMED;
      if (url === `${NAMED}/login`) {
        namedProbed = true;
        tunnel = OTHER;
      }
      return fetch(url, init);
    };
    await runFor(w, () => namedProbed && w.sleeps.filter((ms) => ms === DEFAULTS.tunnelRetryMs).length >= 3);
    expect(namedProbed).toBe(true);
    const urls = w.portalCalls(PORTAL.readyPath).map((c) => (c.body as { tunnelUrl: string }).tunnelUrl);
    expect(urls[0]).toBe(TUNNEL);
    expect(urls).not.toContain(NAMED);
    expect(w.logs).not.toContain(`tunnel moved: ${NAMED}`);
  });

  describe("a fresh login while the owner has no password (TASK-3569)", () => {
    const FRESH = "F".repeat(43);
    const LOGIN_ID = "lgn_0123456789";
    const relogin = (extra: Record<string, unknown> = {}) => ({
      claimId: "claim_123456789", loginId: LOGIN_ID, loginToken: FRESH, loginTokenExpiresAt: new Date(NOW + 120_000).toISOString(), ...extra,
    });
    const pending: Reply[] = [{ status: 200, body: { ok: true, passwordPending: true } }];
    const acks = (w: ReturnType<typeof world>) => w.portalCalls(PORTAL.ackPath).map((c) => c.body);
    const handOvers = (w: ReturnType<typeof world>) => w.calls.filter((c) => c.url === `${DEFAULTS.localUrl}${DEFAULTS.reloginPath}` && c.method === "POST");

    it("says in each claimed ping whether the owner has a password, and polls for a claim only while they have none", async () => {
      const set = world({ record });
      await runFor(set, () => set.portalCalls(PORTAL.readyPath).length > 0);
      expect(set.portalCalls(PORTAL.readyPath)[0].body).toMatchObject({ state: "claimed", passwordPending: false });
      expect(set.portalCalls(PORTAL.claimPath)).toEqual([]);

      // A web server that does not say: the field is left out, and nothing is polled.
      const silent = world({ record, pending: [{ status: 503 }] });
      await runFor(silent, () => silent.portalCalls(PORTAL.readyPath).length > 0);
      expect(silent.portalCalls(PORTAL.readyPath)[0].body).not.toHaveProperty("passwordPending");
      expect(silent.portalCalls(PORTAL.claimPath)).toEqual([]);

      const none = world({ record, pending, claims: [{ status: 204 }] });
      await runFor(none, () => none.portalCalls(PORTAL.claimPath).length >= 2);
      expect(none.portalCalls(PORTAL.readyPath)[0].body).toMatchObject({ state: "claimed", passwordPending: true });
      const ask = none.calls.find((c) => c.url === `${DEFAULTS.localUrl}${DEFAULTS.reloginPath}`)!;
      expect(ask.method).toBe("GET");
      expect(ask.headers.Authorization).toBeUndefined();
      const poll = none.portalCalls(PORTAL.claimPath)[0];
      expect(poll).toMatchObject({ method: "GET", url: `${PORTAL_URL}${PORTAL.claimPath}?vmId=vm-1`, body: undefined });
      expect(poll.headers.Authorization).toBe(`Bearer ${SECRET}`);
      expect(acks(none)).toEqual([]);
    });

    it("hands a fresh login for its own claim to the web server and acks it, never logging the token", async () => {
      const w = world({ record, pending, claims: [{ status: 200, body: relogin() }], ack: [{ status: 503 }, { status: 200 }] });
      await runFor(w, () => acks(w).length >= 2);
      expect(w.relogins).toEqual([{ claimId: "claim_123456789", loginToken: FRESH, loginTokenExpiresAt: new Date(NOW + 120_000).toISOString() }]);
      expect(handOvers(w).map((c) => c.body)).toEqual([{ claimId: "claim_123456789" }]);
      expect(handOvers(w)[0].headers.Authorization).toBeUndefined();
      expect(w.reloginsRemoved()).toBe(1);
      // Sent again after a 5xx, within the portal's wait.
      expect(acks(w)).toEqual(Array(2).fill({ vmId: "vm-1", claimId: "claim_123456789", loginId: LOGIN_ID, ok: true }));
      expect(w.portalCalls(PORTAL.ackPath)[1].headers.Authorization).toBe(`Bearer ${SECRET}`);
      // The claim's own marker and file are not touched.
      expect(w.marked).toEqual([]);
      expect(w.written).toEqual([]);
      expect(w.logs).toContain("re-login lgn_0123…: stored");
      expect(w.logs.join("\n")).not.toContain(FRESH);
      expectNoSecretsIn(w.logs);
    });

    it("answers password_set when the owner has set a password meanwhile", async () => {
      const w = world({ record, pending, claims: [{ status: 200, body: relogin() }], relogin: [{ status: 409, body: { ok: false, code: "password_set" } }] });
      await runFor(w, () => acks(w).length > 0);
      expect(acks(w)).toEqual([{ vmId: "vm-1", claimId: "claim_123456789", loginId: LOGIN_ID, ok: false, error: "password_set" }]);
      expect(w.reloginsRemoved()).toBe(1);
      expect(w.logs.join("\n")).not.toContain(FRESH);
    });

    it("refuses a fresh login for another claim, or with a bad token or expiry, without handing it over", async () => {
      const cases: [Record<string, unknown>, string][] = [
        [relogin({ claimId: "claim_other" }), "claim_mismatch"],
        [relogin({ loginToken: "short" }), "invalid_login"],
        [relogin({ loginTokenExpiresAt: "Tue Dec 15 2026 12:00:00" }), "invalid_login"],
        [relogin({ loginTokenExpiresAt: new Date(NOW - 1).toISOString() }), "invalid_login"],
      ];
      for (const [payload, error] of cases) {
        const w = world({ record, pending, claims: [{ status: 200, body: payload }] });
        await runFor(w, () => acks(w).length > 0);
        expect(acks(w), error).toEqual([{ vmId: "vm-1", claimId: payload.claimId, loginId: LOGIN_ID, ok: false, error }]);
        expect(w.relogins).toEqual([]);
        expect(handOvers(w)).toEqual([]);
        expect(w.logs.join("\n")).not.toContain(FRESH);
      }
    });

    it("leaves a claim without a loginId alone: nothing applied, nothing acked", async () => {
      const w = world({ record, pending, claims: [{ status: 200, body: validClaim() }] });
      await runFor(w, () => w.logs.includes("claim poll: not a re-login, left alone"));
      expect(w.logs).toContain("claim poll: not a re-login, left alone");
      expect(acks(w)).toEqual([]);
      expect(w.written).toEqual([]);
      expect(w.relogins).toEqual([]);
      expect(w.calls.filter((c) => c.url.endsWith(DEFAULTS.applyPath))).toEqual([]);
      expectNoSecretsIn(w.logs);
    });
  });
});

describe("prepareClawai", () => {
  function prepWorld(replies: (Error | { status: number; body?: unknown })[]) {
    const calls: { url: string; body: unknown; headers: Record<string, string> }[] = [];
    const logs: string[] = [];
    const sleeps: number[] = [];
    const deps = {
      options: { ...DEFAULTS },
      log: (line: string) => logs.push(line),
      sleep: async (ms: number) => { sleeps.push(ms); },
      fetch: async (url: string, init: RequestInit) => {
        calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined, headers: (init.headers ?? {}) as Record<string, string> });
        const r = replies.length > 1 ? replies.shift()! : replies[0];
        if (r instanceof Error) throw r;
        return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
      },
    };
    return { deps, calls, logs, sleeps };
  }

  it("asks the web server on loopback, without the bearer, once it answers", async () => {
    const refused = Object.assign(new TypeError("fetch failed"), { name: "TypeError" });
    const w = prepWorld([refused, refused, { status: 200, body: { ok: true, prepared: "prepared" } }]);
    await expect(prepareClawai(w.deps)).resolves.toBe(true);
    expect(w.calls).toHaveLength(3);
    for (const c of w.calls) {
      expect(c.url).toBe(`${DEFAULTS.localUrl}${DEFAULTS.applyPath}`);
      expect(c.body).toEqual({ prepare: true });
      expect(c.headers.Authorization).toBeUndefined();
    }
    expect(w.sleeps).toEqual([DEFAULTS.tunnelRetryMs, DEFAULTS.tunnelRetryMs]);
    expect(w.logs.at(-1)).toBe("ClawBox AI prepared for a claim (prepared)");
  });

  it("puts back the marker of a claim the web server holds, and polls for no other", async () => {
    const claimedAt = new Date(NOW - 5_000).toISOString();
    const w = world({ apply: [{ status: 200, body: { ok: true, prepared: "claimed", claimId: "claim_123456789", journeyId: "journey_abcdefgh", claimedAt } }], ack: [{ status: 409, body: { error: "too_late" } }] });
    await expect(prepareClawai(w.deps)).resolves.toBe(true);
    // Its ack is owed too: kept in the marker for runClaimed.
    const at = Date.parse(claimedAt);
    expect(w.marked).toEqual([expect.objectContaining({
      claimId: "claim_123456789", journeyId: "journey_abcdefgh", ok: true, reconciled: true, acked: false,
      ack: { claimId: "claim_123456789", ok: true, timings: { receivedMs: at, appliedMs: at } },
    })]);
    await expect(runAgent(w.deps)).resolves.toBe("already-claimed");
    expect(w.portalCalls(PORTAL.claimPath)).toEqual([]);
    // runClaimed sends it before it waits for the tunnel; a portal that has it already answers 409, which ends it.
    const controller = new AbortController();
    const run = runClaimed(w.deps, controller.signal);
    for (let i = 0; i < 100 && !w.marked.some((m) => m.ackRefused); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await run;
    expect(w.portalCalls(PORTAL.ackPath)).toHaveLength(1);
    expect(w.marked.at(-1)).not.toHaveProperty("ack");
  });

  it("after a restart without a marker, asks past its tries until the web server has read the claim state", async () => {
    const down = Object.assign(new TypeError("fetch failed"), { name: "TypeError" });
    const held = { status: 200, body: { ok: true, prepared: "claimed", claimId: "claim_123456789", journeyId: "journey_abcdefgh" } };
    const w = world({ apply: [...Array.from({ length: DEFAULTS.prepareAttempts + 2 }, () => down), { status: 500 }, held] });
    await expect(prepareClawai(w.deps, undefined, { untilClaimState: true })).resolves.toBe(true);
    expect(w.calls.filter((c) => c.url === `${DEFAULTS.localUrl}${DEFAULTS.applyPath}`)).toHaveLength(DEFAULTS.prepareAttempts + 4);
    expect(w.marked).toEqual([expect.objectContaining({ claimId: "claim_123456789", reconciled: true })]);
    await expect(runAgent(w.deps)).resolves.toBe("already-claimed");
    expect(w.portalCalls(PORTAL.readyPath)).toEqual([]);
    expect(w.portalCalls(PORTAL.claimPath)).toEqual([]);
    // "prepare_failed" is answered after the read: no claim held, the pool goes on.
    const failed = world({ apply: [{ status: 500, body: { ok: false, code: "prepare_failed" } }] });
    await expect(prepareClawai(failed.deps, undefined, { untilClaimState: true })).resolves.toBe(false);
    expect(failed.calls).toHaveLength(2);
  });

  it("after a restart without a marker, keeps asking while the web server's store is unreadable, then reports the claim it holds", async () => {
    const unknown = { status: 503, body: { ok: false, code: "claim_state_unknown" } };
    const held = { status: 200, body: { ok: true, prepared: "claimed", claimId: "claim_123456789", journeyId: "journey_abcdefgh" } };
    const w = world({ apply: [...Array.from({ length: DEFAULTS.prepareAttempts + 2 }, () => unknown), held] });
    await expect(prepareClawai(w.deps, undefined, { untilClaimState: true })).resolves.toBe(true);
    expect(w.calls.filter((c) => c.url === `${DEFAULTS.localUrl}${DEFAULTS.applyPath}`)).toHaveLength(DEFAULTS.prepareAttempts + 3);
    expect(w.marked).toEqual([expect.objectContaining({ claimId: "claim_123456789", reconciled: true })]);
    await expect(runAgent(w.deps)).resolves.toBe("already-claimed");
    expect(w.portalCalls(PORTAL.readyPath)).toEqual([]);
    expect(w.portalCalls(PORTAL.claimPath)).toEqual([]);
  });

  it("gives up without blocking the pool: twice on a failure, at once on a refusal, after its tries when nothing answers", async () => {
    const failing = prepWorld([{ status: 500, body: { ok: false, code: "prepare_failed" } }]);
    await expect(prepareClawai(failing.deps)).resolves.toBe(false);
    expect(failing.calls).toHaveLength(2);

    const refused = prepWorld([{ status: 403, body: { ok: false, code: "loopback_only" } }]);
    await expect(prepareClawai(refused.deps)).resolves.toBe(false);
    expect(refused.calls).toHaveLength(1);

    const silent = prepWorld([new TypeError("fetch failed")]);
    await expect(prepareClawai(silent.deps)).resolves.toBe(false);
    expect(silent.calls).toHaveLength(DEFAULTS.prepareAttempts);

    const stopped = new AbortController();
    stopped.abort();
    const none = prepWorld([{ status: 200, body: { ok: true } }]);
    await expect(prepareClawai(none.deps, stopped.signal)).resolves.toBe(false);
    expect(none.calls).toHaveLength(0);
  });
});
