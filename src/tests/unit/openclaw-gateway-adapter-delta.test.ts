import { describe, expect, it, vi } from "vitest";
import { OpenClawGatewayAdapter, type GatewayLink } from "@/lib/harness/openclaw-gateway-adapter";
import type { FetchLike, HarnessCapabilities } from "@/lib/harness/transport";

/**
 * The delta half of `chat.history`.
 *
 * A full page is the last 50 messages — ~206 KB on the audit's box — and the
 * chat pulled one for every append the gateway pushed, whether or not anyone
 * was looking. The RPC accepts a `cursor`, and one that is not a page cursor
 * asks for only what was appended since. What is pinned here: the cursor a
 * page hands back is spent on the next read; the delta's ENVELOPES are
 * unwrapped and appended to the rows already read, so one projection (with its
 * six shipped fixes) runs over the whole transcript; `reset` falls back to a
 * page; a core that predates the parameter is retried without it; and a
 * gateway that offers no cursor gets exactly the full read it always did.
 *
 * The projection is not re-derived here — the assertions are about which
 * messages come out and which frames go out.
 */

const MAIN = "agent:main:main";

const user = (text: string, timestamp: number) => ({ role: "user", content: [{ type: "text", text }], timestamp });
const assistant = (text: string, timestamp: number) => ({ role: "assistant", content: [{ type: "text", text }], timestamp });

type Answer = Record<string, unknown> | Error;

function adapterWith(answers: Answer[]) {
  const calls: Array<Record<string, unknown>> = [];
  const request = vi.fn(async (_method: string, params: unknown) => {
    const p = (params ?? {}) as Record<string, unknown>;
    calls.push(p);
    const next = answers.shift();
    if (!next) throw new Error("no answer left");
    if (next instanceof Error) throw next;
    return next;
  });
  const link = {
    request,
    sessionKey: () => MAIN,
    open: async () => {},
    close: () => {},
    onStatus: () => () => {},
  } as unknown as GatewayLink;
  // The spoken-reply supplement is a local route; an empty answer is what a box
  // that stores TTS inside `chat.history` returns. Cast because the adapter
  // takes the DOM shape and this double answers with the two fields it reads.
  const fetchImpl = (vi.fn(async () => ({ ok: true, json: async () => ({ items: [] }) })) as unknown) as FetchLike;
  const adapter = new OpenClawGatewayAdapter({} as HarnessCapabilities, link, fetchImpl);
  return { adapter, calls, request, link, fetchImpl };
}

const texts = (page: { messages: Array<{ text: string }> }) => page.messages.map((m) => m.text);

