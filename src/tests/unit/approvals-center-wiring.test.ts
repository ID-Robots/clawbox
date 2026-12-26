/**
 * APPROVAL_ADAPTERS (src/lib/approvals-center.ts, TASK-3701) wired to the REAL
 * sources: the OpenClaw gateway's approvals (gateway-approvals-server.ts), the
 * e-mail stores (email-approval.ts) and the Hermes mirror (hermes-approvals.ts).
 * Only the wire is replaced: the gateway socket (openclaw-gateway-ws), the SMTP
 * client, the mail draft backend, and the Hermes plugin — played here through
 * its real report route, POST /setup-api/hermes/exec-approvals.
 *
 * What has to hold: every source is listed; approve and reject reach the
 * owning source's own decide path and no other; a row answered elsewhere first
 * is `already: true` and gone from the next list; and a source that cannot be
 * read costs its own rows only.
 *
 * The exec sources list only while their harness is the box's active one, so
 * the OpenClaw and Hermes rows are listed on an OpenClaw box and a Hermes box.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRow } from "@/lib/coding-decision-state";
import { saveEnv } from "../helpers/env";

const harness = vi.hoisted(() => ({ active: "openclaw" as "openclaw" | "hermes" }));
vi.mock("@/lib/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/harness")>()),
  getActiveHarness: async () => harness.active,
}));

/** The OpenClaw gateway: its approvals, every call it took, and whether it answers at all. */
interface FakeApproval {
  id: string;
  status: "pending" | "allowed" | "denied";
  decision?: string;
  command: string;
  createdAtMs: number;
  expiresAtMs: number;
}
const gw = vi.hoisted(() => ({
  down: false,
  approvals: [] as FakeApproval[],
  calls: [] as { method: string; params: Record<string, unknown> }[],
}));
vi.mock("@/lib/openclaw-gateway-ws", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/openclaw-gateway-ws")>();
  const snapshot = (a: FakeApproval) => ({
    id: a.id,
    status: a.status,
    ...(a.decision ? { decision: a.decision } : {}),
    presentation: { kind: "exec", commandText: a.command, allowedDecisions: ["allow-once", "allow-always", "deny"], host: "gateway", agentId: "main" },
    createdAtMs: a.createdAtMs,
    expiresAtMs: a.expiresAtMs,
  });
  const call = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (gw.down) throw new real.GatewayWsUnavailableError("connect ECONNREFUSED");
    gw.calls.push({ method, params });
    if (method === "exec.approval.list") {
      return gw.approvals
        .filter((a) => a.status === "pending")
        .map((a) => ({ id: a.id, request: { command: a.command, host: "gateway", agentId: "main" }, createdAtMs: a.createdAtMs, expiresAtMs: a.expiresAtMs }));
    }
    if (method === "plugin.approval.list" || method === "openclaw.approval.list") return [];
    const found = gw.approvals.find((a) => a.id === params.id);
    if (!found) throw new real.GatewayRpcError("approval not found", "INVALID_REQUEST");
    if (method === "approval.get") return { approval: snapshot(found) };
    if (method === "approval.resolve") {
      if (found.status !== "pending") return { applied: false, approval: snapshot(found) };
      found.status = params.decision === "deny" ? "denied" : "allowed";
      found.decision = String(params.decision);
      return { applied: true, approval: snapshot(found) };
    }
    throw new real.GatewayRpcError(`unknown method ${method}`, "INVALID_REQUEST");
  };
  return {
    ...real,
    gatewayWsCallPayload: (method: string, params: Record<string, unknown>) => call(method, params),
    gatewayWsCall: async (method: string, params: Record<string, unknown>) => {
      const out = await call(method, params);
      return out && typeof out === "object" && !Array.isArray(out) ? (out as Record<string, unknown>) : {};
    },
  };
});

/** What went out over SMTP. */
const smtp = vi.hoisted(() => ({ sent: [] as Record<string, unknown>[] }));
vi.mock("@/lib/smtp-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/smtp-client")>()),
  sendMail: async (_config: unknown, message: Record<string, unknown>) => {
    smtp.sent.push(message);
    return { messageId: "sent@example.com" };
  },
}));

