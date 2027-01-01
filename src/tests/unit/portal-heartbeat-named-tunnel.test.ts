import fs from "fs/promises";
import { statSync } from "fs";
import os from "os";
import path from "path";
import { createHash } from "crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The heartbeat is the one authenticated channel between the box and the
 * portal, so it is where the named tunnel's credential arrives, rotates and is
 * taken away. The portal's contract (clawbox-website, heartbeat route):
 *
 *   request   `requestBoxTunnelToken: true` asks for the run token.
 *   response  `boxTunnel: { hostname, token? }` once the box is provisioned —
 *             `token` only when asked for; the field is absent altogether when
 *             the box has no named tunnel.
 *
 * The token is a credential for the box's public hostname: it lands in one
 * 0600 file, and never in a log line.
 */

const TEST_ROOT = path.join(os.tmpdir(), `clawbox-named-hb-${process.pid}-${Date.now()}`);
const CF_DIR = path.join(TEST_ROOT, "data", "cloudflared");
const CRED = path.join(CF_DIR, "named-tunnel");
const HOST = "amber-otter-k7m2p9qx4w3n.clawbox.tech";
const TOKEN = "eyJhIjoiYWNjb3VudCIsInQiOiJ0dW5uZWwiLCJzIjoic2VjcmV0In0=";
const TOKEN_2 = "eyJhIjoiYWNjb3VudCIsInQiOiJ0dW5uZWwiLCJzIjoicm90YXRlZCJ9";

const cloudflaredState = {
  getTunnelServiceState: vi.fn(),
  startTunnelService: vi.fn(),
};
vi.mock("@/lib/cloudflared", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/cloudflared")>();
  return { ...real, ...cloudflaredState };
});

let heartbeat: typeof import("@/lib/portal-heartbeat");
let configStore: typeof import("@/lib/config-store");
const fetchMock = vi.fn();
const logged: string[] = [];

async function flush() {
  for (let i = 0; i < 30; i += 1) await new Promise((r) => setTimeout(r, 5));
}