describe("OpenClawGatewayAdapter chat.history deltas", () => {
  it("spends the cursor a page handed back, and merges the delta into those rows", async () => {
    const { adapter, calls } = adapterWith([
      { messages: [user("one", 1), assistant("two", 2)], deltaCursor: "delta:1" },
      {
        kind: "delta",
        messages: [
          { sessionKey: MAIN, messageId: "m3", message: assistant("three", 3) },
          { sessionKey: MAIN, messageId: "m4", message: user("four", 4) },
        ],
        deltaCursor: "delta:2",
      },
    ]);

    const first = await adapter.loadHistory();
    expect(texts(first)).toEqual(["one", "two"]);
    // The first read of a chat has no cursor to spend.
    expect(calls[0]).toEqual({ sessionKey: MAIN, limit: 50 });

    const second = await adapter.loadHistory();
    expect(calls[1]).toEqual({ sessionKey: MAIN, limit: 50, cursor: "delta:1" });
    // Envelopes unwrapped and appended: the whole transcript, projected once.
    expect(texts(second)).toEqual(["one", "two", "three", "four"]);
  });

  it("reads a page again when the gateway answers `reset`", async () => {
    const { adapter, calls } = adapterWith([
      { messages: [assistant("before the reset", 1)], deltaCursor: "delta:1" },
      { kind: "reset" },
      { messages: [assistant("after the reset", 2)], deltaCursor: "delta:9" },
    ]);

    await adapter.loadHistory();
    const page = await adapter.loadHistory();

    expect(texts(page)).toEqual(["after the reset"]);
    expect(calls[1]).toMatchObject({ cursor: "delta:1" });
    // The fallback asks WITHOUT the cursor — the gateway has said it cannot
    // continue from it, so asking again with it would only loop.
    expect(calls[2]).toEqual({ sessionKey: MAIN, limit: 50 });
  });

  it("retries without the cursor when a core that predates it refuses the parameter", async () => {
    const { adapter, calls } = adapterWith([
      { messages: [assistant("one", 1)], deltaCursor: "delta:1" },
      new Error("invalid params: unknown field cursor"),
      { messages: [assistant("one", 1), assistant("two", 2)] },
      { messages: [assistant("one", 1), assistant("two", 2)] },
    ]);
    await adapter.loadHistory();

    const page = await adapter.loadHistory();
    expect(texts(page)).toEqual(["one", "two"]);
    expect(calls[2]).toEqual({ sessionKey: MAIN, limit: 50 });

    // And it stays a plain page reader: the box never offered a new cursor.
    await adapter.loadHistory();
    expect(calls[3]).toEqual({ sessionKey: MAIN, limit: 50 });
  });

  it("keeps the base when the read itself failed, so the next delta still has rows", async () => {
    // A socket that went away between two appends is not a verdict on the
    // cursor: the rows already read are still the base, and clearing them would
    // turn the next read into a full page and lose nothing but bandwidth. The
    // retry-without-cursor path must not drop them on its way out either.
    const { adapter, calls } = adapterWith([
      { messages: [assistant("one", 1)], deltaCursor: "delta:1" },
      new Error("gateway went away"),
      new Error("gateway went away"),
      { kind: "delta", messages: [assistant("two", 2)], deltaCursor: "delta:2" },
    ]);
    await adapter.loadHistory();
    await expect(adapter.loadHistory()).rejects.toThrow(/gateway went away/);

    const page = await adapter.loadHistory();
    expect(calls[3]).toEqual({ sessionKey: MAIN, limit: 50, cursor: "delta:1" });
    expect(texts(page)).toEqual(["one", "two"]);
  });

  it("keeps reading pages on a gateway that offers no cursor at all", async () => {
    const { adapter, calls } = adapterWith([
      { messages: [assistant("one", 1)] },
      { messages: [assistant("one", 1)] },
    ]);

    await adapter.loadHistory();
    await adapter.loadHistory();

    expect(calls[0]).toEqual({ sessionKey: MAIN, limit: 50 });
    expect(calls[1]).toEqual({ sessionKey: MAIN, limit: 50 });
  });

  it("drops the base when the session is reset, so a cleared transcript cannot be grafted back", async () => {
    const { adapter, calls } = adapterWith([
      { messages: [assistant("cleared away", 1)], deltaCursor: "delta:1" },
      {},
      { messages: [], deltaCursor: "delta:7" },
    ]);

    await adapter.loadHistory();
    await adapter.resetSession();
    const page = await adapter.loadHistory();

    expect(calls[2]).toEqual({ sessionKey: MAIN, limit: 50 });
    // The rows from before the reset are gone rather than re-appearing as the
    // base a delta appends to.
    expect(texts(page)).toEqual([]);
  });
  it("does not hand back a cleared transcript when the read started before the reset", async () => {
    // A read is a round trip and a reset is two requests of its own, so the read
    // can come back AFTER the owner cleared the conversation. Its rows are the
    // forgotten transcript: neither painted nor kept as a delta base.
    let finishRead: (value: unknown) => void = () => {};
    const inFlight = new Promise((resolve) => { finishRead = resolve; });
    const { adapter, calls } = adapterWith([
      inFlight as unknown as Answer,
      {},
      { messages: [assistant("after the reset", 9)], deltaCursor: "delta:new" },
    ]);

    const stale = adapter.loadHistory();
    await adapter.resetSession();
    finishRead({ messages: [user("forgotten", 1)], deltaCursor: "delta:old" });

    expect(texts(await stale)).toEqual([]);

    const fresh = await adapter.loadHistory();
    // No cursor from the cleared transcript is spent on the new one.
    expect(calls[2]).toEqual({ sessionKey: MAIN, limit: 50 });
    expect(texts(fresh)).toEqual(["after the reset"]);
  });

  it("keeps the newer read's base when an older one finishes last", async () => {
    let finishOld: (value: unknown) => void = () => {};
    const old = new Promise((resolve) => { finishOld = resolve; });
    const { adapter, calls } = adapterWith([
      old as unknown as Answer,
      { messages: [user("newer", 2)], deltaCursor: "delta:new" },
      { kind: "delta", messages: [], deltaCursor: "delta:new2" },
    ]);

    const older = adapter.loadHistory();
    const newer = await adapter.loadHistory();
    expect(texts(newer)).toEqual(["newer"]);

    finishOld({ messages: [user("older", 1)], deltaCursor: "delta:old" });
    await older;

    // The next read continues from the newer page, not the one that landed last.
    await adapter.loadHistory();
    expect(calls[2]).toEqual({ sessionKey: MAIN, limit: 50, cursor: "delta:new" });
  });
});