/** The mail draft backend: user → draft id → the backend's JSON, and what it sent. */
const backend = vi.hoisted(() => ({
  known: true,
  /** The draft settings read never answers. */
  hang: false,
  mailbox: {} as Record<string, Record<string, Record<string, unknown>>>,
  sends: [] as { user: string; draftId: string }[],
}));
vi.mock("@/lib/mail-draft-approval-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mail-draft-approval-config")>()),
  readDraftApprovalConfig: async () => {
    if (backend.hang) await new Promise(() => {});
    return {
      config: { enabled: true, endpoint: "http://127.0.0.1:8790", authHeader: "Authorization", authValue: "placeholder" },
      known: backend.known,
    };
  },
}));
vi.mock("@/lib/mail-draft-backend", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/mail-draft-backend")>();
  return {
    ...real,
    fetchDraft: async (_config: unknown, user: string, draftId: string) => {
      const raw = backend.mailbox[user]?.[draftId];
      const draft = raw ? real.normalizeDraft(structuredClone(raw), draftId) : null;
      return draft ? { ok: true, draft } : { ok: false, reason: "not_found" };
    },
    sendDraft: async (_config: unknown, user: string, draftId: string) => {
      backend.sends.push({ user, draftId });
      delete backend.mailbox[user]?.[draftId];
      return { ok: true };
    },
  };
});

const OWNER = { username: "clawbox", isOwner: true };
const MCP_TOKEN = "mcp-bearer-token-for-the-hooks-0123456789";
const HERMES_ORIGIN = "d".repeat(32);
const DRAFT_A = "AAMkADraft-0001=";
const DRAFT_B = "AAMkADraft-0002=";
const NOW = Date.now();

let root: string;
let restoreEnv: () => void;
let center: typeof import("@/lib/approvals-center");
let pending: typeof import("@/lib/email-pending");
let outcomes: typeof import("@/lib/email-outcomes");
let cards: typeof import("@/lib/mail-draft-approval");
let hermesRoute: typeof import("@/app/setup-api/hermes/exec-approvals/route");
let mirror: typeof import("@/lib/hermes-approvals");

function execApproval(id: string, command: string, ageMs: number): FakeApproval {
  return { id, status: "pending", command, createdAtMs: NOW - ageMs, expiresAtMs: NOW + 30 * 60_000 };
}

function queue(to: string, subject: string, body: string) {
  const result = pending.queuePending({ to: [to], subject, body });
  if (!result.ok) throw new Error(result.error);
  return result.draft;
}

function hermesRow(id: string, command: string, ageMs: number) {
  return { id, platform: "telegram", profile: "default", command, description: "recursive delete", createdAt: NOW - ageMs, expiresAt: null };
}

/** The Hermes plugin's report, sent the way it sends it; answers with what the owner told it to do. */
async function pluginReport(rows: unknown[], results: unknown[] = []): Promise<Array<{ id: string; choice: string; attempt: string }>> {
  const res = await hermesRoute.POST(
    new Request("http://localhost/setup-api/hermes/exec-approvals", {
      method: "POST",
      // The bearer and the reporter secret the plugin reads off disk (minted by ClawBox).
      headers: { "content-type": "application/json", authorization: `Bearer ${MCP_TOKEN}`, "x-clawbox-hermes-reporter": mirror.hermesReporterSecret()! },
      body: JSON.stringify({ origin: HERMES_ORIGIN, rows, results }),
    }),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { answers: Array<{ id: string; choice: string; attempt: string }> }).answers;
}

/** The plugin's next reports, until one carries an answer the owner gave. */
async function pluginTakesAnswer(rows: unknown[]): Promise<Array<{ id: string; choice: string; attempt: string }>> {
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 5));
    const answers = await pluginReport(rows);
    if (answers.length) return answers;
  }
  throw new Error("the answer never reached the plugin");
}

const keys = (rows: ApprovalRow[]) => rows.map((r) => `${r.source}:${r.id.split(".")[0]}`);
const rowOf = (rows: ApprovalRow[], source: ApprovalRow["source"], idStart: string) =>
  rows.find((r) => r.source === source && r.id.startsWith(idStart))!;

beforeEach(async () => {
  restoreEnv = saveEnv("CLAWBOX_ROOT", "SESSION_SECRET", "CLAWBOX_USER", "CLAWBOX_MCP_TOKEN");
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-approvals-wiring-"));
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  process.env.CLAWBOX_ROOT = root;
  process.env.SESSION_SECRET = "s".repeat(64);
  process.env.CLAWBOX_USER = OWNER.username;
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  fs.writeFileSync(
    path.join(root, "data", "config.json"),
    JSON.stringify({ email_address: "box@example.com", email_password: "abcd efgh ijkl mnop", email_smtp_host: "smtp.example.com", email_smtp_port: 587 }),
  );
  harness.active = "openclaw";
  gw.down = false;
  gw.approvals = [];
  gw.calls = [];
  smtp.sent = [];
  backend.known = true;
  backend.hang = false;
  backend.mailbox = {
    [OWNER.username]: {
      [DRAFT_A]: { id: DRAFT_A, to: ["ivan@example.com"], cc: [], subject: "Offer for Acme", body: "Hello Ivan,\nthe offer is attached.\n" },
      [DRAFT_B]: { id: DRAFT_B, to: ["maria@example.com"], cc: [], subject: "Minutes", body: "The minutes of today.\n" },
    },
  };
  backend.sends = [];
  vi.resetModules();
  center = await import("@/lib/approvals-center");
  pending = await import("@/lib/email-pending");
  outcomes = await import("@/lib/email-outcomes");
  cards = await import("@/lib/mail-draft-approval");
  hermesRoute = await import("@/app/setup-api/hermes/exec-approvals/route");
  mirror = await import("@/lib/hermes-approvals");
  mirror.resetHermesApprovalMirrorForTests();
});

