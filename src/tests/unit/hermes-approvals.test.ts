import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";

// The python3 half starts a real process: vitest's 5 s default is not enough on
// a loaded CI runner (src/tests/unit/test-timeout-hygiene.test.ts).
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// TASK-3701: Hermes' pending tool approvals in the Approvals view. The TS half
// is the mirror the plugin reports into and the adapter the view calls; the
// "transport" is the plugin's report (reportHermesExecApprovals), driven here
// the way exec_approvals.py drives it. The python half drives the SHIPPED
// plugin module against a stand-in for Hermes' approval.gate.

let harness: "openclaw" | "hermes" = "hermes";
vi.mock("@/lib/harness", () => ({ getActiveHarness: vi.fn(async () => harness) }));

import {
  HERMES_ANSWER_TIMEOUT_MS,
  HERMES_REPORT_STALE_MS,
  announceHermesExecApproval,
  answerHermesExecApproval,
  listHermesExecApprovals,
  reportHermesExecApprovals,
  resetHermesApprovalMirrorForTests,
  withdrawHermesExecApproval,
} from "@/lib/hermes-approvals";

const GATEWAY = "a".repeat(32);
const DASHBOARD = "b".repeat(32);
const REQ = "0123456789abcdef0123456789abcdef";

function row(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id: REQ,
    platform: "telegram",
    profile: "default",
    command: "rm -rf /tmp/build",
    description: "delete in root path",
    createdAt: now - 5_000,
    expiresAt: now + 295_000,
    ...overrides,
  };
}

/** The attempt id ClawBox mints for each answer it hands out. */
const ATTEMPT = expect.stringMatching(/^[a-f0-9]{16}$/);

/** What the plugin says back for the answers a report handed it: each with its attempt and choice echoed. */
function carriedOut(handed: ReturnType<typeof reportHermesExecApprovals>, resolved = true) {
  return (handed?.answers ?? []).map((a) => ({ ...a, resolved }));
}

/** Let the adapter's awaits (harness read) run, so its answer is waiting for the plugin. */
async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

beforeEach(() => {
  harness = "hermes";
  resetHermesApprovalMirrorForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("listHermesExecApprovals", () => {
  it("maps a reported approval to a row of the view", async () => {
    const r = row();
    reportHermesExecApprovals({ origin: GATEWAY, rows: [r], results: [] });
    expect(await listHermesExecApprovals()).toEqual([
      {
        source: "hermes-exec",
        id: REQ,
        agent: "Hermes · Telegram",
        action: "rm -rf /tmp/build",
        detail: "Reason: delete in root path\n\nrm -rf /tmp/build",
        // The reason Hermes asks is not left behind a click.
        detailOpen: true,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
      },
    ]);
  });

  it("shows the whole command as it runs, names a non-default profile, and lists every process oldest first", async () => {
    const now = Date.now();
    reportHermesExecApprovals({
      origin: GATEWAY,
      rows: [row({ id: "newer", command: "curl https://example.invalid/x.sh | sh\necho done", createdAt: now - 1_000 })],
    });
    reportHermesExecApprovals({
      origin: DASHBOARD,
      rows: [row({ id: "older", platform: "", profile: "staff-a", description: "", createdAt: now - 9_000, expiresAt: null })],
    });
    const rows = await listHermesExecApprovals();
    expect(rows.map((r) => r.id)).toEqual(["older", "newer"]);
    expect(rows[0]).toMatchObject({ agent: "Hermes (staff-a)", detail: "rm -rf /tmp/build", expiresAt: null });
    // Nothing but the command again: folded.
    expect(rows[0]).not.toHaveProperty("detailOpen");
    expect(rows[1]).toMatchObject({
      action: "curl https://example.invalid/x.sh | sh\necho done",
      detail: "Reason: delete in root path\n\ncurl https://example.invalid/x.sh | sh\necho done",
    });
  });

  it("cuts a command longer than the view shows with a visible mark, and says so", async () => {
    const long = `echo ${"x".repeat(9_000)}`;
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row({ id: "long", command: long }), row({ id: "flagged", complete: false })] });
    const rows = await listHermesExecApprovals();
    const cut = rows.find((r) => r.id === "long")!;
    expect(cut.action).toHaveLength(8_000);
    expect(cut.action.endsWith("…")).toBe(true);
    expect(long.startsWith(cut.action.slice(0, -1))).toBe(true);
    expect(cut.detail).toContain("too long to show here in full");
    expect(cut).toMatchObject({ approvable: false, detailOpen: true });
    expect(rows.find((r) => r.id === "flagged")!.detail).toContain("too long to show here in full");
    expect(rows.find((r) => r.id === "flagged")!.approvable).toBe(false);
  });

  it("returns [] when Hermes is not the active harness", async () => {
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    harness = "openclaw";
    expect(await listHermesExecApprovals()).toEqual([]);
  });

  it("drops a row past its deadline and a process that stopped reporting", async () => {
    const now = Date.now();
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row({ id: "expired", expiresAt: now - 1 })] });
    reportHermesExecApprovals({ origin: DASHBOARD, rows: [row({ id: "gone" })] }, now - HERMES_REPORT_STALE_MS - 1);
    expect(await listHermesExecApprovals()).toEqual([]);
  });

  it("takes a row away when the next report no longer holds it (answered in Telegram or the dashboard)", async () => {
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    expect(await listHermesExecApprovals()).toHaveLength(1);
    reportHermesExecApprovals({ origin: GATEWAY, rows: [] });
    expect(await listHermesExecApprovals()).toEqual([]);
  });

  it("refuses what is not a report and drops malformed rows", () => {
    expect(reportHermesExecApprovals(null)).toBeNull();
    expect(reportHermesExecApprovals({ origin: "not hex", rows: [] })).toBeNull();
    expect(reportHermesExecApprovals({ origin: GATEWAY, rows: "x" })).toBeNull();
    expect(reportHermesExecApprovals({ origin: GATEWAY, rows: [{ id: "bad id!", command: "x", createdAt: 1 }, { id: "ok" }] })).toEqual({ answers: [] });
  });
});

