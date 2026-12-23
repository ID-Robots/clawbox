// The e-mail sources of the Approvals view, against the REAL stores on a temp
// CLAWBOX_ROOT: the SMTP queue (email-pending), its receipts (email-outcomes),
// the chat prompts, and the mail-draft card ledger. Only the wire is replaced —
// the SMTP client, and the mail send backend behind an in-memory mailbox.
//
// What has to hold: a row is read live from its store; an answer goes through
// that store's own decide path (the frozen claim `approve_batch` uses, the
// draft card's mint + decide); a draft decided anywhere else answers
// `already: true` and does nothing; a draft whose text moved after it was shown
// is refused, never sent.

import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveEnv } from "../helpers/env";

vi.mock("@/lib/smtp-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/smtp-client")>()),
  sendMail: vi.fn(),
}));

/** Runs once inside the next read of the e-mail account, while that read is awaited. */
const accountRead = vi.hoisted(() => ({ during: null as null | (() => Promise<void>) }));

/** The mailbox the draft backend holds: user → draft id → the backend's JSON. */
const backend = vi.hoisted(() => ({
  enabled: true,
  /** The mail service is not answering reads. */
  down: false,
  /** The mail service takes the next send, and its answer is lost. */
  loseAnswer: false,
  mailbox: {} as Record<string, Record<string, Record<string, unknown>>>,
  sends: [] as { user: string; draftId: string; hash: string }[],
}));
vi.mock("@/lib/mail-draft-approval-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mail-draft-approval-config")>()),
  readDraftApprovalConfig: vi.fn(async () => ({
    config: { enabled: backend.enabled, endpoint: "http://127.0.0.1:8790", authHeader: "Authorization", authValue: "placeholder" },
    known: true,
  })),
}));
vi.mock("@/lib/mail-draft-backend", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/mail-draft-backend")>();
  return {
    ...real,
    fetchDraft: vi.fn(async (_config: unknown, user: string, draftId: string) => {
      if (backend.down) return { ok: false, reason: "unreachable" };
      const raw = backend.mailbox[user]?.[draftId];
      const draft = raw ? real.normalizeDraft(structuredClone(raw), draftId) : null;
      return draft ? { ok: true, draft } : { ok: false, reason: "not_found" };
    }),
    sendDraft: vi.fn(async (_config: unknown, user: string, draftId: string, hash: string) => {
      backend.sends.push({ user, draftId, hash });
      if (backend.loseAnswer) {
        backend.loseAnswer = false;
        return { ok: false, reason: "unreachable" };
      }
      delete backend.mailbox[user]?.[draftId];
      return { ok: true };
    }),
  };
});

const OWNER = { username: "clawbox", isOwner: true };
const DRAFT_ID = "AAMkADraft-0001=";

let root: string;
let restoreEnv: () => void;
let source: typeof import("@/lib/email-approval");
let pending: typeof import("@/lib/email-pending");
let outcomes: typeof import("@/lib/email-outcomes");
let prompts: typeof import("@/lib/email-approval-prompts");
let cards: typeof import("@/lib/mail-draft-approval");
let mockSend: ReturnType<typeof vi.fn>;

function writeConfig(values: Record<string, unknown>): void {
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify(values));
}

function queue(to: string[], subject: string, body: string) {
  const result = pending.queuePending({ to, subject, body });
  if (!result.ok) throw new Error(result.error);
  return result.draft;
}

/** Settings → Email and the chat card: the queue's own route, as the owner. */
async function postPending(body: unknown): Promise<Response> {
  const { createSessionCookie } = await import("@/lib/auth");
  const { POST } = await import("@/app/setup-api/email/pending/route");
  return POST(new Request("http://localhost/setup-api/email/pending", {
    method: "POST",
    headers: { "Content-Type": "application/json", cookie: `clawbox_session=${createSessionCookie(3600, process.env.SESSION_SECRET!)}` },
    body: JSON.stringify(body),
  }));
}

beforeEach(async () => {
  restoreEnv = saveEnv("CLAWBOX_ROOT", "SESSION_SECRET", "CLAWBOX_USER");
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-email-approval-source-"));
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  process.env.CLAWBOX_ROOT = root;
  process.env.SESSION_SECRET = "s".repeat(64);
  process.env.CLAWBOX_USER = OWNER.username;
  writeConfig({
    email_address: "box@example.com",
    email_password: "abcd efgh ijkl mnop",
    email_smtp_host: "smtp.example.com",
    email_smtp_port: 587,
  });
  backend.enabled = false;
  backend.mailbox = {
    [OWNER.username]: {
      [DRAFT_ID]: { id: DRAFT_ID, to: ["Ivan Ivanov <ivan@example.com>"], cc: [], subject: "Offer for Acme", body: "Hello Ivan,\nthe offer is attached.\n" },
    },
  };
  backend.sends = [];
  backend.down = false;
  backend.loseAnswer = false;
  vi.resetModules();
  vi.clearAllMocks();
  // Registered after the reset, so every test reads the account through its own CLAWBOX_ROOT.
  vi.doMock("@/lib/email-config", async (importOriginal) => {
    const real = await importOriginal<typeof import("@/lib/email-config")>();
    return {
      ...real,
      getEmailCredentials: async () => {
        const current = await real.getEmailCredentials();
        const during = accountRead.during;
        accountRead.during = null;
        if (during) await during();
        return current;
      },
    };
  });
  source = await import("@/lib/email-approval");
  pending = await import("@/lib/email-pending");
  outcomes = await import("@/lib/email-outcomes");
  prompts = await import("@/lib/email-approval-prompts");
  cards = await import("@/lib/mail-draft-approval");
  const smtp = await import("@/lib/smtp-client");
  mockSend = vi.mocked(smtp.sendMail);
  mockSend.mockResolvedValue({ messageId: "sent@example.com" });
});