afterEach(() => {
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("APPROVAL_ADAPTERS", () => {
  it("holds the real adapters: OpenClaw exec, each e-mail kind on its own, Hermes exec", () => {
    expect(center.APPROVAL_ADAPTERS.map((a) => [...a.sources])).toEqual([["openclaw-exec"], ["email-send"], ["email-draft"], ["hermes-exec"]]);
  });
});

describe("every source is listed", () => {
  it("on an OpenClaw box: its exec approvals and both e-mail kinds, newest first", async () => {
    gw.approvals = [execApproval("appr-exec-1", "rm -rf build &&\n  make install", 300_000)];
    const mail = queue("a@example.com", "Quarterly report", "The numbers.");
    await cards.mintCard(OWNER, DRAFT_A);
    // A Hermes process is not this box's harness: its report is not listed.
    await pluginReport([hermesRow("h1", "rm -rf /tmp/x", 1_000)]);

    const out = await center.listApprovals(OWNER);
    expect(out.failed).toEqual([]);
    expect(out.approvals.map((r) => r.source).sort()).toEqual(["email-draft", "email-send", "openclaw-exec"]);
    expect(rowOf(out.approvals, "openclaw-exec", "appr-exec-1")).toMatchObject({ agent: "main", action: "rm -rf build &&\n  make install" });
    expect(rowOf(out.approvals, "email-send", mail.id).action).toBe("Send e-mail to a@example.com — Quarterly report");
    expect(rowOf(out.approvals, "email-draft", "").action).toBe("Send e-mail draft to ivan@example.com — Offer for Acme");
    const times = out.approvals.map((r) => r.createdAt);
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it("on a Hermes box: its exec approvals and both e-mail kinds, and the OpenClaw gateway is not asked", async () => {
    harness.active = "hermes";
    gw.approvals = [execApproval("appr-exec-1", "ls", 1_000)];
    queue("a@example.com", "Quarterly report", "The numbers.");
    await cards.mintCard(OWNER, DRAFT_A);
    await pluginReport([hermesRow("h1", "rm -rf ./build", 60_000)]);

    const out = await center.listApprovals(OWNER);
    expect(out.failed).toEqual([]);
    expect(out.approvals.map((r) => r.source).sort()).toEqual(["email-draft", "email-send", "hermes-exec"]);
    expect(rowOf(out.approvals, "hermes-exec", "h1")).toMatchObject({ agent: "Hermes · Telegram", action: "rm -rf ./build" });
    expect(gw.calls).toEqual([]);
  });
});

describe("approve and reject reach the owning source's decide path", () => {
  it("OpenClaw exec: approve is allow-once and reject is deny, through approval.resolve; no other source moves", async () => {
    gw.approvals = [execApproval("appr-ok", "make install", 2_000), execApproval("appr-no", "rm -rf ~", 1_000)];
    queue("a@example.com", "Untouched", "Still queued.");

    expect(await center.answerApproval("openclaw-exec", "appr-ok", "approve", OWNER)).toEqual({ ok: true, already: false });
    expect(await center.answerApproval("openclaw-exec", "appr-no", "reject", OWNER)).toEqual({ ok: true, already: false });
    expect(gw.calls.filter((c) => c.method === "approval.resolve").map((c) => c.params)).toEqual([
      { id: "appr-ok", kind: "exec", decision: "allow-once" },
      { id: "appr-no", kind: "exec", decision: "deny" },
    ]);
    expect(smtp.sent).toEqual([]);
    expect(pending.listPending()).toHaveLength(1);
    expect(keys((await center.listApprovals(OWNER)).approvals)).toEqual([`email-send:${pending.listPending()[0].id}`]);
  });

  it("email-send: approve sends the draft as shown over SMTP; reject records it rejected and sends nothing", async () => {
    gw.approvals = [execApproval("appr-1", "ls", 1_000)];
    const yes = queue("a@example.com", "Send me", "Approved words.");
    const no = queue("b@example.com", "Drop me", "Rejected words.");
    const rows = (await center.listApprovals(OWNER)).approvals;

    expect(await center.answerApproval("email-send", rowOf(rows, "email-send", yes.id).id, "approve", OWNER)).toEqual({ ok: true, already: false });
    expect(await center.answerApproval("email-send", rowOf(rows, "email-send", no.id).id, "reject", OWNER)).toEqual({ ok: true, already: false });
    expect(smtp.sent).toHaveLength(1);
    expect(smtp.sent[0]).toMatchObject({ to: ["a@example.com"], subject: "Send me", text: "Approved words." });
    expect(outcomes.getOutcome(yes.id)?.kind).toBe("sent");
    expect(outcomes.getOutcome(no.id)?.kind).toBe("rejected");
    expect(pending.listPending()).toEqual([]);
    expect(gw.calls.some((c) => c.method === "approval.resolve")).toBe(false);
    expect(backend.sends).toEqual([]);
  });

  it("email-draft: approve sends the mailbox draft through its card; reject keeps it in the mailbox", async () => {
    await cards.mintCard(OWNER, DRAFT_A);
    await cards.mintCard(OWNER, DRAFT_B);
    const rows = (await center.listApprovals(OWNER)).approvals.filter((r) => r.source === "email-draft");
    const send = rows.find((r) => r.action.includes("Offer for Acme"))!;
    const keep = rows.find((r) => r.action.includes("Minutes"))!;

    expect(await center.answerApproval("email-draft", send.id, "approve", OWNER)).toEqual({ ok: true, already: false });
    expect(await center.answerApproval("email-draft", keep.id, "reject", OWNER)).toEqual({ ok: true, already: false });
    expect(backend.sends).toEqual([{ user: OWNER.username, draftId: DRAFT_A }]);
    expect(backend.mailbox[OWNER.username][DRAFT_B]).toBeDefined();
    expect(smtp.sent).toEqual([]);
    expect((await center.listApprovals(OWNER)).approvals).toEqual([]);
  });

  it("Hermes exec: approve reaches the plugin as once, reject as deny, and each row is gone once Hermes resolved it", async () => {
    harness.active = "hermes";
    const rows = [hermesRow("h-ok", "make install", 2_000), hermesRow("h-no", "rm -rf ./build", 1_000)];
    await pluginReport(rows);

    const approved = center.answerApproval("hermes-exec", "h-ok", "approve", OWNER);
    const [once] = await pluginTakesAnswer(rows);
    expect(once).toEqual({ id: "h-ok", choice: "once", attempt: expect.stringMatching(/^[a-f0-9]{16}$/) });
    // The plugin's result echoes the answer's attempt id and choice.
    await pluginReport([rows[1]], [{ ...once, resolved: true }]);
    expect(await approved).toEqual({ ok: true, already: false });

    const rejected = center.answerApproval("hermes-exec", "h-no", "reject", OWNER);
    const [deny] = await pluginTakesAnswer([rows[1]]);
    expect(deny).toEqual({ id: "h-no", choice: "deny", attempt: expect.stringMatching(/^[a-f0-9]{16}$/) });
    await pluginReport([], [{ ...deny, resolved: true }]);
    expect(await rejected).toEqual({ ok: true, already: false });

    expect((await center.listApprovals(OWNER)).approvals).toEqual([]);
    expect(gw.calls).toEqual([]);
    expect(smtp.sent).toEqual([]);
  });
});

describe("a row answered elsewhere first", () => {
  it("OpenClaw: resolved in the terminal, it is gone from the next list, and answering it here is already:true with nothing resolved", async () => {
    gw.approvals = [execApproval("appr-1", "make install", 1_000)];
    const [row] = (await center.listApprovals(OWNER)).approvals;
    expect(row.id).toBe("appr-1");
    // `openclaw approvals resolve appr-1 deny` in Terminal.
    Object.assign(gw.approvals[0], { status: "denied", decision: "deny" });

    expect((await center.listApprovals(OWNER)).approvals).toEqual([]);
    expect(await center.answerApproval("openclaw-exec", row.id, "approve", OWNER)).toEqual({ ok: true, already: true });
    expect(gw.calls.some((c) => c.method === "approval.resolve")).toBe(false);
    expect(gw.approvals[0].decision).toBe("deny");
  });

  it("e-mail: sent from Settings, deleted on Telegram, sent from the chat card — each already:true, gone, and nothing sent twice", async () => {
    const sent = queue("a@example.com", "Sent from Settings", "One.");
    const deleted = queue("b@example.com", "Deleted on Telegram", "Two.");
    const minted = await cards.mintCard(OWNER, DRAFT_A);
    const rows = (await center.listApprovals(OWNER)).approvals;
    expect(rows).toHaveLength(3);
    pending.claimPending(sent.id);
    pending.removePending(deleted.id);
    expect((await cards.decideCard(OWNER, minted.body.token as string, "send")).status).toBe(200);

    expect((await center.listApprovals(OWNER)).approvals).toEqual([]);
    expect(await center.answerApproval("email-send", rowOf(rows, "email-send", sent.id).id, "approve", OWNER)).toEqual({ ok: true, already: true });
    expect(await center.answerApproval("email-send", rowOf(rows, "email-send", deleted.id).id, "reject", OWNER)).toEqual({ ok: true, already: true });
    expect(await center.answerApproval("email-draft", rowOf(rows, "email-draft", "").id, "approve", OWNER)).toEqual({ ok: true, already: true });
    expect(smtp.sent).toEqual([]);
    expect(backend.sends).toEqual([{ user: OWNER.username, draftId: DRAFT_A }]);
    expect(outcomes.getOutcome(deleted.id)).toBeNull();
  });

  it("Hermes: answered in Telegram, the plugin's next report drops it; answering it here is already:true and hands the plugin nothing", async () => {
    harness.active = "hermes";
    await pluginReport([hermesRow("h1", "rm -rf ./build", 1_000)]);
    expect(keys((await center.listApprovals(OWNER)).approvals)).toEqual(["hermes-exec:h1"]);
    // `/approve` in Telegram: Hermes' queue no longer holds it.
    await pluginReport([]);

    expect((await center.listApprovals(OWNER)).approvals).toEqual([]);
    expect(await center.answerApproval("hermes-exec", "h1", "approve", OWNER)).toEqual({ ok: true, already: true });
    expect(await pluginReport([])).toEqual([]);
  });
});

describe("one source that cannot be read", () => {
  it("the OpenClaw gateway down: openclaw-exec is named failed and both e-mail kinds are still listed", async () => {
    gw.down = true;
    const mail = queue("a@example.com", "Still here", "Body.");
    await cards.mintCard(OWNER, DRAFT_A);

    const out = await center.listApprovals(OWNER);
    expect(out.failed).toEqual(["openclaw-exec"]);
    expect(out.approvals.map((r) => r.source).sort()).toEqual(["email-draft", "email-send"]);
    expect(rowOf(out.approvals, "email-send", mail.id)).toBeDefined();
  });

  it("the e-mail draft settings unreadable or not answering: only email-draft is named failed; the SMTP queue and the Hermes rows are still listed", async () => {
    harness.active = "hermes";
    const mail = queue("a@example.com", "Listed without the mailbox", "Body.");
    await pluginReport([hermesRow("h1", "rm -rf ./build", 1_000)]);

    backend.known = false;
    const unreadable = await center.listApprovals(OWNER);
    expect(unreadable.failed).toEqual(["email-draft"]);
    expect(keys(unreadable.approvals).sort()).toEqual([`email-send:${mail.id}`, "hermes-exec:h1"]);

    backend.known = true;
    backend.hang = true;
    const hung = await center.listApprovals(OWNER, center.APPROVAL_ADAPTERS, 1_000);
    expect(hung.failed).toEqual(["email-draft"]);
    expect(keys(hung.approvals).sort()).toEqual([`email-send:${mail.id}`, "hermes-exec:h1"]);
  });
});

describe("anyone but the owner", () => {
  it("lists nothing and answers nothing, and no source is asked", async () => {
    const user = { username: "alice", isOwner: false };
    gw.approvals = [execApproval("appr-1", "make install", 1_000)];
    const mail = queue("a@example.com", "Not yours", "Body.");

    expect(await center.listApprovals(user)).toEqual({ approvals: [], failed: [] });
    expect(await center.answerApproval("openclaw-exec", "appr-1", "approve", user)).toMatchObject({ ok: false, status: 403, code: "owner_only" });
    expect(await center.answerApproval("email-send", `${mail.id}.${"0".repeat(32)}`, "approve", user)).toMatchObject({ ok: false, status: 403 });
    expect(gw.calls).toEqual([]);
    expect(gw.approvals[0].status).toBe("pending");
    expect(smtp.sent).toEqual([]);
    expect(pending.listPending()).toHaveLength(1);
  });
});
