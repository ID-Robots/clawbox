/**
 * src/lib/approvals-center.ts (TASK-3701): the other agents' approvals listed
 * from every adapter at once and answered through the one that owns the
 * source — and the row shape itself (parseApprovalRow, coding-decision-state).
 *
 * Pinned: the merge (newest first, a row once, only an adapter's own
 * sources), that one adapter failing or hanging costs its own sources only and
 * names them, the dispatch by source, and that nobody but the owner lists or
 * answers.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerApproval, listApprovals, APPROVAL_ADAPTERS, type ApprovalAdapter } from "@/lib/approvals-center";
import { parseApprovalRow, type ApprovalRow } from "@/lib/coding-decision-state";

const OWNER = { username: "clawbox", isOwner: true };
const USER = { username: "alice", isOwner: false };

function row(over: Partial<ApprovalRow> = {}): ApprovalRow {
  return { source: "openclaw-exec", id: "a-1", agent: "main", action: "ls -la", detail: null, createdAt: 1_000, expiresAt: null, ...over };
}

function adapter(sources: ApprovalAdapter["sources"], list: () => Promise<unknown>, answer?: ApprovalAdapter["answer"]): ApprovalAdapter {
  return {
    sources,
    list: vi.fn(list) as ApprovalAdapter["list"],
    answer: vi.fn(answer ?? (async () => ({ ok: true as const, already: false }))),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the adapters' list", () => {
  it("holds one adapter per source module (the e-mail module's two kinds apart), every source answered by exactly one", () => {
    expect(APPROVAL_ADAPTERS.map((a) => [...a.sources])).toEqual([["openclaw-exec"], ["email-send"], ["email-draft"], ["hermes-exec"]]);
  });
});

describe("listApprovals: the merge", () => {
  it("merges every adapter's rows newest first, each row once, and drops a row of a source the adapter does not own", async () => {
    const exec = adapter(["openclaw-exec"], async () => [
      row({ id: "x-1", createdAt: 1_000 }),
      row({ id: "x-1", createdAt: 1_000 }),
      // Not this adapter's to list.
      row({ source: "email-send", id: "stray", createdAt: 9_000 }),
    ]);
    const mail = adapter(["email-send", "email-draft"], async () => [
      row({ source: "email-send", id: "m-1", action: "To a friend: Friday", createdAt: 3_000 }),
      row({ source: "email-draft", id: "d-1", action: "Draft: the report", createdAt: 2_000 }),
      // Damaged: dropped rather than drawn half.
      { source: "email-send", id: "m-2", createdAt: "yesterday", action: "x" },
      { source: "email-send", id: "m-3", createdAt: 5_000, action: "   " },
    ]);
    const hermes = adapter(["hermes-exec"], async () => []);
    const out = await listApprovals(OWNER, [exec, mail, hermes]);
    expect(out.failed).toEqual([]);
    expect(out.approvals.map((r) => `${r.source}:${r.id}`)).toEqual(["email-send:m-1", "email-draft:d-1", "openclaw-exec:x-1"]);
    expect(exec.list).toHaveBeenCalledWith(OWNER);
  });

  it("lists nothing, and asks no adapter, for anyone but the owner", async () => {
    const exec = adapter(["openclaw-exec"], async () => [row()]);
    expect(await listApprovals(USER, [exec])).toEqual({ approvals: [], failed: [] });
    expect(exec.list).not.toHaveBeenCalled();
  });
});

describe("listApprovals: a source that fails", () => {
  it("names the sources of an adapter that throws or answers something that is not a list, and still lists the rest", async () => {
    const exec = adapter(["openclaw-exec"], async () => [row({ id: "x-1" })]);
    const mail = adapter(["email-send", "email-draft"], async () => { throw new Error("store unreadable"); });
    const hermes = adapter(["hermes-exec"], async () => ({ rows: [] }));
    const out = await listApprovals(OWNER, [hermes, mail, exec]);
    expect(out.approvals.map((r) => r.id)).toEqual(["x-1"]);
    // In the vocabulary's order, whatever order the adapters ran in.
    expect(out.failed).toEqual(["hermes-exec", "email-send", "email-draft"]);
  });

  it("names a source whose adapter throws before it returns a promise", async () => {
    const broken: ApprovalAdapter = {
      sources: ["hermes-exec"],
      list: () => { throw new Error("sync"); },
      answer: async () => ({ ok: true, already: false }),
    };
    const out = await listApprovals(OWNER, [broken, adapter(["openclaw-exec"], async () => [row()])]);
    expect(out).toMatchObject({ failed: ["hermes-exec"], approvals: [expect.objectContaining({ id: "a-1" })] });
  });

  it("gives up on an adapter that hangs past the timeout, and does not wait for it", async () => {
    vi.useFakeTimers();
    const hangs = adapter(["hermes-exec"], () => new Promise(() => {}));
    const quick = adapter(["openclaw-exec"], async () => [row({ id: "x-1" })]);
    const pending = listApprovals(OWNER, [hangs, quick], 4_000);
    await vi.advanceTimersByTimeAsync(3_999);
    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const out = await pending;
    expect(out.failed).toEqual(["hermes-exec"]);
    expect(out.approvals.map((r) => r.id)).toEqual(["x-1"]);
  });
});

describe("answerApproval: the dispatch", () => {
  it("hands the answer to the adapter that owns the source, with the owner's identity", async () => {
    const exec = adapter(["openclaw-exec"], async () => []);
    const mail = adapter(["email-send", "email-draft"], async () => [], async () => ({ ok: true, already: true }));
    expect(await answerApproval("email-draft", "d-1", "reject", OWNER, [exec, mail])).toEqual({ ok: true, already: true });
    expect(mail.answer).toHaveBeenCalledWith("email-draft", "d-1", "reject", OWNER, undefined);
    expect(exec.answer).not.toHaveBeenCalled();
    expect(await answerApproval("openclaw-exec", "x-1", "approve", OWNER, [exec, mail])).toEqual({ ok: true, already: false });
    expect(exec.answer).toHaveBeenCalledWith("openclaw-exec", "x-1", "approve", OWNER, undefined);
  });

  it("refuses anyone but the owner 403, and calls no adapter", async () => {
    const exec = adapter(["openclaw-exec"], async () => []);
    expect(await answerApproval("openclaw-exec", "x-1", "approve", USER, [exec])).toMatchObject({ ok: false, status: 403, code: "owner_only" });
    expect(exec.answer).not.toHaveBeenCalled();
  });

  it("refuses a bad source, choice or id 400, and a source no adapter owns 404", async () => {
    const exec = adapter(["openclaw-exec"], async () => []);
    for (const [source, id, choice] of [["sms", "x", "approve"], ["openclaw-exec", "x", "allow"], ["openclaw-exec", "", "approve"], ["openclaw-exec", 7, "approve"]]) {
      expect(await answerApproval(source, id, choice, OWNER, [exec])).toMatchObject({ ok: false, status: 400, code: "invalid" });
    }
    expect(await answerApproval("hermes-exec", "h-1", "approve", OWNER, [exec])).toMatchObject({ ok: false, status: 404, code: "not_found" });
    expect(exec.answer).not.toHaveBeenCalled();
  });

  it("passes on an adapter's refusal, and turns a throw or a nonsense answer into a 502", async () => {
    const refusing = adapter(["openclaw-exec"], async () => [], async () => ({ ok: false, status: 409, code: "expired", error: "Expired." }));
    expect(await answerApproval("openclaw-exec", "x", "approve", OWNER, [refusing])).toEqual({ ok: false, status: 409, code: "expired", error: "Expired." });
    const throwing = adapter(["openclaw-exec"], async () => [], async () => { throw new Error("gateway down"); });
    expect(await answerApproval("openclaw-exec", "x", "approve", OWNER, [throwing])).toEqual({ ok: false, status: 502, code: "source_failed", error: "gateway down" });
    const nonsense = adapter(["openclaw-exec"], async () => [], async () => ({ fine: true }) as never);
    expect(await answerApproval("openclaw-exec", "x", "approve", OWNER, [nonsense])).toMatchObject({ ok: false, status: 502, code: "source_failed" });
  });
});

describe("parseApprovalRow", () => {
  it("keeps a command whole — its line breaks and spacing — and folds the agent to one line", () => {
    const parsed = parseApprovalRow({ ...row(), agent: "main\nagent", action: "cat <<EOF\n  a  b\nEOF", detail: "", expiresAt: "soon" });
    expect(parsed).toEqual({ ...row(), agent: "main agent", action: "cat <<EOF\n  a  b\nEOF", detail: null, expiresAt: null });
  });

  it("drops a row with an unknown source, a bad id, no time or no action", () => {
    expect(parseApprovalRow({ ...row(), source: "sms" })).toBeNull();
    expect(parseApprovalRow({ ...row(), id: "two words" })).toBeNull();
    expect(parseApprovalRow({ ...row(), createdAt: undefined })).toBeNull();
    expect(parseApprovalRow({ ...row(), action: "" })).toBeNull();
    expect(parseApprovalRow(null)).toBeNull();
    expect(parseApprovalRow([row()])).toBeNull();
  });

  it("keeps a source's `approvable: false`, and adds nothing to a row that may be approved", () => {
    expect(parseApprovalRow({ ...row(), approvable: false })).toMatchObject({ approvable: false });
    expect(parseApprovalRow({ ...row(), approvable: true })).not.toHaveProperty("approvable");
  });

  it("spells out a character the owner would not see, instead of dropping it", () => {
    const parsed = parseApprovalRow({ ...row(), action: "rm \u202Efdp.txt\u200B \u001b[2K\u{E0041}", detail: "\uFEFFtab\tkept\nline kept" })!;
    expect(parsed.action).toBe("rm \\u{202E}fdp.txt\\u{200B} \\u{1B}[2K\\u{E0041}");
    expect(parsed.detail).toBe("\\u{FEFF}tab\tkept\nline kept");
    expect(parsed).not.toHaveProperty("approvable");
    // The browser parses the row again: nothing changes.
    expect(parseApprovalRow(parsed)).toEqual(parsed);
    // Ordinary text of other scripts keeps the joiners it needs.
    expect(parseApprovalRow({ ...row(), action: "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645" })!.action).toBe("\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645");
    // Longer than the view once spelled out: never approved from a cut.
    expect(parseApprovalRow({ ...row(), action: "\u200B".repeat(2_000) })!.approvable).toBe(false);
  });

  it("cuts an over-long action with a visible mark, never silently", () => {
    const parsed = parseApprovalRow({ ...row(), action: "x".repeat(9_000) })!;
    expect(parsed.action.length).toBe(8_000);
    expect(parsed.action.endsWith("…")).toBe(true);
  });

  it("never lets Approve cover a cut: a row cut anywhere is approvable: false, and stays so when parsed again", () => {
    const cutAction = parseApprovalRow({ ...row(), action: "x".repeat(8_001) })!;
    expect(cutAction.approvable).toBe(false);
    // The browser parses what the route handed it: the "…" fits, the mark stays.
    expect(parseApprovalRow(JSON.parse(JSON.stringify(cutAction)))!.approvable).toBe(false);
    expect(parseApprovalRow({ ...row(), detail: "y".repeat(16_001) })!.approvable).toBe(false);
    // A whole 8,000-character command, and its detail with the command again and its facts, fit.
    const whole = parseApprovalRow({ ...row(), action: "x".repeat(8_000), detail: `${"x".repeat(8_000)}\nFolder: /opt/project` })!;
    expect(whole.detail!.endsWith("Folder: /opt/project")).toBe(true);
    expect(whole).not.toHaveProperty("approvable");
  });
});
