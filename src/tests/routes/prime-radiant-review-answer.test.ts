/**
 * The assistant's OWN answer to a review item the night put to it: the MCP
 * bearer with no `confirm` on `POST review/<id>/resolve`, over a real vault.
 * It needs a reason and a source, is stamped as the assistant's and is refused
 * for an item that was never sent or has a side a person verified; `cannot`
 * leaves the item open, for people. With `confirm: true` everything is as it
 * was: the owner's verification, given through the assistant.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/route-auth", () => ({ requireSession: vi.fn(async () => null) }));
const owner = vi.hoisted(() => ({ person: false }));
vi.mock("@/lib/owner-session", () => ({ hasPersonSession: async () => owner.person }));
vi.mock("@/lib/mcp-token", () => ({ verifyMcpBearer: (h: string | null) => h === "Bearer test-assistant-bearer" }));

import { GET as reviewGET } from "@/app/setup-api/prime-radiant/review/route";
import { POST as resolvePOST } from "@/app/setup-api/prime-radiant/review/[id]/resolve/route";
import { headCommit } from "@/lib/prime-radiant/git";
import { pageHistory } from "@/lib/prime-radiant/history";
import { vaultDir } from "@/lib/prime-radiant/paths";
import { addReviewItem, getReviewItem, itemsForPeople, markSentToAssistant, settleReviewItem } from "@/lib/prime-radiant/review-store";
import { ownerVerified, type Claim } from "@/lib/prime-radiant/schema";
import { getPage, getStatus, listPages } from "@/lib/prime-radiant/service";
import { pageIndexUnits } from "@/lib/prime-radiant/shard-index";
import { readPage, vaultOperation } from "@/lib/prime-radiant/vault";
import { claim, pageText } from "../helpers/prime-radiant-fixtures";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const base = fs.mkdtempSync(path.join(os.tmpdir(), "prime-radiant-answer-"));
const prev = process.env.PRIME_RADIANT_DIR;
let n = 0;

const A = claim("acme-sales/pricing/blue-widget", "The blue widget costs 10 EUR.");
const B = claim("acme-sales/catalogue/blue-widget", "The blue widget costs 12 EUR.");
const SENT_AT = "2026-05-20T01:00:00.000Z";
const WHY = { reason: "The catalogue is dated after the price list.", source: "concepts/catalogue.md, line 1" };

async function seed(a: Partial<Claim> = {}, b: Partial<Claim> = {}, page: Record<string, unknown> = {}) {
  await vaultOperation("seed: pages", async (tx) => {
    await tx.write("concepts/pricing.md", pageText({ claims: [{ ...A, ...a }], ...page }));
    await tx.write("concepts/catalogue.md", pageText({ title: "Catalogue", claims: [{ ...B, ...b }] }));
  });
}

function raise(sent = true): string {
  const { item } = addReviewItem(vaultDir(), {
    kind: "contradiction",
    claimId: A.id,
    pages: ["concepts/pricing.md", "concepts/catalogue.md"],
    candidates: [
      { text: A.text, page: "concepts/pricing.md", claimId: A.id, evidence: [{ kind: "claim", page: "concepts/pricing.md" }] },
      { text: B.text, page: "concepts/catalogue.md", claimId: B.id, evidence: [{ kind: "claim", page: "concepts/catalogue.md" }] },
    ],
  });
  if (sent) markSentToAssistant(vaultDir(), [item.id], SENT_AT);
  return item.id;
}

/** What the assistant's tools send: the bearer, no cookie. */
async function answer(id: string, body: Record<string, unknown>) {
  const res = await resolvePOST(
    new Request(`http://clawbox.local/setup-api/prime-radiant/review/${id}/resolve`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", authorization: "Bearer test-assistant-bearer" },
    }),
    { params: Promise.resolve({ id }) },
  );
  return { status: res.status, body: await res.json() };
}

const claimOn = async (page: string, id: string) => {
  const p = await readPage(page);
  return p?.parsed.ok ? p.parsed.frontmatter.claims.find((c) => c.id === id) : undefined;
};
const checkedBy = async (page: string) => {
  const p = await readPage(page);
  return p?.parsed.ok ? p.parsed.frontmatter.checked_by : undefined;
};

beforeEach(() => {
  owner.person = false;
  process.env.PRIME_RADIANT_DIR = path.join(base, `case-${++n}`, "prime-radiant");
});
afterAll(() => {
  if (prev === undefined) delete process.env.PRIME_RADIANT_DIR;
  else process.env.PRIME_RADIANT_DIR = prev;
  fs.rmSync(base, { recursive: true, force: true });
});

