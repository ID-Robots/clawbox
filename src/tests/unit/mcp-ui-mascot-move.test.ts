/**
 * `ui_mascot_move` (mcp/tools/desktop.ts, TASK-4068): the tool puts a move on
 * the ring and says it happened only once a desktop answered. The device is a
 * stub: the notice ring of /setup-api/kv, with what the desktops put on it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { apiGet, apiPost, apiTry } = vi.hoisted(() => ({ apiGet: vi.fn(), apiPost: vi.fn(), apiTry: vi.fn() }));
vi.mock("../../../mcp/lib/api", () => ({ apiGet, apiPost, apiTry, API_BASE: "http://127.0.0.1:80", CLAWBOX_ROOT: "/srv/clawbox" }));

import type { McpContext } from "../../../mcp/lib/context";
import { captureRegistrar, type CallOutcome } from "../helpers/mcp-registrar";
import { registerDesktopTools } from "../../../mcp/tools/desktop";
import { MASCOT_MOVE_FRESH_MS } from "@/lib/mascot-move";

const ctx = (edition: "openclaw" | "hermes"): McpContext => ({
  edition, install: edition, appHarness: edition, profile: "full",
  capabilities: { screenGrabber: null, imageConvert: false, journal: false, du: false },
  providers: [], emailCanRead: false, codingAgent: true, canGenerateImages: false,
});
function harness(edition: "openclaw" | "hermes" = "openclaw") {
  const h = captureRegistrar(edition);
  registerDesktopTools(h.reg, ctx(edition));
  return h;
}

let ring: Record<string, unknown>[] = [];
/** Each open desktop: how long until it answers, and what. */
let desktops: Array<{ after: number; why: string }> = [];
let pushed: Record<string, unknown>[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  ring = []; desktops = []; pushed = [];
  apiPost.mockReset().mockImplementation(async (_path: string, body: { key: string; value: string }) => {
    expect(body.key).toBe("ui:pending-action");
    const action = JSON.parse(body.value) as Record<string, unknown>;
    pushed.push(action);
    for (const d of desktops) setTimeout(() => { ring.push({ type: "mascot_moved", cmd: action.cmd, why: d.why }); }, d.after);
    return {};
  });
  apiGet.mockReset().mockImplementation(async (_path: string, opts: { query: { key: string } }) => ({ value: opts.query.key === "ui:pending-actions" ? JSON.stringify(ring) : null }));
});
afterEach(() => { vi.useRealTimers(); });

/** Call the tool and let up to `ms` pass; how it ended and when. */
async function move(to: string, edition: "openclaw" | "hermes" = "openclaw"): Promise<{ out: CallOutcome; ms: number }> {
  const started = Date.now();
  let ms = -1;
  const call = harness(edition).call("ui_mascot_move", { to }).then((out) => { ms = Date.now() - started; return out; });
  await vi.advanceTimersByTimeAsync(20_000);
  return { out: await call, ms };
}

describe("ui_mascot_move", () => {
  it("is a core tool on both editions, takes the four moves, and names the setting that hides the mascot", () => {
    for (const edition of ["openclaw", "hermes"] as const) {
      const tool = harness(edition).get("ui_mascot_move");
      expect(tool.opts).toMatchObject({ editions: ["openclaw", "hermes"], profile: "core", readOnly: false });
      expect(tool.description).toContain("ui_mascot_hidden");
      for (const to of ["left", "right", "middle", "stop"]) expect(tool.shape.to.safeParse(to).success).toBe(true);
      expect(tool.shape.to.safeParse("up").success).toBe(false);
    }
  });

  for (const [to, said] of [["left", /left end/], ["right", /right end/], ["middle", /middle/], ["stop", /stopped/]] as const) {
    it(`${to}: success only after a desktop answered`, async () => {
      desktops = [{ after: 1900, why: "done" }];
      const { out, ms } = await move(to, to === "left" ? "hermes" : "openclaw");
      expect(pushed).toHaveLength(1);
      expect(pushed[0]).toMatchObject({ type: "mascot_move", to });
      expect(out.isError).toBe(false);
      expect(out.isError ? "" : out.text).toMatch(said);
      expect(ms).toBeGreaterThanOrEqual(1900);
      expect(ms).toBeLessThan(2600);
    });
  }

  it("takes one desktop's yes over another's no, whichever came first", async () => {
    desktops = [{ after: 300, why: "absent" }, { after: 5900, why: "done" }];
    expect((await move("left")).out.isError).toBe(false);
    desktops = [{ after: 300, why: "done" }, { after: 310, why: "hidden" }];
    expect((await move("left")).out.isError).toBe(false);
  });

  it("each of two calls at once finds its own answer", async () => {
    desktops = [{ after: 300, why: "done" }];
    const tools = harness();
    const calls = ["left", "stop"].map((to) => tools.call("ui_mascot_move", { to }));
    await vi.advanceTimersByTimeAsync(20_000);
    const [left, stop] = await Promise.all(calls);
    expect(left.isError ? left.error.message : left.text).toMatch(/left end/);
    expect(stop.isError ? stop.error.message : stop.text).toMatch(/stopped/);
  });

  for (const [why, said] of [["hidden", /hidden/], ["absent", /no mascot/], ["held", /holding/]] as const) {
    it(`says plainly when the mascot is ${why}`, async () => {
      desktops = [{ after: 500, why }];
      const { out, ms } = await move("right");
      expect(out.isError && out.error.message).toMatch(said);
      expect(out.isError && out.error.message).toMatch(/not move|nothing moved/);
      // Not before every desktop that could still move it has had its time.
      expect(ms).toBeGreaterThanOrEqual(MASCOT_MOVE_FRESH_MS + 1000);
      expect(ms).toBeLessThan(7500);
    });
  }

  it("says plainly when no desktop is open, and is not fooled by the last move's answer", async () => {
    ring.push({ type: "mascot_moved", cmd: "an older move", why: "done" });
    const { out, ms } = await move("stop");
    expect(out.isError && out.error.message).toMatch(/^No open desktop answered, so it is not known whether/);
    // Its answer may be what got lost, so it does not claim that nothing moved.
    expect(out.isError && out.error.message).not.toMatch(/did not move|nothing moved/);
    expect(ms).toBeGreaterThanOrEqual(MASCOT_MOVE_FRESH_MS + 1000);
    expect(ms).toBeLessThan(7500);
  });
});
