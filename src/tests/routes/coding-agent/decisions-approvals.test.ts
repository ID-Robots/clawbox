/**
 * GET/POST /setup-api/coding-agent/decisions — the other agents' approvals
 * (TASK-3701): an exec or an e-mail an agent waits on, listed beside the
 * decision inbox and answered through its source's own decide path.
 *
 * Through the REAL route and approvals center (src/lib/approvals-center.ts),
 * with fake adapters in APPROVAL_ADAPTERS. What is pinned: the rows go to the
 * owner's cookie only; an answer reaches the adapter with the owner's
 * identity; one answered elsewhere first is `already: true`; and NOBODY but
 * the owner's signed-in session answers one — not the MCP bearer, even with
 * `userAsked: true`, not a signed-in user who is not the owner, not a cookie
 * write from another site — and then no adapter is called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import { saveEnv } from "@/tests/helpers/env";
import type { ApprovalAnswer, ApprovalRow } from "@/lib/coding-decision-state";
import type { ApprovalAdapter } from "@/lib/approvals-center";

let session: SessionFixture;
vi.mock("@/lib/config-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config-store")>();
  return {
    ...actual,
    get DATA_DIR() { return path.join(session.root, "data"); },
    get: async (key: string) => {
      try { return (JSON.parse(fs.readFileSync(path.join(session.root, "data", "config.json"), "utf8")) as Record<string, unknown>)[key]; } catch { return undefined; }
    },
  };
});
vi.mock("@/lib/pending-actions", () => ({ pushPendingAction: vi.fn(async () => ({ id: "x", ts: 1 })) }));
vi.mock("@/lib/owner-telegram", () => ({ notifyOwnerTelegram: vi.fn(async () => undefined) }));
vi.mock("@/lib/coding-agent", () => ({
  closeStaleDecisions: vi.fn(async () => undefined),
  getRun: vi.fn(() => null),
  queueRunMessage: vi.fn(),
  resumeRun: vi.fn(),
  startOrQueueRun: vi.fn(),
  answerReviewDecision: vi.fn(),
}));
vi.mock("@/lib/coding-team-board", () => ({ loadBoard: vi.fn(() => null) }));
vi.mock("@/lib/coding-team", () => ({ ownerStopRefusal: vi.fn(() => null) }));

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
const URL_BASE = "http://localhost/setup-api/coding-agent/decisions";
let route: typeof import("@/app/setup-api/coding-agent/decisions/route");
let center: typeof import("@/lib/approvals-center");
let restore: () => void;

type Auth = "cookie" | "bearer" | "user" | "none";
let userCookieValue = "";

function headers(auth: Auth, origin?: string): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json", host: "localhost" };
  if (auth === "cookie") h.Cookie = session.cookie;
  if (auth === "user") h.Cookie = userCookieValue;
  if (auth === "bearer") h.Authorization = `Bearer ${MCP_TOKEN}`;
  if (origin !== undefined) h.Origin = origin;
  return h;
}

function get(query: string, auth: Auth): Promise<Response> {
  return route.GET(new Request(`${URL_BASE}${query}`, { headers: headers(auth) }));
}

function post(body: unknown, auth: Auth = "cookie", origin?: string): Promise<Response> {
  return route.POST(new Request(URL_BASE, { method: "POST", headers: headers(auth, origin), body: JSON.stringify(body) }));
}

/** A signed-in ClawBox user who is NOT the owner (the decisions route test's fixture). */
async function makeUserCookie(): Promise<string> {
  const { createSessionCookie } = await import("@/lib/auth");
  const dataDir = path.join(session.root, "data");
  const configPath = path.join(dataDir, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
  config.clawbox_users = [{ username: "alice", createdAt: "2026-09-27T10:00:00.000Z", sv: "a1b2c3d4e5f60718" }];
  fs.writeFileSync(configPath, JSON.stringify(config));
  const secret = fs.readFileSync(path.join(dataDir, ".session-secret"), "utf8");
  return `clawbox_session=${createSessionCookie(3600, secret, 0, { u: "alice", sv: "a1b2c3d4e5f60718" })}`;
}

const NOW = Date.now();
const EXEC: ApprovalRow = {
  source: "openclaw-exec",
  id: "appr-0f1e2d3c",
  agent: "main",
  action: "rm -rf ./build && npm run build",
  detail: "Working folder: the site project",
  createdAt: NOW - 120_000,
  expiresAt: NOW + 600_000,
};
const MAIL: ApprovalRow = {
  source: "email-send",
  id: "mail-7a6b5c4d",
  agent: "main",
  action: "To a friend: the trip on Friday",
  detail: "Hi! Shall we leave at nine?",
  createdAt: NOW - 30_000,
  expiresAt: null,
};

/** A fake source: lists its rows, records every answer, and answers what the case sets. */
function fakeAdapter(sources: ApprovalAdapter["sources"], rows: ApprovalRow[]) {
  const answers: Array<{ source: string; id: string; choice: string; identity: unknown }> = [];
  let next: ApprovalAnswer = { ok: true, already: false };
  const adapter: ApprovalAdapter = {
    sources,
    list: vi.fn(async () => rows),
    answer: vi.fn(async (source, id, choice, identity) => {
      answers.push({ source, id, choice, identity });
      return next;
    }),
  };
  return { adapter, answers, answerWith: (a: ApprovalAnswer) => { next = a; } };
}

let exec: ReturnType<typeof fakeAdapter>;
let mail: ReturnType<typeof fakeAdapter>;

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN", "CLAWBOX_TEST_MODE");
  delete process.env.CLAWBOX_TEST_MODE;
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  vi.resetModules();
  vi.clearAllMocks();
  route = await import("@/app/setup-api/coding-agent/decisions/route");
  center = await import("@/lib/approvals-center");
  exec = fakeAdapter(["openclaw-exec"], [EXEC]);
  mail = fakeAdapter(["email-send", "email-draft"], [MAIL]);
  center.APPROVAL_ADAPTERS.splice(0, center.APPROVAL_ADAPTERS.length, exec.adapter, mail.adapter);
  userCookieValue = await makeUserCookie();
});