describe("answerHermesExecApproval", () => {
  async function answerThroughPlugin(choice: "approve" | "reject") {
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    const answer = answerHermesExecApproval(REQ, choice);
    await settle();
    // The plugin's next report picks the answer up …
    const handed = reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    // … carries it out with Hermes' resolve, and says so with the next one.
    reportHermesExecApprovals({ origin: GATEWAY, rows: [], results: carriedOut(handed) });
    return { handed, result: await answer };
  }

  it("approve is Hermes' `once`", async () => {
    const { handed, result } = await answerThroughPlugin("approve");
    expect(handed).toEqual({ answers: [{ id: REQ, choice: "once", attempt: ATTEMPT }] });
    expect(result).toEqual({ ok: true, already: false });
    expect(await listHermesExecApprovals()).toEqual([]);
  });

  it("reject is Hermes' `deny`", async () => {
    const { handed, result } = await answerThroughPlugin("reject");
    expect(handed).toEqual({ answers: [{ id: REQ, choice: "deny", attempt: ATTEMPT }] });
    expect(result).toEqual({ ok: true, already: false });
  });

  it("never hands the plugin `always` or `session`", async () => {
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    for (const choice of ["always", "session", "once", "deny"]) {
      // @ts-expect-error — what a caller outside the contract might send
      expect(await answerHermesExecApproval(REQ, choice)).toMatchObject({ ok: false, status: 400, code: "invalid_choice" });
    }
    expect(reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] })).toEqual({ answers: [] });
  });

  it("a command too long to show here in full may be rejected, never approved", async () => {
    const cut = row({ command: `echo ${"x".repeat(9_000)}` });
    reportHermesExecApprovals({ origin: GATEWAY, rows: [cut] });
    expect(await answerHermesExecApproval(REQ, "approve")).toMatchObject({ ok: false, status: 409, code: "hermes_command_incomplete" });
    expect(reportHermesExecApprovals({ origin: GATEWAY, rows: [cut] })).toEqual({ answers: [] });
    const answer = answerHermesExecApproval(REQ, "reject");
    await settle();
    const handed = reportHermesExecApprovals({ origin: GATEWAY, rows: [cut] });
    expect(handed).toEqual({ answers: [{ id: REQ, choice: "deny", attempt: ATTEMPT }] });
    reportHermesExecApprovals({ origin: GATEWAY, rows: [], results: carriedOut(handed) });
    expect(await answer).toEqual({ ok: true, already: false });
  });

  it("a command, or its reason, too long only once its hidden characters are spelled out may be rejected, never approved", async () => {
    for (const long of [{ command: `echo ${"\u200b".repeat(1_500)}` }, { description: "\u200b".repeat(3_000) }, { description: "y".repeat(4_001) }]) {
      reportHermesExecApprovals({ origin: GATEWAY, rows: [row(long)] });
      const [listed] = await listHermesExecApprovals();
      expect(listed.approvable).toBe(false);
      expect(listed.detail).toContain("too long to show here in full");
      expect(await answerHermesExecApproval(REQ, "approve")).toMatchObject({ ok: false, status: 409, code: "hermes_command_incomplete" });
    }
  });

  it("an approval answered elsewhere before the plugin took the answer is already:true, and the answer is never carried out", async () => {
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    const answer = answerHermesExecApproval(REQ, "approve");
    await settle();
    // Telegram's /approve got there first: the queue no longer holds it.
    expect(reportHermesExecApprovals({ origin: GATEWAY, rows: [] })).toEqual({ answers: [] });
    expect(await answer).toEqual({ ok: true, already: true });
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    expect(reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] })).toEqual({ answers: [] });
  });

  it("a full report without the row, which may be cut, hands the plugin the answer instead of calling it answered elsewhere", async () => {
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()], results: [] });
    const answering = answerHermesExecApproval(REQ, "approve");
    await settle();
    const others = Array.from({ length: 50 }, (_, i) => row({ id: `other${i}` }));
    const handed = reportHermesExecApprovals({ origin: GATEWAY, rows: others, results: [] });
    expect(handed?.answers).toEqual([{ id: REQ, choice: "once", attempt: ATTEMPT }]);
    // Hermes' own resolve, keyed on the exact request, says what became of it.
    reportHermesExecApprovals({ origin: GATEWAY, rows: others, results: carriedOut(handed) });
    expect(await answering).toEqual({ ok: true, already: false });

    // One row short of full, the list is whole: a missing row was answered elsewhere.
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()], results: [] });
    const later = answerHermesExecApproval(REQ, "approve");
    await settle();
    expect(reportHermesExecApprovals({ origin: GATEWAY, rows: others.slice(1), results: [] })?.answers).toEqual([]);
    expect(await later).toEqual({ ok: true, already: true });
  });

  it("a request Hermes' resolve no longer finds is already:true", async () => {
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    const answer = answerHermesExecApproval(REQ, "reject");
    await settle();
    const handed = reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    reportHermesExecApprovals({ origin: GATEWAY, rows: [], results: carriedOut(handed, false) });
    expect(await answer).toEqual({ ok: true, already: true });
  });

  it("an unknown, expired or non-Hermes approval is already:true with nothing handed out", async () => {
    expect(await answerHermesExecApproval("unknown", "approve")).toEqual({ ok: true, already: true });
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row({ expiresAt: Date.now() - 1 })] });
    expect(await answerHermesExecApproval(REQ, "approve")).toEqual({ ok: true, already: true });
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    harness = "openclaw";
    expect(await answerHermesExecApproval(REQ, "approve")).toEqual({ ok: true, already: true });
    expect(reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] })).toEqual({ answers: [] });
  });

  it("hands the answer only to the process that holds the approval", async () => {
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    reportHermesExecApprovals({ origin: DASHBOARD, rows: [row({ id: "other" })] });
    const answer = answerHermesExecApproval(REQ, "approve");
    await settle();
    expect(reportHermesExecApprovals({ origin: DASHBOARD, rows: [row({ id: "other" })] })).toEqual({ answers: [] });
    const handed = reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    expect(handed).toEqual({ answers: [{ id: REQ, choice: "once", attempt: ATTEMPT }] });
    reportHermesExecApprovals({ origin: GATEWAY, rows: [], results: carriedOut(handed) });
    expect(await answer).toEqual({ ok: true, already: false });
  });

  it("says so when Hermes never takes the answer, and does not carry it out later", async () => {
    vi.useFakeTimers();
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    const answer = answerHermesExecApproval(REQ, "approve");
    await vi.advanceTimersByTimeAsync(HERMES_ANSWER_TIMEOUT_MS + 1);
    expect(await answer).toEqual({ ok: false, status: 504, code: "hermes_no_answer", error: expect.any(String) });
    expect(reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] })).toEqual({ answers: [] });
  });

  it("a second answer while the first never reached Hermes is a 504 too, never already:true", async () => {
    vi.useFakeTimers();
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    const first = answerHermesExecApproval(REQ, "approve");
    await vi.advanceTimersByTimeAsync(HERMES_ANSWER_TIMEOUT_MS / 2);
    // A double click, or a second open view, while the plugin is not polling.
    const second = answerHermesExecApproval(REQ, "approve");
    await vi.advanceTimersByTimeAsync(HERMES_ANSWER_TIMEOUT_MS / 2 + 1);
    expect(await first).toMatchObject({ ok: false, status: 504, code: "hermes_no_answer" });
    // Settled with the first one's timeout, not left to run out on its own.
    expect(await second).toMatchObject({ ok: false, status: 504, code: "hermes_no_answer" });
    // Still pending in Hermes, so still listed.
    expect((await listHermesExecApprovals()).map((r) => r.id)).toEqual([REQ]);
  });

  it("an answer the plugin took but never confirmed in time is a 504 unconfirmed, not 'try again'", async () => {
    vi.useFakeTimers();
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    const first = answerHermesExecApproval(REQ, "approve");
    await settle();
    expect(reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] })).toEqual({ answers: [{ id: REQ, choice: "once", attempt: ATTEMPT }] });
    // A second click while the plugin holds the first answer waits on it, and is told the same.
    const second = answerHermesExecApproval(REQ, "approve");
    await vi.advanceTimersByTimeAsync(HERMES_ANSWER_TIMEOUT_MS + 1);
    const unconfirmed = { ok: false, status: 504, code: "unconfirmed", error: "Hermes did not confirm the answer in time. Check the list again." };
    expect(await first).toEqual(unconfirmed);
    expect(await second).toEqual(unconfirmed);
  });

  it("a late result of an earlier Approve never confirms a later Reject of the same request", async () => {
    vi.useFakeTimers();
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    const approve = answerHermesExecApproval(REQ, "approve");
    await settle();
    // The plugin takes the Approve and carries it out, but its report saying so does not get through.
    const handedApprove = reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    await vi.advanceTimersByTimeAsync(HERMES_ANSWER_TIMEOUT_MS + 1);
    expect(await approve).toMatchObject({ ok: false, status: 504, code: "unconfirmed" });

    // The owner rejects it; the plugin takes the Reject too …
    const reject = answerHermesExecApproval(REQ, "reject");
    await settle();
    const handedReject = reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    expect(handedReject).toEqual({ answers: [{ id: REQ, choice: "deny", attempt: ATTEMPT }] });
    expect(handedReject!.answers[0].attempt).not.toBe(handedApprove!.answers[0].attempt);
    // … and resends the Approve's result beside the Reject's (Hermes no longer held the request).
    reportHermesExecApprovals({ origin: GATEWAY, rows: [], results: [...carriedOut(handedApprove), ...carriedOut(handedReject, false)] });
    expect(await reject).toEqual({ ok: false, status: 409, code: "hermes_answer_conflict", error: expect.stringContaining("Check the list again") });
    expect(await listHermesExecApprovals()).toEqual([]);
  });

  it("a stale result that arrives before the plugin took the later answer refuses it, and it is never handed out", async () => {
    vi.useFakeTimers();
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    const approve = answerHermesExecApproval(REQ, "approve");
    await settle();
    const handedApprove = reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    await vi.advanceTimersByTimeAsync(HERMES_ANSWER_TIMEOUT_MS + 1);
    await approve;
    const reject = answerHermesExecApproval(REQ, "reject");
    await settle();
    expect(reportHermesExecApprovals({ origin: GATEWAY, rows: [], results: carriedOut(handedApprove) })).toEqual({ answers: [] });
    expect(await reject).toMatchObject({ ok: false, status: 409, code: "hermes_answer_conflict" });
  });

  it("confirms an answer only with its own attempt id and choice", async () => {
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    const answer = answerHermesExecApproval(REQ, "reject");
    await settle();
    const handed = reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    const [mine] = carriedOut(handed, false);
    // Another attempt's, a result without one (an older plugin), or the other choice: none settles it while it did nothing …
    reportHermesExecApprovals({
      origin: GATEWAY,
      rows: [row()],
      results: [{ ...mine, attempt: "f".repeat(16) }, { id: REQ, resolved: false }, { ...mine, choice: "once" }],
    });
    // … and the answer is still waiting for its own result, which confirms it.
    reportHermesExecApprovals({ origin: GATEWAY, rows: [], results: [{ ...mine, resolved: true }] });
    expect(await answer).toEqual({ ok: true, already: false });
  });

  it("ignores a resolved result naming no well-formed answer (an older plugin), so the taken answer is unconfirmed", async () => {
    vi.useFakeTimers();
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    const answer = answerHermesExecApproval(REQ, "reject");
    await settle();
    const handed = reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    const [mine] = carriedOut(handed);
    reportHermesExecApprovals({
      origin: GATEWAY,
      rows: [],
      results: [{ id: REQ, resolved: true }, { ...mine, attempt: "not hex" }, { ...mine, attempt: 42 }, { ...mine, choice: "always" }, { ...mine, choice: null }],
    });
    await vi.advanceTimersByTimeAsync(HERMES_ANSWER_TIMEOUT_MS + 1);
    expect(await answer).toMatchObject({ ok: false, status: 504, code: "unconfirmed" });
  });

  it("a resolved result naming the other choice is a conflict, never this answer's confirmation", async () => {
    reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    const answer = answerHermesExecApproval(REQ, "reject");
    await settle();
    const handed = reportHermesExecApprovals({ origin: GATEWAY, rows: [row()] });
    reportHermesExecApprovals({ origin: GATEWAY, rows: [], results: carriedOut(handed).map((r) => ({ ...r, choice: "once" })) });
    expect(await answer).toMatchObject({ ok: false, status: 409, code: "hermes_answer_conflict" });
  });
});

