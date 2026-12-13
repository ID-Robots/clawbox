/**
 * GET/POST /setup-api/coding-agent/decisions — the decision inbox over HTTP.
 *
 * Through the REAL store (src/lib/coding-decisions.ts) on a temp data folder;
 * the run engine is mocked at the functions an answer calls. What is pinned:
 * the session gate, the same-origin fence on a cookie write, that the agent's
 * bearer answers only on the owner's word (`userAsked: true`) and is recorded
 * as the assistant, and that an entry is answered once — a second answer runs
 * nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "path";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import { saveEnv } from "@/tests/helpers/env";

let session: SessionFixture;
vi.mock("@/lib/config-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config-store")>();
  return { ...actual, get DATA_DIR() { return path.join(session.root, "data"); } };
});
vi.mock("@/lib/pending-actions", () => ({ pushPendingAction: vi.fn(async () => ({ id: "x", ts: 1 })) }));
const engine = vi.hoisted(() => ({
  getRun: vi.fn(),
  queueRunMessage: vi.fn(),
  resumeRun: vi.fn(),
  startOrQueueRun: vi.fn(),
  answerReviewDecision: vi.fn(),
}));
vi.mock("@/lib/coding-agent", () => engine);

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
const RUN = "run-ab12cd34";
let route: typeof import("@/app/setup-api/coding-agent/decisions/route");
let store: typeof import("@/lib/coding-decisions");
let state: typeof import("@/lib/coding-decision-state");
let restore: () => void;

type Auth = "cookie" | "bearer" | "none";

function headers(auth: Auth, origin?: string): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json", host: "localhost" };
  if (auth === "cookie") h.Cookie = session.cookie;
  if (auth === "bearer") h.Authorization = `Bearer ${MCP_TOKEN}`;
  if (origin !== undefined) h.Origin = origin;
  return h;
}

function post(body: unknown, auth: Auth = "cookie", origin?: string): Promise<Response> {
  return route.POST(new Request("http://localhost/setup-api/coding-agent/decisions", {
    method: "POST",
    headers: headers(auth, origin),
    body: JSON.stringify(body),
  }));
}

function get(query = "", auth: Auth = "bearer"): Promise<Response> {
  return route.GET(new Request(`http://localhost/setup-api/coding-agent/decisions${query}`, { headers: headers(auth) }));
}

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN", "CLAWBOX_TEST_MODE");
  delete process.env.CLAWBOX_TEST_MODE;
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  vi.resetModules();
  vi.clearAllMocks();
  engine.resumeRun.mockResolvedValue({ id: RUN, status: "running" });
  route = await import("@/app/setup-api/coding-agent/decisions/route");
  store = await import("@/lib/coding-decisions");
  state = await import("@/lib/coding-decision-state");
});

afterEach(() => {
  session.cleanup();
  restore();
});

const openDeliverable = () => store.openDecision(state.deliverableDecision({ runId: RUN, projectId: null, attempts: 2 }))!;

describe("listing the inbox", () => {
  it("lists open entries to the assistant's bearer and the owner, closed ones on asking, and nothing without a session", async () => {
    const entry = openDeliverable();
    const open = await get();
    expect(open.status).toBe(200);
    expect((await open.json()).decisions.map((d: { id: string }) => d.id)).toEqual([entry.id]);
    expect((await (await get("?status=closed", "cookie")).json()).decisions).toEqual([]);
    expect((await get("?status=everything")).status).toBe(400);
    expect((await get("", "none")).status).toBe(401);
  });
});

describe("answering", () => {
  it("refuses the assistant's bearer without the owner's word, and runs nothing", async () => {
    const entry = openDeliverable();
    const res = await post({ id: entry.id, choice: "tryAgain" }, "bearer");
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("owner_only");
    const refusedAlso = await post({ id: entry.id, choice: "tryAgain", userAsked: "yes" }, "bearer");
    expect(refusedAlso.status).toBe(403);
    expect(engine.resumeRun).not.toHaveBeenCalled();
    expect(store.getDecision(entry.id)?.status).toBe("open");
  });

  it("takes the assistant's answer on the owner's word, recorded as the assistant's", async () => {
    const entry = openDeliverable();
    const res = await post({ id: entry.id, choice: "tryAgain", userAsked: true, via: "desktop" }, "bearer");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.already).toBe(false);
    expect(body.decision).toMatchObject({ status: "closed", answer: { choiceId: "tryAgain", by: "assistant", via: "assistant", name: null } });
    expect(engine.resumeRun).toHaveBeenCalledWith(RUN);
  });

  it("answers once: the second answer is told so and runs nothing", async () => {
    const entry = openDeliverable();
    const first = await post({ id: entry.id, choice: "tryAgain", via: "desktop" });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ already: false, decision: { status: "closed", answer: { by: "owner", via: "desktop" } } });

    const second = await post({ id: entry.id, choice: "leave" });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ already: true, decision: { answer: { choiceId: "tryAgain" } } });
    expect(engine.resumeRun).toHaveBeenCalledTimes(1);
  });

  it("answers 404 for an unknown entry and 400 for a choice the entry does not offer", async () => {
    const entry = openDeliverable();
    const unknown = await post({ id: "dec-zzzzzzzz", choice: "leave" });
    expect(unknown.status).toBe(404);
    const wrong = await post({ id: entry.id, choice: "mergeNow" });
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).code).toBe("not_a_choice");
    expect((await post({ choice: "leave" })).status).toBe(400);
    expect(store.getDecision(entry.id)?.status).toBe("open");
  });

  it("refuses a cookie write from another site", async () => {
    const entry = openDeliverable();
    const res = await post({ id: entry.id, choice: "tryAgain" }, "cookie", "https://elsewhere.example");
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("cross_origin");
    expect(engine.resumeRun).not.toHaveBeenCalled();
  });
});
