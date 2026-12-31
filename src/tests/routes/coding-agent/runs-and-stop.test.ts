/**
 * GET /setup-api/coding-agent/runs and POST /setup-api/coding-agent/stop.
 *
 * The 404 for an unknown run MUST carry a JSON { error } body: the MCP
 * classifier reads a bodiless 404 as "this route does not exist on this
 * edition" and tells the agent never to call the tool again. `wait` is
 * clamped to the server's ceiling so a caller cannot hold a request open for
 * an hour. Stop is gated in-handler like every other state change.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSummaryLine } from "@/lib/coding-agent-slim";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import { saveEnv } from "@/tests/helpers/env";

const getRun = vi.hoisted(() => vi.fn());
const clearFinishedRuns = vi.hoisted(() => vi.fn());
const listRuns = vi.hoisted(() => vi.fn());
const waitForRun = vi.hoisted(() => vi.fn());
const stopRun = vi.hoisted(() => vi.fn());
const cancelQueuedRun = vi.hoisted(() => vi.fn());
const runChainOpen = vi.hoisted(() => vi.fn(() => false));
vi.mock("@/lib/coding-agent", async () => {
  const actual = await vi.importActual<typeof import("@/lib/coding-agent")>("@/lib/coding-agent");
  return { ...actual, getRun, listRuns, waitForRun, stopRun, clearFinishedRuns, cancelQueuedRun, runChainOpen };
});

// Who reads (TASK-3060): null leaves the real cookie check in charge.
const ownerRead = vi.hoisted(() => ({ is: null as boolean | null }));
vi.mock("@/lib/owner-session", async () => {
  const actual = await vi.importActual<typeof import("@/lib/owner-session")>("@/lib/owner-session");
  return { ...actual, hasOwnerSession: async (req: Request) => ownerRead.is ?? actual.hasOwnerSession(req) };
});

const RUN = { id: "run-k3x9q2ab", status: "completed", summary: "done", source: "agent" };
const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";

let GET: (req: Request) => Promise<Response>;
let DELETE: (req: Request) => Promise<Response>;
let POST: (req: Request) => Promise<Response>;
let MAX_WAIT_MS: number;
let CodingAgentError: typeof import("@/lib/coding-agent").CodingAgentError;
let session: SessionFixture;
let restore: () => void;

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN");
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  vi.resetModules();
  vi.clearAllMocks();
  getRun.mockReturnValue(RUN);
  listRuns.mockReturnValue([RUN]);
  waitForRun.mockResolvedValue(RUN);
  stopRun.mockReturnValue({ ...RUN, status: "stopped" });
  const lib = await import("@/lib/coding-agent");
  MAX_WAIT_MS = lib.MAX_WAIT_MS;
  CodingAgentError = lib.CodingAgentError;
  clearFinishedRuns.mockReturnValue(2);
  const runsRoute = await import("@/app/setup-api/coding-agent/runs/route");
  GET = runsRoute.GET;
  DELETE = runsRoute.DELETE;
  POST = (await import("@/app/setup-api/coding-agent/stop/route")).POST;
});

afterEach(() => {
  session.cleanup();
  restore();
});

describe("GET runs", () => {
  it("lists recent runs with a bounded limit", async () => {
    const res = await GET(new Request("http://localhost/setup-api/coding-agent/runs?limit=999"));
    expect(res.status).toBe(200);
    // The route decorates each run with where its transcript lives, so the
    // app can offer a live preview without knowing Claude Code's layout.
    // `summaryLine` rides on every run for the chat's settled card.
    // `starting` beside the records: no start is on its way in this test.
    expect(await res.json()).toEqual({ runs: [{ ...RUN, transcriptPath: null, summaryLine: runSummaryLine(RUN) }], starting: [] });
    expect(listRuns).toHaveBeenCalledWith(30);
  });

  it("answers a settled run slim on ?slim=1 and a live one whole; the default is untouched", async () => {
    const settled = { ...RUN, progress: ["Read index.html"], progressAt: [1], resultText: "closing", allowRules: ["Bash(git *)"], deniedActions: ["rm"], denials: [{ tool: "Bash" }] };
    const live = { ...settled, id: "run-live00001", status: "running" };
    listRuns.mockReturnValue([settled, live]);
    const slim = await (await GET(new Request("http://localhost/setup-api/coding-agent/runs?limit=30&artifacts=1&slim=1"))).json();
    expect(slim.runs[0]).toEqual({ ...settled, transcriptPath: null, artifacts: [], slim: true, progress: [], progressAt: [], resultText: null, allowRules: [], deniedActions: [], denials: [], summaryLine: runSummaryLine({ ...settled, resultText: null }) });
    expect(slim.runs[1]).toEqual({ ...live, transcriptPath: null, artifacts: [], summaryLine: runSummaryLine(live) });
    // Without the flag every record is whole, as the mount read and the read after a run settles need it.
    const whole = await (await GET(new Request("http://localhost/setup-api/coding-agent/runs?limit=30"))).json();
    expect(whole.runs).toEqual([{ ...settled, transcriptPath: null, summaryLine: runSummaryLine(settled) }, { ...live, transcriptPath: null, summaryLine: runSummaryLine(live) }]);
    // One run by id is never slim: that is how a run page fills itself.
    getRun.mockReturnValue(settled);
    expect((await (await GET(new Request("http://localhost/setup-api/coding-agent/runs?id=run-k3x9q2ab&slim=1"))).json()).run.progress).toEqual(["Read index.html"]);
  });

  it("points a working OpenAI run's terminal at the live view, a checker's and a review's too, and a finished one's at codex resume", async () => {
    const { livePreviewCommand } = await import("@/lib/coding-run-preview");
    const settled = { ...RUN, provider: "openai", sessionId: "0199a1b2-0000-7000-8000-00000000c0de", directory: "/work/timer" };
    const own = { "run-c0dex123": {}, "run-check123": { acceptanceOf: "run-claude12" }, "run-review12": { reviewOf: "run-claude12" } };
    listRuns.mockReturnValue([...Object.entries(own).map(([id, more]) => ({ ...settled, ...more, id, status: "running" })), settled, { ...settled, provider: "anthropic", status: "running" }]);
    const { runs } = await (await GET(new Request("http://localhost/setup-api/coding-agent/runs"))).json();
    const commands = runs.map((r: Parameters<typeof livePreviewCommand>[0] & { status: string }) => livePreviewCommand({ ...r, live: r.status === "running" }));
    Object.keys(own).forEach((id, i) => expect(commands[i]).toMatch(new RegExp(`/scripts/coding-run-preview '/.*/data/coding-agent-streams/${id}\\.jsonl'$`)));
    expect(runs[3].transcriptPath).toBeNull();
    expect(commands[3]).toMatch(/^cd '\/work\/timer' && CODEX_HOME='.*\/coding-agent-codex' "\$HOME\/\.local\/bin\/codex" resume '0199a1b2-0000-7000-8000-00000000c0de'$/);
    // A checker on Claude, of an OpenAI run or not, is followed in its own transcript.
    expect(commands[4]).toMatch(/\/\.claude\/projects\/-work-timer\/0199a1b2-0000-7000-8000-00000000c0de\.jsonl'$/);
  });

  it("returns one run by id without waiting when wait is absent", async () => {
    const res = await GET(new Request("http://localhost/setup-api/coding-agent/runs?id=run-k3x9q2ab"));
    // A read by id carries the settled run's proof pack: here none on disk, and why.
    expect(await res.json()).toEqual({ run: { ...RUN, transcriptPath: null, summaryLine: runSummaryLine(RUN), chainOpen: false, proofPack: { complete: false, reason: expect.stringContaining("no proof pack") } } });
    expect(waitForRun).not.toHaveBeenCalled();
  });

  it("says whether the run's settle chain (review pass, acceptance checker, fix round) is still going (TASK-3451)", async () => {
    runChainOpen.mockReturnValueOnce(true);
    const res = await GET(new Request("http://localhost/setup-api/coding-agent/runs?id=run-k3x9q2ab"));
    expect((await res.json()).run.chainOpen).toBe(true);
    expect(runChainOpen).toHaveBeenCalledWith(RUN.id);
  });

  it("says so in the list as well, of such a run alone (TASK-4111)", async () => {
    listRuns.mockReturnValue([RUN, { ...RUN, id: "run-0ther000" }]);
    runChainOpen.mockReturnValueOnce(true);
    const { runs } = await (await GET(new Request("http://localhost/setup-api/coding-agent/runs?slim=1"))).json();
    expect(runs[0].chainOpen).toBe(true);
    expect(runs[1]).not.toHaveProperty("chainOpen");
  });

  it("blocks on wait, clamped to the ceiling", async () => {
    await GET(new Request("http://localhost/setup-api/coding-agent/runs?id=run-k3x9q2ab&wait=9999"));
    expect(waitForRun).toHaveBeenCalledWith("run-k3x9q2ab", MAX_WAIT_MS);
    await GET(new Request("http://localhost/setup-api/coding-agent/runs?id=run-k3x9q2ab&wait=5"));
    expect(waitForRun).toHaveBeenLastCalledWith("run-k3x9q2ab", 5_000);
  });

  it("names the chat that asked for a run to the owner alone — never to the agent's bearer or a ClawBox user (TASK-3060)", async () => {
    const asked = { ...RUN, originSessionKey: "agent:main:clawbox-abc123def456" };
    listRuns.mockReturnValue([asked]);
    getRun.mockReturnValue(asked);
    const { beginCodingStart } = await import("@/lib/coding-run-starts");
    beginCodingStart({ id: "run-start001", task: "Build it", source: "agent", originSessionKey: "main" });
    try {
      ownerRead.is = false;
      const list = await (await GET(new Request("http://localhost/setup-api/coding-agent/runs?limit=5"))).json();
      expect(list.runs[0]).not.toHaveProperty("originSessionKey");
      expect(list.runs[0].id).toBe(asked.id);
      expect(list.starting.find((x: { id: string }) => x.id === "run-start001")).not.toHaveProperty("originSessionKey");
      expect((await (await GET(new Request("http://localhost/setup-api/coding-agent/runs?id=run-k3x9q2ab"))).json()).run).not.toHaveProperty("originSessionKey");
      expect((await (await GET(new Request("http://localhost/setup-api/coding-agent/runs?history=1"))).json()).runs ?? []).not.toContainEqual(expect.objectContaining({ originSessionKey: expect.anything() }));
      // The owner's chat filters on it.
      ownerRead.is = true;
      const mine = await (await GET(new Request("http://localhost/setup-api/coding-agent/runs?limit=5"))).json();
      expect(mine.runs[0].originSessionKey).toBe(asked.originSessionKey);
      expect(mine.starting.find((x: { id: string }) => x.id === "run-start001")?.originSessionKey).toBe("main");
    } finally {
      ownerRead.is = null;
    }
  });

  it("answers an unknown id with a JSON 404 the MCP reads as resource-level", async () => {
    getRun.mockReturnValue(null);
    const res = await GET(new Request("http://localhost/setup-api/coding-agent/runs?id=run-nope0000"));
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    const body = await res.json();
    expect(typeof body.error).toBe("string");
    expect(body.kind).toBe("not_found");
  });
});

