/**
 * TASK-3892 — the owner's list of users who may answer Coding Agent decisions
 * (/setup-api/settings/decision-answerers) and what it opens in the decision
 * inbox (/setup-api/coding-agent/decisions). Both real routes, the real store
 * and real cookies on one temp data folder; only the run engine is mocked.
 */
import fs from "fs";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { saveEnv } from "@/tests/helpers/env";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";

vi.mock("@/lib/pending-actions", () => ({ pushPendingAction: vi.fn(async () => ({ id: "x", ts: 1 })) }));
vi.mock("@/lib/owner-telegram", () => ({ notifyOwnerTelegram: vi.fn(async () => undefined) }));
const engine = vi.hoisted(() => ({
  closeStaleDecisions: vi.fn(async () => {}),
  getRun: vi.fn(() => ({ id: "run-ab12cd34", status: "running", source: "owner" })),
  queueRunMessage: vi.fn(() => ({ delivered: true })),
  runMessageRevision: vi.fn(() => 0),
  resumeRun: vi.fn(async () => ({ id: "run-ab12cd34", status: "running" })),
}));
vi.mock("@/lib/coding-agent", () => engine);
vi.mock("@/lib/coding-team-board", () => ({ loadBoard: vi.fn(() => null) }));
vi.mock("@/lib/coding-team", () => ({ ownerStopRefusal: vi.fn(() => null) }));

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
const RUN = "run-ab12cd34";
const CREATED = "2026-12-01T10:00:00.000Z";
const SV = { alice: "a1b2c3d4e5f60718", bob: "b1b2c3d4e5f60718" };
type User = keyof typeof SV;
type Headers = Record<string, string>;

let session: SessionFixture;
let restore: () => void;
let list: typeof import("@/app/setup-api/settings/decision-answerers/route");
let inbox: typeof import("@/app/setup-api/coding-agent/decisions/route");
let store: typeof import("@/lib/coding-decisions");
let state: typeof import("@/lib/coding-decision-state");
let as: Record<"owner" | User | "assistant" | "run" | "nobody", Headers>;

const data = (name: string) => path.join(session.root, "data", name);
const config = () => JSON.parse(fs.readFileSync(data("config.json"), "utf8")) as Record<string, unknown>;
const configure = (over: Record<string, unknown>) => fs.writeFileSync(data("config.json"), JSON.stringify({ ...config(), ...over }));

const req = (route: string, who: Headers, body?: unknown) => new Request(`http://localhost/setup-api/${route}`, {
  headers: { host: "localhost", ...who, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
  ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
});
const readList = (who: Headers) => list.GET(req("settings/decision-answerers", who));
const pick = (who: Headers, username: string, allowed: boolean, over: Headers = {}) =>
  list.POST(req("settings/decision-answerers", { ...who, ...over }, { username, createdAt: CREATED, allowed }));
const read = async (who: Headers) =>
  (await inbox.GET(req("coding-agent/decisions?status=all", who))).json() as Promise<{ decisions: Array<{ id: string }>; canAnswer: boolean }>;
const answer = (who: Headers, body: Record<string, unknown>) => inbox.POST(req("coding-agent/decisions", who, body));

const openQuestion = (text = "Which port?") => store.openDecision(state.runQuestionDecision({ runId: RUN, projectId: null, text }))!;
const openDeliverable = () => store.openDecision(state.deliverableDecision({ runId: RUN, projectId: null, attempts: 2 }))!;

beforeAll(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN", "CLAWBOX_TEST_MODE");
  delete process.env.CLAWBOX_TEST_MODE;
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  list = await import("@/app/setup-api/settings/decision-answerers/route");
  inbox = await import("@/app/setup-api/coding-agent/decisions/route");
  store = await import("@/lib/coding-decisions");
  state = await import("@/lib/coding-decision-state");
  const { createSessionCookie } = await import("@/lib/auth");
  const { ensureMcpRunTokenFile } = await import("@/lib/mcp-token");
  const secret = fs.readFileSync(data(".session-secret"), "utf8");
  const cookie = (u: User) => ({ Cookie: `clawbox_session=${createSessionCookie(3600, secret, 0, { u, sv: SV[u] })}` });
  as = {
    owner: { Cookie: session.cookie },
    alice: cookie("alice"),
    bob: cookie("bob"),
    assistant: { Authorization: `Bearer ${MCP_TOKEN}` },
    run: { Authorization: `Bearer ${fs.readFileSync(ensureMcpRunTokenFile(), "utf8").trim()}` },
    nobody: {},
  };
});