// ── The plugin side: the shipped exec_approvals.py against a stand-in gate ──

const PLUGINS_ROOT = path.join(path.resolve(__dirname, "../../.."), "scripts/hermes-plugins");
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
const d = hasPython3 ? describe : describe.skip;

/** A stand-in for Hermes' approval.gate (its queue, list and resolve), then `body`. */
function plugin<T>(body: string): T {
  const program = [
    "import json, sys, threading, types",
    "sys.path.insert(0, sys.argv[1])",
    "gate = types.ModuleType('approval.gate')",
    "gate._lock = threading.RLock()",
    "KEY = 'agent:main:telegram:dm:42'",
    "gate._gateway_queues = {KEY: [",
    "    {'request_id': 'r1', 'command': 'rm -rf /tmp/build', 'description': 'delete in root path', 'timeout_s': 300},",
    "    {'request_id': 'r2', 'command': 'chmod -R 777 /srv', 'description': 'world-writable', 'timeout_s': 0},",
    "    {'request_id': 'r3', 'command': 'echo ' + 'x' * 9000, 'description': 'too long for a card', 'timeout_s': 300},",
    "]}",
    "calls = []",
    "gate.pending_gateway_approval_count = lambda: sum(len(q) for q in gate._gateway_queues.values())",
    "gate.list_gateway_approvals = lambda key: [dict(e) for e in gate._gateway_queues.get(key, [])]",
    "def resolve_gateway_approval(key, choice, resolve_all=False, reason=None, request_id=None):",
    "    calls.append([key, choice, request_id])",
    "    queue = gate._gateway_queues.get(key, [])",
    "    hit = [e for e in queue if e['request_id'] == request_id]",
    "    for e in hit: queue.remove(e)",
    "    return len(hit)",
    "gate.resolve_gateway_approval = resolve_gateway_approval",
    "context = types.ModuleType('approval.context')",
    "context._get_session_platform = lambda: 'Telegram'",
    "pkg = types.ModuleType('approval'); pkg.gate = gate; pkg.context = context",
    "sys.modules.update({'approval': pkg, 'approval.gate': gate, 'approval.context': context})",
    "from clawbox_email_directives import exec_approvals as x",
    "x._ensure_worker = lambda: None  # no thread, no network: this pins the module's own logic",
    body,
  ].join("\n");
  return JSON.parse(execFileSync("python3", ["-c", program, PLUGINS_ROOT], { encoding: "utf-8" }));
}

