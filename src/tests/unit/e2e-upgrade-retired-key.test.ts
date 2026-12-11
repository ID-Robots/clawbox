import { describe, expect, it } from "vitest";
import {
  describePass,
  retiredKeyPathMissed,
  type DoctorPass,
} from "../../../e2e-install/helpers/openclaw-plugin-migration";

/**
 * The upgrade spec's verdict on its first doctor pass, pinned here because the
 * spec itself needs a container.
 *
 * `retiredKeyPathMissed` answers one question: did that pass exercise the path
 * a retired config key opens? The pinned core's strict order is repair after
 * codex's obligation rewrite. A pass that recorded the obligation but could not
 * converge it — the updating parent still held the install records — commits
 * the repair first by design, and the installer carries the deferred plugin's
 * config across the write. That pass exercised the path too, so it must not be
 * reported as a fixture miss; the strict order stays for every other pass.
 */

const pass = (over: Partial<DoctorPass> = {}): DoctorPass => ({
  exit: 0,
  retiredKey: true,
  refreshed: true,
  rewriteAt: 100,
  automaticRepairAt: 200,
  deferredConvergence: false,
  migratedLegacyKeys: true,
  cronDeferral: false,
  conflictPhase: null,
  conflictLine: null,
  complete: true,
  ...over,
});

describe("retiredKeyPathMissed", () => {
  it("accepts the strict order: the repair follows codex's obligation rewrite", () => {
    expect(retiredKeyPathMissed(pass())).toBeNull();
  });

  it("accepts a repair committed before the rewrite when convergence was deferred", () => {
    expect(retiredKeyPathMissed(pass({ rewriteAt: 200, automaticRepairAt: 100, deferredConvergence: true }))).toBeNull();
  });

  it("still calls a repair before the rewrite a fixture miss when nothing was deferred", () => {
    expect(retiredKeyPathMissed(pass({ rewriteAt: 200, automaticRepairAt: 100 }))).toBe(
      "fixture: the config repair did not follow codex's obligation rewrite; the conflict path was not exercised",
    );
  });

  it("rejects a pass that never recorded the obligation, deferred or not", () => {
    for (const deferredConvergence of [false, true]) {
      expect(retiredKeyPathMissed(pass({ rewriteAt: -1, deferredConvergence }))).toBe(
        "fixture: doctor never recorded codex's obligation in its first pass",
      );
    }
  });

  it("keeps the fixture reasons ahead of the order, so a deferred pass explains what was missing", () => {
    expect(retiredKeyPathMissed(undefined)).toBe(
      "fixture: no doctor pass in openclaw_install's journal after the trigger",
    );
    expect(retiredKeyPathMissed(pass({ cronDeferral: true, rewriteAt: -1 }))).toBe(
      "fixture: the container's cron partition is not ready; doctor deferred the heartbeat repair",
    );
    expect(retiredKeyPathMissed(pass({ retiredKey: false, automaticRepairAt: -1 }))).toBe(
      "fixture: the config held no key the new core retires; the conflict path was not exercised",
    );
    expect(retiredKeyPathMissed(pass({ refreshed: false }))).toBe(
      "fixture: doctor did not refresh the stale codex plugin in its first pass",
    );
  });
});

describe("describePass", () => {
  it("names the deferral, so the job log tells a deferred pass from a strict one", () => {
    const line = describePass(pass({ rewriteAt: 200, automaticRepairAt: 100, deferredConvergence: true }), 0);
    expect(line).toContain("obligation rewrite yes");
    expect(line).toContain("automatic config repair yes");
    expect(line).toContain("convergence deferred yes");
    expect(describePass(pass(), 0)).toContain("convergence deferred no");
  });
});
