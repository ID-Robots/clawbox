/**
 * The desktop's side of a trial VM (TASK-3117, src/lib/trial-client.ts): a
 * browser the trial link never signed in asks the box nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetTrialClawaiForTest,
  claimTrialPasswordPrompt,
  fetchTrialClawaiState,
  fetchTrialPasswordPending,
  readTrialPasswordPending,
  TRIAL_CLAWAI_POLL_MS,
  TRIAL_CLAWAI_WAIT_MS,
  TrialClawaiNotReadyError,
  trialDesktopFirstRender,
  waitForTrialClawai,
} from "@/lib/trial-client";

let jar: Map<string, string>;
let session: Map<string, string>;
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  jar = new Map();
  session = new Map();
  vi.stubGlobal("document", {
    get cookie() {
      return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(line: string) {
      const [pair, ...attrs] = line.split(";");
      const [name, value] = pair.split("=");
      if (attrs.some((a) => a.trim().toLowerCase() === "max-age=0")) jar.delete(name.trim());
      else jar.set(name.trim(), value);
    },
  });
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => session.get(k) ?? null,
    setItem: (k: string, v: string) => void session.set(k, v),
  });
  fetchMock.mockReset().mockImplementation(async (url) =>
    String(url) === "/setup-api/trial"
      ? new Response(JSON.stringify({ trial: true, passwordPending: true }), { status: 200 })
      : String(url) === "/setup-api/trial/journey"
        ? new Response(JSON.stringify({ ok: true, result: "recorded" }), { status: 200 })
        : new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  _resetTrialClawaiForTest();
});

afterEach(() => vi.unstubAllGlobals());

describe("trialDesktopFirstRender", () => {
  it("asks nothing in a browser the trial link never signed in", async () => {
    jar.set("other", "x");
    await expect(trialDesktopFirstRender()).resolves.toBe(false);
    await expect(fetchTrialPasswordPending()).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports the first desktop once, and says the owner has a password to choose", async () => {
    jar.set("clawbox_trial", "1");
    jar.set("clawbox_trial_journey", "1");
    await expect(trialDesktopFirstRender()).resolves.toBe(true);
    const journeys = fetchMock.mock.calls.filter(([url]) => url === "/setup-api/trial/journey");
    expect(journeys).toHaveLength(1);
    expect(JSON.parse(String(journeys[0][1]?.body))).toEqual({ event: "desktop" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(jar.has("clawbox_trial_journey")).toBe(false);

    await expect(trialDesktopFirstRender()).resolves.toBe(true);
    expect(fetchMock.mock.calls.filter(([url]) => url === "/setup-api/trial/journey")).toHaveLength(1);
  });

  it("keeps the journey cookie until the box has the event, and asks again on a later render", async () => {
    jar.set("clawbox_trial", "1");
    jar.set("clawbox_trial_journey", "1");
    const journey = (result: string, status = 200) => new Response(JSON.stringify({ ok: result !== "failed", result }), { status });
    const base = fetchMock.getMockImplementation()!;
    let reply = journey("failed");
    fetchMock.mockImplementation(async (url, init) => (String(url) === "/setup-api/trial/journey" ? reply : base(url, init)));
    await trialDesktopFirstRender();
    await new Promise((resolve) => setImmediate(resolve));
    expect(jar.has("clawbox_trial_journey")).toBe(true);
    reply = journey("already");
    await trialDesktopFirstRender();
    await new Promise((resolve) => setImmediate(resolve));
    expect(jar.has("clawbox_trial_journey")).toBe(false);
    expect(fetchMock.mock.calls.filter(([url]) => url === "/setup-api/trial/journey")).toHaveLength(2);
  });

  it("asks again for a failed journey report on its own once the password cookie is gone", async () => {
    jar.set("clawbox_trial", "1");
    jar.set("clawbox_trial_journey", "1");
    let result = "failed";
    fetchMock.mockImplementation(async (url) => (String(url) === "/setup-api/trial/journey"
      ? new Response(JSON.stringify({ ok: result !== "failed", result }), { status: result === "failed" ? 503 : 200 })
      : new Response(JSON.stringify({ trial: true, passwordPending: false }), { status: 200 })));
    await expect(trialDesktopFirstRender()).resolves.toBe(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(jar.has("clawbox_trial")).toBe(false);
    expect(jar.has("clawbox_trial_journey")).toBe(true);
    result = "recorded";
    await expect(trialDesktopFirstRender()).resolves.toBe(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fetchMock.mock.calls.filter(([url]) => url === "/setup-api/trial/journey")).toHaveLength(2);
    expect(jar.has("clawbox_trial_journey")).toBe(false);
  });

  it("prompts once per browser session", () => {
    expect(claimTrialPasswordPrompt()).toBe(true);
    expect(claimTrialPasswordPrompt()).toBe(false);
  });

  it("stops asking once the owner has a password of their own", async () => {
    jar.set("clawbox_trial", "1");
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ trial: true, passwordPending: false }), { status: 200 }));
    await expect(trialDesktopFirstRender()).resolves.toBe(false);
    expect(jar.has("clawbox_trial")).toBe(false);
    await expect(fetchTrialPasswordPending()).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("prompts for nothing when the box cannot answer", async () => {
    jar.set("clawbox_trial", "1");
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    await expect(fetchTrialPasswordPending()).resolves.toBe(false);
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 404 }));
    await expect(fetchTrialPasswordPending()).resolves.toBe(false);
    expect(jar.has("clawbox_trial")).toBe(true);
  });

  it("keeps the trial cookie for a 200 without a boolean passwordPending, and asks again", async () => {
    jar.set("clawbox_trial", "1");
    for (const body of [{}, { trial: true, passwordPending: "false" }, null]) {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 200 }));
      await expect(readTrialPasswordPending()).resolves.toBeNull();
      expect(jar.has("clawbox_trial")).toBe(true);
    }
    await expect(readTrialPasswordPending()).resolves.toBe(true);
  });
});

// TASK-3377: the chat holds a message while the claim sets up ClawBox AI.
describe("waitForTrialClawai", () => {
  /** The box's answers, in order; the last one repeats. */
  function answers(...states: string[]) {
    let i = 0;
    fetchMock.mockImplementation(async () => {
      const clawai = states[Math.min(i++, states.length - 1)];
      return new Response(JSON.stringify({ trial: true, passwordPending: false, clawai }), { status: 200 });
    });
  }
  /** A fake clock, moved on by each (yielding) fake sleep. */
  function clock() {
    let t = 0;
    const slept: number[] = [];
    return {
      now: () => t,
      slept,
      sleep: async (ms: number, signal?: AbortSignal) => {
        slept.push(ms);
        t += ms;
        // Yield, so a long wait never starves the test's own timers.
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (signal?.aborted) throw Object.assign(new Error("Called off."), { name: "AbortError" });
      },
    };
  }

  it("asks nothing and holds nothing where the desktop is not a trial's", async () => {
    answers("starting");
    const onWaiting = vi.fn();
    await expect(waitForTrialClawai(false, { onWaiting })).resolves.toBe("none");
    await expect(fetchTrialClawaiState(false)).resolves.toBe("none");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onWaiting).not.toHaveBeenCalled();
  });

  it("holds the message while the setup runs, says so once, and lets it go when ready", async () => {
    answers("starting", "starting", "ready");
    const c = clock();
    const onWaiting = vi.fn();
    await expect(waitForTrialClawai(true, { onWaiting, now: c.now, sleep: c.sleep })).resolves.toBe("ready");
    expect(onWaiting).toHaveBeenCalledTimes(1);
    expect(c.slept).toEqual([TRIAL_CLAWAI_POLL_MS, TRIAL_CLAWAI_POLL_MS]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenCalledWith("/setup-api/trial", expect.objectContaining({ cache: "no-store" }));
    // Ready is remembered: the next message is not held and asks nothing.
    await expect(waitForTrialClawai(true, { onWaiting })).resolves.toBe("ready");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("sends at once when the setup is done, failed, absent, or the box cannot say", async () => {
    for (const state of ["failed", "none", "bogus"]) {
      answers(state);
      const onWaiting = vi.fn();
      await expect(waitForTrialClawai(true, { onWaiting })).resolves.toBe(state === "failed" ? "failed" : "none");
      expect(onWaiting).not.toHaveBeenCalled();
    }
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 403 }));
    await expect(fetchTrialClawaiState(true)).resolves.toBe("none");
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    await expect(fetchTrialClawaiState(true)).resolves.toBe("none");
  });

  it("keeps holding through a failed status request once the box said it is setting up", async () => {
    let i = 0;
    fetchMock.mockImplementation(async () => {
      i += 1;
      if (i === 2) return new Response("{}", { status: 503 });
      if (i === 3) throw new TypeError("offline");
      return new Response(JSON.stringify({ trial: true, clawai: i === 1 ? "starting" : "ready" }), { status: 200 });
    });
    const c = clock();
    await expect(waitForTrialClawai(true, { now: c.now, sleep: c.sleep })).resolves.toBe("ready");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("keeps holding through a 200 without a known state once the box said it is setting up", async () => {
    let i = 0;
    fetchMock.mockImplementation(async () => {
      i += 1;
      if (i === 2) return new Response("{}", { status: 200 });
      return new Response(JSON.stringify({ trial: true, clawai: i === 1 ? "starting" : "ready" }), { status: 200 });
    });
    const c = clock();
    await expect(waitForTrialClawai(true, { now: c.now, sleep: c.sleep })).resolves.toBe("ready");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("gives up after about three minutes, and the message is not sent", async () => {
    answers("starting");
    const c = clock();
    await expect(waitForTrialClawai(true, { now: c.now, sleep: c.sleep })).rejects.toBeInstanceOf(TrialClawaiNotReadyError);
    expect(TRIAL_CLAWAI_WAIT_MS).toBe(180_000);
    expect(c.slept.reduce((a, b) => a + b, 0)).toBe(TRIAL_CLAWAI_WAIT_MS);
  });

  it("ends the moment the owner presses Stop", async () => {
    answers("starting");
    const c = clock();
    const stop = new AbortController();
    const waiting = waitForTrialClawai(true, { signal: stop.signal, now: c.now, sleep: c.sleep, onWaiting: () => stop.abort() });
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  /** A status request that never answers, until its signal calls it off. */
  function stalls() {
    fetchMock.mockImplementation((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }));
  }

  it("a stalled status request runs out with the deadline: the message is not sent", async () => {
    stalls();
    await expect(waitForTrialClawai(true, { deadlineMs: 20 })).rejects.toBeInstanceOf(TrialClawaiNotReadyError);
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it("Stop ends a stalled status request at once", async () => {
    stalls();
    const stop = new AbortController();
    const waiting = waitForTrialClawai(true, { signal: stop.signal });
    setTimeout(() => stop.abort(), 10);
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it("a status request whose body never arrives is held to the deadline too", async () => {
    fetchMock.mockImplementation(async () => ({ ok: true, json: () => new Promise(() => undefined) }) as unknown as Response);
    await expect(waitForTrialClawai(true, { deadlineMs: 20 })).rejects.toBeInstanceOf(TrialClawaiNotReadyError);
  });
});