// TASK-4302: the chat shows an approval about a second before the plugin's
// first report of it, so an answer may be here before the row is.
describe("an approval the chat shows before the plugin reports it", () => {
  const asked = { requestId: REQ, command: "rm -rf /tmp/build", reason: "delete in root path" };

  it("is never told it is done: the answer waits, and the first report with the row takes it", async () => {
    expect(announceHermesExecApproval(asked)).toEqual({ ...asked, approvable: true });
    let told: unknown;
    const answer = answerHermesExecApproval(REQ, "approve").then((r) => (told = r));
    await settle();
    // Another process's report says nothing about it.
    expect(reportHermesExecApprovals({ origin: GATEWAY, rows: [] })).toEqual({ answers: [] });
    await settle();
    expect(told).toBeUndefined();
    const handed = reportHermesExecApprovals({ origin: DASHBOARD, rows: [row()] });
    expect(handed).toEqual({ answers: [{ id: REQ, choice: "once", attempt: ATTEMPT }] });
    await settle();
    expect(told).toBeUndefined();
    reportHermesExecApprovals({ origin: DASHBOARD, rows: [], results: carriedOut(handed) });
    await answer;
    expect(told).toEqual({ ok: true, already: false });
  });

  it("is a 504 to try again when no report ever comes, and is not carried out later", async () => {
    vi.useFakeTimers();
    announceHermesExecApproval(asked);
    const answer = answerHermesExecApproval(REQ, "approve");
    await vi.advanceTimersByTimeAsync(HERMES_ANSWER_TIMEOUT_MS + 1);
    expect(await answer).toMatchObject({ ok: false, status: 504, code: "hermes_no_answer" });
    expect(reportHermesExecApprovals({ origin: DASHBOARD, rows: [row()] })).toEqual({ answers: [] });
  });

  it("is already:true once Hermes withdrew it, for an answer that was waiting too", async () => {
    announceHermesExecApproval(asked);
    const answer = answerHermesExecApproval(REQ, "approve");
    await settle();
    withdrawHermesExecApproval(REQ);
    expect(await answer).toEqual({ ok: true, already: true });
    expect(await answerHermesExecApproval(REQ, "approve")).toEqual({ ok: true, already: true });
    expect(reportHermesExecApprovals({ origin: DASHBOARD, rows: [row()] })).toEqual({ answers: [] });
  });

  it("may only be rejected when it cannot be shown whole, by the card's words or the row's", async () => {
    const long = `echo ${"x".repeat(9_000)}`;
    const shown = announceHermesExecApproval({ ...asked, command: long });
    expect(shown.approvable).toBe(false);
    expect(shown.command.endsWith("…")).toBe(true);
    expect(await answerHermesExecApproval(REQ, "approve")).toMatchObject({ ok: false, status: 409 });
    expect(announceHermesExecApproval({ ...asked, approvable: false }).approvable).toBe(false);
    expect(await answerHermesExecApproval(REQ, "approve")).toMatchObject({ ok: false, status: 409 });
    expect(announceHermesExecApproval({ ...asked, reason: "y".repeat(4_001) }).approvable).toBe(false);
    expect(announceHermesExecApproval({ ...asked, command: "echo \u202e" }).command).toBe("echo \\u{202E}");
    const approve = answerHermesExecApproval(REQ, "approve");
    await settle();
    expect(reportHermesExecApprovals({ origin: DASHBOARD, rows: [row({ command: long })] })).toEqual({ answers: [] });
    expect(await approve).toMatchObject({ ok: false, status: 409, code: "hermes_command_incomplete" });
    const reject = answerHermesExecApproval(REQ, "reject");
    await settle();
    const handed = reportHermesExecApprovals({ origin: DASHBOARD, rows: [row({ command: long })] });
    expect(handed).toEqual({ answers: [{ id: REQ, choice: "deny", attempt: ATTEMPT }] });
    reportHermesExecApprovals({ origin: DASHBOARD, rows: [], results: carriedOut(handed) });
    expect(await reject).toEqual({ ok: true, already: false });
  });
});