describe("DELETE runs — clearing the history", () => {
  const del = (auth: "cookie" | "bearer" | "none") => {
    const headers: Record<string, string> = {};
    if (auth === "cookie") headers.Cookie = session.cookie;
    if (auth === "bearer") headers.Authorization = `Bearer ${MCP_TOKEN}`;
    return DELETE(new Request("http://localhost/setup-api/coding-agent/runs", { method: "DELETE", headers }));
  };

  it("refuses the agent's bearer — these records are the account of what it did", async () => {
    const res = await del("bearer");
    expect(res.status).toBe(403);
    expect((await res.json()).kind).toBe("owner_only");
    expect(clearFinishedRuns).not.toHaveBeenCalled();
  });

  it("refuses a caller with no credential, identically", async () => {
    const bearer = await del("bearer");
    const bare = await del("none");
    expect(bare.status).toBe(403);
    expect(await bare.json()).toEqual(await bearer.json());
    expect(clearFinishedRuns).not.toHaveBeenCalled();
  });

  it("clears for the owner and says how many went", async () => {
    const res = await del("cookie");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cleared: 2 });
    expect(clearFinishedRuns).toHaveBeenCalledTimes(1);
  });
});

describe("POST stop", () => {
  const stop = (body: unknown, auth: "cookie" | "bearer" | "none" = "cookie") => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (auth === "cookie") headers.Cookie = session.cookie;
    if (auth === "bearer") headers.Authorization = `Bearer ${MCP_TOKEN}`;
    return POST(new Request("http://localhost/setup-api/coding-agent/stop", { method: "POST", headers, body: JSON.stringify(body) }));
  };

  it("is 401 without a session, and stops nothing", async () => {
    expect((await stop({ id: "run-k3x9q2ab" }, "none")).status).toBe(401);
    expect(stopRun).not.toHaveBeenCalled();
  });

  it("lets the agent stop a run the agent started", async () => {
    getRun.mockReturnValue({ ...RUN, status: "running", source: "agent" });
    const res = await stop({ id: "run-k3x9q2ab" }, "bearer");
    expect(res.status).toBe(200);
    expect(stopRun).toHaveBeenCalledWith("run-k3x9q2ab");
  });

  it("refuses the agent's bearer for a run the owner started — that one is the owner's to stop", async () => {
    getRun.mockReturnValue({ ...RUN, status: "running", source: "owner" });
    const res = await stop({ id: "run-k3x9q2ab" }, "bearer");
    expect(res.status).toBe(403);
    expect((await res.json()).kind).toBe("owner_only");
    expect(stopRun).not.toHaveBeenCalled();
  });

  it("lets the owner's browser session stop either kind of run", async () => {
    getRun.mockReturnValue({ ...RUN, status: "running", source: "owner" });
    expect((await stop({ id: "run-k3x9q2ab" }, "cookie")).status).toBe(200);
    expect(stopRun).toHaveBeenCalledWith("run-k3x9q2ab");
  });

  it("needs an id", async () => {
    expect((await stop({})).status).toBe(400);
    expect((await stop({ id: 7 })).status).toBe(400);
  });

  it("stops the run and answers its record", async () => {
    const res = await stop({ id: "run-k3x9q2ab" });
    expect(res.status).toBe(200);
    expect((await res.json()).run.status).toBe("stopped");
    expect(stopRun).toHaveBeenCalledWith("run-k3x9q2ab");
  });

  it("takes a QUEUED run out of the queue for the owner alone — never for the bearer, whoever queued it", async () => {
    getRun.mockReturnValue({ ...RUN, status: "queued", source: "agent" });
    cancelQueuedRun.mockResolvedValue({ ...RUN, status: "stopped", source: "agent" });
    const refused = await stop({ id: "run-k3x9q2ab" }, "bearer");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ kind: "owner_only", error: expect.stringMatching(/only the owner can cancel a queued run/) });
    expect(cancelQueuedRun).not.toHaveBeenCalled();
    const ok = await stop({ id: "run-k3x9q2ab" }, "cookie");
    expect(ok.status).toBe(200);
    expect((await ok.json()).run.status).toBe("stopped");
    expect(cancelQueuedRun).toHaveBeenCalledWith("run-k3x9q2ab");
    expect(stopRun).not.toHaveBeenCalled();
  });

  it("answers a JSON 404 for an unknown run", async () => {
    getRun.mockReturnValue(null);
    const res = await stop({ id: "run-nope0000" });
    expect(res.status).toBe(404);
    expect(typeof (await res.json()).error).toBe("string");
    expect(stopRun).not.toHaveBeenCalled();

    getRun.mockReturnValue({ ...RUN, status: "running" });
    stopRun.mockImplementation(() => { throw new CodingAgentError("not_found", "no such run"); });
    const raced = await stop({ id: "run-k3x9q2ab" });
    expect(raced.status).toBe(404);
    expect((await raced.json()).error).toBe("no such run");
  });
});

describe("malformed request bodies", () => {
  // A JSON body may legally be a string, a number or a boolean. Reading
  // fields off one with `in` throws a TypeError, which reached the caller as
  // a 500. Measured on the box before the fix: "a string", 42 and true all
  // returned 500.
  it("answers 400, never 500, for JSON that is not an object", async () => {
    const enable = (await import("@/app/setup-api/coding-agent/enable/route")).POST;
    for (const body of ['"a string"', "42", "true", "null", "[1,2]"]) {
      const res = await enable(new Request("http://localhost/setup-api/coding-agent/enable", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: session.cookie },
        body,
      }));
      expect(res.status, `body ${body}`).toBe(400);
    }
  });
});
