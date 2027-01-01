/**
 * The assistant's OWN answer to a review item the night put to it: the MCP
 * bearer with no `confirm` on `POST review/<id>/resolve`, over a real vault.
 * It needs a reason and a source, is stamped as the assistant's and is refused
 * for an item that was never sent — but for a dismissal, one or up to 50 at
 * once — or that is a person's; `cannot` leaves the item open, for people. With `confirm: true` everything is as it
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
import { POST as dismissPOST } from "@/app/setup-api/prime-radiant/review/dismiss/route";
import { POST as resolvePOST } from "@/app/setup-api/prime-radiant/review/[id]/resolve/route";
import { headCommit } from "@/lib/prime-radiant/git";
import { pageHistory } from "@/lib/prime-radiant/history";
import { vaultDir } from "@/lib/prime-radiant/paths";
import { addReviewItem, closeItemsForRetired, getReviewItem, itemsForPeople, markSentToAssistant, settleReviewItem } from "@/lib/prime-radiant/review-store";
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

/** Several at once, as the assistant's tool sends them. */
async function dismissAll(items: unknown, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const res = await dismissPOST(
    new Request("http://clawbox.local/setup-api/prime-radiant/review/dismiss", {
      method: "POST",
      body: JSON.stringify({ items, ...extra }),
      headers: { "content-type": "application/json", authorization: "Bearer test-assistant-bearer", ...headers },
    }),
  );
  return { status: res.status, body: (await res.json()) as { code?: string; results: Array<{ id: string; ok: boolean; code?: string; error?: string }> } };
}

