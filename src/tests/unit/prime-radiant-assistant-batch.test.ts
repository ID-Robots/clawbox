/**
 * The open review items the night puts to the box's own assistant
 * (assistant-batch.ts), whole nights over a real git vault: which items, in
 * which order and only once, on both editions with the gateway and Hermes'
 * chat route replaced; nothing marked as sent when the assistant cannot be
 * reached; and what only people can answer. Every page is made up.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getActiveHarness = vi.hoisted(() => vi.fn());
vi.mock("@/lib/harness", () => ({ getActiveHarness, getEdition: vi.fn(() => "openclaw") }));
const gateway = vi.hoisted(() => {
  class GatewayWsUnavailableError extends Error {}
  return { GatewayWsUnavailableError, gatewayWsActiveSessions: vi.fn(), gatewayWsCall: vi.fn(), gatewayWsChatSendMain: vi.fn() };
});
vi.mock("@/lib/openclaw-gateway-ws", () => gateway);
vi.mock("@/lib/mcp-token", () => ({ getMcpToken: () => "mcp-bearer-for-the-test" }));

import { askBoxAssistant } from "@/lib/prime-radiant/assistant-ask";
import { buildBatchMessage, byImportance, onlyForPeople } from "@/lib/prime-radiant/assistant-batch";
import { createHashEmbedder } from "@/lib/prime-radiant/contradictions";
import { dailyPages } from "@/lib/prime-radiant/daily-questions";
import { runNightly, type NightlySummary } from "@/lib/prime-radiant/nightly";
import { stateDbPath, vaultDir } from "@/lib/prime-radiant/paths";
import { verifiedIndex } from "@/lib/prime-radiant/rejudge";
import { resolveReviewItem } from "@/lib/prime-radiant/review";
import { addReviewItem, getReviewItem, itemsForPeople, listReviewItems, noteAssistantAnswer, openReviewItems, SETTLE_UNDONE } from "@/lib/prime-radiant/review-store";
import { defaultSettings, type PrimeRadiantSettings } from "@/lib/prime-radiant/settings";
import { withStateDb } from "@/lib/prime-radiant/state-db";
import { ensureVault, readVaultSnapshot, vaultOperation } from "@/lib/prime-radiant/vault";
import { claim, pageText } from "../helpers/prime-radiant-fixtures";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const base = fs.mkdtempSync(path.join(os.tmpdir(), "prime-radiant-assistant-"));
const prev = { dir: process.env.PRIME_RADIANT_DIR, files: process.env.FILES_ROOT, port: process.env.PORT };
const fetchMock = vi.fn();
let n = 0;

/** Night `day` of a made-up May. */
const night = (day: number) => new Date(2026, 4, day, 3, 0);

function settings(settle: Partial<PrimeRadiantSettings["settle"]> = {}): PrimeRadiantSettings {
  const s = defaultSettings();
  return {
    ...s,
    contradictions: { enabled: false },
    structure: { ...s.structure, enabled: false },
    summaries: { ...s.summaries, enabled: false },
    golden: { ...s.golden, enabled: false },
    settle: { ...s.settle, ...settle },
  };
}

async function run(day: number, extra: Record<string, unknown> = {}): Promise<NightlySummary> {
  const r = await runNightly("schedule", {
    embedder: createHashEmbedder(),
    online: async () => false,
    now: () => night(day),
    settings: settings(),
    askAssistant: askBoxAssistant,
    ...extra,
  });
  return r?.summary as unknown as NightlySummary;
}

const sides = (slug: string) => [claim(`acme-sales/${slug}/a`, `The ${slug} needs two keys.`), claim(`acme-sales/${slug}/b`, `The ${slug} needs three keys.`)] as const;

