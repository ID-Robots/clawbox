/**
 * POST /setup-api/coding-agent/acceptance — setting the checks that define
 * done for a run (src/lib/coding-acceptance.ts) — and the draft route handing
 * a list to the runner.
 *
 * Against the REAL runner records: a drafted run in a code project, edited
 * through the route, so the refusals are the runner's own (`setRunAcceptance`)
 * with the codes a surface words — the list's (400) and the run's, `off` and
 * `not_editable` (409) — behind the lifecycle factory's gate (401, 404, the
 * owner's run 403 to the bearer) and the same-origin fence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import { saveEnv } from "@/tests/helpers/env";

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
const CHECKS = [
  { text: "npm test passes", evidence: "test" },
  { text: "the home page shows the new header", evidence: "screenshot" },
];

type Handler = (req: Request) => Promise<Response>;
let POST: Handler;
let DRAFT: Handler;
let lib: typeof import("@/lib/coding-agent");
let session: SessionFixture;
let restore: () => void;

function writeConfig(extra: Record<string, unknown> = {}): void {
  const file = path.join(session.root, "data", "config.json");
  const current = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
  fs.writeFileSync(file, JSON.stringify({ ...current, ...extra }));
}

function post(body: unknown, opts: { auth?: "cookie" | "bearer" | "none"; origin?: string; url?: string } = {}): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json", Host: "localhost" };
  const auth = opts.auth ?? "cookie";
  if (auth === "cookie") headers.Cookie = session.cookie;
  if (auth === "bearer") headers.Authorization = `Bearer ${MCP_TOKEN}`;
  if (opts.origin !== undefined) headers.Origin = opts.origin;
  return new Request(opts.url ?? "http://localhost/setup-api/coding-agent/acceptance", { method: "POST", headers, body: JSON.stringify(body) });
}

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN", "HOME");
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  process.env.HOME = session.root;
  const project = path.join(session.root, "data", "code-projects", "site");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "project.json"), JSON.stringify({ projectId: "site", name: "site" }));
  writeConfig({ coding_agent_enabled: true });
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
  POST = (await import("@/app/setup-api/coding-agent/acceptance/route")).POST;
  DRAFT = (await import("@/app/setup-api/coding-agent/draft/route")).POST;
});

afterEach(async () => {
  await lib._resetCodingAgentStateForTests();
  session.cleanup();
  restore();
});

describe("setting a run's checks", () => {
  it("replaces a draft's list as the given one, recorded as the owner's", async () => {
    const draft = await lib.createDraftRun({ task: "build", projectId: "site", source: "owner" });
    const res = await POST(post({ runId: draft.id, checks: CHECKS }, { origin: "http://localhost" }));
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; run: { acceptance: unknown } };
    expect(body.ok).toBe(true);
    expect(body.run.acceptance).toMatchObject({
      given: true,
      state: "ready",
      checks: [
        { id: "c1", text: "npm test passes", evidence: "test", origin: "owner" },
        { id: "c2", text: "the home page shows the new header", evidence: "screenshot", origin: "owner" },
      ],
    });
    expect(lib.getRun(draft.id)?.acceptance?.checks).toHaveLength(2);
  });

  it("lets the assistant set the checks of a run it started, as the assistant's", async () => {
    const draft = await lib.createDraftRun({ task: "build", projectId: "site", source: "agent" });
    const res = await POST(post({ runId: draft.id, checks: CHECKS.slice(0, 1) }, { auth: "bearer" }));
    expect(res.status).toBe(200);
    expect(lib.getRun(draft.id)?.acceptance?.checks[0]).toMatchObject({ origin: "assistant" });
  });
});

describe("refusals", () => {
  it("is 401 without a session and 404 for a run that is not there", async () => {
    expect((await POST(post({ runId: "run-zzzzzzzz", checks: CHECKS }, { auth: "none" }))).status).toBe(401);
    const missing = await POST(post({ runId: "run-zzzzzzzz", checks: CHECKS }));
    expect(missing.status).toBe(404);
  });

  it("is 403 to the bearer for a run the OWNER started, and changes nothing", async () => {
    const draft = await lib.createDraftRun({ task: "build", projectId: "site", source: "owner" });
    const res = await POST(post({ runId: draft.id, checks: CHECKS }, { auth: "bearer" }));
    expect(res.status).toBe(403);
    expect(lib.getRun(draft.id)?.acceptance?.checks).toEqual([]);
  });

  it("is 403 owner_only to the bearer replacing a list the OWNER set on the assistant's run, and changes nothing", async () => {
    const draft = await lib.createDraftRun({ task: "build", projectId: "site", source: "agent" });
    expect((await POST(post({ runId: draft.id, checks: CHECKS }, { origin: "http://localhost" }))).status).toBe(200);
    const res = await POST(post({ runId: draft.id, checks: [{ text: "true exits 0", evidence: "command" }] }, { auth: "bearer" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ kind: "owner_only", code: "owner_list" });
    expect(lib.getRun(draft.id)?.acceptance?.checks.map((c) => [c.text, c.origin])).toEqual([["npm test passes", "owner"], ["the home page shows the new header", "owner"]]);
    // The owner may still change their own list.
    expect((await POST(post({ runId: draft.id, checks: CHECKS.slice(0, 1) }, { origin: "http://localhost" }))).status).toBe(200);
  });

  it("is 403 owner_list to the bearer once the OWNER saved the assistant's drafted checks, even unchanged and one deleted", async () => {
    const drafted = [...CHECKS, { text: "curl /health answers ok", evidence: "command" }];
    const draft = await lib.createDraftRun({ task: "build", projectId: "site", source: "agent" });
    expect((await POST(post({ runId: draft.id, checks: drafted }, { auth: "bearer" }))).status).toBe(200);
    // The owner's save: the same texts, one taken out — nothing written anew.
    expect((await POST(post({ runId: draft.id, checks: drafted.slice(0, 2) }, { origin: "http://localhost" }))).status).toBe(200);
    const res = await POST(post({ runId: draft.id, checks: [{ text: "true exits 0", evidence: "command" }] }, { auth: "bearer" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ kind: "owner_only", code: "owner_list" });
    expect(lib.getRun(draft.id)?.acceptance?.checks.map((c) => [c.text, c.origin])).toEqual([["npm test passes", "owner"], ["the home page shows the new header", "owner"]]);
  });

  it("is 403 cross_origin from another origin's page", async () => {
    const draft = await lib.createDraftRun({ task: "build", projectId: "site", source: "owner" });
    const res = await POST(post({ runId: draft.id, checks: CHECKS }, { origin: "https://elsewhere.example" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "cross_origin" });
    expect(lib.getRun(draft.id)?.acceptance?.checks).toEqual([]);
  });

  it.each([
    ["no list", undefined, "too_few"],
    ["not a list", "check it", "bad_list"],
    ["six checks", Array.from({ length: 6 }, (_, i) => ({ text: `c ${i}`, evidence: "test" })), "too_many"],
    ["a line break", [{ text: "a\nb", evidence: "test" }], "bad_text"],
    ["an unknown evidence", [{ text: "a", evidence: "vibes" }], "bad_evidence"],
  ])("is 400 with a code for %s", async (_label, checks, code) => {
    const draft = await lib.createDraftRun({ task: "build", projectId: "site", source: "owner" });
    const res = await POST(post({ runId: draft.id, checks }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ kind: "invalid", code });
  });

  it("is 409 `off` for a run made with the owner's switch off", async () => {
    writeConfig({ coding_agent_acceptance_checks: false });
    const draft = await lib.createDraftRun({ task: "build", projectId: "site", source: "owner" });
    expect(draft.acceptance).toBeNull();
    const res = await POST(post({ runId: draft.id, checks: CHECKS }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "off" });
  });

  it("is 409 `not_editable` once the run has finished, or its checker has looked at the list", async () => {
    const finished = await lib.createDraftRun({ task: "build", projectId: "site", source: "owner", acceptance: CHECKS });
    const checked = await lib.createDraftRun({ task: "build", projectId: "site", source: "owner", acceptance: CHECKS });
    // The records as a settle would have left them, written where the runner
    // keeps them and read back fresh.
    await lib._resetCodingAgentStateForTests();
    const file = path.join(session.root, "data", "coding-agent-runs.json");
    const records = JSON.parse(fs.readFileSync(file, "utf-8")) as Array<{ id: string; status: string; acceptance: { state: string } }>;
    for (const r of records) {
      if (r.id === finished.id) r.status = "completed";
      if (r.id === checked.id) r.acceptance.state = "passed";
    }
    fs.writeFileSync(file, JSON.stringify(records));
    for (const id of [finished.id, checked.id]) {
      const res = await POST(post({ runId: id, checks: CHECKS.slice(0, 1) }));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ kind: "busy", code: "not_editable" });
      expect(lib.getRun(id)?.acceptance?.checks).toHaveLength(2);
    }
  });
});

describe("the draft route", () => {
  it("hands the list to the runner with who asked, and answers its refusal with the code", async () => {
    const ok = await DRAFT(post({ task: "build", projectId: "site", acceptance: CHECKS }, { url: "http://localhost/setup-api/coding-agent/draft" }));
    expect(ok.status).toBe(201);
    const { run } = await ok.json() as { run: { acceptance: { given: boolean; checks: { origin: string }[] } } };
    expect(run.acceptance.given).toBe(true);
    expect(run.acceptance.checks.map((c) => c.origin)).toEqual(["owner", "owner"]);

    const refused = await DRAFT(post({ task: "build", projectId: "site", acceptance: [{ text: "", evidence: "test" }] }, { url: "http://localhost/setup-api/coding-agent/draft" }));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ kind: "invalid", code: "bad_text" });
  });
});