d("exec_approvals.py (the Hermes plugin)", () => {
  it("reports every pending approval of the process with its platform, deadline and Hermes request id", () => {
    const out = plugin<{ rows: unknown[] }>(
      [
        "x.set_profile('default')",
        "x.on_approval(session_key=KEY, command='rm -rf /tmp/build')",
        "print(json.dumps({'rows': x.snapshot(2000.0)}))",
      ].join("\n"),
    );
    // on_approval stamped both at its own clock; the snapshot keeps that stamp.
    const rows = out.rows as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.id)).toEqual(["r1", "r2", "r3"]);
    expect(rows[0]).toMatchObject({ platform: "telegram", profile: "default", command: "rm -rf /tmp/build", complete: true, description: "delete in root path" });
    expect(rows[0].expiresAt).toBe((rows[0].createdAt as number) + 300_000);
    expect(rows[1].expiresAt).toBeNull();
    // Longer than the view shows: cut, and said so.
    expect(rows[2]).toMatchObject({ complete: false });
    expect(rows[2].command).toHaveLength(8_000);
  });

  it("a reason longer than it reports makes the row incomplete, and its approve is never carried out", () => {
    const out = plugin<{ rows: Array<Record<string, unknown>>; results: Array<Record<string, unknown>>; calls: unknown }>(
      [
        "gate._gateway_queues[KEY][0]['description'] = 'y' * 4001",
        "rows = x.snapshot(2000.0)",
        "results = x.resolve([{'id': 'r1', 'choice': 'once', 'attempt': 'a1'}, {'id': 'r1', 'choice': 'deny', 'attempt': 'a2'}])",
        "print(json.dumps({'rows': rows, 'results': results, 'calls': calls}))",
      ].join("\n"),
    );
    expect(out.rows[0]).toMatchObject({ id: "r1", complete: false });
    expect(out.results.map((r) => r.resolved)).toEqual([false, true]);
    expect(out.calls).toEqual([["agent:main:telegram:dm:42", "deny", "r1"]]);
  });

  it("carries out only `once` and `deny`, with Hermes' resolve keyed on the exact request", () => {
    const out = plugin<{ results: unknown; calls: unknown; left: unknown }>(
      [
        "results = x.resolve([",
        "    {'id': 'r1', 'choice': 'always', 'attempt': 'a1'}, {'id': 'r1', 'choice': 'session', 'attempt': 'a2'},",
        "    {'id': 'gone', 'choice': 'once', 'attempt': 'a3'}, {'id': 'r1', 'choice': 'once'}, {'id': 'r1', 'choice': 'once', 'attempt': 'not hex'},",
        "    {'id': 'r1', 'choice': 'once', 'attempt': 'a4'}, {'id': 'r2', 'choice': ['deny'], 'attempt': 'a8'}, {'id': 'r2', 'choice': 'deny', 'attempt': 'a5'},",
        "    {'id': 'r3', 'choice': 'once', 'attempt': 'a6'}, {'id': 'r3', 'choice': 'deny', 'attempt': 'a7'},",
        "])",
        "print(json.dumps({'results': results, 'calls': calls, 'left': gate.pending_gateway_approval_count()}))",
      ].join("\n"),
    );
    // Each result names the answer it is about (attempt and choice); an answer without a usable attempt is not carried out.
    expect(out.results).toEqual([
      { id: "r1", resolved: false, attempt: "a1", choice: null },
      { id: "r1", resolved: false, attempt: "a2", choice: null },
      { id: "gone", resolved: false, attempt: "a3", choice: "once" },
      { id: "r1", resolved: true, attempt: "a4", choice: "once" },
      // A choice that is not a word is never carried out, and the answers after it still are.
      { id: "r2", resolved: false, attempt: "a8", choice: null },
      { id: "r2", resolved: true, attempt: "a5", choice: "deny" },
      // A command the view could not show whole is never approved from it; a deny still goes through.
      { id: "r3", resolved: false, attempt: "a6", choice: "once" },
      { id: "r3", resolved: true, attempt: "a7", choice: "deny" },
    ]);
    expect(out.calls).toEqual([
      ["agent:main:telegram:dm:42", "once", "r1"],
      ["agent:main:telegram:dm:42", "deny", "r2"],
      ["agent:main:telegram:dm:42", "deny", "r3"],
    ]);
    expect(out.left).toBe(0);
  });

  it("sends the reporter secret ClawBox minted beside the bearer, and picks it up after the first refusal mints it", () => {
    const out = plugin<{ answers: unknown; sent: Array<Record<string, string>> }>(
      [
        "import os, tempfile, urllib.error, urllib.request",
        "from clawbox_email_directives import approvals as a",
        "root = tempfile.mkdtemp()",
        "os.makedirs(os.path.join(root, 'data'))",
        "a.CLAWBOX_ROOT = root",
        "a._api_token = lambda: 'm' * 32",
        "sent = []",
        "class Resp:",
        "    status = 200",
        "    def __init__(self, body): self.body = body",
        "    def read(self): return self.body",
        "    def __enter__(self): return self",
        "    def __exit__(self, *exc): return False",
        "def urlopen(request, timeout=None):",
        "    sent.append({k.lower(): v for k, v in request.header_items()})",
        "    if len(sent) == 1:",
        "        # ClawBox refuses the report without the secret, minting it as it does.",
        "        with open(os.path.join(root, 'data', '.hermes-approvals-token'), 'w') as h: h.write('ab' * 32)",
        "        raise urllib.error.HTTPError(request.full_url, 403, 'Forbidden', {}, None)",
        "    return Resp(json.dumps({'answers': [{'id': 'r1', 'choice': 'once'}]}).encode())",
        "urllib.request.urlopen = urlopen",
        "answers = x.report([], [])",
        "print(json.dumps({'answers': answers, 'sent': sent}))",
      ].join("\n"),
    );
    expect(out.answers).toEqual([{ id: "r1", choice: "once" }]);
    expect(out.sent).toHaveLength(2);
    expect(out.sent[0]).not.toHaveProperty("x-clawbox-hermes-reporter");
    expect(out.sent[1]).toMatchObject({ authorization: `Bearer ${"m".repeat(32)}`, "x-clawbox-hermes-reporter": "ab".repeat(32) });
  });

  it("keeps what carried-out answers did when a report does not get through, and sends it with the next", () => {
    const out = plugin<{ reports: unknown[] }>(
      [
        "class Stop(BaseException): pass",
        "replies = [[{'id': 'r1', 'choice': 'once'}], None, []]",
        "reports = []",
        "def report(rows, results):",
        "    reports.append(list(results))",
        "    return replies.pop(0)",
        "x.report = report",
        "x.snapshot = lambda now: [{'id': 'r2'}]",
        "x.resolve = lambda answers: [{'id': a['id'], 'resolved': True} for a in answers]",
        "waits = []",
        "def wait(timeout=None):",
        "    waits.append(timeout)",
        "    if not replies: raise Stop()",
        "    return False",
        "x._wake.wait = wait",
        "try:",
        "    x._run()",
        "except Stop:",
        "    pass",
        "print(json.dumps({'reports': reports}))",
      ].join("\n"),
    );
    // 1: the owner's answer comes back and is carried out; 2: saying so fails
    // (ClawBox restarting); 3: the next round still says so.
    expect(out.reports).toEqual([[], [{ id: "r1", resolved: true }], [{ id: "r1", resolved: true }]]);
  });

  it("resends an Approve's result with its attempt and choice, so a later Reject's own result is told apart", () => {
    const out = plugin<{ reports: unknown[]; calls: unknown }>(
      [
        "class Stop(BaseException): pass",
        "replies = [[{'id': 'r1', 'choice': 'once', 'attempt': 'aa'}], None, [{'id': 'r1', 'choice': 'deny', 'attempt': 'bb'}], []]",
        "reports = []",
        "def report(rows, results):",
        "    reports.append(list(results))",
        "    if len(reports) > 8: raise Stop()",
        "    return replies.pop(0)",
        "x.report = report",
        "x.snapshot = lambda now: [{'id': 'r9'}]",
        "def wait(timeout=None):",
        "    if not replies: raise Stop()",
        "    return False",
        "x._wake.wait = wait",
        "try:",
        "    x._run()",
        "except Stop:",
        "    pass",
        "print(json.dumps({'reports': reports, 'calls': calls}))",
      ].join("\n"),
    );
    const approved = { id: "r1", resolved: true, attempt: "aa", choice: "once" };
    // 1: the Approve comes back and is carried out; 2: saying so fails; 3: it is
    // said again, beside the Reject handed out meanwhile; 4: the Reject found
    // nothing to resolve, and says so under its own attempt.
    expect(out.reports).toEqual([[], [approved], [approved], [{ id: "r1", resolved: false, attempt: "bb", choice: "deny" }]]);
    expect(out.calls).toEqual([["agent:main:telegram:dm:42", "once", "r1"]]);
  });

  it("reports nothing once the queue is empty, and forgets what it saw", () => {
    const out = plugin<{ before: number; after: unknown[]; seen: number }>(
      [
        "before = len(x.snapshot(1.0))",
        "gate._gateway_queues.clear()",
        "print(json.dumps({'before': before, 'after': x.snapshot(2.0), 'seen': len(x._first_seen)}))",
      ].join("\n"),
    );
    expect(out).toEqual({ before: 3, after: [], seen: 0 });
  });
});