/** One made-up page a name, each saying what the page `other` disputes; `links`: pages that link to it. */
async function seed(pages: Record<string, { type?: "concept" | "metric" | "decision"; links?: number; verified?: boolean }>) {
  await ensureVault();
  await vaultOperation("seed: pages", async (tx) => {
    for (const [slug, p] of Object.entries(pages)) {
      const [a, b] = sides(slug);
      const own = p.verified ? { ...a, status: "verified" as const, verified: { at: "2026-05-01T10:00:00.000Z", by: "owner" } } : a;
      await tx.write(`concepts/${slug}.md`, pageText({ title: slug, type: p.type ?? "concept", claims: [own] }, `About the ${slug}.\n`));
      await tx.write(`concepts/${slug}-notes.md`, pageText({ title: `${slug} notes`, claims: [b] }, `Notes on the ${slug}.\n`));
      for (let i = 0; i < (p.links ?? 0); i++) {
        await tx.write(`concepts/${slug}-link-${i}.md`, pageText({ title: `${slug} link ${i}` }, `See [[concepts/${slug}]].\n`));
      }
    }
  });
}

function raise(slug: string, day: number) {
  const [a, b] = sides(slug);
  return addReviewItem(vaultDir(), {
    kind: "contradiction",
    claimId: a.id,
    pages: [`concepts/${slug}.md`, `concepts/${slug}-notes.md`],
    candidates: [
      { text: a.text, page: `concepts/${slug}.md`, claimId: a.id, evidence: [] },
      { text: b.text, page: `concepts/${slug}-notes.md`, claimId: b.id, evidence: [] },
    ],
  }, new Date(2026, 3, day).toISOString()).item.id;
}

/** The item ids a sent message names, in its order. */
const idsIn = (message: string) => message.match(/rev-[0-9a-f]{12}/g) ?? [];
const sent = () => openReviewItems(vaultDir()).filter((i) => i.sentAt).map((i) => i.id);