afterAll(() => {
  session.cleanup();
  restore();
});

beforeEach(() => {
  vi.clearAllMocks();
  fs.rmSync(data("coding-decisions.json"), { force: true });
  fs.rmSync(data("audit-log.jsonl"), { force: true });
  configure({
    org_mode: false,
    clawbox_users: (Object.keys(SV) as User[]).map((username) => ({ username, createdAt: CREATED, sv: SV[username] })),
  });
});

describe("who may read and change the list", () => {
  it("the owner's session: nobody is picked by default, a pick is stored and audited, an unknown name changes nothing", async () => {
    expect(await (await readList(as.owner)).json()).toEqual({ users: [{ username: "alice", createdAt: CREATED, allowed: false }, { username: "bob", createdAt: CREATED, allowed: false }] });

    const picked = await pick(as.owner, "alice", true);
    expect(picked.status).toBe(200);
    expect(await picked.json()).toEqual({ users: [{ username: "alice", createdAt: CREATED, allowed: true }, { username: "bob", createdAt: CREATED, allowed: false }] });
    const audit = fs.readFileSync(data("audit-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as unknown);
    expect(audit).toEqual([expect.objectContaining({ event: "decision_answerers", target: "alice", detail: { on: true } })]);

    expect((await pick(as.owner, "carol", true)).status).toBe(404);
    expect((await list.POST(req("settings/decision-answerers", as.owner, { username: "bob", createdAt: CREATED, allowed: "yes" }))).status).toBe(400);
    expect((await pick(as.owner, "bob", true, { Origin: "https://elsewhere.example" })).status).toBe(403);
    expect(await (await readList(as.owner)).json()).toEqual({ users: [{ username: "alice", createdAt: CREATED, allowed: true }, { username: "bob", createdAt: CREATED, allowed: false }] });
  });

  it("nobody else: a picked user, another user, the assistant's bearer, a run's token and no session are 403", async () => {
    await pick(as.owner, "alice", true);
    const before = config().clawbox_users;
    for (const who of ["alice", "bob", "assistant", "run", "nobody"] as const) {
      for (const res of [await readList(as[who]), await pick(as[who], "bob", true), await pick(as[who], "alice", false)]) {
        expect(res.status, who).toBe(403);
        expect(await res.json(), who).toEqual({ error: expect.any(String), code: "owner_only" });
      }
    }
    expect(config().clawbox_users).toEqual(before);
  });

  it("a page left open: a write for an account removed since is 404, and the new account of that name stays unpicked", async () => {
    configure({ clawbox_users: [{ username: "alice", createdAt: "2026-12-02T10:00:00.000Z", sv: SV.alice }] });
    expect((await pick(as.owner, "alice", true)).status).toBe(404);
    expect((await list.POST(req("settings/decision-answerers", as.owner, { username: "alice", allowed: true }))).status).toBe(400);
    expect((await read(as.alice)).canAnswer).toBe(false);
  });

  it("a registry that cannot be read is a failed read, not a box without users", async () => {
    const whole = fs.readFileSync(data("config.json"), "utf8");
    fs.writeFileSync(data("config.json"), "{ not json");
    try {
      const res = await readList(as.owner);
      expect(res.status).toBe(500);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ error: expect.any(String), code: "store_read_failed" });
    } finally {
      fs.writeFileSync(data("config.json"), whole);
    }
    configure({ clawbox_users: undefined });
    expect(await (await readList(as.owner)).json()).toEqual({ users: [] });
  });

  it("lists nobody on an organisation box, whose users have no Coding Agent", async () => {
    configure({ org_mode: true });
    expect(await (await readList(as.owner)).json()).toEqual({ users: [] });
  });
});

