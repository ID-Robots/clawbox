/**
 * The run-history routes (TASK-1178) against the real store in a temp root:
 *
 *  - GET /setup-api/coding-agent/history — the settings card's summary.
 *  - GET /setup-api/coding-agent/history/export — owner-only, a real .zip.
 *  - GET /setup-api/coding-agent/runs?history=1 — the older runs' pages.
 *  - POST /setup-api/coding-agent/enable { historyRetention }.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import { saveEnv } from "@/tests/helpers/env";
import { unzip } from "@/tests/helpers/unzip";

vi.mock("@/lib/coding-agent-mcp-refresh", () => ({ refreshCodingAgentToolsIfChanged: vi.fn(async () => undefined) }));

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";

let session: SessionFixture;
let restore: () => void;
let home: string;
let data: string;
let history: typeof import("@/lib/coding-run-history");
let historyRoute: typeof import("@/app/setup-api/coding-agent/history/route");
let exportRoute: typeof import("@/app/setup-api/coding-agent/history/export/route");
let runsRoute: typeof import("@/app/setup-api/coding-agent/runs/route");
let enableRoute: typeof import("@/app/setup-api/coding-agent/enable/route");

const url = (p: string) => `http://localhost/setup-api/coding-agent/${p}`;
const asOwner = (p: string, init: RequestInit = {}) => new Request(url(p), { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Cookie: session.cookie } });
const asAgent = (p: string, init: RequestInit = {}) => new Request(url(p), { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${MCP_TOKEN}` } });

/** An older run "keep everything" kept, with one evidence file. */
function older(id: string, startedAt = 1_000) {
  const evidence = path.join(data, "coding-agent-artifacts", id);
  fs.mkdirSync(evidence, { recursive: true });
  fs.writeFileSync(path.join(evidence, "shot.png"), "\x89PNG fake");
  expect(history.writeOlderRun({ id, task: `Older ${id}`, status: "completed", startedAt, completedAt: startedAt + 1, directory: "/home/x/Projects/site" })).toBe(true); // public-hygiene: allow synthetic test fixture, not a real host/account/credential
}

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN", "HOME", "CLAUDE_DS_CONFIG_DIR");
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  home = fs.mkdtempSync(path.join(os.tmpdir(), "history-route-home-"));
  process.env.HOME = home;
  delete process.env.CLAUDE_DS_CONFIG_DIR;
  data = path.join(session.root, "data");
  vi.resetModules();
  history = await import("@/lib/coding-run-history");
  history.invalidateUsage();
  historyRoute = await import("@/app/setup-api/coding-agent/history/route");
  exportRoute = await import("@/app/setup-api/coding-agent/history/export/route");
  runsRoute = await import("@/app/setup-api/coding-agent/runs/route");
  enableRoute = await import("@/app/setup-api/coding-agent/enable/route");
});

afterEach(async () => {
  const lib = await import("@/lib/coding-agent");
  await lib._resetCodingAgentStateForTests();
  session.cleanup();
  restore();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(session.root, { recursive: true, force: true });
});