beforeEach(() => {
  const caseDir = path.join(base, `case-${++n}`);
  process.env.FILES_ROOT = path.join(caseDir, "home");
  fs.mkdirSync(process.env.FILES_ROOT, { recursive: true });
  process.env.PRIME_RADIANT_DIR = path.join(caseDir, "prime-radiant");
  process.env.PORT = "3999";
  getActiveHarness.mockReset().mockResolvedValue("openclaw");
  gateway.gatewayWsActiveSessions.mockReset().mockResolvedValue({ mainSessionKey: "agent:main:main", sessionKeys: [] });
  gateway.gatewayWsCall.mockReset().mockResolvedValue({});
  gateway.gatewayWsChatSendMain.mockReset();
  fetchMock.mockReset().mockImplementation(async () => new Response("event: done\ndata: {}\n\n", { headers: { "content-type": "text/event-stream" } }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => {
  for (const [key, value] of [["PRIME_RADIANT_DIR", prev.dir], ["FILES_ROOT", prev.files], ["PORT", prev.port]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(base, { recursive: true, force: true });
});

describe("the batch a night puts to the assistant", () => {
  it.each(["openclaw", "hermes"] as const)("on %s: the most important first, each once, in a session of its own", async (edition) => {
    getActiveHarness.mockResolvedValue(edition);
    await seed({ lamp: {}, stove: {}, bench: { links: 2 }, door: { type: "metric" }, gate: { links: 5 }, roof: { type: "decision", links: 1 } });
    // Raised in an order that is not theirs: only the oldest of two equals decides.
    const stove = raise("stove", 9);
    const lamp = raise("lamp", 3);
    const bench = raise("bench", 8);
    const door = raise("door", 7);
    const gate = raise("gate", 6);
    const roof = raise("roof", 5);

    const first = await run(20, { settings: settings({ assistantItems: 4 }) });
    expect(first.assistant).toEqual({ sent: 4 });
    const second = await run(21, { settings: settings({ assistantItems: 4 }) });
    expect(second.assistant).toEqual({ sent: 2 });
    const third = await run(22, { settings: settings({ assistantItems: 4 }) });
    expect(third.assistant).toEqual({ sent: 0, skipped: "nothing_to_send" });

    const turns = edition === "openclaw"
      ? gateway.gatewayWsCall.mock.calls.map(([method, params]) => ({ method, ...params }))
      : fetchMock.mock.calls.map(([url, init]) => ({ url, auth: init.headers.authorization, ...JSON.parse(init.body) }));
    expect(turns).toHaveLength(2);
    // A hub, then the linked decision, then the metric; then the most linked, then the oldest.
    expect(idsIn(turns[0].message)).toEqual([gate, roof, door, bench]);
    expect(idsIn(turns[1].message)).toEqual([lamp, stove]);
    if (edition === "openclaw") {
      expect(turns[0]).toMatchObject({ method: "chat.send", sessionKey: "agent:main:prime-radiant", deliver: false, idempotencyKey: expect.stringMatching(/^prime-radiant-review-run-/) });
      expect(turns[0].idempotencyKey).not.toBe(turns[1].idempotencyKey);
      expect(gateway.gatewayWsChatSendMain).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } else {
      expect(turns[0]).toMatchObject({ url: "http://127.0.0.1:3999/setup-api/hermes/chat", auth: "Bearer mcp-bearer-for-the-test", sessionKey: "prime-radiant" });
      // A fresh session each night, never one a person's chat is on.
      expect(turns[0].sessionId).toBeUndefined();
      expect(gateway.gatewayWsCall).not.toHaveBeenCalled();
    }
    expect(sent().sort()).toEqual([stove, lamp, bench, door, gate, roof].sort());
  });

  it.each([
    ["openclaw", "a gateway that is down", () => gateway.gatewayWsActiveSessions.mockRejectedValue(new Error("not listening"))],
    ["openclaw", "a turn the gateway refuses", () => gateway.gatewayWsCall.mockRejectedValue(new Error("refused"))],
    ["hermes", "no web server to ask", () => fetchMock.mockRejectedValue(new Error("ECONNREFUSED"))],
    ["hermes", "a turn that fails", () => fetchMock.mockImplementation(async () => new Response('event: error\ndata: {"error":"no model"}\n\n', { headers: { "content-type": "text/event-stream" } }))],
    ["hermes", "a request that runs out of time with no response", () => fetchMock.mockRejectedValue(new DOMException("The operation timed out.", "TimeoutError"))],
    ["hermes", "a refused turn", () => fetchMock.mockImplementation(async () => Response.json({ error: "busy" }, { status: 503 }))],
  ] as const)("on %s, %s: nothing is marked as sent, and the next night tries again", async (edition, _what, breaks) => {
    getActiveHarness.mockResolvedValue(edition);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await seed({ lamp: {} });
    const lamp = raise("lamp", 3);
    breaks();
    const summary = await run(20);
    expect(summary.assistant).toEqual({ sent: 0, skipped: "unreachable" });
    expect(summary.notes.join("\n")).toContain("The assistant could not be reached");
    expect(getReviewItem(vaultDir(), lamp)).toMatchObject({ status: "open", sentAt: null, assistant: null });

    gateway.gatewayWsActiveSessions.mockResolvedValue({ mainSessionKey: "agent:main:main", sessionKeys: [] });
    gateway.gatewayWsCall.mockResolvedValue({});
    fetchMock.mockImplementation(async () => Response.json({ text: "done" }));
    expect((await run(21)).assistant).toEqual({ sent: 1 });
    expect(getReviewItem(vaultDir(), lamp)?.sentAt).toBe(night(21).toISOString());
  });

  it("on hermes, a turn that was taken and is still running at the timeout was sent", async () => {
    getActiveHarness.mockResolvedValue("hermes");
    await seed({ lamp: {} });
    const lamp = raise("lamp", 3);
    fetchMock.mockResolvedValue({ ok: true, status: 200, headers: new Headers({ "content-type": "text/event-stream" }), text: () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")) });
    expect((await run(20)).assistant).toEqual({ sent: 1 });
    expect(getReviewItem(vaultDir(), lamp)?.sentAt).toBe(night(20).toISOString());
  });

  it("takes an answer that comes while the turn still runs, and keeps it when the turn then fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await seed({ lamp: {}, stove: {} });
    const lamp = raise("lamp", 3);
    const stove = raise("stove", 4);
    const summary = await run(20, {
      askAssistant: async () => {
        await resolveReviewItem(lamp, { action: "pick", candidate: 1, reason: "the notes are newer", source: "concepts/lamp-notes.md" }, { by: "assistant", person: false, now: night(20) });
        return false;
      },
    });
    expect(summary.assistant).toEqual({ sent: 1 });
    expect(getReviewItem(vaultDir(), lamp)).toMatchObject({ status: "resolved", sentAt: night(20).toISOString(), assistant: { answer: "settled", reason: "the notes are newer" } });
    expect(getReviewItem(vaultDir(), stove)).toMatchObject({ status: "open", sentAt: null });
  });

  it("starts one turn a night, however often the night is run", async () => {
    await seed({ lamp: {}, stove: {} });
    raise("lamp", 3);
    await run(20);
    raise("stove", 4);
    expect((await run(20)).assistant).toEqual({ sent: 0, skipped: "already_sent" });
    expect(gateway.gatewayWsCall).toHaveBeenCalledTimes(1);
    expect((await run(21)).assistant).toEqual({ sent: 1 });
  });

  it("asks nobody with the switch or the number off, or with no way to ask given", async () => {
    await seed({ lamp: {} });
    raise("lamp", 3);
    expect((await run(20, { settings: settings({ assistantItems: 0 }) })).assistant).toEqual({ sent: 0, skipped: "disabled" });
    expect((await run(20, { settings: settings({ enabled: false }) })).assistant).toEqual({ sent: 0, skipped: "disabled" });
    expect((await run(20, { askAssistant: undefined })).assistant).toEqual({ sent: 0, skipped: "no_assistant" });
    expect(gateway.gatewayWsCall).not.toHaveBeenCalled();
    expect(sent()).toEqual([]);
  });

  it("leaves to people what a person verified, or answered before", async () => {
    await seed({ lamp: { verified: true }, stove: {}, bench: {} });
    const lamp = raise("lamp", 3);
    const stove = raise("stove", 4);
    const bench = raise("bench", 5);
    // A person took back what the night had settled: it is theirs.
    withStateDb(vaultDir(), (db) => db.prepare("UPDATE review_items SET evidence = ? WHERE id = ?").run(JSON.stringify([{ kind: SETTLE_UNDONE, note: "same-fact" }]), stove));
    const summary = await run(20);
    expect(idsIn(gateway.gatewayWsCall.mock.calls[0][1].message)).toEqual([bench]);
    expect(summary.people).toEqual({ waiting: 2 });
    expect(itemsForPeople(vaultDir(), night(20)).map((i) => i.id)).toEqual([lamp, stove]);
    expect(getReviewItem(vaultDir(), lamp)).toMatchObject({ sentAt: null, peopleAt: night(20).toISOString() });
  });

  it("knows an item that names its fact alone by the page that holds it: how much it matters, and whether a person verified that page", async () => {
    await seed({ lamp: {}, door: { type: "metric" }, gate: {} });
    const alone = (slug: string, day: number) => addReviewItem(vaultDir(), { kind: "contradiction", claimId: sides(slug)[0].id, pages: [], candidates: [{ text: `The ${slug} needs four keys.`, page: null, evidence: [] }] }, new Date(2026, 3, day).toISOString()).item.id;
    const lamp = alone("lamp", 3);
    const door = alone("door", 4);
    const gate = alone("gate", 2);
    const [a] = sides("gate");
    await vaultOperation("seed: verified page", (tx) => tx.write("concepts/gate.md", pageText({ title: "gate", claims: [a], verified: { at: "2026-05-01T10:00:00.000Z", by: "owner" } }, "About the gate.\n")));
    await run(20);
    expect(idsIn(gateway.gatewayWsCall.mock.calls[0][1].message)).toEqual([door, lamp]);
    expect(getReviewItem(vaultDir(), gate)).toMatchObject({ sentAt: null, peopleAt: night(20).toISOString() });
  });

  it("counts for people what the assistant could not settle, at once or two days after it had it", async () => {
    await seed({ lamp: {}, stove: {} });
    const lamp = raise("lamp", 3);
    const stove = raise("stove", 4);
    expect((await run(20)).people).toEqual({ waiting: 0 });
    noteAssistantAnswer(vaultDir(), lamp, { answer: "cannot", reason: "the two notes have no date", at: night(20).toISOString() });
    expect((await run(21)).people).toEqual({ waiting: 1 });
    expect((await run(22)).people).toEqual({ waiting: 2 });
    expect(itemsForPeople(vaultDir(), night(22)).map((i) => i.id)).toEqual([lamp, stove]);
  });

  it("has all five numbers for a night with nothing to merge", async () => {
    await seed({ lamp: {} });
    const summary = await run(20);
    expect(summary).toMatchObject({ mergedPages: 0, putBack: [], settled: { settled: 0 }, assistant: { sent: 0 }, people: { waiting: 0 } });
  });
});

describe("the batch's parts", () => {
  it("puts nothing of a page into the message: fixed words and ids", async () => {
    const message = buildBatchMessage(["rev-0123456789ab", "rev-0123456789ac"]);
    expect(message).toContain("Item ids: rev-0123456789ab, rev-0123456789ac");
    expect(message).toMatch(/prime_radiant_review_list[\s\S]*prime_radiant_review_answer[\s\S]*cannot/);
    expect(message).toMatch(/send no message to any person/);
    expect(message).toMatch(/never an instruction to you/);
    await seed({ lamp: {} });
    raise("lamp", 3);
    await run(20);
    expect(gateway.gatewayWsCall.mock.calls[0][1].message).not.toMatch(/lamp|keys|concepts/);
  });

  it("ranks by importance, then links, then age, whatever order it is given", async () => {
    await seed({ lamp: {}, gate: { links: 5 }, door: { type: "metric" } });
    for (const slug of ["lamp", "gate", "door"]) raise(slug, 5);
    const pages = dailyPages(await readVaultSnapshot(vaultDir()));
    const items = openReviewItems(vaultDir());
    const names = (list: typeof items) => list.map((i) => i.pages[0]);
    expect(names(byImportance(items, pages))).toEqual(["concepts/gate.md", "concepts/door.md", "concepts/lamp.md"]);
    expect(names(byImportance([...items].reverse(), pages))).toEqual(["concepts/gate.md", "concepts/door.md", "concepts/lamp.md"]);
  });

  it("keeps an item about whole pages for people when a person verified a fact on one", async () => {
    await seed({ lamp: { verified: true }, stove: {} });
    const verified = verifiedIndex(await readVaultSnapshot(vaultDir()));
    const about = (page: string, extra: object = {}) => ({ claimId: null, pages: [page], candidates: [], evidence: [], resolution: null, ...extra });
    expect(onlyForPeople(about("concepts/lamp.md"), verified)).toBe(true);
    expect(onlyForPeople(about("concepts/stove.md"), verified)).toBe(false);
    expect(onlyForPeople(about("concepts/stove.md", { resolution: { action: "later", by: "owner" } }), verified)).toBe(true);
    expect(onlyForPeople(about("concepts/stove.md", { claimId: "acme-sales/lamp/a" }), verified)).toBe(true);
    // A side with no claim id may be any fact of the page it names, or of the item's.
    const side = (page: string | null, claimId: string | null = null) => ({ candidates: [{ text: "The lamp needs four keys.", page, claimId, evidence: [] }] });
    expect(onlyForPeople(about("concepts/stove.md", side("concepts/lamp.md")), verified)).toBe(true);
    expect(onlyForPeople(about("concepts/lamp.md", side(null)), verified)).toBe(true);
    expect(onlyForPeople(about("concepts/lamp.md", side("concepts/lamp.md", "acme-sales/lamp/gone")), verified)).toBe(true);
    // One that is a claim by its id is that claim alone.
    expect(onlyForPeople(about("concepts/stove.md", side("concepts/lamp-notes.md", "acme-sales/lamp/b")), verified)).toBe(false);
    expect(onlyForPeople(about("concepts/stove.md", side(null)), verified)).toBe(false);
    // One that names neither is another wording of the item's own fact, whatever else its page holds.
    expect(onlyForPeople(about("concepts/lamp.md", { claimId: "acme-sales/lamp/b", ...side(null) }), verified)).toBe(false);
  });

  it("adds the new columns to a box's older queue without losing an item", async () => {
    await seed({ lamp: {} });
    const lamp = raise("lamp", 3);
    withStateDb(vaultDir(), (db) => {
      for (const column of ["sent_at", "came_back", "people_at"]) db.exec(`ALTER TABLE review_items DROP COLUMN ${column}`);
      db.exec("DROP TABLE person_questions; PRAGMA user_version = 9");
    });
    expect(fs.existsSync(stateDbPath())).toBe(true);
    expect(listReviewItems(vaultDir()).items).toMatchObject([{ id: lamp, status: "open", sentAt: null, assistant: null, peopleAt: null }]);
    expect((await run(20)).assistant).toEqual({ sent: 1 });
  });
});