afterEach(() => {
  center.APPROVAL_ADAPTERS.splice(0, center.APPROVAL_ADAPTERS.length);
  session.cleanup();
  restore();
});

describe("listing the approvals", () => {
  it("gives the owner's cookie every source's rows, newest first, beside the decisions", async () => {
    const res = await get("?status=all&approvals=1", "cookie");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.decisions).toEqual([]);
    expect(body.approvals).toEqual([MAIL, EXEC]);
    expect(body.approvalsFailed).toEqual([]);
    expect(body.canAnswer).toBe(true);
    // Each adapter was asked as the owner.
    expect(vi.mocked(exec.adapter.list).mock.calls[0][0]).toMatchObject({ isOwner: true });
  });

  it("says what the run of each question is called, for an app that has no list of runs (TASK-4089)", async () => {
    const entry = { key: "review:x", kind: "merge", reason: "reviewClean", params: {}, teamId: null, taskId: null, projectId: null, ask: "Merge it?", unblocks: "", askedBy: "box", choices: [{ id: "leave", label: "Leave it" }], freeText: false, status: "open", createdAt: 1, closedAt: null, closedReason: null, answer: null, outcome: null, effect: "reviewLoop" };
    fs.writeFileSync(path.join(session.root, "data", "coding-decisions.json"), JSON.stringify([{ ...entry, id: "dec-open0001", runId: "run-named001" }, { ...entry, id: "dec-open0002", key: "review:y", runId: "run-older001" }, { ...entry, id: "dec-open0003", key: "review:z", runId: "run-gone0001" }, { ...entry, id: "dec-open0004", key: "review:w", runId: "run-onlyids1" }]));
    const runs: Record<string, unknown> = { "run-named001": { title: "Login remembers you", subtitle: "Nobody types a password", task: "TASK-1" }, "run-older001": { task: "TASK-2, repo acme/shop\nFix the login page" }, "run-onlyids1": { task: "TASK-2, repo acme/shop" } };
    vi.mocked((await import("@/lib/coding-agent")).getRun).mockImplementation((id) => (runs[id] ?? null) as never);
    const body = await (await get("?approvals=1", "cookie")).json();
    expect(body.decisions).toHaveLength(4);
    expect(body.names).toEqual({ "run-named001": { title: "Login remembers you", subtitle: "Nobody types a password" }, "run-older001": { title: "Fix the login page" }, "run-onlyids1": { title: "" } });
  });

  it("says it for the open entries to any signed-in user without the approvals too, and not to the bearer (TASK-4089)", async () => {
    const entry = { id: "dec-open0001", key: "ask:x", kind: "question", reason: "question", params: {}, runId: "run-named001", teamId: null, taskId: null, projectId: null, ask: "Which one?", unblocks: "", askedBy: "agent", choices: [{ id: "leave", label: "Leave it" }], freeText: true, status: "open", createdAt: NOW, closedAt: null, closedBy: null, note: null, answer: null, applied: null, applyError: null };
    fs.writeFileSync(path.join(session.root, "data", "coding-decisions.json"), JSON.stringify([entry, { ...entry, id: "dec-done0001", key: "ask:y", runId: "run-closed01", status: "closed", closedAt: NOW, closedReason: "superseded" }]));
    vi.mocked((await import("@/lib/coding-agent")).getRun).mockImplementation(() => ({ title: "Login remembers you", task: "TASK-1" }) as never);
    for (const who of ["cookie", "user"] as const) expect((await (await get("?status=all", who)).json()).names).toEqual({ "run-named001": { title: "Login remembers you" } });
    expect(await (await get("?status=all", "bearer")).json()).not.toHaveProperty("names");
  });

  it("calls a check's question by the run it checks, never by the box's instructions (TASK-4089)", async () => {
    const entry = { id: "dec-open0001", key: "ask:x", kind: "question", reason: "question", params: {}, runId: "run-checker01", teamId: null, taskId: null, projectId: null, ask: "Which one?", unblocks: "", askedBy: "agent", choices: [{ id: "leave", label: "Leave it" }], freeText: true, status: "open", createdAt: NOW, closedAt: null, closedBy: null, note: null, answer: null, applied: null, applyError: null };
    fs.writeFileSync(path.join(session.root, "data", "coding-decisions.json"), JSON.stringify([entry]));
    const runs: Record<string, unknown> = { "run-checker01": { task: "Check the work of another run.", acceptanceOf: "run-named001" }, "run-named001": { title: "Login remembers you", subtitle: "Nobody types a password", task: "TASK-1" } };
    vi.mocked((await import("@/lib/coding-agent")).getRun).mockImplementation((id) => (runs[id] ?? null) as never);
    const body = await (await get("?approvals=1", "cookie")).json();
    expect(body.names).toEqual({ "run-checker01": { title: "Login remembers you", subtitle: "Nobody types a password" } });
  });

  it("says what both are called where a question is a run's and its team's (TASK-4089)", async () => {
    const entry = { id: "dec-open0001", key: "ask:x", kind: "question", reason: "question", params: {}, runId: "run-worker001", teamId: "team-shop0001", taskId: "t1", projectId: null, ask: "Which one?", unblocks: "", askedBy: "agent", choices: [{ id: "leave", label: "Leave it" }], freeText: true, status: "open", createdAt: NOW, closedAt: null, closedBy: null, note: null, answer: null, applied: null, applyError: null };
    fs.writeFileSync(path.join(session.root, "data", "coding-decisions.json"), JSON.stringify([entry]));
    vi.mocked((await import("@/lib/coding-agent")).getRun).mockImplementation(() => ({ task: "Build the basket" }) as never);
    vi.mocked((await import("@/lib/coding-team-board")).loadBoard).mockImplementation(() => ({ title: "The shop opens", subtitle: "People can buy", goal: "TASK-1" }) as never);
    const body = await (await get("?approvals=1", "cookie")).json();
    expect(body.names).toEqual({ "run-worker001": { title: "Build the basket" }, "team-shop0001": { title: "The shop opens", subtitle: "People can buy" } });
  });

  it("names a source that could not be read, and still lists the rest", async () => {
    vi.mocked(mail.adapter.list).mockRejectedValueOnce(new Error("store unreadable"));
    const body = await (await get("?approvals=1", "cookie")).json();
    expect(body.approvals).toEqual([EXEC]);
    expect(body.approvalsFailed).toEqual(["email-send", "email-draft"]);
  });

  it("gives the MCP bearer and a signed-in user who is not the owner no approvals key, and asks no adapter", async () => {
    for (const auth of ["bearer", "user"] as const) {
      const res = await get("?status=all&approvals=1", auth);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ decisions: [], canAnswer: false });
      expect(JSON.stringify(body)).not.toContain("rm -rf");
    }
    expect(exec.adapter.list).not.toHaveBeenCalled();
    expect(mail.adapter.list).not.toHaveBeenCalled();
  });

  it("asks no adapter without approvals=1", async () => {
    const body = await (await get("?status=all", "cookie")).json();
    expect(body).toEqual({ decisions: [], canAnswer: true });
    expect(exec.adapter.list).not.toHaveBeenCalled();
  });
});