/**
 * Older pages (TASK-4314). OpenClaw 2026.12.22 counts commands and their
 * results into a page (`assistant` rows holding only a `toolCall`, then
 * `toolResult` rows), names the next older one in `olderCursor`, sends none
 * once the page reaches the start, and refuses nothing when new rows arrived
 * in between: the cursor names a row, not a distance from the end.
 */
describe("OpenClawGatewayAdapter older pages", () => {
  type Row = Record<string, unknown>;
  const withId = (row: Row, id: string): Row => ({ ...row, __openclaw: { id } });
  const talk = (n: number): Row[] => [
    withId(user(`question ${n}`, n * 1000), `q${n}`),
    withId(assistant(`answer ${n}`, n * 1000 + 1), `a${n}`),
  ];
  /** `n` commands, each the call and its result. */
  const commands = (n: number, tag: string): Row[] => Array.from({ length: n }, (_, i) => [
    withId({ role: "assistant", content: [{ type: "toolCall", id: `${tag}${i}`, name: "exec" }], timestamp: 500_000 + i }, `${tag}c${i}`),
    withId({ role: "toolResult", content: [{ type: "text", text: `line ${i}` }], timestamp: 500_000 + i }, `${tag}r${i}`),
  ]).flat();
  const talks = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => talk(from + i)).flat();

  it("reads on past a page of commands until the questions and answers before them are there", async () => {
    const { adapter, calls } = adapterWith([
      { messages: commands(30, "x").slice(-50), olderCursor: "history-page:1", deltaCursor: "delta:1" },
      { messages: [...talks(1, 2), ...commands(30, "x").slice(0, 10)] },
    ]);

    const page = await adapter.loadHistory();

    expect(texts(page)).toEqual(["question 1", "answer 1", "question 2", "answer 2"]);
    expect(page.hasOlder).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ sessionKey: MAIN, cursor: "history-page:1" });
  });

  it("stops reading on at a bound when the conversation holds nothing but commands", async () => {
    const { adapter, calls } = adapterWith(Array.from({ length: 40 }, (_, i) => (
      { messages: commands(5, `p${i}-`), olderCursor: `history-page:${i}`, deltaCursor: "delta:1" }
    )));

    const page = await adapter.loadHistory();

    expect(calls.length).toBeLessThanOrEqual(6);
    expect(page.hasOlder).toBe(true);
  });

  it("shows the page it has when the one before it cannot be read", async () => {
    const { adapter } = adapterWith([
      { messages: talks(9, 9), olderCursor: "history-page:1", deltaCursor: "delta:1" },
      new Error("gateway went away"),
    ]);
    const page = await adapter.loadHistory();
    expect(texts(page)).toEqual(["question 9", "answer 9"]);
    expect(page.hasOlder).toBe(true);
  });

  /** A conversation of 40 questions, opened on its newest 15. */
  const opened = (...answers: Answer[]) => adapterWith([
    { messages: talks(26, 40), olderCursor: "history-page:26", deltaCursor: "delta:1" },
    ...answers,
  ]);

  it("puts the next older page above, once, and says when the start is reached", async () => {
    const { adapter, calls } = opened(
      { messages: talks(11, 25), olderCursor: "history-page:11" },
      { messages: talks(1, 10) },
    );
    expect((await adapter.loadHistory()).hasOlder).toBe(true);

    const second = await adapter.loadHistory({ older: true });
    expect(calls[1]).toMatchObject({ cursor: "history-page:26" });
    expect(second.messages[0].text).toBe("question 11");
    expect(second.hasOlder).toBe(true);

    const all = await adapter.loadHistory({ older: true });
    expect(texts(all)).toEqual(talks(1, 40).map((row) => (row.content as Array<{ text: string }>)[0].text));
    expect(all.hasOlder).toBe(false);
  });

  it("keeps the older pages when a turn ends, whether the gateway answers a delta or a page", async () => {
    const { adapter } = opened(
      { messages: talks(1, 25) },
      { kind: "delta", messages: [...commands(30, "d"), ...talk(41)].map((message) => ({ message })), deltaCursor: "delta:2" },
      { kind: "reset" },
      { messages: talks(30, 42), olderCursor: "history-page:30", deltaCursor: "delta:3" },
    );
    await adapter.loadHistory();
    await adapter.loadHistory({ older: true });

    const delta = await adapter.loadHistory();
    expect(delta.messages).toHaveLength(82);
    expect(delta.messages[0].text).toBe("question 1");
    expect(delta.hasOlder).toBe(false);

    const page = await adapter.loadHistory();
    expect(page.messages).toHaveLength(84);
    expect(page.messages[0].text).toBe("question 1");
    expect(page.hasOlder).toBe(false);
  });

  it("keeps the older pages when the page makes a new adapter on the same connection", async () => {
    const { adapter, link, fetchImpl } = opened(
      { messages: talks(11, 25), olderCursor: "history-page:11" },
      { messages: talks(1, 10) },
    );
    await adapter.loadHistory();
    await adapter.loadHistory({ older: true });
    const next = new OpenClawGatewayAdapter({} as HarnessCapabilities, link, fetchImpl);
    expect((await next.loadHistory({ older: true })).messages).toHaveLength(80);
  });

  it("keeps both when a turn ends while an older page is being read", async () => {
    let answerOlder: (value: unknown) => void = () => {};
    const { adapter } = opened(
      new Promise((resolve) => { answerOlder = resolve; }) as unknown as Answer,
      { kind: "delta", messages: talk(41), deltaCursor: "delta:2" },
      { kind: "delta", messages: talk(42), deltaCursor: "delta:3" },
    );
    await adapter.loadHistory();
    const older = adapter.loadHistory({ older: true });
    await adapter.loadHistory();
    answerOlder({ messages: talks(1, 25) });

    expect((await older).messages).toHaveLength(82);
    expect((await adapter.loadHistory()).messages).toHaveLength(84);
  });

  it("fails a refresh rather than drop the older pages when the rows between cannot be read", async () => {
    const { adapter } = opened(
      { messages: talks(1, 25) },
      { kind: "reset" },
      { messages: talks(60, 75), olderCursor: "history-page:60", deltaCursor: "delta:3" },
      new Error("gateway went away"),
      { kind: "delta", messages: talks(41, 75), deltaCursor: "delta:4" },
    );
    await adapter.loadHistory();
    await adapter.loadHistory({ older: true });
    // The chat leaves what it shows when a refresh fails, and the next one has it all.
    await expect(adapter.loadHistory()).rejects.toThrow(/went away/);
    expect((await adapter.loadHistory()).messages).toHaveLength(150);
  });

  it("does not put a cleared conversation's pages above the new one", async () => {
    const { adapter } = opened(
      { messages: talks(1, 25) },
      // Cleared from another window: the gateway cannot continue, and its page shares no row.
      { kind: "reset" },
      { messages: talk(99), deltaCursor: "delta:9" },
    );
    await adapter.loadHistory();
    await adapter.loadHistory({ older: true });
    const page = await adapter.loadHistory();
    expect(texts(page)).toEqual(["question 99", "answer 99"]);
    expect(page.hasOlder).toBe(false);
  });

  it("starts from a new page after the gateway says the place it was reading from has moved", async () => {
    const { adapter, calls } = opened(
      { messages: [], windowReset: true },
      { messages: talks(26, 40), olderCursor: "history-page:new", deltaCursor: "delta:5" },
    );
    await adapter.loadHistory();
    // Not the start of the conversation: the page is refused, and nothing claims otherwise.
    await expect(adapter.loadHistory({ older: true })).rejects.toThrow();
    expect((await adapter.loadHistory({ older: true })).hasOlder).toBe(true);
    expect(calls[2]).toEqual({ sessionKey: MAIN, limit: 50 });
  });
});