describe("GET history", () => {
  it("answers the card's summary: the mode, the counts, the weight, the disk and the transcript period", async () => {
    older("run-aaaaaaa1");
    const res = await historyRoute.GET(asOwner("history"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      mode: "standard",
      liveKept: 30,
      counts: { live: 0, older: 1 },
      disk: { minFreeBytes: 2 * 1024 ** 3 },
    });
    // The extended N and the archive went with their modes (SCA2 C1).
    for (const gone of ["limit", "limits"]) expect(body[gone], gone).toBeUndefined();
    expect(body.counts.archived).toBeUndefined();
    expect(body.usage.archive).toBeUndefined();
    expect(body.usage.olderRuns).toBeGreaterThan(0);
    expect(body.usage.total).toBeGreaterThanOrEqual(body.usage.olderRuns + body.usage.evidence);
    expect(typeof body.disk.low).toBe("boolean");
    // A `local` run's own Claude Code state too (TASK-2501 PR-E).
    expect(body.transcripts.map((t: { label: string }) => t.label)).toEqual(["~/.claude-ds/settings.json", "~/.claude/settings.json", "~/.claude-ds-local/settings.json"]);
  });

  it("adds up the tokens per project — a worktree's run and an older one with their project — and lists the live runs", async () => {
    const projects = path.join(home, "Projects");
    const live = [
      { id: "run-bbbbbbb1", task: "Add a page\n\nWith a form.", directory: path.join(projects, "site"), status: "completed", startedAt: 5_000, tokensUsed: 1_200 },
      { id: "run-bbbbbbb2", task: "One task of a team", directory: path.join(projects, "site", ".clawbox", "worktrees", "t1-1"), status: "completed", startedAt: 6_000, tokensUsed: 800 },
      { id: "run-bbbbbbb3", task: "Fix the cart", directory: path.join(projects, "shop"), status: "completed", startedAt: 7_000, tokensUsed: 5_000 },
      { id: "run-bbbbbbb4", task: "Never answered", directory: path.join(projects, "shop"), status: "failed", startedAt: 8_000, tokensUsed: 0 },
    ];
    fs.writeFileSync(path.join(data, "coding-agent-runs.json"), JSON.stringify(live));
    expect(history.writeOlderRun({ id: "run-aaaaaaa1", task: "Older", status: "completed", startedAt: 1_000, completedAt: 1_001, directory: path.join(projects, "site"), tokensUsed: 10_000 })).toBe(true);
    // An index from before it held the tokens: read again from the record.
    const index = path.join(data, "coding-agent-history", "index.json");
    const entries = JSON.parse(fs.readFileSync(index, "utf8")) as Record<string, unknown>[];
    fs.writeFileSync(index, JSON.stringify(entries.map(({ tokens: _tokens, ...entry }) => entry)));

    const res = await historyRoute.GET(asOwner("history?tokens=1"));
    expect(res.status).toBe(200);
    const use = await res.json();
    expect(use.projects.map((p: Record<string, unknown>) => [p.project, p.tokens, p.runs])).toEqual([["site", 12_000, 3], ["shop", 5_000, 2]]);
    expect(use.runs.map((r: Record<string, unknown>) => [r.id, r.task, r.project, r.tokens])).toEqual([
      ["run-bbbbbbb3", "Fix the cart", "shop", 5_000],
      ["run-bbbbbbb2", "One task of a team", "site", 800],
      ["run-bbbbbbb1", "Add a page", "site", 1_200],
    ]);
  });

  it("adds up a code project's tokens and a folder project's of the same name apart, and guesses at none when the settings cannot be read", async () => {
    const projects = path.join(home, "Projects");
    fs.writeFileSync(path.join(data, "coding-agent-runs.json"), JSON.stringify([
      { id: "run-ccccccc1", task: "The folder", directory: path.join(projects, "shop"), status: "completed", startedAt: 5_000, tokensUsed: 300 },
      { id: "run-ccccccc2", task: "The app", projectId: "shop", directory: path.join(data, "code-projects", "shop"), status: "completed", startedAt: 6_000, tokensUsed: 7_000 },
    ]));
    const use = await (await historyRoute.GET(asOwner("history?tokens=1"))).json();
    expect(use.projects.map((p: Record<string, unknown>) => [p.kind, p.project, p.tokens])).toEqual([["codeProject", "shop", 7_000], ["folder", "shop", 300]]);
    expect(use.runs.map((r: Record<string, unknown>) => [r.id, r.kind])).toEqual([["run-ccccccc2", "codeProject"], ["run-ccccccc1", "folder"]]);
    fs.writeFileSync(path.join(data, "config.json"), "{ not json");
    expect((await historyRoute.GET(asOwner("history?tokens=1"))).status).toBe(500);
  });

  it("has no archive to page or clear any more", () => {
    expect((historyRoute as Record<string, unknown>).DELETE).toBeUndefined();
  });
});

