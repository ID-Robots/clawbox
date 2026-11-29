/**
 * GET /setup-api/clawdle/<id>/events (TASK-2881): the live stream two
 * callers share. The doc frame first, then ONE `op` frame per applied op in
 * rev order — an op one caller posts arrives on another caller's open
 * stream, the actor decided by the server (the bearer is the agent, a
 * person's session the owner). Pings, the session re-check, a deleted
 * canvas, and a client that goes away being unsubscribed at once.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

const auth = vi.hoisted(() => ({ requireSession: vi.fn(), sessionIdentity: vi.fn() }));
vi.mock("@/lib/route-auth", () => auth);
const bearer = vi.hoisted(() => ({ verifyMcpBearer: vi.fn((h: string | null) => h === "Bearer test-assistant-bearer") }));
vi.mock("@/lib/mcp-token", () => bearer);

import { GET as listGET } from "@/app/setup-api/clawdle/route";
import { DELETE as canvasDELETE } from "@/app/setup-api/clawdle/[id]/route";
import { POST as opsPOST } from "@/app/setup-api/clawdle/[id]/ops/route";
import { GET as eventsGET } from "@/app/setup-api/clawdle/[id]/events/route";
import { subscriberCount } from "@/lib/clawdle/store";

vi.setConfig({ testTimeout: 30_000 });

const ORIGIN = "http://clawbox.local";
const API = `${ORIGIN}/setup-api/clawdle`;
const AGENT = { authorization: "Bearer test-assistant-bearer" };

const base = fs.mkdtempSync(path.join(os.tmpdir(), "clawdle-events-"));
const prevRoot = process.env.CLAWBOX_ROOT;
let n = 0;

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const events = (id: string, signal?: AbortSignal) => eventsGET(new Request(`${API}/${id}/events`, { signal }), params(id));
const ops = (id: string, body: unknown, headers: Record<string, string> = { origin: ORIGIN }) =>
  opsPOST(new Request(`${API}/${id}/ops`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } }), params(id));
const current = async () => (await (await listGET(new Request(API))).json()).current as string;
const rect = (id: string) => ({ op: "add", object: { id, type: "rect", rect: { x: 0, y: 0, width: 10, height: 10 } } });

type Frame = { event: string; data: Record<string, unknown> };

/** Every reader a test opened, cancelled after it: a stream left open keeps its subscription and pings. */
const openReaders: ReadableStreamDefaultReader<Uint8Array>[] = [];
const closeReaders = () => Promise.all(openReaders.splice(0).map((r) => r.cancel().catch(() => {})));

/** Reads one SSE frame at a time; comment lines are counted, not returned. */
function reader(res: Response) {
  const r = res.body!.getReader();
  openReaders.push(r);
  const decoder = new TextDecoder();
  let buffer = "";
  let pings = 0;
  return {
    get pings() {
      return pings;
    },
    async next(): Promise<Frame | null> {
      for (;;) {
        const at = buffer.indexOf("\n\n");
        if (at >= 0) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          if (block.startsWith(":")) {
            pings += 1;
            continue;
          }
          const [ev, data] = block.split("\n");
          return { event: ev.slice("event: ".length), data: JSON.parse(data.slice("data: ".length)) };
        }
        const { done, value } = await r.read();
        if (done) return null;
        buffer += decoder.decode(value, { stream: true });
      }
    },
    read: () => r.read(),
    cancel: () => r.cancel(),
  };
}

afterEach(closeReaders);

beforeEach(() => {
  const root = path.join(base, `case-${++n}`);
  fs.mkdirSync(root, { recursive: true });
  process.env.CLAWBOX_ROOT = root;
  auth.requireSession.mockReset().mockResolvedValue(null);
  auth.sessionIdentity.mockReset().mockResolvedValue(null);
});

afterAll(() => {
  if (prevRoot === undefined) delete process.env.CLAWBOX_ROOT;
  else process.env.CLAWBOX_ROOT = prevRoot;
  fs.rmSync(base, { recursive: true, force: true });
});