/** A made-up item of its own about the stove, whose facts nobody verified. */
function about(slug: string, sent = false): string {
  const { item } = addReviewItem(vaultDir(), { kind: "contradiction", claimId: null, pages: [], candidates: [{ text: `Order ${slug} was sent in May.`, page: null, evidence: [] }, { text: `Order ${slug}-B was sent in June.`, page: null, evidence: [] }], evidence: [{ kind: "judge", verdict: "contradiction", source: "flash" }] });
  if (sent) markSentToAssistant(vaultDir(), [item.id], SENT_AT);
  return item.id;
}
const itemOf = (id: string) => getReviewItem(vaultDir(), id);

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
    for (const action of [{ action: "pick", candidate: 1 }, { action: "new", text: "The blue widget costs 11 EUR." }, { action: "cannot" }]) {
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

describe("the assistant dismisses what is no conflict", () => {
  it("also an item that was never put to it, under its own name, with no commit", async () => {
    await seed();
    const id = raise(false);
    const before = await headCommit(vaultDir());
    // Nothing in the body makes it a person's.
    const r = await answer(id, { action: "dismiss", ...WHY, by: "owner", via: "assistant", person: true, confirm: "true" });
    expect(r).toMatchObject({ status: 200, body: { commit: null, retired: [] } });
    const item = itemOf(id);
    expect(item).toMatchObject({ status: "resolved", resolvedAt: expect.any(String), sentAt: null, assistant: { answer: "settled", ...WHY } });
    expect(item?.resolution).toEqual({ action: "dismiss", by: "assistant", note: WHY.reason, source: WHY.source });
    expect(await headCommit(vaultDir())).toEqual(before);
    expect((await answer(id, { action: "dismiss", ...WHY })).body.code).toBe("already_resolved");
  });

  it("needs a reason and a source there too, and no claim or page a person verified", async () => {
    await seed({}, { verified: { at: SENT_AT, by: "owner" }, status: "verified" });
    const id = about("A-17");
    const was = itemOf(id);
    expect((await answer(id, { action: "dismiss", source: WHY.source })).body).toMatchObject({ code: "invalid", error: expect.stringMatching(/reason/) });
    expect((await answer(id, { action: "dismiss", reason: WHY.reason })).body).toMatchObject({ code: "invalid", error: expect.stringMatching(/source/) });
    expect(itemOf(id)).toEqual(was);
    const verified = raise(false);
    const before = itemOf(verified);
    expect(await answer(verified, { action: "dismiss", ...WHY })).toMatchObject({ status: 409, body: { code: "person_verified", error: expect.stringMatching(/verified a side/) } });
    expect(itemOf(verified)).toEqual(before);
  });

  it("many at once: each refusal leaves its item as it was and stops no other", async () => {
    await seed({ verified: { at: SENT_AT, by: "owner" }, status: "verified" });
    const good = [about("A-1"), about("A-2", true), about("A-3")];
    const verified = raise(false);
    const [putOff, reopened, mute, unproven, cannot] = ["B-1", "B-2", "B-3", "B-4", "B-5"].map((s) => about(s));
    const [dismissed, auto] = [about("C-1"), about("C-2")];
    expect((await answer(putOff, { action: "later", confirm: true })).status).toBe(200);
    expect((await answer(dismissed, { action: "dismiss", confirm: true })).status).toBe(200);
    settleReviewItem(vaultDir(), auto, "resolved", { action: "dismiss", by: "auto", settled: "both-hold" });
    settleReviewItem(vaultDir(), reopened, "resolved", { action: "dismiss", by: "auto", settled: "both-hold" });
    expect((await answer(reopened, { action: "reopen", confirm: true })).status).toBe(200);
    markSentToAssistant(vaultDir(), [cannot], SENT_AT);
    expect((await answer(cannot, { action: "cannot", reason: "No date on either." })).status).toBe(200);

    const refused = [
      [verified, "person_verified", /verified a side/],
      [putOff, "person_verified", /put this item off/],
      [reopened, "person_verified", /opened it again/],
      [cannot, "not_sent", /cannot settle/],
      [dismissed, "already_resolved", /already resolved/],
      [auto, "already_resolved", /already resolved/],
    ] as const;
    const was = new Map([...refused.map(([id]) => id), mute, unproven].map((id) => [id, itemOf(id)]));
    const before = await headCommit(vaultDir());
    const why = (id: string) => ({ id, reason: `Two orders: ${id}.`, source: `order ${id}, line 1` });
    const r = await dismissAll(
      [why(good[0]), ...refused.map(([id]) => why(id)), { id: mute, source: "x" }, why(good[1]), { id: unproven, reason: "x", source: 7 }, why("rev-00000000ffff"), why("../etc"), null, why(good[2]), why(good[0])],
      { confirm: true, by: "owner" },
    );
    expect(r.status).toBe(200);
    expect(r.body.results.map((x) => [x.id, x.ok, x.code])).toEqual([
      [good[0], true, undefined],
      ...refused.map(([id, code]) => [id, false, code]),
      [mute, false, "invalid"],
      [good[1], true, undefined],
      [unproven, false, "invalid"],
      ["rev-00000000ffff", false, "not_found"],
      ["../etc", false, "not_found"],
      ["", false, "not_found"],
      [good[2], true, undefined],
      [good[0], false, "already_resolved"],
    ]);
    for (const [id, , says] of refused) expect(r.body.results.find((x) => x.id === id)?.error).toMatch(says);
    for (const [id, item] of was) expect(itemOf(id)).toEqual(item);
    for (const id of good) {
      expect(itemOf(id)?.resolution).toEqual({ action: "dismiss", by: "assistant", note: why(id).reason, source: why(id).source });
      expect(itemOf(id)).toMatchObject({ status: "resolved", assistant: { answer: "settled", reason: why(id).reason, source: why(id).source } });
    }
    expect(await headCommit(vaultDir())).toEqual(before);
  });

  it("takes 1 to 50 items, from the assistant alone", async () => {
    await seed();
    const ids = Array.from({ length: 51 }, (_, i) => about(`D-${i}`));
    const items = ids.map((id) => ({ id, ...WHY }));
    for (const bad of [[], items, undefined, "x"]) expect(await dismissAll(bad)).toMatchObject({ status: 400, body: { code: "invalid" } });
    expect((await dismissAll(items.slice(0, 2), {}, { authorization: "Bearer other" })).body.code).toBe("owner_only");
    expect((await dismissAll(items.slice(0, 2), {}, { origin: "http://elsewhere.example" })).body.code).toBe("cross_origin");
    owner.person = true;
    expect(await dismissAll(items.slice(0, 2))).toMatchObject({ status: 403, body: { code: "assistant_only" } });
    owner.person = false;
    expect(ids.every((id) => itemOf(id)?.status === "open")).toBe(true);
    const long = items.slice(0, 50).map(({ id }) => ({ id, reason: "\u0444".repeat(500), source: '"'.repeat(300) }));
    expect((await dismissAll(long)).body.results.filter((x) => x.ok)).toHaveLength(50);
    expect(itemOf(ids[50])?.status).toBe("open");
  });
});

describe("a dismissal of the assistant's is opened again", () => {
  it("by the assistant, with a reason: as it was, to be dismissed or sent like any other", async () => {
    await seed();
    for (const id of [raise(false), about("E-1", true)]) {
      const was = itemOf(id);
      await answer(id, { action: "dismiss", ...WHY });
      const closed = itemOf(id);
      expect(await answer(id, { action: "reopen" })).toMatchObject({ status: 400, body: { code: "invalid", error: expect.stringMatching(/reason/) } });
      expect(itemOf(id)).toEqual(closed);
      const r = await answer(id, { action: "reopen", reason: "It is the same order after all." });
      expect(r).toMatchObject({ status: 200, body: { commit: null } });
      // As it was; its reason is kept as its answer.
      expect(itemOf(id)).toEqual({ ...was, assistant: { answer: "reopened", reason: "It is the same order after all.", at: expect.any(String) } });
      expect((await answer(id, { action: "reopen", reason: "Again." })).status).toBe(403);
      expect((await dismissAll([{ id, ...WHY }])).body.results).toEqual([{ id, ok: true }]);
    }
  });

  it.each([["in the app", true, {}, { by: "owner" }], ["through the assistant", false, { confirm: true }, { by: "owner", via: "assistant" }]])("by the owner %s: open as it was, and only people close it then", async (_how, person, extra, who) => {
    await seed();
    const id = raise();
    const was = itemOf(id);
    await answer(id, { action: "dismiss", ...WHY });
    owner.person = person;
    expect((await answer(id, { action: "reopen", ...extra })).status).toBe(200);
    owner.person = false;
    const open = itemOf(id);
    expect(open).toEqual({
      ...was,
      evidence: [{ kind: "settle-undone" }, ...(was?.evidence ?? [])],
      resolution: { action: "later", ...who, note: expect.stringContaining(`the assistant's own answer was taken back (${WHY.reason}; source: ${WHY.source})`) },
    });
    for (const action of [{ action: "dismiss" }, { action: "pick", candidate: 1 }, { action: "cannot" }]) {
      expect((await answer(id, { ...action, ...WHY })).body).toMatchObject({ code: "person_verified", error: expect.stringMatching(/opened it again/) });
    }
    expect((await dismissAll([{ id, ...WHY }])).body.results).toMatchObject([{ id, ok: false, code: "person_verified" }]);
    expect((await answer(id, { action: "reopen", ...WHY })).status).toBe(403);
    expect(itemOf(id)).toEqual(open);
    owner.person = true;
    expect((await answer(id, { action: "dismiss" })).body.item).toMatchObject({ status: "resolved", resolution: { by: "owner" } });
  });

  it("by the owner, a moment after the assistant took it back itself: a person's all the same", async () => {
    await seed();
    const id = raise();
    await answer(id, { action: "dismiss", ...WHY });
    await answer(id, { action: "reopen", reason: "I misread it." });
    owner.person = true;
    expect((await answer(id, { action: "reopen" })).status).toBe(200);
    const open = itemOf(id);
    expect(open).toMatchObject({ status: "open", assistant: null, resolution: { action: "later", by: "owner" }, evidence: [{ kind: "settle-undone" }, ...(open?.evidence.slice(1) ?? [])] });
    // A second tab: nothing more to do.
    expect((await answer(id, { action: "reopen" })).status).toBe(200);
    expect(itemOf(id)).toEqual(open);
    owner.person = false;
    expect((await dismissAll([{ id, ...WHY }])).body.results).toMatchObject([{ id, ok: false, code: "person_verified" }]);
  });

  it("without the reason and source it never had", async () => {
    const id = about("G-1");
    settleReviewItem(vaultDir(), id, "resolved", { action: "dismiss", by: "assistant" }, SENT_AT);
    owner.person = true;
    expect((await answer(id, { action: "reopen" })).status).toBe(200);
    expect(itemOf(id)?.resolution?.note).toMatch(/the assistant's own answer was taken back$/);
  });

  it("but not once its fact was retired after the dismissal", async () => {
    await seed();
    const id = raise(false);
    await answer(id, { action: "dismiss", ...WHY });
    const { item: other } = addReviewItem(vaultDir(), { kind: "contradiction", claimId: B.id, pages: ["concepts/catalogue.md"], candidates: [{ text: B.text, page: "concepts/catalogue.md", claimId: B.id, evidence: [] }, { text: A.text, page: "concepts/pricing.md", claimId: A.id, evidence: [] }] });
    owner.person = true;
    expect((await answer(other.id, { action: "pick", candidate: 0 })).body).toMatchObject({ retired: [A.id] });
    const was = itemOf(id);
    for (const person of [true, false]) {
      owner.person = person;
      expect(await answer(id, { action: "reopen", ...WHY })).toMatchObject({ status: 409, body: { error: expect.stringMatching(/is gone/) } });
      expect(itemOf(id)).toEqual(was);
    }
  });

  it("but not a person's dismissal, nor one about a fact that is gone", async () => {
    await seed();
    const [mine, told, gone] = [about("F-1"), about("F-2"), raise(false)];
    owner.person = true;
    await answer(mine, { action: "dismiss" });
    owner.person = false;
    await answer(told, { action: "dismiss", confirm: true });
    closeItemsForRetired(vaultDir(), [A.id], "assistant");
    for (const id of [mine, told, gone]) {
      const was = itemOf(id);
      expect(was?.status).toBe("resolved");
      expect((await answer(id, { action: "reopen", ...WHY })).status).toBe(403);
      owner.person = true;
      expect(await answer(id, { action: "reopen" })).toMatchObject({ status: 409, body: { code: "invalid" } });
      owner.person = false;
      expect(itemOf(id)).toEqual(was);
    }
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
