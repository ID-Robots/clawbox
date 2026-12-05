import { describe, expect, it, vi, beforeEach } from "vitest";

// GitHub #1269: what counts as agent work an update would kill.
vi.mock("@/lib/coding-agent", () => ({ runningCount: vi.fn(() => 0) }));
vi.mock("@/lib/openclaw-gateway-ws", () => ({
  gatewayWsActiveSessions: vi.fn(async () => ({ mainSessionKey: "main", sessionKeys: [] as string[] })),
}));

import { runningCount } from "@/lib/coding-agent";
import { gatewayWsActiveSessions } from "@/lib/openclaw-gateway-ws";
import {
  GATEWAY_DRAIN_MAX_MS,
  UPDATE_BUSY_WAIT_DEFAULT_MS,
  activeAgentWork,
  describeAgentWork,
  drainGatewayForStop,
  updateBusyWaitMs,
  waitForAgentWork,
  type ActiveAgentWork,
  type GatewayCall,
} from "@/lib/update-busy";

describe("activeAgentWork", () => {
  beforeEach(() => {
    vi.mocked(runningCount).mockReturnValue(0);
    vi.mocked(gatewayWsActiveSessions).mockResolvedValue({ mainSessionKey: "main", sessionKeys: [] });
  });

  it("is idle when nothing runs", async () => {
    expect(await activeAgentWork()).toEqual({ coding: 0, agents: 0, total: 0 });
  });

  it("adds live coding runs and gateway sessions with an active run", async () => {
    vi.mocked(runningCount).mockReturnValue(2);
    vi.mocked(gatewayWsActiveSessions).mockResolvedValue({
      mainSessionKey: "main",
      sessionKeys: ["agent:main:main", "agent:main:subagent:x"],
    });
    expect(await activeAgentWork()).toEqual({ coding: 2, agents: 2, total: 4 });
  });

  it("asks the gateway with a short deadline", async () => {
    await activeAgentWork();
    expect(vi.mocked(gatewayWsActiveSessions).mock.calls[0]?.[0]).toMatchObject({ timeoutMs: 3_000 });
  });

  it("counts a gateway that does not answer (stopped, booting, Hermes) as no work", async () => {
    vi.mocked(runningCount).mockReturnValue(1);
    vi.mocked(gatewayWsActiveSessions).mockRejectedValue(new Error("gateway connect timed out"));
    expect(await activeAgentWork()).toEqual({ coding: 1, agents: 0, total: 1 });
  });

  it("never throws when the coding agent cannot be read", async () => {
    vi.mocked(runningCount).mockImplementation(() => { throw new Error("runs file unreadable"); });
    expect(await activeAgentWork()).toEqual({ coding: 0, agents: 0, total: 0 });
  });
});

// The update's busy gate (issue #1269), driven by a fake clock: `sleep` moves
// time forward instead of waiting, so a 15-minute bound is a few rounds here.
function fakeClock(start = 1_000_000) {
  let now = start;
  const sleeps: number[] = [];
  return {
    now: () => now,
    wallNow: () => now,
    sleep: async (ms: number) => { sleeps.push(ms); now += ms; },
    advance: (ms: number) => { now += ms; },
    sleeps,
  };
}

const work = (agents: number, coding = 0): ActiveAgentWork => ({ coding, agents, total: agents + coding });
const NO_AGENT_WORK = work(0);

describe("updateBusyWaitMs", () => {
  it("is 15 minutes by default and honours a whole number of milliseconds, 0 included", () => {
    expect(UPDATE_BUSY_WAIT_DEFAULT_MS).toBe(900_000);
    expect(updateBusyWaitMs({})).toBe(900_000);
    expect(updateBusyWaitMs({ CLAWBOX_UPDATE_BUSY_WAIT_MS: "60000" })).toBe(60_000);
    expect(updateBusyWaitMs({ CLAWBOX_UPDATE_BUSY_WAIT_MS: " 0 " })).toBe(0);
  });

  it("never lets a typo turn the wait off", () => {
    for (const raw of ["", "15m", "-1", "1e3", "abc", "99999999999999999999"]) {
      expect(updateBusyWaitMs({ CLAWBOX_UPDATE_BUSY_WAIT_MS: raw })).toBe(900_000);
    }
  });
});