function ok(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function lastRequestBody(): Record<string, unknown> {
  const call = fetchMock.mock.calls.at(-1) as [string, RequestInit];
  return JSON.parse(call[1].body as string);
}

async function beat(url = "https://abc.trycloudflare.com") {
  heartbeat.pushHeartbeatTick(url);
  await flush();
}

beforeAll(async () => {
  process.env.CLAWBOX_ROOT = TEST_ROOT;
  process.env.PORTAL_HEARTBEAT_URL = "https://test.invalid/api/heartbeat";
  await fs.mkdir(CF_DIR, { recursive: true });
  vi.resetModules();
  // @ts-expect-error overriding global fetch
  globalThis.fetch = fetchMock;
  configStore = await import("@/lib/config-store");
  heartbeat = await import("@/lib/portal-heartbeat");
  await configStore.set("clawai_token", "claw_0123456789abcdef0123456789abcdef");
});

afterAll(async () => {
  delete process.env.CLAWBOX_ROOT;
  delete process.env.PORTAL_HEARTBEAT_URL;
  await fs.rm(TEST_ROOT, { recursive: true, force: true });
});

beforeEach(async () => {
  fetchMock.mockReset();
  cloudflaredState.getTunnelServiceState.mockReset().mockResolvedValue("active");
  cloudflaredState.startTunnelService.mockReset().mockResolvedValue({ bootPersisted: true, bootPersistWarning: null });
  await fs.rm(CRED, { force: true });
  await fs.rm(path.join(CF_DIR, "named-refused"), { force: true });
  logged.length = 0;
  for (const level of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  }
});

afterEach(async () => {
  await flush();
  vi.restoreAllMocks();
  // A second answer inside one test must not leak "ask again" into the next.
  fetchMock.mockResolvedValue(ok({ success: true }));
  await beat("https://reset.trycloudflare.com");
});

async function storeCredential(host = HOST, token = TOKEN) {
  await fs.writeFile(CRED, `hostname=${host}\ntoken=${token}\n`, { mode: 0o600 });
}

describe("heartbeat asks for the named-tunnel token only when it needs one", () => {
  it("asks when no credential is on file", async () => {
    fetchMock.mockResolvedValue(ok({ success: true }));
    await beat();
    expect(lastRequestBody().requestBoxTunnelToken).toBe(true);
  });

  it("does not ask when a credential is on file", async () => {
    await storeCredential();
    fetchMock.mockResolvedValue(ok({ success: true, boxTunnel: { hostname: HOST } }));
    await beat();
    expect(lastRequestBody()).not.toHaveProperty("requestBoxTunnelToken");
    expect(lastRequestBody()).toMatchObject({ tunnelUrl: "https://abc.trycloudflare.com" });
  });

  it("asks again after the portal reports a different hostname without a token", async () => {
    await storeCredential();
    fetchMock.mockResolvedValue(ok({ success: true, boxTunnel: { hostname: "other-name-abcdefghjkmn.clawbox.tech" } }));
    await beat();
    expect(lastRequestBody()).not.toHaveProperty("requestBoxTunnelToken");
    await beat();
    expect(lastRequestBody().requestBoxTunnelToken).toBe(true);
  });
});

describe("heartbeat stores the credential the portal hands out", () => {
  it("writes hostname + token owner-only, and never logs the token", async () => {
    fetchMock.mockResolvedValue(ok({ success: true, boxTunnel: { hostname: HOST, token: TOKEN } }));
    await beat();

    expect(await fs.readFile(CRED, "utf-8")).toBe(`hostname=${HOST}\ntoken=${TOKEN}\n`);
    expect(statSync(CRED).mode & 0o777).toBe(0o600);
    // No temp file left behind.
    expect((await fs.readdir(CF_DIR)).filter((f) => f.includes(".tmp"))).toEqual([]);
    expect(logged.join("\n")).not.toContain(TOKEN);
    expect(logged.join("\n")).toContain("named tunnel credential stored");
    // The running tunnel is restarted onto the named credential.
    expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(1);
  });

  it("does not switch Remote Access on for an owner who switched it off", async () => {
    cloudflaredState.getTunnelServiceState.mockResolvedValue("inactive");
    fetchMock.mockResolvedValue(ok({ success: true, boxTunnel: { hostname: HOST, token: TOKEN } }));
    await beat();
    expect(await fs.readFile(CRED, "utf-8")).toContain(HOST);
    expect(cloudflaredState.startTunnelService).not.toHaveBeenCalled();
  });

  it("replaces a rotated token and restarts, but leaves an unchanged one alone", async () => {
    await storeCredential();
    fetchMock.mockResolvedValue(ok({ success: true, boxTunnel: { hostname: HOST, token: TOKEN } }));
    await beat();
    expect(cloudflaredState.startTunnelService).not.toHaveBeenCalled();

    fetchMock.mockResolvedValue(ok({ success: true, boxTunnel: { hostname: HOST, token: TOKEN_2 } }));
    await beat();
    expect(await fs.readFile(CRED, "utf-8")).toContain(`token=${TOKEN_2}`);
    expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(1);
  });

  it("refuses a hostname outside the box zone and a malformed token", async () => {
    for (const boxTunnel of [
      { hostname: "evil.example.com", token: TOKEN },
      { hostname: "a.b.clawbox.tech", token: TOKEN },
      { hostname: HOST, token: "short" },
      { hostname: HOST, token: `${TOKEN}\nhostname=evil.example.com` },
    ]) {
      fetchMock.mockResolvedValue(ok({ success: true, boxTunnel }));
      await beat();
      await expect(fs.stat(CRED)).rejects.toThrow();
    }
    expect(cloudflaredState.startTunnelService).not.toHaveBeenCalled();
  });

  it("does not store a token cloudflared already refused", async () => {
    await fs.writeFile(
      path.join(CF_DIR, "named-refused"),
      `${createHash("sha256").update(TOKEN).digest("hex")}\n`,
    );
    fetchMock.mockResolvedValue(ok({ success: true, boxTunnel: { hostname: HOST, token: TOKEN } }));
    await beat();
    await expect(fs.stat(CRED)).rejects.toThrow();
    expect(cloudflaredState.startTunnelService).not.toHaveBeenCalled();
  });
});

describe("revocation", () => {
  it("clears the credential and restarts into the quick tunnel when the portal stops reporting boxTunnel", async () => {
    await storeCredential();
    fetchMock.mockResolvedValue(ok({ success: true, device: { id: "dev_x" } }));
    await beat(`https://${HOST}`);
    await expect(fs.stat(CRED)).rejects.toThrow();
    expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(1);
    expect(logged.join("\n")).not.toContain(TOKEN);
  });

  it("clears the credential when the portal no longer accepts the box (unpaired)", async () => {
    await storeCredential();
    fetchMock.mockResolvedValue(new Response("", { status: 401 }));
    await beat(`https://${HOST}`);
    await expect(fs.stat(CRED)).rejects.toThrow();
    expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(1);
  });

  it("keeps the credential through a failed or unreadable heartbeat", async () => {
    await storeCredential();
    fetchMock.mockResolvedValue(new Response("upstream down", { status: 502 }));
    await beat(`https://${HOST}`);
    fetchMock.mockResolvedValue(new Response("not json", { status: 200 }));
    await beat(`https://${HOST}`);
    fetchMock.mockRejectedValue(new Error("ENETUNREACH"));
    await beat(`https://${HOST}`);
    expect(await fs.readFile(CRED, "utf-8")).toContain(TOKEN);
    expect(cloudflaredState.startTunnelService).not.toHaveBeenCalled();
  });

  it("a box with nothing on file and no boxTunnel changes nothing", async () => {
    fetchMock.mockResolvedValue(ok({ success: true }));
    await beat();
    await expect(fs.stat(CRED)).rejects.toThrow();
    expect(cloudflaredState.startTunnelService).not.toHaveBeenCalled();
  });
});

/**
 * TASK-2501: a subscription linked for its plan alone is an account credential
 * the heartbeat names the box with, so a link-only box can be handed a named
 * tunnel. When the last account credential leaves the box — an unlink, or a
 * ClawBox AI sign-out — that hostname is not the box's to serve any more.
 */
describe("the named tunnel follows the account off the box", () => {
  const LINK_TOKEN = "claw_fedcba9876543210fedcba9876543210";
  const CLAWAI_TOKEN = "claw_0123456789abcdef0123456789abcdef";

  afterEach(async () => {
    await configStore.set("subscription_link_token", undefined);
    await configStore.set("clawai_token", CLAWAI_TOKEN);
  });

  it("a link-only box is provisioned, and unlinking revokes the tunnel and restarts it on the quick one", async () => {
    await configStore.set("clawai_token", undefined);
    await configStore.set("subscription_link_token", LINK_TOKEN);
    fetchMock.mockResolvedValue(ok({ success: true, boxTunnel: { hostname: HOST, token: TOKEN } }));
    await beat();
    expect((fetchMock.mock.calls.at(-1) as [string, RequestInit])[1].headers).toMatchObject({ Authorization: `Bearer ${LINK_TOKEN}` });
    expect(await fs.readFile(CRED, "utf-8")).toContain(`hostname=${HOST}`);
    cloudflaredState.startTunnelService.mockClear();

    // The unlink route removes the link, then asks this.
    await configStore.set("subscription_link_token", undefined);
    expect(await heartbeat.revokeNamedTunnelWithoutAccount("unlinked")).toBe(true);

    await expect(fs.stat(CRED)).rejects.toThrow();
    expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(1);
  });

  it("does not write the tunnel a heartbeat answered after the link was removed", async () => {
    await configStore.set("clawai_token", undefined);
    await configStore.set("subscription_link_token", LINK_TOKEN);
    fetchMock.mockImplementation(async () => {
      // The unlink lands while the portal answers.
      await configStore.set("subscription_link_token", undefined);
      return ok({ success: true, boxTunnel: { hostname: HOST, token: TOKEN } });
    });
    await beat();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(fs.stat(CRED)).rejects.toThrow();
    expect(cloudflaredState.startTunnelService).not.toHaveBeenCalled();
  });

  it("does not hand one account's answer to another that took its place meanwhile", async () => {
    await configStore.set("clawai_token", undefined);
    await configStore.set("subscription_link_token", LINK_TOKEN);
    fetchMock.mockImplementation(async () => {
      await configStore.set("subscription_link_token", "claw_99999999999999999999999999999999");
      return ok({ success: true, boxTunnel: { hostname: HOST, token: TOKEN } });
    });
    await beat();
    await expect(fs.stat(CRED)).rejects.toThrow();
  });

  it("keeps the tunnel while a ClawBox AI token is still on the box", async () => {
    await storeCredential();
    await configStore.set("subscription_link_token", undefined);
    expect(await heartbeat.revokeNamedTunnelWithoutAccount("unlinked")).toBe(false);
    expect(await fs.readFile(CRED, "utf-8")).toContain(`hostname=${HOST}`);
    expect(cloudflaredState.startTunnelService).not.toHaveBeenCalled();
  });

  it("a heartbeat on a box left with no account token revokes the tunnel — a ClawBox AI sign-out included", async () => {
    await storeCredential();
    await configStore.set("clawai_token", undefined);
    await beat("https://after-sign-out.trycloudflare.com");
    // Nothing to name the account with, so nothing is sent — and the
    // hostname the departed account was given is dropped.
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(fs.stat(CRED)).rejects.toThrow();
    expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(1);
  });

  it("a failed restart is not reported as a revoke, and every later pass retries it until the old tunnel is gone", async () => {
    const MODE = path.join(CF_DIR, "tunnel.mode");
    try {
      await storeCredential();
      // run-tunnel.sh marks the named tunnel it serves.
      await fs.writeFile(MODE, "named\n");
      await configStore.set("clawai_token", undefined);
      cloudflaredState.startTunnelService.mockRejectedValueOnce(new Error("sudo: a password is required"));
      expect(await heartbeat.revokeNamedTunnelWithoutAccount("unlinked")).toBe(false);
      // The credential still goes: the next start must not serve it.
      await expect(fs.stat(CRED)).rejects.toThrow();
      expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(1);

      // The next heartbeat finds the old tunnel still running on it and retries.
      await beat("https://after-unlink.trycloudflare.com");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(2);

      // Once the unit runs the quick tunnel, nothing is restarted again.
      await fs.writeFile(MODE, "quick\n");
      expect(await heartbeat.revokeNamedTunnelWithoutAccount("unlinked")).toBe(false);
      expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(2);

      // A retry that goes through is reported as the revoke.
      await fs.writeFile(MODE, "named\n");
      expect(await heartbeat.revokeNamedTunnelWithoutAccount("unlinked")).toBe(true);
      expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(3);
    } finally {
      await fs.rm(MODE, { force: true });
    }
  });

  it("a stopped tunnel needs no restart: the revoke holds, and a stale mode file on a stopped unit is left alone", async () => {
    const MODE = path.join(CF_DIR, "tunnel.mode");
    try {
      await storeCredential();
      await configStore.set("clawai_token", undefined);
      cloudflaredState.getTunnelServiceState.mockResolvedValue("inactive");
      expect(await heartbeat.revokeNamedTunnelWithoutAccount("unlinked")).toBe(true);
      await fs.writeFile(MODE, "named\n");
      expect(await heartbeat.revokeNamedTunnelWithoutAccount("unlinked")).toBe(false);
      expect(cloudflaredState.startTunnelService).not.toHaveBeenCalled();
    } finally {
      await fs.rm(MODE, { force: true });
    }
  });

  it("a revoke the portal asked for whose restart failed is retried by the next heartbeat, with the account still on the box", async () => {
    const MODE = path.join(CF_DIR, "tunnel.mode");
    try {
      await storeCredential();
      await fs.writeFile(MODE, "named\n");
      cloudflaredState.startTunnelService.mockRejectedValueOnce(new Error("sudo: a password is required"));
      // The portal stops reporting a named tunnel for this box.
      fetchMock.mockResolvedValue(ok({ success: true }));
      await beat(`https://${HOST}`);
      await expect(fs.stat(CRED)).rejects.toThrow();
      expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(1);

      // The ClawBox AI token is still there; the next beat retries the restart all the same.
      cloudflaredState.startTunnelService.mockRejectedValueOnce(new Error("sudo: a password is required"));
      await beat("https://next-beat.trycloudflare.com");
      expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(2);

      // A tick with no tunnel URL yet pushes nothing, but retries too.
      fetchMock.mockClear();
      heartbeat.pushHeartbeatTick(null);
      await flush();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(3);

      // Once it went through and the unit runs the quick tunnel, a tick restarts nothing.
      await fs.writeFile(MODE, "quick\n");
      heartbeat.pushHeartbeatTick(null);
      await flush();
      expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(3);
    } finally {
      await fs.rm(MODE, { force: true });
    }
  });

  it("a unit whose state cannot be read is neither restarted nor reported revoked", async () => {
    await storeCredential();
    await configStore.set("clawai_token", undefined);
    cloudflaredState.getTunnelServiceState.mockResolvedValue("unknown");
    expect(await heartbeat.revokeNamedTunnelWithoutAccount("unlinked")).toBe(false);
    await expect(fs.stat(CRED)).rejects.toThrow();
    expect(cloudflaredState.startTunnelService).not.toHaveBeenCalled();
  });

  // Root ignores the folder's mode, so the unlink cannot be refused there.
  it.skipIf(process.getuid?.() === 0)("does not report a revoke when the credential could not be removed", async () => {
    await storeCredential();
    await configStore.set("clawai_token", undefined);
    // Readable, but its folder refuses the unlink.
    await fs.chmod(CF_DIR, 0o500);
    try {
      expect(await heartbeat.revokeNamedTunnelWithoutAccount("unlinked")).toBe(false);
      expect(await fs.readFile(CRED, "utf-8")).toContain(`hostname=${HOST}`);
      expect(cloudflaredState.startTunnelService).not.toHaveBeenCalled();
    } finally {
      await fs.chmod(CF_DIR, 0o700);
    }
  });

  it("does not revoke on a store it cannot read — that is not an unpaired box", async () => {
    await storeCredential();
    const configPath = path.join(TEST_ROOT, "data", "config.json");
    const saved = await fs.readFile(configPath, "utf-8");
    await fs.writeFile(configPath, "{ half-written");
    try {
      expect(await heartbeat.revokeNamedTunnelWithoutAccount("unlinked")).toBe(false);
      expect(await fs.readFile(CRED, "utf-8")).toContain(`hostname=${HOST}`);
    } finally {
      await fs.writeFile(configPath, saved);
    }
  });
});

/**
 * A trial box waits in the pool with a named tunnel and no account: having none
 * is normal until it is claimed. Only a box known to be waiting keeps it.
 */
describe("a trial box waiting for its claim", () => {
  const CLAWAI_TOKEN = "claw_0123456789abcdef0123456789abcdef";
  const CLAIM = {
    claimId: "claim-1",
    journeyId: "journey-1",
    claimedAt: new Date().toISOString(),
    loginTokenSha256: "a".repeat(64),
    loginTokenExpiresAt: "2026-01-01T01:00:00.000Z",
    portalUrl: "https://portal.invalid",
  };
  type FileState = "there" | "absent" | "unreadable";

  /** What the web server sees of root's trial.env and of the pool agent's claimed marker. */
  function box(trialEnv: FileState, claimedMarker: FileState = "absent") {
    const states: Record<string, FileState> = {
      "/etc/clawbox/trial.env": trialEnv,
      "/var/lib/clawbox/trial-claimed": claimedMarker,
    };
    const realStat = fs.stat;
    vi.spyOn(fs, "stat").mockImplementation((async (file: string) => {
      const state = states[file];
      if (!state) return realStat(file);
      if (state === "there") return {};
      throw Object.assign(new Error(state), { code: state === "absent" ? "ENOENT" : "EACCES" });
    }) as unknown as typeof fs.stat);
  }

  async function expectKept() {
    expect(await fs.readFile(CRED, "utf-8")).toContain(`hostname=${HOST}`);
    expect(cloudflaredState.startTunnelService).not.toHaveBeenCalled();
  }

  async function expectDropped() {
    await expect(fs.readFile(CRED, "utf-8")).rejects.toThrow();
    expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(1);
  }

  beforeEach(async () => {
    await storeCredential();
    await configStore.set("clawai_token", undefined);
  });

  afterEach(async () => {
    await configStore.set("trial", undefined);
    await configStore.set("clawai_token", CLAWAI_TOKEN);
    await configStore.set("trial_clawai_pending", undefined);
  });

  it("keeps its named tunnel without an account, beat after beat", async () => {
    box("there");
    await beat(`https://${HOST}`);
    await beat(`https://${HOST}`);
    expect(fetchMock).not.toHaveBeenCalled();
    await expectKept();
  });

  it("drops it once claimed, when the account is gone", async () => {
    box("there", "there");
    await configStore.set("trial", CLAIM);
    await beat(`https://${HOST}`);
    await expectDropped();
  });

  it("keeps it through a claim whose ClawBox AI token is still being saved, and no longer", async () => {
    box("there", "there");
    await configStore.set("trial", CLAIM);
    await configStore.set("trial_clawai_pending", CLAIM.claimId);
    await beat(`https://${HOST}`);
    await expectKept();
    await configStore.set("trial_clawai_pending", undefined);
    await beat(`https://${HOST}`);
    await expectDropped();
  });

  it("keeps it for the 40 minutes a claim's sign-in can take, and drops it after them with the mark left behind", async () => {
    box("there", "there");
    const claimedAgo = (minutes: number) => ({ ...CLAIM, claimedAt: new Date(Date.now() - minutes * 60_000).toISOString() });
    await configStore.set("trial_clawai_pending", CLAIM.claimId);
    await configStore.set("trial", claimedAgo(39));
    await beat(`https://${HOST}`);
    await expectKept();
    await configStore.set("trial", claimedAgo(41));
    await beat(`https://${HOST}`);
    await expectDropped();
  });

  it("drops it when the claim's time on file is damaged", async () => {
    box("there", "there");
    await configStore.set("trial", { ...CLAIM, claimedAt: { toString: null } });
    await configStore.set("trial_clawai_pending", CLAIM.claimId);
    await beat(`https://${HOST}`);
    await expectDropped();
  });

  it("drops it when the claim's time on file is still to come", async () => {
    box("there", "there");
    await configStore.set("trial", { ...CLAIM, claimedAt: new Date(Date.now() + 60 * 60_000).toISOString() });
    await configStore.set("trial_clawai_pending", CLAIM.claimId);
    await beat(`https://${HOST}`);
    await expectDropped();
  });

  it("drops it when the token still to come is another claim's", async () => {
    box("there", "there");
    await configStore.set("trial", CLAIM);
    await configStore.set("trial_clawai_pending", "claim-0");
    await beat(`https://${HOST}`);
    await expectDropped();
  });

  it("a normal box with a leftover mark still drops it", async () => {
    box("absent");
    await configStore.set("trial", CLAIM);
    await configStore.set("trial_clawai_pending", CLAIM.claimId);
    await beat(`https://${HOST}`);
    await expectDropped();
  });

  it("drops it when only the store knows of the claim", async () => {
    box("there");
    await configStore.set("trial", CLAIM);
    await beat(`https://${HOST}`);
    await expectDropped();
  });

  it("drops it when only the claimed marker is left, as after a factory reset", async () => {
    box("there", "there");
    await beat(`https://${HOST}`);
    await expectDropped();
  });

  it("a normal box without an account drops it", async () => {
    box("absent");
    await beat(`https://${HOST}`);
    await expectDropped();
  });

  it.each([401, 403])("drops it when the portal refuses the box (%i)", async (status) => {
    box("there");
    await configStore.set("clawai_token", CLAWAI_TOKEN);
    fetchMock.mockResolvedValue(new Response("", { status }));
    await beat(`https://${HOST}`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expectDropped();
  });

  it("drops it when the portal asks for the revoke", async () => {
    box("there");
    await configStore.set("clawai_token", CLAWAI_TOKEN);
    fetchMock.mockResolvedValue(ok({ success: true }));
    await beat(`https://${HOST}`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expectDropped();
  });

  it("still finishes an earlier revoke whose restart failed", async () => {
    const MODE = path.join(CF_DIR, "tunnel.mode");
    box("there");
    await fs.rm(CRED);
    await fs.writeFile(MODE, "named\n");
    try {
      await beat(`https://${HOST}`);
      expect(cloudflaredState.startTunnelService).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(MODE, { force: true });
    }
  });

  it("drops it when it cannot be read whether this is a trial box", async () => {
    box("unreadable");
    await beat(`https://${HOST}`);
    await expectDropped();
  });

  it("drops it when the claimed marker cannot be read", async () => {
    box("there", "unreadable");
    await beat(`https://${HOST}`);
    await expectDropped();
  });

  it("is not taken for unclaimed while the store cannot be read", async () => {
    box("there");
    const { isUnclaimedTrialBox } = await import("@/lib/trial");
    expect(await isUnclaimedTrialBox()).toBe(true);
    const configPath = path.join(TEST_ROOT, "data", "config.json");
    const saved = await fs.readFile(configPath, "utf-8");
    await fs.writeFile(configPath, "{ half-written");
    try {
      expect(await isUnclaimedTrialBox()).toBe(false);
    } finally {
      await fs.writeFile(configPath, saved);
    }
  });

  it("drops it when the stored claim cannot be made out", async () => {
    box("there");
    await configStore.set("trial", { claimId: 7 });
    await beat(`https://${HOST}`);
    await expectDropped();
  });
});
