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
import fs from "fs";
import path from "path";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import { saveEnv } from "@/tests/helpers/env";

let session: SessionFixture;
vi.mock("@/lib/config-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config-store")>();
  return {
    ...actual,
    get DATA_DIR() { return path.join(session.root, "data"); },
    // This test's own config (the user registry a non-owner's cookie is read against), not
    // the path the real module fixed when it first loaded.
    get: async (key: string) => {
      try { return (JSON.parse(fs.readFileSync(path.join(session.root, "data", "config.json"), "utf8")) as Record<string, unknown>)[key]; } catch { return undefined; }
    },
  };
});
vi.mock("@/lib/pending-actions", () => ({ pushPendingAction: vi.fn(async () => ({ id: "x", ts: 1 })) }));
// A new entry's chat notice never leaves the test for a real bot.
vi.mock("@/lib/owner-telegram", () => ({ notifyOwnerTelegram: vi.fn(async () => undefined) }));
const engine = vi.hoisted(() => ({
  closeStaleDecisions: vi.fn(async () => {}),
  getRun: vi.fn(),
  queueRunMessage: vi.fn(),
  resumeRun: vi.fn(),
  startOrQueueRun: vi.fn(),
  answerReviewDecision: vi.fn(),
}));
vi.mock("@/lib/coding-agent", () => engine);
const boards = vi.hoisted(() => ({ loadBoard: vi.fn() }));
vi.mock("@/lib/coding-team-board", () => boards);
// The owner's stop on the assistant's own work (coding-team.ts ownerStopRefusal): none, unless a case sets one.
const teams = vi.hoisted(() => ({ ownerStopRefusal: vi.fn((): { message: string } | null => null) }));
vi.mock("@/lib/coding-team", () => teams);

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

/** A signed-in ClawBox user who is NOT the owner (the settings route's fixture). */
async function userCookie(): Promise<string> {
  const { createSessionCookie } = await import("@/lib/auth");
  const dataDir = path.join(session.root, "data");
  const configPath = path.join(dataDir, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
  config.clawbox_users = [{ username: "alice", createdAt: "2026-09-27T10:00:00.000Z", sv: "a1b2c3d4e5f60718" }];
  fs.writeFileSync(configPath, JSON.stringify(config));
  const secret = fs.readFileSync(path.join(dataDir, ".session-secret"), "utf8");
  return `clawbox_session=${createSessionCookie(3600, secret, 0, { u: "alice", sv: "a1b2c3d4e5f60718" })}`;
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
  engine.getRun.mockReturnValue({ id: RUN, source: "owner", status: "gave_up" });
  boards.loadBoard.mockReturnValue(null);
  teams.ownerStopRefusal.mockReturnValue(null);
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

  it("gives the assistant's bearer the OPEN entries only: never a closed entry's typed reply", async () => {
    const open = openDeliverable();
    const asked = store.openDecision(state.runQuestionDecision({ runId: "run-zz99yy88", projectId: null, text: "Which port?" }))!;
    engine.getRun.mockReturnValue({ id: "run-zz99yy88", status: "running", source: "owner" });
    engine.queueRunMessage.mockReturnValue({ delivered: true });
    expect((await post({ id: asked.id, choice: "reply", text: "Use 8080, the owner's secret port" })).status).toBe(200);

    for (const query of ["?status=closed", "?status=all"]) {
      const res = await get(query);
      expect(res.status).toBe(200);
      const listed = (await res.json()).decisions as Array<{ id: string; status: string }>;
      expect(listed.map((d) => d.id)).toEqual([open.id]);
      expect(JSON.stringify(listed)).not.toContain("8080");
    }
    // The owner still reads the closed ones.
    const own = (await (await get("?status=closed", "cookie")).json()).decisions as Array<{ id: string }>;
    expect(own.map((d) => d.id)).toEqual([asked.id]);
  });
});

