import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TEST_ROOT = path.join(os.tmpdir(), `clawbox-portal-heartbeat-tests-${process.pid}-${Date.now()}`);

let heartbeat: typeof import("@/lib/portal-heartbeat");
let configStore: typeof import("@/lib/config-store");
const fetchMock = vi.fn();

async function flushHeartbeat() {
  // pushHeartbeatIfChanged is fire-and-forget. Yield until microtasks settle
  // and the inFlight promise resolves.
  for (let i = 0; i < 25; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

beforeAll(async () => {
  process.env.CLAWBOX_ROOT = TEST_ROOT;
  process.env.CLOUDFLARED_BIN = path.join(TEST_ROOT, "fake-cf");
  process.env.PORTAL_HEARTBEAT_URL = "https://test.invalid/api/heartbeat";
  await fs.mkdir(path.join(TEST_ROOT, "data"), { recursive: true });
  vi.resetModules();
  // @ts-expect-error overriding global fetch
  globalThis.fetch = fetchMock;
  configStore = await import("@/lib/config-store");
  heartbeat = await import("@/lib/portal-heartbeat");
});

afterAll(async () => {
  delete process.env.CLAWBOX_ROOT;
  delete process.env.CLOUDFLARED_BIN;
  delete process.env.PORTAL_HEARTBEAT_URL;
  await fs.rm(TEST_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  fetchMock.mockReset();
});

afterEach(async () => {
  await flushHeartbeat();
});

describe("portal-heartbeat — pushHeartbeatIfChanged", () => {
  it("does nothing when tunnelUrl is null", async () => {
    heartbeat.pushHeartbeatIfChanged(null);
    await flushHeartbeat();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing when no clawai_token is configured", async () => {
    await configStore.set("clawai_token", undefined);
    heartbeat.pushHeartbeatIfChanged("https://abc.trycloudflare.com");
    await flushHeartbeat();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing when clawai_token is malformed (missing claw_ prefix)", async () => {
    await configStore.set("clawai_token", "garbage-token");
    heartbeat.pushHeartbeatIfChanged("https://def.trycloudflare.com");
    await flushHeartbeat();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts deviceId+tunnelUrl+name with bearer token to portal heartbeat URL", async () => {
    await configStore.set("clawai_token", "claw_0123456789abcdef0123456789abcdef");
    fetchMock.mockResolvedValue(new Response("", { status: 200 }));
    heartbeat.pushHeartbeatIfChanged("https://newurl.trycloudflare.com");
    await flushHeartbeat();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://test.invalid/api/heartbeat");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toMatch(
      /^Bearer claw_/,
    );
    const body = JSON.parse(init.body as string) as {
      deviceId: string;
      tunnelUrl: string;
      name: string;
    };
    expect(body.tunnelUrl).toBe("https://newurl.trycloudflare.com");
    expect(body.deviceId).toMatch(/^dev_[a-f0-9]{16}$/);
    expect(body.name).toMatch(/^ClawBox-[A-F0-9]{4}$/);
  });

  it("does not re-post the same URL twice in a row", async () => {
    await configStore.set("clawai_token", "claw_0123456789abcdef0123456789abcdef");
    fetchMock.mockResolvedValue(new Response("", { status: 200 }));
    heartbeat.pushHeartbeatIfChanged("https://stable.trycloudflare.com");
    await flushHeartbeat();
    heartbeat.pushHeartbeatIfChanged("https://stable.trycloudflare.com");
    await flushHeartbeat();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops retrying after the portal returns 401 (auth rejected)", async () => {
    await configStore.set("clawai_token", "claw_0123456789abcdef0123456789abcdef");
    fetchMock.mockResolvedValueOnce(new Response("", { status: 401 }));
    heartbeat.pushHeartbeatIfChanged("https://rejected.trycloudflare.com");
    await flushHeartbeat();
    // Same URL after a 401 must not retry.
    fetchMock.mockResolvedValue(new Response("", { status: 200 }));
    heartbeat.pushHeartbeatIfChanged("https://rejected.trycloudflare.com");
    await flushHeartbeat();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("portal-heartbeat — pushHeartbeatTick (periodic liveness)", () => {
  it("pushes even when the URL hasn't changed since the last push", async () => {
    // The IfChanged guard intentionally skips repeats; the Tick path
    // intentionally doesn't, because the portal's lastSeenAt freshness
    // check needs every ~5 minutes' worth of activity even when the
    // URL is rock-stable.
    await configStore.set("clawai_token", "claw_0123456789abcdef0123456789abcdef");
    fetchMock.mockResolvedValue(new Response("", { status: 200 }));

    heartbeat.pushHeartbeatIfChanged("https://stable.trycloudflare.com");
    await flushHeartbeat();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    heartbeat.pushHeartbeatTick("https://stable.trycloudflare.com");
    await flushHeartbeat();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // And again — every tick re-pushes.
    heartbeat.pushHeartbeatTick("https://stable.trycloudflare.com");
    await flushHeartbeat();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does nothing when tunnelUrl is null (no tunnel published yet)", async () => {
    heartbeat.pushHeartbeatTick(null);
    await flushHeartbeat();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing when no clawai_token is configured", async () => {
    await configStore.set("clawai_token", undefined);
    heartbeat.pushHeartbeatTick("https://abc.trycloudflare.com");
    await flushHeartbeat();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts the same payload shape as the URL-change path", async () => {
    await configStore.set("clawai_token", "claw_0123456789abcdef0123456789abcdef");
    fetchMock.mockResolvedValue(new Response("", { status: 200 }));
    heartbeat.pushHeartbeatTick("https://liveness.trycloudflare.com");
    await flushHeartbeat();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as {
      deviceId: string;
      tunnelUrl: string;
      name: string;
    };
    expect(body.tunnelUrl).toBe("https://liveness.trycloudflare.com");
    expect(body.deviceId).toMatch(/^dev_[a-f0-9]{16}$/);
    expect(body.name).toMatch(/^ClawBox-[A-F0-9]{4}$/);
  });

  // TASK-2501: a box whose subscription is linked for its plan alone has no
  // ClawBox AI token, and Remote Control's tunnel still hangs off the account.
  it("names the account with the linked subscription's token on a box with no ClawBox AI token", async () => {
    await configStore.set("clawai_token", undefined);
    await configStore.set("subscription_link_token", "claw_fedcba9876543210fedcba9876543210");
    try {
      fetchMock.mockResolvedValue(new Response("", { status: 200 }));
      heartbeat.pushHeartbeatTick("https://linked.trycloudflare.com");
      await flushHeartbeat();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect((init.headers as Record<string, string>).Authorization).toBe(
        "Bearer claw_fedcba9876543210fedcba9876543210",
      );
    } finally {
      await configStore.set("subscription_link_token", undefined);
    }
  });

  it("prefers the ClawBox AI token when the box holds both", async () => {
    await configStore.set("clawai_token", "claw_0123456789abcdef0123456789abcdef");
    await configStore.set("subscription_link_token", "claw_fedcba9876543210fedcba9876543210");
    try {
      fetchMock.mockResolvedValue(new Response("", { status: 200 }));
      heartbeat.pushHeartbeatTick("https://both.trycloudflare.com");
      await flushHeartbeat();
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect((init.headers as Record<string, string>).Authorization).toBe(
        "Bearer claw_0123456789abcdef0123456789abcdef",
      );
    } finally {
      await configStore.set("subscription_link_token", undefined);
    }
  });
});

describe("portal-heartbeat — getOrCreateDeviceId", () => {
  it("gives two first callers at once the same id, the one it saved (no /etc/machine-id to read)", async () => {
    const file = path.join(TEST_ROOT, "data", "cloudflared", "device-id");
    await fs.rm(file, { force: true });
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    try {
      const [a, b] = await Promise.all([heartbeat.getOrCreateDeviceId(), heartbeat.getOrCreateDeviceId()]);
      expect(a).toMatch(/^dev_[a-f0-9]{16}$/);
      expect(b).toBe(a);
      expect((await fs.readFile(file, "utf8")).trim()).toBe(a);
      expect(await heartbeat.getOrCreateDeviceId()).toBe(a);
    } finally {
      Object.defineProperty(process, "platform", platform);
      await fs.rm(file, { force: true });
    }
  });
});