describe("the assistant's own answer", () => {
  it("settles an item it was given, stamped as its own and never as a person's", async () => {
    await seed();
    const id = raise();
    const r = await answer(id, { action: "pick", candidate: 1, ...WHY });
    expect(r.status).toBe(200);
    expect(r.body.retired).toEqual([B.id]);

    const settled = await claimOn("concepts/pricing.md", A.id);
    expect(settled).toMatchObject({ text: B.text, verified: { by: "assistant" } });
    expect(settled?.verified).not.toHaveProperty("via");
    expect(ownerVerified(settled as Claim)).toBe(false);
    // Nor is it shown as confirmed by a person: not in the count, the list, the page or a search.
    expect((await getStatus()).vault).toMatchObject({ pages: 2, verifiedPages: 0 });
    expect((await listPages()).pages.map((p) => p.verified)).toEqual([false, false]);
    const page = await readPage("concepts/pricing.md");
    expect(await getPage("concepts/pricing.md")).toMatchObject({ verified: false });
    expect(pageIndexUnits(page!.path, page!.text)?.units.some((u) => u.verified)).toBe(false);
    expect(settled?.evidence.at(-1)).toMatchObject({ kind: "assistant-verification", note: expect.stringContaining(`source: ${WHY.source}`) });
    // No person looked at the page.
    expect(await checkedBy("concepts/pricing.md")).toBe("flash");
    expect((await pageHistory("concepts/pricing.md"))?.commits[0]).toMatchObject({ author: "ClawBox assistant" });
    expect(getReviewItem(vaultDir(), id)).toMatchObject({
      status: "resolved",
      resolution: { action: "pick", by: "assistant", note: WHY.reason, source: WHY.source },
      assistant: { answer: "settled", ...WHY },
    });
  });

  it("writes the fact itself, or closes an item that asks for no change", async () => {
    await seed();
    const own = await answer(raise(), { action: "new", text: "The blue widget costs 11 EUR.", ...WHY });
    expect(own.status).toBe(200);
    expect(await claimOn("concepts/pricing.md", A.id)).toMatchObject({ text: "The blue widget costs 11 EUR.", verified: { by: "assistant" } });

    const { item } = addReviewItem(vaultDir(), { kind: "lint", pages: ["concepts/pricing.md"] });
    markSentToAssistant(vaultDir(), [item.id], SENT_AT);
    const before = await headCommit(vaultDir());
    expect((await answer(item.id, { action: "dismiss", ...WHY })).status).toBe(200);
    expect(getReviewItem(vaultDir(), item.id)).toMatchObject({ status: "resolved", resolution: { action: "dismiss", by: "assistant", note: WHY.reason, source: WHY.source } });
    expect(await headCommit(vaultDir())).toEqual(before);
  });

  it.each([
    ["no reason", { source: WHY.source }, /reason/],
    ["a blank reason", { reason: "  \n ", source: WHY.source }, /reason/],
    ["no source", { reason: WHY.reason }, /source/],
    ["a blank source", { reason: WHY.reason, source: "   " }, /source/],
  ])("is refused with %s, whatever it answers", async (_what, given, says) => {
    await seed();
    const id = raise();
    const before = await headCommit(vaultDir());
    for (const action of [{ action: "pick", candidate: 1 }, { action: "new", text: "The blue widget costs 11 EUR." }, { action: "dismiss" }]) {
      const r = await answer(id, { ...action, ...given });
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ code: "invalid", error: expect.stringMatching(says) });
    }
    expect(await headCommit(vaultDir())).toEqual(before);
    expect(getReviewItem(vaultDir(), id)).toMatchObject({ status: "open", assistant: null });
  });

  it("is refused for an item that was never put to it", async () => {
    await seed();
    const id = raise(false);
    for (const action of [{ action: "pick", candidate: 1 }, { action: "new", text: "The blue widget costs 11 EUR." }, { action: "dismiss" }, { action: "cannot" }]) {
      const r = await answer(id, { ...action, ...WHY });
      expect([r.status, r.body.code]).toEqual([409, "not_sent"]);
    }
    expect(getReviewItem(vaultDir(), id)).toMatchObject({ status: "open", assistant: null, peopleAt: null });
    expect(await claimOn("concepts/catalogue.md", B.id)).toMatchObject({ text: B.text });
  });

  it.each([
    ["the disputed fact, by the owner", { verified: { at: SENT_AT, by: "owner" }, status: "verified" as const }, {}, {}],
    ["the other side, by the owner through the assistant", {}, { verified: { at: SENT_AT, by: "owner", via: "assistant" }, status: "verified" as const }, {}],
    ["the other side, by hand with no stamp", {}, { status: "verified" as const }, {}],
    ["a whole page", {}, {}, { verified: { at: SENT_AT, by: "sales-team" } }],
  ])("is refused when a person verified %s, also after the item was sent", async (_what, a, b, page) => {
    await seed(a, b, page);
    const id = raise();
    const before = await headCommit(vaultDir());
    for (const action of [{ action: "pick", candidate: 1 }, { action: "pick", candidate: 0 }, { action: "new", text: "The blue widget costs 11 EUR." }, { action: "dismiss" }, { action: "cannot" }]) {
      const r = await answer(id, { ...action, ...WHY });
      expect([r.status, r.body.code]).toEqual([409, "person_verified"]);
    }
    expect(await headCommit(vaultDir())).toEqual(before);
    expect(getReviewItem(vaultDir(), id)?.status).toBe("open");
  });

  it("is refused for an item that names its fact alone, when that fact is on a page a person verified", async () => {
    await seed({ text: B.text }, {}, { verified: { at: SENT_AT, by: "owner" } });
    const { item } = addReviewItem(vaultDir(), { kind: "contradiction", claimId: A.id, pages: [], candidates: [{ text: A.text, page: null, evidence: [] }] });
    markSentToAssistant(vaultDir(), [item.id], SENT_AT);
    const before = await headCommit(vaultDir());
    for (const action of [{ action: "pick", candidate: 0 }, { action: "new", text: A.text }, { action: "dismiss" }, { action: "cannot" }]) {
      const r = await answer(item.id, { ...action, ...WHY });
      expect([r.status, r.body.code]).toEqual([409, "person_verified"]);
    }
    expect(await headCommit(vaultDir())).toEqual(before);
    expect(await claimOn("concepts/pricing.md", A.id)).toMatchObject({ text: B.text });
    // The person's own word settles it as ever.
    expect((await answer(item.id, { action: "pick", candidate: 0, confirm: true })).status).toBe(200);
  });

  it("may not write its answer on a page a person verified", async () => {
    await seed();
    await vaultOperation("seed: a verified page", (tx) => tx.write("concepts/offers.md", pageText({ title: "Offers", verified: { at: SENT_AT, by: "owner" } })));
    const { item } = addReviewItem(vaultDir(), { kind: "contradiction", claimId: "acme-sales/offers/red-widget", pages: ["concepts/pricing.md"], candidates: [] });
    markSentToAssistant(vaultDir(), [item.id], SENT_AT);
    const own = { action: "new", text: "The red widget costs 11 EUR.", ...WHY };
    expect((await answer(item.id, { ...own, page: "concepts/offers.md" })).body.code).toBe("person_verified");
    expect((await answer(item.id, { ...own, page: "concepts/offers" })).body.code).toBe("person_verified");
    expect((await answer(item.id, { ...own, page: "concepts/pricing.md" })).status).toBe(200);
  });

  it("may answer over a stamp of its own: that is no person's", async () => {
    await seed({}, { verified: { at: SENT_AT, by: "assistant" }, status: "verified" });
    expect((await answer(raise(), { action: "pick", candidate: 1, ...WHY })).status).toBe(200);
  });

  it("cannot: needs a reason and no source, changes nothing and leaves the item to people", async () => {
    await seed();
    const id = raise();
    const before = await headCommit(vaultDir());
    expect((await answer(id, { action: "cannot" })).body.code).toBe("invalid");
    const r = await answer(id, { action: "cannot", reason: "Neither page has a date." });
    expect(r.status).toBe(200);
    expect(await headCommit(vaultDir())).toEqual(before);
    expect(getReviewItem(vaultDir(), id)).toMatchObject({ status: "open", resolution: null, assistant: { answer: "cannot", reason: "Neither page has a date." }, peopleAt: expect.any(String) });
    expect(itemsForPeople(vaultDir(), new Date()).map((i) => i.id)).toEqual([id]);

    // It said so once: from here on only a person answers.
    for (const action of [{ action: "pick", candidate: 1 }, { action: "new", text: "The blue widget costs 11 EUR." }, { action: "dismiss" }, { action: "cannot" }]) {
      const again = await answer(id, { ...action, ...WHY });
      expect([action.action, again.status, again.body.code]).toEqual([action.action, 409, "not_sent"]);
    }
    expect(await headCommit(vaultDir())).toEqual(before);
    expect(getReviewItem(vaultDir(), id)).toMatchObject({ status: "open", assistant: { answer: "cannot", reason: "Neither page has a date." } });
    expect((await answer(id, { action: "pick", candidate: 1, confirm: true })).status).toBe(200);
  });

  it("may not put an item off, nor answer one a person put off", async () => {
    await seed();
    const id = raise();
    expect((await answer(id, { action: "later", ...WHY })).body.code).toBe("invalid");
    expect((await answer(id, { action: "later", confirm: true })).status).toBe(200);
    expect((await answer(id, { action: "dismiss", ...WHY })).body.code).toBe("person_verified");
  });
});

