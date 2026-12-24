import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// TASK-3701: the route ClawBox's Hermes plugin (exec_approvals.py) reports a
// Hermes process's pending approvals to. Only the MCP bearer the plugin
// already uses, WITH the reporter secret only the plugin reads, may call it; a
// browser session may not, and neither may the bearer alone.

vi.mock("@/lib/harness", () => ({ getActiveHarness: vi.fn(async () => "hermes") }));

const MCP_TOKEN = "mcp-bearer-token-for-the-hooks-0123456789";
const ORIGIN = "c".repeat(32);

let POST: typeof import("@/app/setup-api/hermes/exec-approvals/route").POST;
let mirror: typeof import("@/lib/hermes-approvals");
let savedToken: string | undefined;
let savedRoot: string | undefined;
let root: string;

/** What the plugin reads: the secret ClawBox minted, minting it first like the route would. */
function reporterSecret(): string {
  return mirror.hermesReporterSecret()!;
}

function asPlugin(): Record<string, string> {
  return { authorization: `Bearer ${MCP_TOKEN}`, "x-clawbox-hermes-reporter": reporterSecret() };
}

function post(body: unknown, headers: Record<string, string> = asPlugin()) {
  return POST(
    new Request("http://localhost/setup-api/hermes/exec-approvals", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

const report = {
  origin: ORIGIN,
  rows: [{ id: "r1", platform: "telegram", profile: "default", command: "rm -rf /tmp/build", description: "delete in root path", createdAt: Date.now(), expiresAt: null }],
  results: [],
};

beforeEach(async () => {
  savedToken = process.env.CLAWBOX_MCP_TOKEN;
  savedRoot = process.env.CLAWBOX_ROOT;
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-hermes-reporter-"));
  process.env.CLAWBOX_ROOT = root;
  vi.resetModules();
  ({ POST } = await import("@/app/setup-api/hermes/exec-approvals/route"));
  mirror = await import("@/lib/hermes-approvals");
  mirror.resetHermesApprovalMirrorForTests();
});

afterEach(() => {
  if (savedToken === undefined) delete process.env.CLAWBOX_MCP_TOKEN;
  else process.env.CLAWBOX_MCP_TOKEN = savedToken;
  if (savedRoot === undefined) delete process.env.CLAWBOX_ROOT;
  else process.env.CLAWBOX_ROOT = savedRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("POST /setup-api/hermes/exec-approvals", () => {
  it("refuses a caller without the bearer, an owner's cookie included, and records nothing", async () => {
    expect((await post(report, {})).status).toBe(403);
    expect((await post(report, { cookie: "clawbox_session=owner" })).status).toBe(403);
    expect((await post(report, { authorization: "Bearer not-the-token-0123456789" })).status).toBe(403);
    expect(await mirror.listHermesExecApprovals()).toEqual([]);
  });

  it("refuses the MCP bearer alone — the assistant's MCP server and coding runs hold it too — and mints the secret only for a bearer holder", async () => {
    const file = path.join(root, "data", ".hermes-approvals-token");
    // No bearer: nothing minted, nothing recorded.
    expect((await post(report, { "x-clawbox-hermes-reporter": "f".repeat(64) })).status).toBe(403);
    expect(fs.existsSync(file)).toBe(false);
    // The bearer without the secret: refused, and the secret is now there for the plugin to read.
    expect((await post(report, { authorization: `Bearer ${MCP_TOKEN}` })).status).toBe(403);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file, "utf8")).toMatch(/^[a-f0-9]{64}$/);
    expect((await post(report, { authorization: `Bearer ${MCP_TOKEN}`, "x-clawbox-hermes-reporter": "0".repeat(64) })).status).toBe(403);
    // The secret without the bearer is refused as well.
    expect((await post(report, { "x-clawbox-hermes-reporter": fs.readFileSync(file, "utf8") })).status).toBe(403);
    expect(await mirror.listHermesExecApprovals()).toEqual([]);
    // Both, as the plugin sends them.
    expect((await post(report)).status).toBe(200);
    expect((await mirror.listHermesExecApprovals()).map((r) => r.id)).toEqual(["r1"]);
  });

  it("replaces a malformed secret file with a fresh secret, readable by its owner only", () => {
    const file = path.join(root, "data", ".hermes-approvals-token");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "not a secret", { mode: 0o644 });
    const secret = mirror.hermesReporterSecret();
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.readFileSync(file, "utf8")).toBe(secret);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("takes the plugin's report and answers with the owner's answers waiting for that process", async () => {
    const res = await post(report);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ answers: [] });
    expect((await mirror.listHermesExecApprovals()).map((r) => r.id)).toEqual(["r1"]);

    const answer = mirror.answerHermesExecApproval("r1", "approve");
    for (let i = 0; i < 5; i++) await Promise.resolve();
    const { answers } = await (await post(report)).json();
    expect(answers).toEqual([{ id: "r1", choice: "once", attempt: expect.stringMatching(/^[a-f0-9]{16}$/) }]);
    // What the plugin did comes back with the answer's attempt id and choice.
    expect((await post({ origin: ORIGIN, rows: [], results: [{ ...answers[0], resolved: true }] })).status).toBe(200);
    expect(await answer).toEqual({ ok: true, already: false });
    expect(await mirror.listHermesExecApprovals()).toEqual([]);
  });

  it("caps the body in bytes as it arrives: a chunked body with no length, and one under the cap in characters but over it in bytes, are 413", async () => {
    const big = new TextEncoder().encode(JSON.stringify({ ...report, pad: "x".repeat(4 * 1024 * 1024) }));
    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < big.length; at += 64 * 1024) controller.enqueue(big.subarray(at, at + 64 * 1024));
        controller.close();
      },
    });
    const res = await POST(
      new Request("http://localhost/setup-api/hermes/exec-approvals", {
        method: "POST",
        headers: { "content-type": "application/json", ...asPlugin() },
        body: chunked,
        duplex: "half",
      } as RequestInit),
    );
    expect(res.status).toBe(413);
    // 2.2 M characters, each two bytes in UTF-8.
    const wide = JSON.stringify({ ...report, pad: "é".repeat(2_200_000) });
    expect(wide.length).toBeLessThan(4 * 1024 * 1024);
    expect((await post(wide)).status).toBe(413);
    expect(await mirror.listHermesExecApprovals()).toEqual([]);
  });

  it("answers 400 to a body that is not a report", async () => {
    expect((await post("{not json")).status).toBe(400);
    expect((await post({ origin: "x", rows: [] })).status).toBe(400);
  });
});