describe("answering an approval", () => {
  it("approves through the source's adapter with the owner's identity", async () => {
    const res = await post({ source: "openclaw-exec", id: EXEC.id, choice: "approve" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ answered: true, already: false });
    expect(exec.answers).toEqual([{ source: "openclaw-exec", id: EXEC.id, choice: "approve", identity: expect.objectContaining({ isOwner: true }) }]);
    expect(mail.answers).toEqual([]);
  });

  it("rejects through the adapter that owns the source", async () => {
    const res = await post({ source: "email-draft", id: "draft-11223344", choice: "reject" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ answered: true, already: false });
    expect(mail.answers).toEqual([{ source: "email-draft", id: "draft-11223344", choice: "reject", identity: expect.objectContaining({ isOwner: true }) }]);
    expect(exec.answers).toEqual([]);
    // The owner's request itself, so a source can still stop when it is gone.
    expect(vi.mocked(mail.adapter.answer).mock.calls[0][4]).toBeInstanceOf(AbortSignal);
  });

  it("says already: true when it was answered elsewhere first", async () => {
    mail.answerWith({ ok: true, already: true });
    const res = await post({ source: "email-send", id: MAIL.id, choice: "approve" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ answered: true, already: true });
  });

  it("passes on the source's own refusal, status and code", async () => {
    exec.answerWith({ ok: false, status: 409, code: "expired", error: "This approval has expired." });
    const res = await post({ source: "openclaw-exec", id: EXEC.id, choice: "approve" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "This approval has expired.", code: "expired" });
  });

  it("answers a source nothing on the box handles 404", async () => {
    const res = await post({ source: "hermes-exec", id: "h-1", choice: "approve" });
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("not_found");
  });

  it("refuses a bad source, choice or id with 400, and calls no adapter", async () => {
    for (const body of [
      { source: "telegram", id: EXEC.id, choice: "approve" },
      { source: "openclaw-exec", id: EXEC.id, choice: "maybe" },
      { source: "openclaw-exec", id: "", choice: "approve" },
      { source: "openclaw-exec", choice: "approve" },
      { source: "openclaw-exec", id: "has space", choice: "approve" },
    ]) {
      const res = await post(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).code).toBe("invalid");
    }
    expect(exec.adapter.answer).not.toHaveBeenCalled();
  });
});

