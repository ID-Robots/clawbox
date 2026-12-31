import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdCallLine } from "@/lib/call/hold-line";
import { CALL_END_WAIT_MS, type ScreenWord } from "@/lib/call/open-calls";

/** The page's request at the box while a call is up: answered, lost, asked again, and let go of. */

const CALL = { callId: "call-laptop-1", sessionKey: "agent:main:main" };
let answers: ((answer: Response | Error) => void)[];
const doFetch = vi.fn();
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  answers = [];
  doFetch.mockReset().mockImplementation((_url: string, init?: RequestInit) => new Promise((resolve, reject) => {
    if (init?.method === "POST") { resolve(Response.json({ ok: true })); return; }
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    answers.push((answer) => (answer instanceof Error ? reject(answer) : resolve(answer)));
  }));
  vi.stubGlobal("fetch", doFetch);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("holdCallLine", () => {
  it("asks again after 'still up', and passes the end on once", async () => {
    const end = vi.fn(() => true);
    holdCallLine(CALL, end, () => false);
    expect(doFetch.mock.calls[0][0]).toBe("/setup-api/call/live?callId=call-laptop-1&sessionKey=agent%3Amain%3Amain");
    await pass(20_000);
    answers[0](Response.json({ end: false }));
    await pass();
    expect(answers).toHaveLength(2);
    expect(end).not.toHaveBeenCalled();
    answers[1](Response.json({ end: true }));
    await pass(30_000);
    expect(end).toHaveBeenCalledTimes(1);
    expect(answers).toHaveLength(2);
  });

  it("tells the box when the call goes on instead, and goes on holding", async () => {
    const end = vi.fn(() => false);
    holdCallLine(CALL, end, () => false);
    answers[0](Response.json({ end: true }));
    await pass();
    expect(doFetch.mock.calls[1]).toEqual(["/setup-api/call/live", expect.objectContaining({ method: "POST", body: JSON.stringify({ callId: CALL.callId, stays: true }) })]);
    expect(answers).toHaveLength(2);
    end.mockReturnValue(true);
    answers[1](Response.json({ end: true }));
    await pass(30_000);
    expect(end).toHaveBeenCalledTimes(2);
    expect(answers).toHaveLength(2);
  });

  it("passes a pause on, says whether it came to one, and goes on holding", async () => {
    const pause = vi.fn(() => true);
    holdCallLine(CALL, () => true, pause);
    for (const word of ["paused", "stays"]) {
      answers.at(-1)!(Response.json({ end: false, pause: true }));
      await pass();
      expect(doFetch.mock.calls.filter(([, init]) => init?.method === "POST").at(-1)![1].body).toBe(JSON.stringify({ callId: CALL.callId, [word]: true }));
      pause.mockReturnValue(false);
    }
    expect(pause).toHaveBeenCalledTimes(2);
    expect(answers).toHaveLength(3);
  });

  it("asks the page for its shared screen, passes its word on, and goes on holding (TASK-4113)", async () => {
    const picture = "x".repeat(100_000);
    const words: ScreenWord[] = [{ picture }, "stopped"];
    const screen = vi.fn(() => words.shift()!);
    holdCallLine(CALL, () => true, () => false, screen);
    const posts = () => doFetch.mock.calls.filter(([, init]) => init?.method === "POST");
    for (const [asked, word] of [["look", { picture }], ["stop", "stopped"]] as const) {
      answers.at(-1)!(Response.json({ end: false, screen: asked }));
      await pass();
      expect(screen).toHaveBeenLastCalledWith(asked);
      expect(posts().at(-1)![1].body).toBe(JSON.stringify({ callId: CALL.callId, screen: word }));
    }
    // A browser sends no more than 64 KB in requests that outlive their page.
    expect(posts()[0][1].keepalive).not.toBe(true);
    expect(answers).toHaveLength(3);
  });

  it("does not hammer a box that did not take its word that the call goes on", async () => {
    const hold = doFetch.getMockImplementation()!;
    const taken: (Response | Error)[] = [new Response("", { status: 502 }), new Error("offline")];
    doFetch.mockImplementation((url: string, init?: RequestInit) => {
      const answer = init?.method === "POST" ? taken.shift() : undefined;
      return answer instanceof Error ? Promise.reject(answer) : answer ? Promise.resolve(answer) : hold(url, init);
    });
    holdCallLine(CALL, () => false, () => false);
    for (const asked of [1, 2]) {
      await pass(20_000);
      answers[asked - 1](Response.json({ end: true }));
      await pass(100);
      expect(answers).toHaveLength(asked);
      await pass(1_500);
      expect(answers).toHaveLength(asked + 1);
    }
  });

  it("gives up a picture that does not get through in time for an end asked for meanwhile (TASK-4113)", async () => {
    const end = vi.fn(() => true);
    const hold = doFetch.getMockImplementation()!;
    let sending: AbortSignal | undefined;
    doFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method !== "POST" || !String(init.body).includes("picture")) return hold(url, init);
      sending = init.signal!;
      return new Promise((_resolve, reject) => { init.signal!.addEventListener("abort", () => reject(new Error("aborted"))); });
    });
    holdCallLine(CALL, end, () => false, () => ({ picture: "x".repeat(100_000) }));
    answers[0](Response.json({ end: false, screen: "look" }));
    await pass(CALL_END_WAIT_MS - 1_000);
    expect(sending?.aborted).toBe(true);
    expect(answers).toHaveLength(2);
    answers[1](Response.json({ end: true }));
    await pass();
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("holds through a box that fails or answers at once, without hammering it", async () => {
    const end = vi.fn(() => true);
    holdCallLine(CALL, end, () => false);
    answers[0](new Error("offline"));
    await pass(100);
    expect(answers).toHaveLength(1);
    await pass(1_500);
    answers[1](new Response("", { status: 502 }));
    await pass(1_500);
    answers[2](Response.json({ end: false }));
    await pass(100);
    expect(answers).toHaveLength(3);
    expect(end).not.toHaveBeenCalled();
  });

  it("lets go: the request is dropped and the box is told, even from a page that is closing", async () => {
    const letGo = holdCallLine(CALL, () => true, () => false);
    letGo();
    await pass(30_000);
    expect(doFetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(doFetch.mock.calls.slice(1)).toEqual([["/setup-api/call/live", expect.objectContaining({ method: "POST", keepalive: true, body: JSON.stringify({ callId: CALL.callId }) })]]);
  });
});