describe("GET history/export", () => {
  it("is the owner's alone", async () => {
    const res = await exportRoute.GET(asAgent("history/export"));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ kind: "owner_only" });
  });

  it("streams the whole history — the live list and the older runs — under one manifest, and nothing per run", async () => {
    older("run-aaaaaaa1");
    const live = { id: "run-bbbbbbb1", task: "live one", directory: "/home/x/Projects/site", status: "completed", startedAt: 5_000 }; // public-hygiene: allow synthetic test fixture, not a real host/account/credential
    fs.writeFileSync(path.join(data, "coding-agent-runs.json"), JSON.stringify([live]));
    fs.mkdirSync(path.join(data, "coding-agent-artifacts", live.id), { recursive: true });
    fs.writeFileSync(path.join(data, "coding-agent-artifacts", live.id, "report.md"), "# Report");
    const res = await exportRoute.GET(asOwner("history/export"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="clawbox-run-history-\d{4}-\d{2}-\d{2}\.zip"$/);
    const entries = unzip(Buffer.from(await res.arrayBuffer()));
    const byName = new Map(entries.map((e) => [e.name, e.data.toString()]));
    const manifest = JSON.parse(byName.get("manifest.json")!);
    expect(manifest).toMatchObject({ kind: "clawbox-run-history", retention: "standard", runs: 1, olderRuns: 1 });
    expect(manifest.archivedRuns).toBeUndefined();
    expect(JSON.parse(byName.get("runs.json")!)[0]).toMatchObject({ id: live.id, task: "live one" });
    expect(byName.get(`evidence/${live.id}/report.md`)).toBe("# Report");
    expect(byName.has("older-runs/run-aaaaaaa1.json")).toBe(true);
    expect(byName.has("evidence/run-aaaaaaa1/shot.png")).toBe(true);
    // The per-run zip went with the archive: `?runId=` is the whole export too.
    const perRun = await exportRoute.GET(asOwner("history/export?runId=run-aaaaaaa1"));
    expect(perRun.headers.get("content-disposition")).toMatch(/clawbox-run-history-/);
  });
});

describe("GET runs?history=1", () => {
  it("pages the older runs with a total", async () => {
    for (let i = 1; i <= 3; i += 1) {
      history.writeOlderRun({ id: `run-cccccc0${i}`, task: `older ${i}`, directory: "/home/x/Projects/site", status: "completed", startedAt: i * 1000 } as never); // public-hygiene: allow synthetic test fixture, not a real host/account/credential
    }
    const res = await runsRoute.GET(asAgent("runs?history=1&offset=1&limit=1"));
    const body = await res.json();
    expect(body).toMatchObject({ total: 3, offset: 1 });
    expect(body.runs.map((r: { id: string }) => r.id)).toEqual(["run-cccccc02"]);
    expect(body.runs[0]).toHaveProperty("transcriptPath");
    // An older run is found by id like any other.
    const one = await runsRoute.GET(asAgent("runs?id=run-cccccc01"));
    expect((await one.json()).run).toMatchObject({ id: "run-cccccc01", task: "older 1" });
  });

  it("finds the ones the assistant helped with helped=1, also behind an index from before it said so", async () => {
    const keep = (n: number, more = {}) => history.writeOlderRun({ id: `run-dddddd0${n}`, task: `older ${n}`, directory: "/srv/p/site", status: "completed", startedAt: n * 1000, ...more } as never);
    keep(1, { helpRounds: [{ at: 1500, open: "It is red.", guidance: "Run it once more.", outcome: "cleared" }] });
    keep(2);
    keep(3, { helpRounds: [] });
    const read = async () => (await runsRoute.GET(asOwner("runs?history=1&helped=1"))).json();
    const body = await read();
    expect(body.total).toBe(1);
    expect(body.runs).toMatchObject([{ id: "run-dddddd01", helpRounds: [{ open: "It is red.", guidance: "Run it once more.", outcome: "cleared" }] }]);
    const index = path.join(history.olderRunsRoot(), "index.json");
    const old = (JSON.parse(fs.readFileSync(index, "utf8")) as Record<string, unknown>[]).map((entry) => { delete entry.helped; return entry; });
    fs.writeFileSync(index, JSON.stringify(old));
    expect((await read()).runs.map((r: { id: string }) => r.id)).toEqual(["run-dddddd01"]);
  });

  it("finds with helped=1 the stuck one the live list still holds past its newest thirty, page by page with the older ones", async () => {
    const helpRounds = [{ at: 1500, open: "It is red.", guidance: "Run it once more.", outcome: "open" }];
    const live = Array.from({ length: 31 }, (_, i) => ({ id: `run-eeeeee${String(i).padStart(2, "0")}`, task: `live ${i}`, directory: "/srv/p/site", status: "completed", startedAt: 90_000 - i * 1000 }));
    fs.writeFileSync(path.join(data, "coding-agent-runs.json"), JSON.stringify([...live.slice(0, 30), { ...live[30], status: "gave_up", helpRounds }]));
    const ids = async (query: string) => { const body = await (await runsRoute.GET(asOwner(`runs?${query}`))).json(); return [body.total, body.runs.map((r: { id: string }) => r.id)]; };
    expect((await ids("limit=30"))[1]).not.toContain("run-eeeeee30");
    expect(await ids("history=1&helped=1")).toEqual([1, ["run-eeeeee30"]]);
    history.writeOlderRun({ id: "run-dddddd01", task: "older", directory: "/srv/p/site", status: "completed", startedAt: 1000, helpRounds } as never);
    expect(await ids("history=1&helped=1&limit=1")).toEqual([2, ["run-eeeeee30"]]);
    expect(await ids("history=1&helped=1&limit=1&offset=1")).toEqual([2, ["run-dddddd01"]]);
    expect(await ids("history=1")).toEqual([1, ["run-dddddd01"]]);
  });
});