describe("what a pick opens in the decision inbox", () => {
  it("nobody by default: a user reads canAnswer false and their answer is 403 owner_only", async () => {
    const entry = openDeliverable();
    expect((await read(as.alice)).canAnswer).toBe(false);
    const res = await answer(as.alice, { id: entry.id, choice: "tryAgain" });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("owner_only");
    expect(engine.resumeRun).not.toHaveBeenCalled();
  });

  it("a picked user answers, under their own name; the one not picked is still refused; taken off, the next answer is refused", async () => {
    const entry = openDeliverable();
    await pick(as.owner, "alice", true);
    expect((await answer(as.bob, { id: entry.id, choice: "tryAgain" })).status).toBe(403);
    const res = await answer(as.alice, { id: entry.id, choice: "tryAgain", via: "desktop" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ already: false, decision: { status: "closed", answer: { by: "user", via: "desktop", name: "alice" }, outcome: { ok: true } } });
    expect(engine.resumeRun).toHaveBeenCalledTimes(1);
    expect(engine.resumeRun).toHaveBeenCalledWith(RUN, { answerer: "alice" });
    // The record keeps it, across the file.
    expect(store.getDecision(entry.id)?.answer).toMatchObject({ by: "user", name: "alice" });

    const next = openDeliverable();
    await pick(as.owner, "alice", false);
    const refused = await answer(as.alice, { id: next.id, choice: "tryAgain" });
    expect(refused.status).toBe(403);
    expect((await refused.json()).code).toBe("owner_only");
    expect((await read(as.alice)).canAnswer).toBe(false);
    expect(store.getDecision(next.id)?.status).toBe("open");
    expect(engine.resumeRun).toHaveBeenCalledTimes(1);
  });

  it("a picked user reads no more than before: canAnswer, the open entries, and nobody's typed words — not by answering either", async () => {
    await pick(as.owner, "alice", true);
    const closed = openQuestion("Which port?");
    await answer(as.owner, { id: closed.id, choice: "reply", text: "8080 of the owner's" });
    // An answer that failed re-opens its entry, the typed words kept on it.
    engine.queueRunMessage.mockImplementationOnce(() => { throw new Error("gone"); });
    const reopened = openQuestion("Which host?");
    await answer(as.owner, { id: reopened.id, choice: "reply", text: "8080 of the owner's" });
    expect(store.getDecision(reopened.id)).toMatchObject({ status: "open", answer: { text: "8080 of the owner's" } });

    const seen = await read(as.alice);
    expect(seen.canAnswer).toBe(true);
    expect(seen.decisions.map((d) => d.id)).toEqual([reopened.id]);
    expect(JSON.stringify(seen)).not.toContain("8080");

    const again = await answer(as.alice, { id: closed.id, choice: "leave" });
    expect(again.status).toBe(404);
    expect(await again.json()).toEqual({ error: "There is no such decision in the inbox.", code: "not_found" });
  });

  it("a run is told who answered: the picked user by name, not the owner", async () => {
    await pick(as.owner, "alice", true);
    await answer(as.alice, { id: openQuestion().id, choice: "reply", text: "Use 8080." });
    expect(engine.queueRunMessage).toHaveBeenCalledWith(RUN, "Answer to your question, from alice, whom the owner lets answer:\n\nUse 8080.", { answersDecision: true, fromAssistant: false });
  });

  it("a list that cannot be read is nobody: a mark that is not the box's own, or a file that does not parse", async () => {
    const entry = openDeliverable();
    configure({ clawbox_users: [{ username: "alice", createdAt: CREATED, sv: SV.alice, answersDecisions: "yes" }] });
    expect((await answer(as.alice, { id: entry.id, choice: "tryAgain" })).status).toBe(403);

    const whole = fs.readFileSync(data("config.json"), "utf8");
    fs.writeFileSync(data("config.json"), "{ not json");
    try {
      expect((await answer(as.alice, { id: entry.id, choice: "tryAgain" })).status).not.toBe(200);
    } finally {
      fs.writeFileSync(data("config.json"), whole);
    }
    expect(engine.resumeRun).not.toHaveBeenCalled();
    expect(store.getDecision(entry.id)?.status).toBe("open");
  });
});