describe("with confirm: true, as before", () => {
  it("is the owner's verification through the assistant, with no reason, no source and no item sent", async () => {
    await seed({ verified: { at: SENT_AT, by: "owner" }, status: "verified" });
    const id = raise(false);
    const r = await answer(id, { action: "pick", candidate: 1, confirm: true });
    expect(r.status).toBe(200);
    const settled = await claimOn("concepts/pricing.md", A.id);
    expect(settled).toMatchObject({ text: B.text, verified: { by: "owner", via: "assistant" } });
    expect(settled?.evidence.at(-1)).toMatchObject({ kind: "human-verification", note: `verified by owner via assistant from review ${id}` });
    expect(await checkedBy("concepts/pricing.md")).toBe("human");
    expect(getReviewItem(vaultDir(), id)).toMatchObject({ resolution: { by: "owner", via: "assistant" }, assistant: null });
    expect(getReviewItem(vaultDir(), id)?.resolution).not.toHaveProperty("source");
  });

  it("closes, puts off and refuses as it did; cannot is no person's answer", async () => {
    await seed();
    const id = raise();
    expect((await answer(id, { action: "cannot", reason: "x", confirm: true })).body.code).toBe("invalid");
    expect((await answer(id, { action: "later", confirm: true })).body.item.status).toBe("later");
    const done = await answer(id, { action: "dismiss", reason: "Both are fine.", confirm: true });
    expect(done.body.item).toMatchObject({ status: "resolved", resolution: { action: "dismiss", by: "owner", via: "assistant", note: "Both are fine." }, assistant: null });
    expect((await answer(id, { action: "dismiss", confirm: true })).body.code).toBe("already_resolved");
  });

  it("opens again what the night closed as no contradiction, for a person alone", async () => {
    await seed();
    const id = raise();
    const night = { action: "dismiss", by: "auto", settled: "both-hold" } as const;
    settleReviewItem(vaultDir(), id, "resolved", night);
    expect(await answer(id, { action: "reopen", ...WHY })).toMatchObject({ status: 403, body: { code: "invalid" } });
    expect(getReviewItem(vaultDir(), id)).toMatchObject({ status: "resolved", resolution: night });
    expect(await answer(id, { action: "reopen", confirm: true })).toMatchObject({ status: 200, body: { item: { status: "open", resolution: { by: "owner", via: "assistant" } } } });
    settleReviewItem(vaultDir(), id, "resolved", night);
    owner.person = true;
    expect(await answer(id, { action: "reopen" })).toMatchObject({ status: 200, body: { item: { status: "open", resolution: { by: "owner" } }, commit: null } });
  });

  it("a person in the app answers any item, sent or not, with no reason", async () => {
    await seed({ verified: { at: SENT_AT, by: "owner" }, status: "verified" });
    owner.person = true;
    const id = raise();
    const res = await resolvePOST(
      new Request(`http://clawbox.local/setup-api/prime-radiant/review/${id}/resolve`, { method: "POST", body: JSON.stringify({ action: "pick", candidate: 1 }), headers: { "content-type": "application/json", origin: "http://clawbox.local" } }),
      { params: Promise.resolve({ id }) },
    );
    expect(res.status).toBe(200);
    expect(await claimOn("concepts/pricing.md", A.id)).toMatchObject({ verified: { by: "owner" } });
  });
});

describe("GET review?ids=", () => {
  const list = async (query: string) => {
    const res = await reviewGET(new Request(`http://clawbox.local/setup-api/prime-radiant/review?${query}`));
    return { status: res.status, body: await res.json() };
  };
  it("answers those items alone, with what the assistant was given and answered", async () => {
    await seed();
    const first = raise();
    const second = raise(false);
    expect((await list("")).body.total).toBe(2);
    await answer(first, { action: "cannot", reason: "Neither page has a date." });
    expect((await list(`ids=${first}`)).body).toMatchObject({ total: 1, items: [{ id: first, sentAt: SENT_AT, assistant: { answer: "cannot" } }] });
    expect((await list(`ids=${first},${second}`)).body.total).toBe(2);
    expect((await list("ids=rev-nothing")).status).toBe(400);
  });
});