describe("the canvas stream", () => {
  it("answers requireSession first, and 404 for a canvas there is none of", async () => {
    auth.requireSession.mockResolvedValueOnce(NextResponse.json({ error: "Authentication required" }, { status: 401 }));
    expect((await events("current")).status).toBe(401);
    const res = await events("c0000000000");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "No such canvas.", code: "not_found" });
  });

  it("starts with the doc, then brings another caller's ops one frame each, in rev order", async () => {
    const id = await current();
    const res = await events("current");
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const owner = reader(res);
    const first = await owner.next();
    expect(first).toMatchObject({ event: "doc", data: { doc: { id, rev: 0, objects: [] }, canUndo: false, canRedo: false, presented: null } });

    // The agent draws three shapes in ONE call: they arrive shape by shape.
    const posted = await ops(id, { ops: [rect("a"), rect("b"), rect("c")], clientId: "agent-call-1" }, AGENT);
    expect(posted.status).toBe(200);
    for (const [i, shape] of ["a", "b", "c"].entries()) {
      expect(await owner.next()).toEqual({
        event: "op",
        data: {
          rev: i + 1,
          op: { op: "add", object: { id: shape, type: "rect", color: "#111827", strokeWidth: 4, rect: { x: 0, y: 0, width: 10, height: 10 } } },
          actor: "agent",
          clientId: "agent-call-1",
          canUndo: true,
          canRedo: false,
        },
      });
    }

    // And the owner's own op, on a stream the agent opened.
    const agentStream = reader(await eventsGET(new Request(`${API}/${id}/events`, { headers: AGENT }), params(id)));
    expect((await agentStream.next())?.data.doc).toMatchObject({ rev: 3 });
    await ops(id, { ops: [{ op: "remove", id: "b" }] });
    const seen = [await owner.next(), await agentStream.next()];
    for (const frame of seen) {
      expect(frame).toMatchObject({ event: "op", data: { rev: 4, op: { op: "remove", id: "b" }, actor: "owner", clientId: null } });
    }
  });

  it("carries undo with the content it restored", async () => {
    const id = await current();
    await ops(id, { ops: [rect("a")] });
    const s = reader(await events(id));
    await s.next();
    await ops(id, { ops: [{ op: "undo" }] }, AGENT);
    expect(await s.next()).toMatchObject({
      event: "op",
      data: { rev: 2, op: { op: "undo", content: { width: 1600, height: 1000, objects: [] } }, actor: "agent", canUndo: false, canRedo: true },
    });
  });

  it("publishes nothing for a refused call", async () => {
    const id = await current();
    const s = reader(await events(id));
    await s.next();
    expect((await ops(id, { ops: [rect("a"), { op: "remove", id: "nope" }] })).status).toBe(409);
    await ops(id, { ops: [rect("z")] });
    expect(await s.next()).toMatchObject({ data: { rev: 1, op: { object: { id: "z" } } } });
  });

  it("tells an open stream its canvas was deleted, and ends it", async () => {
    const id = await current();
    const s = reader(await events(id));
    await s.next();
    await canvasDELETE(new Request(`${API}/${id}`, { method: "DELETE", headers: { origin: ORIGIN } }), params(id));
    expect(await s.next()).toEqual({ event: "deleted", data: { id } });
    expect(await s.next()).toBeNull();
    expect(subscriberCount(id)).toBe(0);
  });

  it("unsubscribes at once when the client goes away", async () => {
    const id = await current();
    const ctl = new AbortController();
    const s = reader(await events(id, ctl.signal));
    expect((await s.next())?.event).toBe("doc");
    expect(subscriberCount(id)).toBe(1);
    ctl.abort();
    expect(await s.next()).toBeNull();
    expect(subscriberCount(id)).toBe(0);
    // The canvas goes on without it.
    expect((await ops(id, { ops: [rect("after")] })).status).toBe(200);
  });

  it("pings an idle stream, ends one whose session ran out, and never re-judges the bearer", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const id = await current();
      auth.sessionIdentity.mockResolvedValue({ username: "owner", isOwner: true });
      const person = reader(await events(id));
      auth.sessionIdentity.mockResolvedValue(null);
      const agent = reader(await eventsGET(new Request(`${API}/${id}/events`, { headers: AGENT }), params(id)));
      await person.next();
      await agent.next();
      auth.sessionIdentity.mockResolvedValue({ username: "owner", isOwner: true });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(subscriberCount(id)).toBe(2);

      auth.sessionIdentity.mockResolvedValue(null);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await person.next()).toBeNull();
      expect(person.pings).toBe(1);
      expect(subscriberCount(id)).toBe(1);
      // The agent's stream still hears the canvas.
      await ops(id, { ops: [rect("still")] }, AGENT);
      expect(await agent.next()).toMatchObject({ event: "op", data: { rev: 1 } });
      expect(agent.pings).toBe(1);
    } finally {
      // Its intervals were made by the fake timers: cleared while those still run.
      await closeReaders();
      vi.useRealTimers();
    }
  });

  it("unsubscribes a client that went away while the stream was being set up", async () => {
    const id = await current();
    const ctl = new AbortController();
    ctl.abort();
    const s = reader(await events(id, ctl.signal));
    expect(subscriberCount(id)).toBe(0);
    expect((await s.next())?.event).toBe("doc");
    expect(await s.next()).toBeNull();
  });

  it("drops a reader that stopped reading, rather than queue every frame for it", async () => {
    const id = await current();
    const pens = (from: number) => Array.from({ length: 15 }, (_, k) => ({
      op: "add",
      object: { id: `p${from + k}`, type: "pen", points: Array.from({ length: 4000 }, (_, i) => ({ x: i, y: from + k })) },
    }));
    expect((await ops(id, { ops: pens(0) })).status).toBe(200);
    expect((await ops(id, { ops: pens(15) })).status).toBe(200);
    // Opened and never read: each undo and redo frame carries megabytes of canvas.
    const res = await events(id);
    expect(subscriberCount(id)).toBe(1);
    for (let i = 0; i < 12 && subscriberCount(id) > 0; i++) {
      expect((await ops(id, { ops: [{ op: "undo" }] })).status).toBe(200);
      expect((await ops(id, { ops: [{ op: "redo" }] })).status).toBe(200);
    }
    expect(subscriberCount(id)).toBe(0);
    await expect(res.body!.getReader().read()).rejects.toThrow();
  });
});