describe("who may answer, and what nobody can act on any more (TASK-3886)", () => {
  it("says canAnswer to the owner and not to a signed-in user who is not the owner, nor to the bearer", async () => {
    openDeliverable();
    expect((await (await get("", "cookie")).json()).canAnswer).toBe(true);
    const cookie = await userCookie();
    const other = await route.GET(new Request("http://localhost/setup-api/coding-agent/decisions", { headers: { host: "localhost", Cookie: cookie } }));
    expect((await other.json()).canAnswer).toBe(false);
    expect((await (await get("", "bearer")).json()).canAnswer).toBe(false);
  });

  it("closes what nobody can act on before it lists, from the box's own records", async () => {
    const entry = openDeliverable();
    engine.closeStaleDecisions.mockImplementationOnce(async () => { store.supersedeDecisions({ key: entry.key }); });
    expect((await (await get("", "cookie")).json()).decisions).toEqual([]);
    expect(engine.closeStaleDecisions).toHaveBeenCalled();
    expect((await (await get("?status=closed", "cookie")).json()).decisions[0]).toMatchObject({ id: entry.id, closedReason: "superseded" });
  });
});

describe("the owner's typed words and closed entries are the owner's", () => {
  it("a signed-in user who is not the owner reads the open entries only, whatever they ask for", async () => {
    const open = openDeliverable();
    const asked = store.openDecision(state.runQuestionDecision({ runId: "run-zz99yy88", projectId: null, text: "Which port?" }))!;
    engine.getRun.mockReturnValue({ id: "run-zz99yy88", status: "running", source: "owner" });
    engine.queueRunMessage.mockReturnValue({ delivered: true });
    await post({ id: asked.id, choice: "reply", text: "Use 8080, the owner's secret port" });
    const cookie = await userCookie();
    for (const query of ["?status=closed", "?status=all"]) {
      const res = await route.GET(new Request(`http://localhost/setup-api/coding-agent/decisions${query}`, { headers: { host: "localhost", Cookie: cookie } }));
      expect(res.status).toBe(200);
      const listed = (await res.json()).decisions as Array<{ id: string }>;
      expect(listed.map((d) => d.id)).toEqual([open.id]);
    }
  });

  it("the bearer never gets the owner's typed reply back: not from an entry the owner closed, nor from one a failed answer re-opened", async () => {
    const asked = store.openDecision(state.runQuestionDecision({ runId: "run-zz99yy88", projectId: null, text: "Which port?" }))!;
    engine.getRun.mockReturnValue({ id: "run-zz99yy88", status: "running", source: "owner" });
    engine.queueRunMessage.mockReturnValue({ delivered: true });
    const own = await post({ id: asked.id, choice: "reply", text: "Use 8080, the owner's secret port" });
    // The owner's own response keeps their words.
    expect((await own.json()).decision.answer.text).toBe("Use 8080, the owner's secret port");
    const late = await post({ id: asked.id, choice: "leave", userAsked: true }, "bearer");
    expect(late.status).toBe(200);
    const body = await late.json();
    expect(body).toMatchObject({ already: true, decision: { answer: { choiceId: "reply", text: null } } });
    expect(JSON.stringify(body)).not.toContain("8080");

    // An answer whose effect failed re-opens the entry with the attempted words on it.
    const again = store.openDecision(state.runQuestionDecision({ runId: "run-zz99yy88", projectId: null, text: "Which host?" }))!;
    engine.getRun.mockReturnValue(null);
    await post({ id: again.id, choice: "reply", text: "The owner's private host name" });
    expect(store.getDecision(again.id)).toMatchObject({ status: "open", answer: { text: "The owner's private host name" } });
    const listed = await (await get()).json();
    expect(JSON.stringify(listed)).not.toContain("private host");
    expect(listed.decisions.find((d: { id: string }) => d.id === again.id).answer).toMatchObject({ choiceId: "reply", text: null });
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
    engine.getRun.mockReturnValue({ id: RUN, source: "agent", status: "gave_up" });
    const entry = openDeliverable();
    const res = await post({ id: entry.id, choice: "tryAgain", userAsked: true, via: "desktop" }, "bearer");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.already).toBe(false);
    expect(body.decision).toMatchObject({ status: "closed", answer: { choiceId: "tryAgain", by: "assistant", via: "assistant", name: null } });
    expect(engine.resumeRun).toHaveBeenCalledWith(RUN, { answerer: "the owner" });
  });

  it("refuses a coding run's own token, on the owner's word too, and on work the agent started; it still reads the open entries (TASK-3780)", async () => {
    const { ensureMcpRunTokenFile } = await import("@/lib/mcp-token");
    const runToken = fs.readFileSync(ensureMcpRunTokenFile(), "utf8").trim();
    expect(runToken).not.toBe(MCP_TOKEN);
    const asRun = (body: unknown) => route.POST(new Request("http://localhost/setup-api/coding-agent/decisions", {
      method: "POST",
      headers: { "Content-Type": "application/json", host: "localhost", Authorization: `Bearer ${runToken}` },
      body: JSON.stringify(body),
    }));
    engine.getRun.mockReturnValue({ id: RUN, source: "agent", status: "gave_up" });
    const entry = openDeliverable();
    for (const body of [
      { id: entry.id, choice: "tryAgain", userAsked: true },
      { id: entry.id, choice: "leave", userAsked: true },
      { id: entry.id, choice: "tryAgain" },
    ]) {
      const res = await asRun(body);
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("owner_only");
    }
    expect(engine.resumeRun).not.toHaveBeenCalled();
    expect(store.getDecision(entry.id)?.status).toBe("open");

    // Reading stays: the open entries, as the assistant's bearer reads them.
    const listed = await route.GET(new Request("http://localhost/setup-api/coding-agent/decisions?status=all", { headers: { Authorization: `Bearer ${runToken}` } }));
    expect(listed.status).toBe(200);
    expect((await listed.json()).decisions.map((d: { id: string }) => d.id)).toEqual([entry.id]);

    // The assistant's bearer answers as before, on the owner's word.
    const answered = await post({ id: entry.id, choice: "tryAgain", userAsked: true }, "bearer");
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ decision: { status: "closed", answer: { by: "assistant" } } });
    expect(engine.resumeRun).toHaveBeenCalledWith(RUN, { answerer: "the owner" });
  });

  it("still refuses a run's token when the run token file is rotated between the session check and the answer (TASK-3780)", async () => {
    const { ensureMcpRunTokenFile } = await import("@/lib/mcp-token");
    const file = ensureMcpRunTokenFile();
    const oldToken = fs.readFileSync(file, "utf8").trim();
    engine.getRun.mockReturnValue({ id: RUN, source: "agent", status: "gave_up" });
    const entry = openDeliverable();
    for (const body of [{ id: entry.id, choice: "tryAgain", userAsked: true }, { id: entry.id, choice: "leave", userAsked: true }]) {
      fs.writeFileSync(`${file}.rotate`, oldToken, { mode: 0o600 });
      fs.renameSync(`${file}.rotate`, file);
      const req = new Request("http://localhost/setup-api/coding-agent/decisions", {
        method: "POST",
        headers: { "Content-Type": "application/json", host: "localhost", Authorization: `Bearer ${oldToken}` },
        body: JSON.stringify(body),
      });
      // The session check has passed the old token by the time the body is
      // read: rotate the file there, whole, as a new mint would.
      const readBody = req.json.bind(req);
      req.json = async () => {
        fs.writeFileSync(`${file}.rotate`, "f".repeat(64), { mode: 0o600 });
        fs.renameSync(`${file}.rotate`, file);
        return readBody();
      };
      const res = await route.POST(req);
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("owner_only");
      expect(fs.readFileSync(file, "utf8")).not.toBe(oldToken);
    }
    expect(engine.resumeRun).not.toHaveBeenCalled();
    expect(store.getDecision(entry.id)?.status).toBe("open");
  });

  it("answers a signed-in user who is not the owner 403 owner_only, and runs nothing", async () => {
    const entry = openDeliverable();
    const res = await route.POST(new Request("http://localhost/setup-api/coding-agent/decisions", {
      method: "POST",
      headers: { "Content-Type": "application/json", host: "localhost", Cookie: await userCookie() },
      body: JSON.stringify({ id: entry.id, choice: "tryAgain" }),
    }));
    expect(res.status).toBe(403);
    // The owner-only answer every owner route gives (ownerOnlyResponse), not the assistant's.
    expect(await res.json()).toEqual({ error: "Only the box owner can do this.", code: "owner_only" });
    expect(engine.resumeRun).not.toHaveBeenCalled();
    expect(store.getDecision(entry.id)?.status).toBe("open");
  });

  it("refuses the bearer a choice that moves work the OWNER started, even on the owner's word — reply and leave stay its own", async () => {
    const entry = openDeliverable();
    const res = await post({ id: entry.id, choice: "tryAgain", userAsked: true }, "bearer");
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("owner_only");
    expect(engine.resumeRun).not.toHaveBeenCalled();
    expect(store.getDecision(entry.id)?.status).toBe("open");

    // A team the owner started: the same refusal; one the agent started: its own to answer.
    const team = store.openDecision(state.teamTasksDecision({ teamId: "team-ab12cd34", projectId: null, taskIds: ["t1"] }))!;
    boards.loadBoard.mockReturnValue({ id: "team-ab12cd34", source: "owner" });
    expect((await post({ id: team.id, choice: "tryAgain", userAsked: true }, "bearer")).status).toBe(403);
    expect(boards.loadBoard).toHaveBeenCalledWith("team-ab12cd34");

    // Leaving it moves nothing, and is the assistant's to do on the owner's word.
    const left = await post({ id: entry.id, choice: "leave", userAsked: true }, "bearer");
    expect(left.status).toBe(200);
    expect(await left.json()).toMatchObject({ decision: { status: "closed", answer: { choiceId: "leave", by: "assistant" } } });
  });

  it("never lets the bearer \"Merge it anyway\" — waiving the review is the owner's alone, even on work the agent started", async () => {
    engine.getRun.mockReturnValue({ id: RUN, source: "agent", status: "completed" });
    engine.answerReviewDecision.mockResolvedValue({ ok: true, detail: "Pull request #12 is merged." });
    const unvouched = store.openDecision(state.reviewDecision({ runId: RUN, projectId: null, prNumber: 12, base: "beta", round: 1, maxRounds: 3, reason: "reviewUnvouched" }))!;
    const refused = await post({ id: unvouched.id, choice: "mergeNow", userAsked: true }, "bearer");
    expect(refused.status).toBe(403);
    expect((await refused.json()).code).toBe("owner_only");
    expect(store.getDecision(unvouched.id)?.status).toBe("open");
    expect(engine.answerReviewDecision).not.toHaveBeenCalled();
  });

  it("never lets the bearer Merge now a clean pull request — it is asked only because the owner's merge switch kept the merge for them, even on work the agent started", async () => {
    engine.answerReviewDecision.mockResolvedValue({ ok: true, detail: "Pull request #13 is merged." });
    const clean = store.openDecision(state.reviewDecision({ runId: "run-zz99yy88", projectId: null, prNumber: 13, base: "beta", round: 1, maxRounds: 3, reason: "reviewClean" }))!;
    engine.getRun.mockReturnValue({ id: "run-zz99yy88", source: "agent", status: "completed" });
    const refused = await post({ id: clean.id, choice: "mergeNow", userAsked: true }, "bearer");
    expect(refused.status).toBe(403);
    expect((await refused.json()).code).toBe("owner_only");
    expect(store.getDecision(clean.id)?.status).toBe("open");
    expect(engine.answerReviewDecision).not.toHaveBeenCalled();
    // The owner's own Merge now merges.
    expect((await post({ id: clean.id, choice: "mergeNow" })).status).toBe(200);
    expect(engine.answerReviewDecision).toHaveBeenCalledWith("run-zz99yy88", "mergeNow", "the owner");
  });

  it("holds the bearer's answer that would set held work going again to the owner's stop, as the resume route does; the owner's own answer is not held", async () => {
    engine.getRun.mockReturnValue({ id: RUN, source: "agent", status: "gave_up", directory: "/projects/site", task: "Build it" });
    teams.ownerStopRefusal.mockReturnValue({ message: "The owner stopped coding team team-ab12cd34 on this work, and a team the owner stopped stays stopped." });
    const entry = openDeliverable();
    const held = await post({ id: entry.id, choice: "tryAgain", userAsked: true }, "bearer");
    expect(held.status).toBe(200);
    expect(await held.json()).toMatchObject({ decision: { status: "open", outcome: { ok: false, detail: expect.stringContaining("a team the owner stopped stays stopped") } } });
    expect(engine.resumeRun).not.toHaveBeenCalled();
    expect(teams.ownerStopRefusal).toHaveBeenCalledWith({ directory: "/projects/site", text: "Build it", runId: RUN });
    // The owner answers it: resumed.
    const own = await post({ id: entry.id, choice: "tryAgain" });
    expect(await own.json()).toMatchObject({ decision: { status: "closed", outcome: { ok: true } } });
    expect(engine.resumeRun).toHaveBeenCalledWith(RUN, { answerer: "the owner" });
  });

  it("does not hold the assistant's reply to a paused run the OWNER started: it only queues the words, and another hold on the folder is not its business", async () => {
    engine.getRun.mockReturnValue({ id: RUN, source: "owner", status: "paused", directory: "/projects/site", task: "Build it", resumable: true, sessionId: "s" });
    engine.queueRunMessage.mockReturnValue({ delivered: false });
    teams.ownerStopRefusal.mockReturnValue({ message: "The owner stopped coding team team-ab12cd34 on this work, and a team the owner stopped stays stopped." });
    const asked = store.openDecision(state.runQuestionDecision({ runId: RUN, projectId: null, text: "Which port?" }))!;
    const res = await post({ id: asked.id, choice: "reply", text: "8080", userAsked: true }, "bearer");
    expect(await res.json()).toMatchObject({ decision: { status: "closed", outcome: { ok: true, detail: `Queued for run ${RUN}; it reads it when the owner resumes it.` } } });
    expect(engine.queueRunMessage).toHaveBeenCalledTimes(1);
    expect(engine.resumeRun).not.toHaveBeenCalled();
  });

  it("reads the owner's stop again as the reply lands: a run held tell-only while at work that has paused since stays queued, not resumed", async () => {
    const run = { id: RUN, source: "agent", directory: "/projects/site", task: "Build it", resumable: true, sessionId: "s" };
    engine.queueRunMessage.mockReturnValue({ delivered: false });
    teams.ownerStopRefusal.mockReturnValue({ message: "The owner stopped coding team team-ab12cd34 on this work, and a team the owner stopped stays stopped." });
    const asked = store.openDecision(state.runQuestionDecision({ runId: RUN, projectId: null, text: "Which port?" }))!;
    // The opening notice has looked its title up; then: at work for the hold's first look, paused by the time the reply is delivered.
    await vi.waitFor(() => expect(engine.getRun).toHaveBeenCalled());
    engine.getRun.mockReturnValueOnce({ ...run, status: "running" }).mockReturnValue({ ...run, status: "paused" });
    const res = await post({ id: asked.id, choice: "reply", text: "8080", userAsked: true }, "bearer");
    expect(await res.json()).toMatchObject({ decision: { status: "closed", outcome: { ok: true, detail: expect.stringContaining("not resumed: The owner stopped coding team") } } });
    expect(engine.queueRunMessage).toHaveBeenCalledTimes(1);
    expect(engine.resumeRun).not.toHaveBeenCalled();
    // The same reply in the owner's own hand is not held.
    engine.getRun.mockReturnValue({ ...run, status: "paused" });
    const again = store.openDecision(state.runQuestionDecision({ runId: RUN, projectId: null, text: "Which host?" }))!;
    await post({ id: again.id, choice: "reply", text: "localhost" });
    expect(engine.resumeRun).toHaveBeenCalledWith(RUN, { answerer: "the owner" });
  });

  it("holds the assistant's Check again of a loop to the owner's stop on that work, as One more round is", async () => {
    engine.getRun.mockReturnValue({ id: RUN, source: "agent", status: "completed", directory: "/projects/site", task: "Build it" });
    teams.ownerStopRefusal.mockReturnValue({ message: "The owner stopped coding team team-ab12cd34 on this work, and a team the owner stopped stays stopped." });
    const stalled = store.openDecision(state.reviewDecision({ runId: RUN, projectId: null, prNumber: 12, base: "beta", round: 1, maxRounds: 3, reason: "reviewStalled" }))!;
    const res = await post({ id: stalled.id, choice: "checkAgain", userAsked: true }, "bearer");
    expect(await res.json()).toMatchObject({ decision: { status: "open", outcome: { ok: false, detail: expect.stringContaining("stays stopped") } } });
    expect(engine.answerReviewDecision).not.toHaveBeenCalled();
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