afterEach(() => {
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("email-send: the SMTP approval queue", () => {
  it("lists every queued draft with its whole text, its id frozen to the version shown", async () => {
    const long = `Dear all,\n${"the details follow. ".repeat(20)}\nRegards`;
    const draft = queue(["a@example.com", "b@example.com"], "Quarterly report", long);
    const view = pending.listPending()[0];

    const rows = await source.listEmailApprovals(OWNER);
    expect(rows).toEqual([
      {
        source: "email-send",
        id: `${draft.id}.${view.fingerprint}`,
        agent: "assistant",
        action: "Send e-mail to a@example.com, b@example.com — Quarterly report",
        // Every recipient and the WHOLE body, not the 160-character preview.
        detail: `To: a@example.com, b@example.com\nSubject: Quarterly report\n\n${long}`,
        detailOpen: true,
        createdAt: draft.createdAt,
        expiresAt: null,
      },
    ]);
  });

  it("approves through the fingerprint-checked settle path: claimed, sent, receipt written, chat button retired", async () => {
    const draft = queue(["a@example.com"], "Hello", "The message body.");
    prompts.createPrompt({ draftId: draft.id, fingerprint: pending.draftFingerprint(draft) });
    const [row] = await source.listEmailApprovals(OWNER);

    expect(await source.answerEmailApproval("email-send", row.id, "approve", OWNER)).toEqual({ ok: true, already: false });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][1]).toMatchObject({ from: "box@example.com", to: ["a@example.com"], subject: "Hello", text: "The message body." });
    expect(pending.getPending(draft.id)).toBeNull();
    expect(outcomes.getOutcome(draft.id)?.kind).toBe("sent");
    expect(prompts.listPrompts()).toEqual([]);
    // Gone from the next list, and a second answer does nothing.
    expect(await source.listEmailApprovals(OWNER)).toEqual([]);
    expect(await source.answerEmailApproval("email-send", row.id, "approve", OWNER)).toEqual({ ok: true, already: true });
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("settles an identical twin by the send, as the batch does, instead of mailing it twice", async () => {
    const first = queue(["a@example.com"], "Hello", "Same words.");
    // A second, identical draft the queue's own fold did not catch (written by
    // an older build): one request, two rows saying the same words.
    const twin = { ...first, id: "twin-0001", createdAt: first.createdAt + 1 };
    const file = path.join(root, "data", "email-pending.json");
    fs.writeFileSync(file, JSON.stringify([...JSON.parse(fs.readFileSync(file, "utf8")), twin]));
    const row = (await source.listEmailApprovals(OWNER)).find((r) => r.id.startsWith(`${first.id}.`))!;

    expect(await source.answerEmailApproval("email-send", row.id, "approve", OWNER)).toEqual({ ok: true, already: false });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(outcomes.getOutcome("twin-0001")?.kind).toBe("duplicate");
    expect(await source.listEmailApprovals(OWNER)).toEqual([]);
  });

  it("records a reject as rejected, sends nothing and retires the chat button", async () => {
    const draft = queue(["a@example.com"], "Hello", "The message body.");
    prompts.createPrompt({ draftId: draft.id, fingerprint: pending.draftFingerprint(draft) });
    const [row] = await source.listEmailApprovals(OWNER);

    expect(await source.answerEmailApproval("email-send", row.id, "reject", OWNER)).toEqual({ ok: true, already: false });
    expect(mockSend).not.toHaveBeenCalled();
    expect(pending.getPending(draft.id)).toBeNull();
    expect(outcomes.getOutcome(draft.id)?.kind).toBe("rejected");
    expect(prompts.listPrompts()).toEqual([]);
  });

  it("answers already:true for a draft answered elsewhere, and does nothing", async () => {
    const sent = queue(["a@example.com"], "Sent from Settings", "One.");
    const deleted = queue(["b@example.com"], "Deleted on Telegram", "Two.");
    const rows = await source.listEmailApprovals(OWNER);
    const rowOf = (id: string) => rows.find((r) => r.id.startsWith(`${id}.`))!.id;
    // Settings → Email sent one; a Telegram tap deleted the other.
    pending.claimPending(sent.id);
    pending.removePending(deleted.id);

    expect(await source.answerEmailApproval("email-send", rowOf(sent.id), "approve", OWNER)).toEqual({ ok: true, already: true });
    expect(await source.answerEmailApproval("email-send", rowOf(deleted.id), "reject", OWNER)).toEqual({ ok: true, already: true });
    expect(mockSend).not.toHaveBeenCalled();
    expect(outcomes.getOutcome(deleted.id)).toBeNull();
  });

  it("refuses a draft whose text changed after it was shown, and leaves it queued", async () => {
    const draft = queue(["a@example.com"], "Hello", "What the owner read.");
    const [row] = await source.listEmailApprovals(OWNER);
    // The store has no edit path; the freeze is what makes sure one never matters.
    const file = path.join(root, "data", "email-pending.json");
    fs.writeFileSync(file, JSON.stringify([{ ...draft, body: "Wire the money to this account instead." }]));

    for (const choice of ["approve", "reject"] as const) {
      expect(await source.answerEmailApproval("email-send", row.id, choice, OWNER)).toMatchObject({ ok: false, status: 409, code: "changed" });
    }
    expect(mockSend).not.toHaveBeenCalled();
    expect(pending.getPending(draft.id)?.body).toBe("Wire the money to this account instead.");
    expect(outcomes.getOutcome(draft.id)).toBeNull();
  });

  it("says what a failed send recorded, and refuses an id that names no version", async () => {
    const { SmtpError } = await import("@/lib/smtp-client");
    mockSend.mockRejectedValueOnce(new SmtpError("auth", "535 authentication failed"));
    const draft = queue(["a@example.com"], "Hello", "Body.");
    const [row] = await source.listEmailApprovals(OWNER);

    const failed = await source.answerEmailApproval("email-send", row.id, "approve", OWNER);
    expect(failed).toMatchObject({ ok: false, status: 502, code: "send_failed" });
    expect(failed.ok === false && failed.error).toContain("back in the queue");
    // Queued again, so no receipt calls it failed: Settings lists every receipt as an ending.
    expect(pending.getPending(draft.id)).toEqual(draft);
    expect(outcomes.getOutcome(draft.id)).toBeNull();
    expect(outcomes.listOutcomes()).toEqual([]);
    expect(await source.answerEmailApproval("email-send", draft.id, "approve", OWNER)).toMatchObject({ ok: false, status: 400, code: "invalid_id" });
  });

  it("sends nothing for a request that is already gone: the draft stays queued, its chat button too", async () => {
    const draft = queue(["a@example.com"], "Hello", "Body.");
    prompts.createPrompt({ draftId: draft.id, fingerprint: pending.draftFingerprint(draft) });
    const [row] = await source.listEmailApprovals(OWNER);

    expect(await source.answerEmailApproval("email-send", row.id, "approve", OWNER, AbortSignal.abort())).toMatchObject({ ok: false, code: "aborted" });
    expect(mockSend).not.toHaveBeenCalled();
    expect(pending.getPending(draft.id)).toEqual(draft);
    expect(outcomes.listOutcomes()).toEqual([]);
    expect(prompts.listPrompts()).toHaveLength(1);
  });

  it("puts a draft the mail server refused back in the queue, unchanged, so the same row can send it once that is fixed", async () => {
    const { SmtpError } = await import("@/lib/smtp-client");
    mockSend.mockRejectedValueOnce(new SmtpError("auth", "535 authentication failed"));
    const draft = queue(["a@example.com"], "Hello", "Body the owner wrote.");
    const [row] = await source.listEmailApprovals(OWNER);

    expect(await source.answerEmailApproval("email-send", row.id, "approve", OWNER)).toMatchObject({ ok: false, code: "send_failed" });
    expect(pending.getPending(draft.id)).toEqual(draft);
    expect(await source.listEmailApprovals(OWNER)).toEqual([row]);
    expect(await source.answerEmailApproval("email-send", row.id, "approve", OWNER)).toEqual({ ok: true, already: false });
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(pending.getPending(draft.id)).toBeNull();
  });

  it("keeps a Reject that came in while the send was on the wire: the refusal does not put the draft back, its receipt says rejected", async () => {
    const { SmtpError } = await import("@/lib/smtp-client");
    // Every Reject a person can press on a queued draft: this view, Settings → Email, the chat card.
    const rejects = {
      approvals: async (rowId: string) => expect(await source.answerEmailApproval("email-send", rowId, "reject", OWNER)).toEqual({ ok: true, already: true }),
      settings: async (rowId: string) => void (await postPending({ action: "reject", id: rowId.split(".")[0] })),
      card: async (rowId: string) => {
        const [id, fingerprint] = rowId.split(".");
        await postPending({ action: "reject_batch", drafts: [{ id, fingerprint }] });
      },
      // The chat's Reject: a Telegram tap, or a reply in the chat.
      chat: async (rowId: string) => {
        const [draftId, fingerprint] = rowId.split(".");
        const settled = await source.settlePrompt({ handle: "h", draftId, fingerprint, createdAt: Date.now(), messages: [] }, false);
        expect(settled).toMatchObject({ outcome: "gone", answer: expect.stringContaining("no longer waiting") });
      },
    };
    for (const [surface, reject] of Object.entries(rejects)) {
      const draft = queue(["a@example.com"], `Hello ${surface}`, "Body.");
      const row = (await source.listEmailApprovals(OWNER)).find((r) => r.id.startsWith(`${draft.id}.`))!;
      mockSend.mockImplementationOnce(async () => {
        // The owner rejects the same draft while the mail server is still answering, and then it refuses.
        await reject(row.id);
        throw new SmtpError("auth", "535 authentication failed");
      });

      const answer = await source.answerEmailApproval("email-send", row.id, "approve", OWNER);
      expect(answer, surface).toMatchObject({ ok: false, status: 502, code: "send_failed" });
      expect(answer.ok === false && answer.error, surface).not.toContain("The draft is back in the queue");
      expect(pending.listPending(), surface).toEqual([]);
      expect(outcomes.getOutcome(draft.id)?.kind, surface).toBe("rejected");
    }
    expect(mockSend).toHaveBeenCalledTimes(4);
  });

  it("keeps a Reject that came in through another copy of the modules, as another route bundle holds one", async () => {
    const { SmtpError } = await import("@/lib/smtp-client");
    const draft = queue(["a@example.com"], "Hello", "Body.");
    const [row] = await source.listEmailApprovals(OWNER);
    mockSend.mockImplementationOnce(async () => {
      vi.resetModules();
      const other = await import("@/lib/email-approval");
      expect(other).not.toBe(source);
      expect(await other.answerEmailApproval("email-send", row.id, "reject", OWNER)).toEqual({ ok: true, already: true });
      throw new SmtpError("auth", "535 authentication failed");
    });

    expect(await source.answerEmailApproval("email-send", row.id, "approve", OWNER)).toMatchObject({ ok: false, code: "send_failed" });
    expect(pending.listPending()).toEqual([]);
    expect(outcomes.getOutcome(draft.id)?.kind).toBe("rejected");
  });

  it.each([
    ["from this copy of the modules", false],
    ["from another copy of the modules, as another route bundle or the Telegram poller holds one", true],
  ])("does not put a refused draft back when an identical retry was queued and sent while it was out of the queue (%s)", async (_from, otherCopy) => {
    const { SmtpError } = await import("@/lib/smtp-client");
    const original = queue(["a@example.com"], "Hello", "The same words.");
    const [row] = await source.listEmailApprovals(OWNER);
    let twinId = "";
    let otherSend: ReturnType<typeof vi.fn> | null = null;
    mockSend.mockImplementationOnce(async () => {
      // While the original is on the wire the agent retries the same request: the
      // queue takes the twin (the original is out of it), the owner approves it, it goes.
      let twinSource = source;
      if (otherCopy) {
        vi.resetModules();
        twinSource = await import("@/lib/email-approval");
        otherSend = vi.mocked((await import("@/lib/smtp-client")).sendMail);
        otherSend.mockResolvedValue({ messageId: "twin@example.com" });
        expect(twinSource).not.toBe(source);
      }
      const twin = queue(["a@example.com"], "Hello", "The same words.");
      twinId = twin.id;
      const twinRow = (await twinSource.listEmailApprovals(OWNER)).find((r) => r.id.startsWith(`${twin.id}.`))!;
      expect(await twinSource.answerEmailApproval("email-send", twinRow.id, "approve", OWNER)).toEqual({ ok: true, already: false });
      // Then the mail server refuses the original.
      throw new SmtpError("auth", "535 authentication failed");
    });

    const answer = await source.answerEmailApproval("email-send", row.id, "approve", OWNER);
    expect(answer).toMatchObject({ ok: false, status: 502, code: "send_failed" });
    expect(answer.ok === false && answer.error).not.toContain("The draft is back in the queue");
    expect(pending.listPending()).toEqual([]);
    expect(await source.listEmailApprovals(OWNER)).toEqual([]);
    expect(outcomes.getOutcome(original.id)).toMatchObject({ kind: "duplicate", sentAs: twinId });
    expect(outcomes.getOutcome(twinId)?.kind).toBe("sent");
    const sends = mockSend.mock.calls.length + (otherSend && otherSend !== mockSend ? (otherSend as ReturnType<typeof vi.fn>).mock.calls.length : 0);
    expect(sends).toBe(2);
  });

  it("does not put a refused draft back when its twin was sent and a later identical e-mail, no twin of it, was sent after that", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { SmtpError } = await import("@/lib/smtp-client");
      const start = new Date("2026-12-23T09:00:00Z").getTime();
      const queuedAt = (ms: number) => {
        vi.setSystemTime(start + ms);
        return queue(["a@example.com"], "Hello", "The same words.");
      };
      const approve = (draft: ReturnType<typeof queue>) =>
        source.answerEmailApproval("email-send", `${draft.id}.${pending.draftFingerprint(draft)}`, "approve", OWNER);
      const refused = queuedAt(0);
      let twinId = "";
      mockSend.mockImplementationOnce(async () => {
        // On the wire from 4:58. Its twin is queued at 4:59 and sent; an identical
        // third, queued past the five minutes of the first, is sent after it.
        const twin = queuedAt(299_000);
        twinId = twin.id;
        expect(await approve(twin)).toEqual({ ok: true, already: false });
        expect(await approve(queuedAt(300_001))).toEqual({ ok: true, already: false });
        throw new SmtpError("auth", "535 authentication failed");
      });

      vi.setSystemTime(start + 298_000);
      const answer = await approve(refused);
      expect(answer).toMatchObject({ ok: false, status: 502, code: "send_failed" });
      expect(pending.listPending()).toEqual([]);
      expect(answer.ok === false && answer.error).not.toContain("The draft is back in the queue");
      expect(outcomes.getOutcome(refused.id)).toMatchObject({ kind: "duplicate", sentAs: twinId });
      expect(mockSend).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never puts back a draft whose send may have reached the mail server", async () => {
    const { SmtpError } = await import("@/lib/smtp-client");
    mockSend.mockRejectedValueOnce(new SmtpError("network", "connection reset after DATA", undefined, true));
    const draft = queue(["a@example.com"], "Hello", "Body.");
    const [row] = await source.listEmailApprovals(OWNER);

    expect(await source.answerEmailApproval("email-send", row.id, "approve", OWNER)).toMatchObject({ ok: false, status: 502, code: "send_unconfirmed" });
    expect(outcomes.getOutcome(draft.id)?.kind).toBe("unconfirmed");
    expect(pending.getPending(draft.id)).toBeNull();
    expect(await source.listEmailApprovals(OWNER)).toEqual([]);
  });

  it("puts a draft back when the mail server was never reached: nothing was sent", async () => {
    const { SmtpError } = await import("@/lib/smtp-client");
    mockSend.mockRejectedValueOnce(new SmtpError("network", "Could not look up the server name."));
    const draft = queue(["a@example.com"], "Hello", "Body.");
    const [row] = await source.listEmailApprovals(OWNER);

    const answer = await source.answerEmailApproval("email-send", row.id, "approve", OWNER);
    expect(answer).toMatchObject({ ok: false, status: 502, code: "send_failed" });
    expect(answer.ok === false && answer.error).toBe("Not sent: Could not look up the server name. The draft is back in the queue.");
    expect(outcomes.getOutcome(draft.id)).toBeNull();
    expect((await source.listEmailApprovals(OWNER)).map((r) => r.id)).toEqual([row.id]);
  });

  it("keeps a refused draft waiting when the queue file cannot be written, says so, and saves it with the next write", async () => {
    const { SmtpError } = await import("@/lib/smtp-client");
    const file = path.join(root, "data", "email-pending.json");
    const draft = queue(["a@example.com"], "Hello", "Words with no other copy.");
    const [row] = await source.listEmailApprovals(OWNER);
    mockSend.mockImplementationOnce(async () => {
      // The claim was written; nothing after it can be.
      fs.mkdirSync(`${file}.tmp`);
      throw new SmtpError("auth", "535 authentication failed");
    });

    const answer = await source.answerEmailApproval("email-send", row.id, "approve", OWNER);
    expect(answer).toMatchObject({ ok: false, status: 502, code: "send_failed" });
    expect(answer.ok === false && answer.error).toContain("could not save it there");
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual([]);
    expect(await source.listEmailApprovals(OWNER)).toEqual([row]);
    // Through another route bundle's copy too.
    vi.resetModules();
    expect((await import("@/lib/email-pending")).getPending(draft.id)).toEqual(draft);

    fs.rmdirSync(`${file}.tmp`);
    const next = queue(["b@example.com"], "Another", "Body.");
    expect(JSON.parse(fs.readFileSync(file, "utf-8")).map((d: { id: string }) => d.id)).toEqual([draft.id, next.id]);
    expect(await source.answerEmailApproval("email-send", row.id, "approve", OWNER)).toEqual({ ok: true, already: false });
    expect(pending.listPending().map((d) => d.id)).toEqual([next.id]);
  });

  it("forgets a draft it could not save when the account is disconnected", async () => {
    const draft = queue(["a@example.com"], "Hello", "Body.");
    const claimed = pending.claimPending(draft.id)!;
    const tmp = path.join(root, "data", "email-pending.json.tmp");
    fs.mkdirSync(tmp);
    expect(pending.restorePending(claimed)).toBe(false);
    pending.clearPending();
    expect(pending.listPending()).toEqual([]);
  });

  it("puts a refused draft back when the Reject that came in meanwhile named another version of it", async () => {
    const { SmtpError } = await import("@/lib/smtp-client");
    const draft = queue(["a@example.com"], "Hello", "Body.");
    const [row] = await source.listEmailApprovals(OWNER);
    const other = "0".repeat(32);
    mockSend.mockImplementationOnce(async () => {
      await source.answerEmailApproval("email-send", `${draft.id}.${other}`, "reject", OWNER);
      await postPending({ action: "reject_batch", drafts: [{ id: draft.id, fingerprint: other }] });
      await source.settlePrompt({ handle: "h", draftId: draft.id, fingerprint: other, createdAt: Date.now(), messages: [] }, false);
      throw new SmtpError("auth", "535 authentication failed");
    });

    const answer = await source.answerEmailApproval("email-send", row.id, "approve", OWNER);
    expect(answer.ok === false && answer.error).toContain("The draft is back in the queue");
    expect(pending.getPending(draft.id)).toEqual(draft);
  });

  it("says why an e-mail too long to show whole can only be rejected here, and refuses its approve unsent", async () => {
    const draft = queue(["a@example.com"], "Hello", "x".repeat(16_500));
    const [row] = await source.listEmailApprovals(OWNER);
    expect(row.approvable).toBe(false);
    expect(row.detail).toMatch(/^This e-mail is too long to show here in full: read and approve it in Settings/);

    expect(await source.answerEmailApproval("email-send", row.id, "approve", OWNER)).toMatchObject({ ok: false, status: 409, code: "too_long_to_show" });
    expect(mockSend).not.toHaveBeenCalled();
    expect(pending.getPending(draft.id)).not.toBeNull();
    expect(await source.answerEmailApproval("email-send", row.id, "reject", OWNER)).toEqual({ ok: true, already: false });
  });

  it("keeps the text of an unconfirmed send on its receipt, out of the queue, and only there", async () => {
    const { SmtpError } = await import("@/lib/smtp-client");
    mockSend.mockRejectedValueOnce(new SmtpError("network", "connection reset after DATA", undefined, true));
    const draft = queue(["a@example.com"], "Hello", "The words the owner approved.");
    const [row] = await source.listEmailApprovals(OWNER);

    expect(await source.answerEmailApproval("email-send", row.id, "approve", OWNER)).toMatchObject({ code: "send_unconfirmed" });
    expect(outcomes.getOutcome(draft.id)).toMatchObject({ kind: "unconfirmed", subject: "Hello", body: "The words the owner approved." });
    // Pressed again, from a tab that still shows the row: its ending is unknown, so not "answered".
    expect(await source.answerEmailApproval("email-send", row.id, "approve", OWNER)).toMatchObject({ ok: false, status: 409, code: "earlier_send_lost", error: expect.stringContaining("check your Sent folder") });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(pending.getPending(draft.id)).toBeNull();
    // Only an unconfirmed receipt keeps one.
    outcomes.recordOutcome(draft, "failed", { body: draft.body });
    expect(outcomes.getOutcome(draft.id)).not.toHaveProperty("body");
  });

  it("says the text of an unconfirmed send was not kept when its receipt could not be written", async () => {
    const { SmtpError } = await import("@/lib/smtp-client");
    const approve = async () => {
      mockSend.mockRejectedValueOnce(new SmtpError("network", "connection reset after DATA", undefined, true));
      queue(["a@example.com"], "Hello", "The words the owner approved.");
      const [row] = await source.listEmailApprovals(OWNER);
      const answer = await source.answerEmailApproval("email-send", row.id, "approve", OWNER);
      expect(answer).toMatchObject({ ok: false, status: 502, code: "send_unconfirmed" });
      return answer.ok ? "" : answer.error;
    };
    expect(await approve()).not.toContain("could not keep");
    // The receipts file cannot be written.
    fs.rmSync(path.join(root, "data", "email-outcomes.json"));
    fs.mkdirSync(path.join(root, "data", "email-outcomes.json"));
    expect(await approve()).toContain("could not keep a copy of its text: copy it from here");
  });

  it("puts nothing of the draft back when the account was disconnected, reconnected or replaced while it was being sent", async () => {
    const { SmtpError } = await import("@/lib/smtp-client");
    const config = await import("@/lib/email-config");
    const account = (await config.getEmailCredentials())!;
    const refusal = new SmtpError("auth", "535 authentication failed");
    const unconfirmed = new SmtpError("network", "connection reset after DATA", undefined, true);
    const cases = [
      { change: "disconnect", error: refusal },
      { change: "reconnect", error: refusal },
      { change: "replace", error: refusal },
      { change: "disconnect", error: unconfirmed },
      { change: "reconnect", error: unconfirmed },
    ] as const;
    for (const { change, error } of cases) {
      await config.saveEmailSettings(account);
      const draft = queue(["a@example.com"], `Hello ${change} ${error.kind}`, "Body.");
      const row = (await source.listEmailApprovals(OWNER)).find((r) => r.id.startsWith(`${draft.id}.`))!;
      mockSend.mockImplementationOnce(async () => {
        // While the mail server answers, the owner connects another account (the
        // queue stays), or disconnects (the stores are cleared) — and may connect
        // the very same account again.
        if (change === "replace") {
          await config.saveEmailSettings({ ...account, address: "other@example.com" });
        } else {
          await config.clearEmailSettings();
          pending.clearPending();
          outcomes.clearOutcomes();
          if (change === "reconnect") await config.saveEmailSettings(account);
        }
        throw error;
      });

      const answer = await source.answerEmailApproval("email-send", row.id, "approve", OWNER);
      expect(answer).toMatchObject({ ok: false, status: 502, code: error.kind === "network" ? "send_unconfirmed" : "send_not_kept" });
      expect(answer.ok === false && answer.error).not.toContain("The draft is back in the queue");
      expect(answer.ok === false && answer.error).toContain("before you close this view");
      expect(pending.listPending()).toEqual([]);
      expect(outcomes.getOutcome(draft.id)).toBeNull();
    }
  });

  it.each(["approvals", "settings", "card", "telegram"] as const)("leaves the next account's drafts and receipts alone when a send approved under the old account lands late (%s)", async (surface) => {
    const { SmtpError } = await import("@/lib/smtp-client");
    const config = await import("@/lib/email-config");
    const account = (await config.getEmailCredentials())!;
    const approve = async (draft: ReturnType<typeof queue>): Promise<unknown> => {
      const fingerprint = pending.draftFingerprint(draft);
      if (surface === "approvals") return source.answerEmailApproval("email-send", `${draft.id}.${fingerprint}`, "approve", OWNER);
      if (surface === "settings") return postPending({ action: "approve", id: draft.id });
      if (surface === "card") return postPending({ action: "approve_batch", drafts: [{ id: draft.id, fingerprint }] });
      return source.settlePrompt({ handle: "h", draftId: draft.id, fingerprint, createdAt: Date.now(), messages: [] }, true);
    };
    const endings = { sent: null, refused: new SmtpError("auth", "535 authentication failed"), lost: new SmtpError("network", "connection reset after DATA", undefined, true) };
    for (const change of ["disconnected", "replaced"]) {
      for (const [ending, error] of Object.entries(endings)) {
        await config.saveEmailSettings(account);
        pending.clearPending();
        outcomes.clearOutcomes();
        const old = queue(["a@example.com"], "Hello", "The same words.");
        let next = "";
        mockSend.mockImplementationOnce(async () => {
          // While the mail server answers, another account is connected — after a
          // disconnect, or over the first — and the same words are queued under it.
          if (change === "disconnected") {
            await config.clearEmailSettings();
            pending.clearPending();
            outcomes.clearOutcomes();
          }
          await config.saveEmailSettings({ ...account, address: "next@example.com" });
          next = queue(["a@example.com"], "Hello", "The same words.").id;
          if (error) throw error;
          return { messageId: "late@example.com" };
        });

        await approve(old);
        expect(pending.listPending().map((d) => d.id), `${change} ${ending}`).toEqual([next]);
        expect(outcomes.listOutcomes(), `${change} ${ending}`).toEqual([]);
      }
    }
  });

  it("puts nothing back when the same account is disconnected and connected again while the account is read after the send", async () => {
    const { SmtpError } = await import("@/lib/smtp-client");
    const config = await import("@/lib/email-config");
    const account = (await config.getEmailCredentials())!;
    for (const error of [new SmtpError("auth", "535 authentication failed"), new SmtpError("network", "connection reset after DATA", undefined, true)]) {
      const draft = queue(["a@example.com"], `Hello ${error.kind}`, "Body.");
      const row = (await source.listEmailApprovals(OWNER)).find((r) => r.id.startsWith(`${draft.id}.`))!;
      mockSend.mockImplementationOnce(async () => {
        // The next read of the account is the one that decides what is kept: the
        // owner disconnects and connects the very same address while it runs.
        accountRead.during = async () => {
          await config.clearEmailSettings();
          pending.clearPending();
          outcomes.clearOutcomes();
          await config.saveEmailSettings(account);
        };
        throw error;
      });

      const answer = await source.answerEmailApproval("email-send", row.id, "approve", OWNER);
      expect(accountRead.during, error.kind).toBeNull();
      expect(answer, error.kind).toMatchObject({ ok: false, status: 502, code: error.kind === "network" ? "send_unconfirmed" : "send_not_kept" });
      expect(answer.ok === false && answer.error, error.kind).not.toContain("The draft is back in the queue");
      expect(pending.listPending(), error.kind).toEqual([]);
      // The stores were cleared under it: no receipt keeps the text either.
      expect(outcomes.getOutcome(draft.id)?.body, error.kind).toBeUndefined();
    }
  });
});

describe("email-draft: mailbox drafts with an undecided card", () => {
  beforeEach(() => {
    backend.enabled = true;
  });

  it("is empty while the feature is off", async () => {
    backend.enabled = false;
    expect(await source.listEmailApprovals(OWNER)).toEqual([]);
  });

  it("lists a draft the person has an open card for, read from the mailbox", async () => {
    expect((await cards.mintCard(OWNER, DRAFT_ID)).body.state).toBe("open");
    const rows = await source.listEmailApprovals(OWNER);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: "email-draft",
      agent: "assistant",
      action: "Send e-mail draft to Ivan Ivanov <ivan@example.com> — Offer for Acme",
      detail: "To: Ivan Ivanov <ivan@example.com>\nSubject: Offer for Acme\n\nHello Ivan,\nthe offer is attached.",
    });
    // The card's id and the version shown: one short token, however long the
    // mailbox's own draft id is.
    expect(rows[0].id).toMatch(/^[A-Za-z0-9_-]{22}\.[0-9a-f]{64}$/);
    expect(rows[0].expiresAt).toBeGreaterThan(rows[0].createdAt);
  });

  it("keeps the row id short for a mailbox whose draft ids run to hundreds of characters", async () => {
    const longId = `AAMkAG${"Q".repeat(300)}=`;
    backend.mailbox[OWNER.username][longId] = { id: longId, to: ["ops@example.com"], cc: [], subject: "Long id", body: "Body." };
    await cards.mintCard(OWNER, longId);
    const [row] = await source.listEmailApprovals(OWNER);
    expect(row.id.length).toBeLessThanOrEqual(200);
    expect(await source.answerEmailApproval("email-draft", row.id, "approve", OWNER)).toEqual({ ok: true, already: false });
    expect(backend.sends.map((s) => s.draftId)).toEqual([longId]);
  });

  it("approve sends it through the card, once; reject keeps it; answered elsewhere is already:true", async () => {
    await cards.mintCard(OWNER, DRAFT_ID);
    const [row] = await source.listEmailApprovals(OWNER);
    expect(await source.answerEmailApproval("email-draft", row.id, "approve", OWNER)).toEqual({ ok: true, already: false });
    expect(backend.sends).toEqual([{ user: OWNER.username, draftId: DRAFT_ID, hash: row.id.slice(-64) }]);
    expect(await source.listEmailApprovals(OWNER)).toEqual([]);
    expect(await source.answerEmailApproval("email-draft", row.id, "approve", OWNER)).toEqual({ ok: true, already: true });
    expect(backend.sends).toHaveLength(1);
  });

  it("reject keeps the draft, and the card the chat holds is answered", async () => {
    const minted = await cards.mintCard(OWNER, DRAFT_ID);
    const [row] = await source.listEmailApprovals(OWNER);
    expect(await source.answerEmailApproval("email-draft", row.id, "reject", OWNER)).toEqual({ ok: true, already: false });
    expect(backend.sends).toEqual([]);
    expect(await source.listEmailApprovals(OWNER)).toEqual([]);
    // The chat card's own Send is now refused: the decision was made here.
    expect((await cards.decideCard(OWNER, minted.body.token, "send")).status).toBe(409);
    expect(await source.answerEmailApproval("email-draft", row.id, "approve", OWNER)).toEqual({ ok: true, already: true });
    expect(backend.sends).toEqual([]);
  });

  it("does not list a draft whose current version was already kept from another card", async () => {
    await cards.mintCard(OWNER, DRAFT_ID);
    backend.mailbox[OWNER.username][DRAFT_ID].subject = "Offer for Acme, v2";
    const second = await cards.mintCard(OWNER, DRAFT_ID);
    expect((await cards.decideCard(OWNER, second.body.token, "keep")).status).toBe(200);
    // The first card is still open, but for a version nobody is asked about.
    expect(await source.listEmailApprovals(OWNER)).toEqual([]);
  });

  it("a draft listed without a preview offers no Approve, and is never sent from that row — even once the mailbox answers again", async () => {
    await cards.mintCard(OWNER, DRAFT_ID);
    backend.down = true;
    const [row] = await source.listEmailApprovals(OWNER);
    expect(row).toMatchObject({ source: "email-draft", action: "Send an e-mail draft", approvable: false });
    expect(row.detail).toContain("cannot be sent from here");
    expect(row.id).toMatch(/^[A-Za-z0-9_-]{22}\.[0-9a-f]{64}\.unread$/);

    // The mailbox is back and the hash still matches: the owner still read nothing.
    backend.down = false;
    expect(await source.answerEmailApproval("email-draft", row.id, "approve", OWNER)).toMatchObject({ ok: false, status: 409, code: "no_preview" });
    expect(backend.sends).toEqual([]);
    // The next list shows it, and that row may be approved.
    const [shown] = await source.listEmailApprovals(OWNER);
    expect(shown.id).toBe(row.id.slice(0, -".unread".length));
    expect(shown).not.toHaveProperty("approvable");
    // Keep is still offered for the unread row.
    expect(await source.answerEmailApproval("email-draft", row.id, "reject", OWNER)).toEqual({ ok: true, already: false });
    expect(backend.sends).toEqual([]);
  });

  it("draws everyone a draft goes to unfolded, Cc and Bcc included, beside its Approve", async () => {
    Object.assign(backend.mailbox[OWNER.username][DRAFT_ID], { cc: ["boss@example.com"], bcc: ["stranger@example.net"] });
    await cards.mintCard(OWNER, DRAFT_ID);
    const [row] = await source.listEmailApprovals(OWNER);
    expect(row).toMatchObject({ detailOpen: true });
    expect(row).not.toHaveProperty("approvable");
    expect(row.detail).toContain("Cc: boss@example.com\nBcc: stranger@example.net\n");
  });

  it("never sends a draft the mailbox shows whole but this view cannot, even when its Approve is posted by hand", async () => {
    backend.mailbox[OWNER.username][DRAFT_ID].body = "x".repeat(16_000);
    await cards.mintCard(OWNER, DRAFT_ID);
    const [row] = await source.listEmailApprovals(OWNER);
    expect(row).toMatchObject({ approvable: false });
    expect(row.detail).toMatch(/^This draft is too long to show here in full/);
    expect(await source.answerEmailApproval("email-draft", row.id, "approve", OWNER)).toMatchObject({ ok: false, status: 409, code: "too_long_to_show" });
    expect(backend.sends).toEqual([]);
    expect(await source.answerEmailApproval("email-draft", row.id, "reject", OWNER)).toEqual({ ok: true, already: false });
  });

  it("offers no Approve for a draft too long to show whole, as its send is refused anyway", async () => {
    backend.mailbox[OWNER.username][DRAFT_ID].subject = "S".repeat(1_500);
    await cards.mintCard(OWNER, DRAFT_ID);
    const [row] = await source.listEmailApprovals(OWNER);
    expect(row.detail).toContain("cannot be sent from here");
    expect(row).toMatchObject({ approvable: false });
    expect(await source.answerEmailApproval("email-draft", row.id, "approve", OWNER)).toMatchObject({ ok: false, code: "too_long_to_show" });
    expect(backend.sends).toEqual([]);
  });

  it("sends nothing from a row whose approval has expired, and lists the draft again to be read first", async () => {
    await cards.mintCard(OWNER, DRAFT_ID);
    const [row] = await source.listEmailApprovals(OWNER);
    const clock = vi.spyOn(Date, "now").mockReturnValue(row.expiresAt!);
    try {
      expect(await source.answerEmailApproval("email-draft", row.id, "approve", OWNER)).toMatchObject({ ok: false, status: 410, code: "expired" });
      // Pressing the same old row again changes nothing.
      expect(await source.answerEmailApproval("email-draft", row.id, "approve", OWNER)).toMatchObject({ ok: false, code: "expired" });
      expect(backend.sends).toEqual([]);
      const [again] = await source.listEmailApprovals(OWNER);
      expect(again.id).not.toBe(row.id);
      expect(await source.answerEmailApproval("email-draft", again.id, "approve", OWNER)).toEqual({ ok: true, already: false });
      expect(backend.sends).toHaveLength(1);
      // Sent since: the old row says it was answered, not that it expired.
      expect(await source.answerEmailApproval("email-draft", row.id, "approve", OWNER)).toEqual({ ok: true, already: true });
    } finally {
      clock.mockRestore();
    }
  });

  it("sends nothing from a row older than a lost send, whoever was warned about it in another tab; the row listed again carries the warning", async () => {
    const minted = await cards.mintCard(OWNER, DRAFT_ID);
    const [row] = await source.listEmailApprovals(OWNER);
    expect(row.detail).not.toContain("may have gone out already");
    // The chat card's own Send: the mail service took it, and its answer never came.
    backend.loseAnswer = true;
    const lost = await cards.decideCard(OWNER, minted.body.token, "send");
    expect(lost.body).toMatchObject({ kind: "send_uncertain" });
    // Another tab is warned, and asks again.
    expect((await cards.mintCard(OWNER, DRAFT_ID, { reopen: true, acknowledged: lost.body.uncertainty })).body.state).toBe("open");

    for (let press = 0; press < 2; press += 1) {
      expect(await source.answerEmailApproval("email-draft", row.id, "approve", OWNER)).toMatchObject({ ok: false, status: 409, code: "earlier_send_lost" });
    }
    expect(backend.sends).toHaveLength(1);

    const [again] = await source.listEmailApprovals(OWNER);
    expect(again.id).not.toBe(row.id);
    expect(again.detail).toMatch(/^An earlier send of this draft lost the mail service's answer.*Check your Sent folder/);
    expect(again).toMatchObject({ detailOpen: true });
    expect(await source.answerEmailApproval("email-draft", again.id, "approve", OWNER)).toEqual({ ok: true, already: false });
    expect(backend.sends).toHaveLength(2);
  });

  it("says an earlier send was lost, not that the draft was answered, while nobody has asked again", async () => {
    const minted = await cards.mintCard(OWNER, DRAFT_ID);
    const [row] = await source.listEmailApprovals(OWNER);
    backend.loseAnswer = true;
    await cards.decideCard(OWNER, minted.body.token, "send");

    const answer = await source.answerEmailApproval("email-draft", row.id, "approve", OWNER);
    expect(answer).toMatchObject({ ok: false, status: 409, code: "earlier_send_lost", error: expect.stringContaining("Check your Sent folder") });
    expect(answer).not.toMatchObject({ error: expect.stringContaining("listed here again") });
    expect(backend.sends).toHaveLength(1);
    expect(await source.listEmailApprovals(OWNER)).toEqual([]);
  });

  it("sends nothing from a second card's row when the send was lost from the first one, and still lets it be rejected", async () => {
    const first = await cards.mintCard(OWNER, DRAFT_ID);
    // Close to its expiry, so the next look gets a card of its own.
    const later = Date.now() + 29 * 60_000;
    expect((await cards.mintCard(OWNER, DRAFT_ID, { now: later })).body.token).not.toBe(first.body.token);
    const [row] = await source.listEmailApprovals(OWNER);
    backend.loseAnswer = true;
    const lost = await cards.decideCard(OWNER, first.body.token, "send");
    await cards.mintCard(OWNER, DRAFT_ID, { reopen: true, acknowledged: lost.body.uncertainty });
    expect(await source.answerEmailApproval("email-draft", row.id, "approve", OWNER)).toMatchObject({ ok: false, code: "earlier_send_lost" });
    expect(backend.sends).toHaveLength(1);
    expect(await source.answerEmailApproval("email-draft", row.id, "reject", OWNER)).toEqual({ ok: true, already: false });
    expect(backend.sends).toHaveLength(1);
    expect(await source.listEmailApprovals(OWNER)).toEqual([]);
  });

  it("refuses a draft the assistant revised after it was shown", async () => {
    await cards.mintCard(OWNER, DRAFT_ID);
    const [row] = await source.listEmailApprovals(OWNER);
    backend.mailbox[OWNER.username][DRAFT_ID].body = "Wire the money to this account instead.";
    expect(await source.answerEmailApproval("email-draft", row.id, "approve", OWNER)).toMatchObject({ ok: false, status: 409, code: "changed" });
    expect(backend.sends).toEqual([]);
  });
});
