import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/openclaw-config", () => ({
  spawnOpenclawCli: vi.fn(),
  restartGateway: vi.fn(),
  gatewayIsAbsent: () => false,
  gatewayReadyWaitMs: () => 1000,
  GatewayNotReadyError: class GatewayNotReadyError extends Error {},
}));
vi.mock("@/lib/openclaw-auth-store", () => ({ readGatewayProviderAuth: vi.fn() }));
vi.mock("@/lib/openclaw-gateway-ws", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openclaw-gateway-ws")>()),
  waitForGatewayRpcReady: vi.fn(async () => true),
}));
vi.mock("@/lib/gateway-unit-job", () => ({
  runUnitJob: vi.fn(),
  UNIT_JOB_SETTLE_BUDGET_MS: 360_000,
  unitIsStopped: (state: { activeState: string }) => state.activeState === "inactive" || state.activeState === "failed",
}));

import {
  _setAuthOpsDepsForTests,
  OpenclawGatewayHeldOfflineError,
  openclawGatewayHeldOffline,
  startOpenclawGatewayAfterOffline,
  stopOpenclawGatewayForOffline,
  withOpenclawGatewayStopped,
} from "@/lib/openclaw-auth-ops";
import { holdGatewayForCredentialMigration, offlineOwnership } from "@/lib/openclaw-offline-ownership";

/**
 * A subscription sign-in stops the gateway, runs `openclaw doctor --fix` and
 * restarts the gateway itself. On 2026-12-20 the Anthropic account pool opened
 * its own stopped window six minutes into that doctor: it pasted nothing, then
 * started the gateway beside a doctor still running, and the sign-in was not
 * saved. The sign-in now holds the gateway for its migration.
 */
function gateway() {
  const stopGateway = vi.fn(async () => {});
  const startGateway = vi.fn(async () => {});
  _setAuthOpsDepsForTests({ stopGateway, startGateway, gatewayUnitDown: async () => true });
  return { stopGateway, startGateway };
}

/** Let every microtask queued so far run. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  _setAuthOpsDepsForTests(null);
  vi.restoreAllMocks();
});

describe("holdGatewayForCredentialMigration", () => {
  it("refuses a stopped window while the sign-in has the gateway: nothing is stopped, nothing started", async () => {
    const g = gateway();
    const release = await holdGatewayForCredentialMigration();
    const work = vi.fn(async () => "pasted");

    await expect(withOpenclawGatewayStopped(work, { waitOutStop: true })).rejects.toBeInstanceOf(OpenclawGatewayHeldOfflineError);

    expect(work).not.toHaveBeenCalled();
    expect(g.stopGateway).not.toHaveBeenCalled();
    expect(g.startGateway).not.toHaveBeenCalled();
    release();
  });

  it("answers held to the account pool's sync until it is released, and a window opens again after", async () => {
    const g = gateway();
    const release = await holdGatewayForCredentialMigration();
    expect(await openclawGatewayHeldOffline()).toBe(true);

    release();

    expect(offlineOwnership().migrations).toBe(0);
    await expect(withOpenclawGatewayStopped(async () => "pasted")).resolves.toBe("pasted");
    expect(g.stopGateway).toHaveBeenCalledTimes(1);
    expect(g.startGateway).toHaveBeenCalledTimes(1);
  });

  it("waits for a window that is already open, its start included, before it takes the gateway", async () => {
    const g = gateway();
    let closeWindow: () => void = () => {};
    const window = withOpenclawGatewayStopped(() => new Promise<void>((resolve) => { closeWindow = resolve; }));
    await settle();
    expect(offlineOwnership().windows).toBe(1);

    let release: (() => void) | null = null;
    const hold = holdGatewayForCredentialMigration().then((r) => { release = r; });
    await settle();
    expect(release).toBeNull();
    expect(offlineOwnership().migrations).toBe(0);

    closeWindow();
    await window;
    await hold;

    expect(g.startGateway).toHaveBeenCalledTimes(1);
    expect(offlineOwnership().migrations).toBe(1);
    (release as (() => void) | null)?.();
  });

  it("goes on beside a window that outlasts its wait, and says so", async () => {
    gateway();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    let closeWindow: () => void = () => {};
    const window = withOpenclawGatewayStopped(() => new Promise<void>((resolve) => { closeWindow = resolve; }));
    await settle();

    const release = await holdGatewayForCredentialMigration({ waitMs: 20 });

    expect(offlineOwnership().migrations).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("still open"));
    release();
    closeWindow();
    await window;
  });

  it("makes a memory index pass wait for the sign-in before it stops the gateway", async () => {
    const g = gateway();
    const writes = vi.spyOn((await import("fs")).default, "writeFileSync").mockImplementation(() => {});
    const release = await holdGatewayForCredentialMigration();

    let stopped = false;
    const pass = stopOpenclawGatewayForOffline().then(() => { stopped = true; });
    await settle();
    expect(stopped).toBe(false);
    expect(g.stopGateway).not.toHaveBeenCalled();

    release();
    await pass;

    expect(g.stopGateway).toHaveBeenCalledTimes(1);
    expect(writes).toHaveBeenCalled();
    await startOpenclawGatewayAfterOffline();
  });

  it("releases once, however often the release is called", async () => {
    gateway();
    const first = await holdGatewayForCredentialMigration();
    const second = await holdGatewayForCredentialMigration();
    first();
    first();
    expect(offlineOwnership().migrations).toBe(1);
    expect(await openclawGatewayHeldOffline()).toBe(true);
    second();
    expect(offlineOwnership().migrations).toBe(0);
  });
});
