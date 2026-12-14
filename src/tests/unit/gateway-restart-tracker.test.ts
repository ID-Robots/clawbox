import { describe, expect, it, vi } from "vitest";
import { gatewayRestartHold, gatewayRestartInFlight, holdGatewayRestarts, markGatewayRestartBegun } from "@/lib/gateway-restart-tracker";

describe("gateway restart tracker", () => {
  it("counts overlapping restarts and ignores a second end of the same one", () => {
    expect(gatewayRestartInFlight()).toBe(false);
    const first = markGatewayRestartBegun();
    const second = markGatewayRestartBegun();
    expect(gatewayRestartInFlight()).toBe(true);
    first();
    first();
    expect(gatewayRestartInFlight()).toBe(true);
    second();
    expect(gatewayRestartInFlight()).toBe(false);
  });

  it("is shared by every copy of the module in one process", async () => {
    // Route bundles each load their own copy; the health route has to see the
    // restart the configure route started.
    const over = markGatewayRestartBegun();
    try {
      vi.resetModules();
      const fresh = await import("@/lib/gateway-restart-tracker");
      expect(fresh.gatewayRestartInFlight()).toBe(true);
    } finally {
      over();
    }
  });

  // TASK-3533: a key save's stopped window holds restarts too, and may overlap
  // another window or doctor's hold. Let go in either order, a restart still
  // waits until the last one is.
  it("keeps restarts held until every overlapping hold is let go, whichever goes first", async () => {
    const first = holdGatewayRestarts();
    const second = holdGatewayRestarts();
    let restarted = false;
    const restart = (async () => {
      for (let held = gatewayRestartHold(); held; held = gatewayRestartHold()) await held;
      restarted = true;
    })();
    second();
    await Promise.resolve();
    expect(gatewayRestartHold()).not.toBeNull();
    expect(restarted).toBe(false);
    first();
    await restart;
    expect(restarted).toBe(true);
    expect(gatewayRestartHold()).toBeNull();
  });
});