describe("describeAgentWork", () => {
  it("names the total and what it is made of", () => {
    expect(describeAgentWork(work(1))).toBe("1 agent run (1 chat/agent)");
    expect(describeAgentWork(work(3, 1))).toBe("4 agent runs (3 chat/agent, 1 coding-agent)");
    expect(describeAgentWork(NO_AGENT_WORK)).toBe("0 agent runs");
  });
});

describe("waitForAgentWork", () => {
  it("costs one read and no wait on an idle box", async () => {
    const clock = fakeClock();
    const read = vi.fn(async () => NO_AGENT_WORK);
    const onWaiting = vi.fn();
    expect(await waitForAgentWork({ maxMs: 900_000, read, onWaiting, ...clock })).toEqual({ kind: "idle", waitedMs: 0 });
    expect(read).toHaveBeenCalledTimes(1);
    expect(onWaiting).not.toHaveBeenCalled();
    expect(clock.sleeps).toEqual([]);
  });

  it("waits, polling, until the last run has finished", async () => {
    const clock = fakeClock();
    const answers = [work(2), work(1, 1), work(0, 1), NO_AGENT_WORK];
    const read = vi.fn(async () => answers.shift()!);
    const seen: number[] = [];
    const outcome = await waitForAgentWork({
      maxMs: 900_000,
      pollMs: 10_000,
      read,
      onWaiting: (c) => seen.push(c.total),
      ...clock,
    });
    expect(outcome).toEqual({ kind: "idle", waitedMs: 30_000 });
    expect(seen).toEqual([2, 2, 1]);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("gives up at the bound with the runs still active, never sleeping past it", async () => {
    const clock = fakeClock();
    const outcome = await waitForAgentWork({ maxMs: 25_000, pollMs: 10_000, read: async () => work(1), ...clock });
    expect(outcome).toEqual({ kind: "expired", work: work(1), waitedMs: 25_000 });
    expect(clock.sleeps.reduce((a, b) => a + b, 0)).toBe(25_000);
  });

  it("does not wait at all with a bound of 0", async () => {
    const clock = fakeClock();
    expect(await waitForAgentWork({ maxMs: 0, read: async () => work(3), ...clock })).toEqual({ kind: "expired", work: work(3), waitedMs: 0 });
    expect(clock.sleeps).toEqual([]);
  });

  it("answers \"Update anyway\" within a second, mid-sleep", async () => {
    const clock = fakeClock();
    let released = false;
    const sleep = async (ms: number) => {
      await clock.sleep(ms);
      if (clock.sleeps.length === 3) released = true;
    };
    const outcome = await waitForAgentWork({
      maxMs: 900_000,
      pollMs: 10_000,
      read: async () => work(1),
      released: () => released,
      now: clock.now,
      sleep,
    });
    expect(outcome).toMatchObject({ kind: "released", waitedMs: 3_000 });
    expect(clock.sleeps).toEqual([1_000, 1_000, 1_000]);
  });

  it("keeps its bound on the monotonic clock: the box's boot-time clock step does not end the wait", async () => {
    // No battery-backed clock: timesyncd steps the wall clock half a day forward mid-wait.
    let mono = 5_000;
    let wall = 1_790_000_000_000;
    const perf = vi.spyOn(performance, "now").mockImplementation(() => mono);
    const date = vi.spyOn(Date, "now").mockImplementation(() => wall);
    try {
      const answers = [work(1), work(1), NO_AGENT_WORK];
      let stepped = false;
      const outcome = await waitForAgentWork({
        maxMs: 900_000,
        pollMs: 10_000,
        read: async () => answers.shift()!,
        sleep: async (ms) => {
          mono += ms;
          wall += ms + (stepped ? 0 : 12 * 3_600_000);
          stepped = true;
        },
      });
      expect(outcome).toEqual({ kind: "idle", waitedMs: 20_000 });
    } finally {
      perf.mockRestore();
      date.mockRestore();
    }
  });
});

describe("drainGatewayForStop", () => {
  const ID = "clawbox-update-openclaw_install-1";
  type Answer = Record<string, unknown> | Error;
  /** A gateway that answers each call with the next scripted answer for its method. */
  function gateway(script: Record<string, Answer[]>) {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const call: GatewayCall = async (method, params) => {
      calls.push([method, params]);
      const next = script[method]?.shift();
      if (!next) throw new Error(`unscripted ${method}`);
      if (next instanceof Error) throw next;
      return next;
    };
    return { call, calls };
  }
  const rpcError = (code: string) => Object.assign(new Error(code), { name: "GatewayRpcError", code });

  it("asks for the documented release-update drain and is done at once on an idle gateway", async () => {
    const clock = fakeClock();
    const gw = gateway({ "gateway.suspend.prepare": [{ status: "ready", suspensionId: "s1", activeCount: 0, expiresAtMs: clock.now() + 120_000 }] });
    expect(await drainGatewayForStop({ call: gw.call, requestId: ID, maxMs: GATEWAY_DRAIN_MAX_MS, ...clock }))
      .toEqual({ kind: "ready", suspensionId: "s1", waitedMs: 0 });
    expect(gw.calls).toEqual([["gateway.suspend.prepare", { requestId: ID, terminalPolicy: "terminate", drain: true }]]);
  });

  it("polls status at the pace the gateway asks for until the admitted work has settled", async () => {
    const clock = fakeClock();
    const gw = gateway({
      "gateway.suspend.prepare": [{ status: "draining", suspensionId: "s1", activeCount: 2, retryAfterMs: 4_000, expiresAtMs: clock.now() + 120_000 }],
      "gateway.suspend.status": [
        { status: "draining", activeCount: 1, retryAfterMs: 4_000 },
        { status: "ready", expiresAtMs: clock.now() + 120_000 },
      ],
    });
    const draining: number[] = [];
    const outcome = await drainGatewayForStop({ call: gw.call, requestId: ID, maxMs: GATEWAY_DRAIN_MAX_MS, onDraining: (n) => draining.push(n), ...clock });
    expect(outcome).toEqual({ kind: "ready", suspensionId: "s1", waitedMs: 8_000 });
    expect(draining).toEqual([2, 1]);
    expect(gw.calls.slice(1)).toEqual([
      ["gateway.suspend.status", { suspensionId: "s1" }],
      ["gateway.suspend.status", { suspensionId: "s1" }],
    ]);
  });

  it("renews the two-minute lease with the same request before it runs out", async () => {
    const clock = fakeClock();
    const start = clock.now();
    const gw = gateway({
      "gateway.suspend.prepare": [
        { status: "draining", suspensionId: "s1", activeCount: 1, retryAfterMs: 10_000, expiresAtMs: start + 120_000 },
        { status: "draining", suspensionId: "s1", activeCount: 1, retryAfterMs: 10_000, expiresAtMs: start + 210_000 },
      ],
      "gateway.suspend.status": [
        ...Array.from({ length: 7 }, () => ({ status: "draining", activeCount: 1, retryAfterMs: 10_000 })),
        { status: "ready" },
      ],
    });
    const outcome = await drainGatewayForStop({ call: gw.call, requestId: ID, maxMs: GATEWAY_DRAIN_MAX_MS, ...clock });
    expect(outcome.kind).toBe("ready");
    const renewals = gw.calls.filter(([m]) => m === "gateway.suspend.prepare");
    expect(renewals).toHaveLength(2);
    expect(renewals[1][1]).toEqual({ requestId: ID, terminalPolicy: "terminate", drain: true });
  });

  it("gives up at its bound with the lease still held, so the stop goes ahead fenced", async () => {
    const clock = fakeClock();
    const gw = gateway({
      "gateway.suspend.prepare": [{ status: "draining", suspensionId: "s1", activeCount: 1, retryAfterMs: 10_000 }],
      "gateway.suspend.status": Array.from({ length: 40 }, () => ({ status: "draining", activeCount: 1, retryAfterMs: 10_000 })),
    });
    expect(await drainGatewayForStop({ call: gw.call, requestId: ID, maxMs: 30_000, ...clock }))
      .toEqual({ kind: "expired", suspensionId: "s1", active: 1, waitedMs: 30_000 });
  });

  it("asks nothing more once a poll sleep has reached the bound: a call could add its whole timeout", async () => {
    const clock = fakeClock();
    const gw = gateway({
      "gateway.suspend.prepare": [{ status: "draining", suspensionId: "s1", activeCount: 1, retryAfterMs: 10_000 }],
      "gateway.suspend.status": Array.from({ length: 5 }, () => ({ status: "draining", activeCount: 1, retryAfterMs: 10_000 })),
    });
    expect(await drainGatewayForStop({ call: gw.call, requestId: ID, maxMs: 30_000, ...clock }))
      .toEqual({ kind: "expired", suspensionId: "s1", active: 1, waitedMs: 30_000 });
    // Polled after 10 s and 20 s; the sleep that ends at 30 s is the last thing it does.
    expect(gw.calls.filter(([m]) => m === "gateway.suspend.status")).toHaveLength(2);
  });

  it("keeps its bound on the monotonic clock through a boot-time clock step, and renews the lease by the gateway's wall clock", async () => {
    let mono = 5_000;
    let wall = 1_790_000_000_000;
    const perf = vi.spyOn(performance, "now").mockImplementation(() => mono);
    const date = vi.spyOn(Date, "now").mockImplementation(() => wall);
    try {
      const gw = gateway({
        "gateway.suspend.prepare": [
          { status: "draining", suspensionId: "s1", activeCount: 1, retryAfterMs: 10_000, expiresAtMs: wall + 120_000 },
          // Asked again: by the stepped wall clock the lease has run out.
          { status: "draining", suspensionId: "s1", activeCount: 1, retryAfterMs: 10_000, expiresAtMs: wall + 12 * 3_600_000 + 130_000 },
        ],
        "gateway.suspend.status": [{ status: "ready" }],
      });
      let stepped = false;
      const outcome = await drainGatewayForStop({
        call: gw.call,
        requestId: ID,
        maxMs: GATEWAY_DRAIN_MAX_MS,
        sleep: async (ms) => {
          mono += ms;
          wall += ms + (stepped ? 0 : 12 * 3_600_000);
          stepped = true;
        },
      });
      expect(outcome).toEqual({ kind: "ready", suspensionId: "s1", waitedMs: 20_000 });
      expect(gw.calls.map(([m]) => m)).toEqual(["gateway.suspend.prepare", "gateway.suspend.prepare", "gateway.suspend.status"]);
    } finally {
      perf.mockRestore();
      date.mockRestore();
    }
  });

  it("ends at once on \"Update anyway\", lease held", async () => {
    const clock = fakeClock();
    let released = false;
    const gw = gateway({ "gateway.suspend.prepare": [{ status: "draining", suspensionId: "s1", activeCount: 3, retryAfterMs: 10_000 }] });
    const outcome = await drainGatewayForStop({
      call: gw.call,
      requestId: ID,
      maxMs: GATEWAY_DRAIN_MAX_MS,
      released: () => released,
      now: clock.now,
      sleep: async (ms) => { await clock.sleep(ms); released = true; },
    });
    expect(outcome).toEqual({ kind: "released", suspensionId: "s1", active: 3, waitedMs: 1_000 });
    expect(gw.calls).toHaveLength(1);
  });

  it("holds nothing and says why when there is no drain to be had", async () => {
    const clock = fakeClock();
    // No gateway at all.
    expect(await drainGatewayForStop({ call: gateway({}).call, requestId: ID, maxMs: 1_000, ...clock }))
      .toMatchObject({ kind: "unavailable" });
    // A core without drain mode answers refuse-only `busy` and holds nothing.
    const refuseOnly = gateway({ "gateway.suspend.prepare": [{ status: "busy", activeCount: 2, retryAfterMs: 5_000 }] });
    expect(await drainGatewayForStop({ call: refuseOnly.call, requestId: ID, maxMs: 1_000, ...clock }))
      .toEqual({ kind: "unavailable", reason: "the gateway answered \"busy\" to a drain request" });
    // A refusal of the request itself.
    expect(await drainGatewayForStop({ call: gateway({ "gateway.suspend.prepare": [rpcError("INVALID_REQUEST")] }).call, requestId: ID, maxMs: 1_000, ...clock }))
      .toEqual({ kind: "unavailable", reason: "INVALID_REQUEST" });
  });

  it("rides out a retryable refusal mid-drain and asks again for a lease that lapsed", async () => {
    const clock = fakeClock();
    const gw = gateway({
      "gateway.suspend.prepare": [
        { status: "draining", suspensionId: "s1", activeCount: 1, retryAfterMs: 5_000 },
        { status: "draining", suspensionId: "s2", activeCount: 1, retryAfterMs: 5_000 },
      ],
      "gateway.suspend.status": [rpcError("UNAVAILABLE"), { status: "running" }, { status: "ready" }],
    });
    expect(await drainGatewayForStop({ call: gw.call, requestId: ID, maxMs: GATEWAY_DRAIN_MAX_MS, ...clock }))
      .toMatchObject({ kind: "ready", suspensionId: "s2" });
  });

  it("rides out a status answer that came too slowly — the core holds it up to 15 s for pending writes", async () => {
    const clock = fakeClock();
    const gw = gateway({
      "gateway.suspend.prepare": [{ status: "draining", suspensionId: "s1", activeCount: 1, retryAfterMs: 5_000 }],
      "gateway.suspend.status": [
        new Error("gateway.suspend.status timed out after 30000ms"),
        { status: "draining", activeCount: 1, retryAfterMs: 5_000 },
        new Error("gateway closed during call"),
        { status: "ready" },
      ],
    });
    expect(await drainGatewayForStop({ call: gw.call, requestId: ID, maxMs: GATEWAY_DRAIN_MAX_MS, ...clock }))
      .toMatchObject({ kind: "ready", suspensionId: "s1" });
  });

  it("stops draining a gateway that keeps not answering, holding nothing", async () => {
    const clock = fakeClock();
    const gw = gateway({
      "gateway.suspend.prepare": [{ status: "draining", suspensionId: "s1", activeCount: 1, retryAfterMs: 5_000 }],
      "gateway.suspend.status": [new Error("connect ECONNREFUSED"), new Error("connect ECONNREFUSED"), new Error("connect ECONNREFUSED")],
    });
    // The lease it took is named, so the caller hands it back after the stop.
    expect(await drainGatewayForStop({ call: gw.call, requestId: ID, maxMs: GATEWAY_DRAIN_MAX_MS, ...clock }))
      .toEqual({ kind: "unavailable", reason: "connect ECONNREFUSED", suspensionId: "s1" });
    expect(gw.calls.filter(([m]) => m === "gateway.suspend.status")).toHaveLength(3);
  });

  it("ends at once on a refusal that is not retryable", async () => {
    const clock = fakeClock();
    const gw = gateway({
      "gateway.suspend.prepare": [{ status: "draining", suspensionId: "s1", activeCount: 1, retryAfterMs: 5_000 }],
      "gateway.suspend.status": [rpcError("CONFLICT")],
    });
    expect(await drainGatewayForStop({ call: gw.call, requestId: ID, maxMs: GATEWAY_DRAIN_MAX_MS, ...clock }))
      .toEqual({ kind: "unavailable", reason: "CONFLICT", suspensionId: "s1" });
  });
});