describe("who may answer: the owner's signed-in session alone", () => {
  it("refuses the MCP bearer 403 owner_only, even with userAsked: true, and calls no adapter", async () => {
    for (const body of [
      { source: "openclaw-exec", id: EXEC.id, choice: "approve" },
      { source: "openclaw-exec", id: EXEC.id, choice: "approve", userAsked: true },
      { source: "email-send", id: MAIL.id, choice: "reject", userAsked: true },
    ]) {
      const res = await post(body, "bearer");
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("owner_only");
    }
    expect(exec.adapter.answer).not.toHaveBeenCalled();
    expect(mail.adapter.answer).not.toHaveBeenCalled();
  });

  it("refuses a signed-in user who is not the owner 403 owner_only, and calls no adapter", async () => {
    const res = await post({ source: "openclaw-exec", id: EXEC.id, choice: "approve" }, "user");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Only the box owner can do this.", code: "owner_only" });
    expect(exec.adapter.answer).not.toHaveBeenCalled();
  });

  it("refuses a user the owner picked to answer decisions (TASK-3892) as well, and shows them no rows", async () => {
    const configPath = path.join(session.root, "data", "config.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as { clawbox_users: object[] };
    fs.writeFileSync(configPath, JSON.stringify({ ...config, clawbox_users: config.clawbox_users.map((u) => ({ ...u, answersDecisions: true })) }));

    expect(await (await get("?status=all&approvals=1", "user")).json()).toEqual({ decisions: [], canAnswer: true });
    for (const body of [{ source: "openclaw-exec", id: EXEC.id, choice: "approve" }, { source: "email-send", id: MAIL.id, choice: "reject" }]) {
      const res = await post(body, "user");
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("owner_only");
    }
    expect(exec.adapter.list).not.toHaveBeenCalled();
    expect(exec.adapter.answer).not.toHaveBeenCalled();
    expect(mail.adapter.answer).not.toHaveBeenCalled();
  });

  it("refuses the owner's cookie from another site 403 cross_origin, and calls no adapter", async () => {
    const res = await post({ source: "openclaw-exec", id: EXEC.id, choice: "approve" }, "cookie", "https://elsewhere.example");
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("cross_origin");
    expect(exec.adapter.answer).not.toHaveBeenCalled();
  });

  it("refuses no session at all 401", async () => {
    const res = await post({ source: "openclaw-exec", id: EXEC.id, choice: "approve" }, "none");
    expect(res.status).toBe(401);
    expect(exec.adapter.answer).not.toHaveBeenCalled();
  });
});