describe("POST enable { historyRetention }", () => {
  const post = (body: unknown, owner = true) => enableRoute.POST((owner ? asOwner : asAgent)("enable", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));

  it("saves the mode and answers the status carrying it, with no extended N", async () => {
    const res = await post({ historyRetention: "everything" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ historyRetention: "everything", historyLiveKept: 30 });
    // The N went with its mode (SCA2 C1), its choices before it (SCA C3).
    expect(body.historyLimit).toBeUndefined();
    expect(body.historyLimits).toBeUndefined();
    const cfg = JSON.parse(fs.readFileSync(path.join(data, "config.json"), "utf-8"));
    expect(cfg).toMatchObject({ coding_agent_history_retention: "everything" });
    expect(cfg.coding_agent_history_limit).toBeUndefined();
  });

  it("refuses a value the box does not offer — the retired modes included — before saving anything, the N it no longer takes, and the agent's bearer", async () => {
    for (const body of [{ historyRetention: "forever" }, { historyRetention: 3 }, { historyRetention: "extended" }, { historyRetention: "archive" }]) {
      const res = await post(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).kind).toBe("invalid");
    }
    // A body about the N alone is a body the route does not know (400, no
    // kind); one that carries it beside a mode saves the mode and ignores it.
    expect((await post({ historyLimit: 300 })).status).toBe(400);
    expect((await post({ historyRetention: "everything" }, false)).status).toBe(403);
    const cfg = JSON.parse(fs.readFileSync(path.join(data, "config.json"), "utf-8"));
    expect(cfg.coding_agent_history_retention).toBeUndefined();
    expect(fs.existsSync(path.join(home, ".claude", "settings.json"))).toBe(false);
  });

  it("keeps Claude Code's transcripts under everything, merged into its settings", async () => {
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(ls)"] } }));
    expect((await post({ historyRetention: "everything" })).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf-8"))).toEqual({ permissions: { allow: ["Bash(ls)"] }, cleanupPeriodDays: 36_500 });
    expect((await post({ historyRetention: "standard" })).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf-8"))).toEqual({ permissions: { allow: ["Bash(ls)"] } });
  });
});
