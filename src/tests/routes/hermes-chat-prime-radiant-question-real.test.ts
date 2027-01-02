/**
 * An open question's whole way to a person on Hermes, with nothing of Prime
 * Radiant replaced: the night's batch, the assistant's `cannot`, two days of
 * silence, then a person's turns through the chat route with their own session
 * cookie, over a real vault, settings file, config store, transcript and state
 * database. Only the clock and Hermes itself are the test's.
 */
import fs from "fs";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const box = vi.hoisted(() => {
  const root = `${process.env.TMPDIR || "/tmp"}/prime-radiant-hermes-${process.pid}`;
  Object.assign(process.env, { CLAWBOX_ROOT: root, CLAWBOX_USER: "maria", SESSION_SECRET: "test-session-secret-0123456789abcdef", HERMES_HOME: `${root}/hermes`, OPENCLAW_HOME: `${root}/home` });
  return { root };
});
/** The turns Hermes was opened with, and how the next one goes. */
const hermes = vi.hoisted(() => ({
  prompts: [] as Array<{ text: string; note?: string }>,
  run: null as null | (() => Promise<{ text: string; reasoning: string; status: string }>),
  clarifyPending: false,
}));

vi.mock("@/lib/hermes-dashboard-turn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-dashboard-turn")>()),
  openDashboardTurn: async (req: { text: string; note?: string; onPrompt?: () => void }) => ({
    sessionId: "20261111_100000_abcdef", model: "", provider: "",
    async run() {
      // As the real one: a message that answers a pending clarify is no prompt, and takes no note.
      hermes.prompts.push({ text: req.text, ...(req.note && !hermes.clarifyPending ? { note: req.note } : {}) });
      if (!hermes.clarifyPending) req.onPrompt?.();
      return hermes.run ? hermes.run() : { text: "Nothing today.", reasoning: "", status: "complete" };
    },
    close() {},
  }),
}));
vi.mock("@/lib/hermes-model-options", () => ({
  getModelOptions: async () => null,
  cachedModelOptions: () => null,
  readCurrentFromCli: async () => ({ provider: "", model: "", reasoning: "" }),
  isAllowedProvider: () => true,
  isPairAllowed: () => true,
  shouldEnforcePairing: () => false,
}));
vi.mock("@/lib/hermes-staff-profile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-staff-profile")>()),
  ensurePersonHermesProfile: async (username: string) => ({ profile: `clawbox-person-${username}`, home: `${box.root}/hermes/profiles/clawbox-person-${username}`, folder: `${box.root}/none` }),
  staffGuardLoaded: async () => true,
}));
vi.mock("@/lib/harness/hermes-turn-record", () => ({
  withHermesStateHome: (_home: unknown, fn: () => unknown) => fn(),
  readHermesTurn: async () => null,
  readHermesUsageMarks: async () => new Set<string>(),
  readHermesBillingProvider: async () => "",
}));
// A box with no Hermes command line: a turn the dashboard drops has nowhere else to go. Git is the real one.
vi.mock("child_process", async (importOriginal) => {
  const { EventEmitter } = await import("events");
  const real = await importOriginal<typeof import("child_process")>();
  return {
    ...real,
    spawn: (...args: Parameters<typeof real.spawn>) => {
      if (!/hermes/.test(args[0].split("/").pop() ?? "")) return real.spawn(...args);
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true, pid: undefined });
      setImmediate(() => child.emit("error", Object.assign(new Error("spawn hermes ENOENT"), { code: "ENOENT" })));
      return child;
    },
  };
});

import { POST } from "@/app/setup-api/hermes/chat/route";
import { createSessionCookie } from "@/lib/auth";
import { DESKTOP_OWN_TURN } from "@/lib/chat-scope";
import { deletePage, fileAsSaid, fileYes, MORNING, pageSays, rewordSide, setOutbound, twoOpenQuestions, TWO_DAYS_LATER } from "../helpers/prime-radiant-person-story";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const BOB = { username: "bob", createdAt: "2026-01-01T00:00:00.000Z", sv: "0123456789abcdef" };
const HOUR = 3_600_000;
const ONE = "## One question for the person in this conversation";
let sent = 0;

/** One message of a person's: what Hermes was told beside it, or undefined. */
async function turn(options: { who?: "maria" | "bob" | "agent"; chat?: string; turnId?: string } = {}): Promise<string | undefined> {
  const who = options.who ?? "maria";
  const identity = who === "bob" ? { u: "bob", sv: BOB.sv } : { u: "maria" };
  const before = hermes.prompts.length;
  const res = await POST(new Request("http://localhost/setup-api/hermes/chat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...(who === "agent" ? {} : { cookie: `clawbox_session=${encodeURIComponent(createSessionCookie(3_600, process.env.SESSION_SECRET ?? "", 0, identity))}` }),
    },
    body: JSON.stringify({ message: "What is on for today?", turnId: options.turnId ?? `turn-${++sent}`, ...(options.chat ? { sessionKey: options.chat } : {}) }),
  }));
  await res.text();
  expect(hermes.prompts.length).toBe(before + 1);
  expect(hermes.prompts.at(-1)?.text).toBe("What is on for today?");
  return hermes.prompts.at(-1)?.note;
}

beforeEach(() => {
  fs.rmSync(box.root, { recursive: true, force: true });
  fs.mkdirSync(path.join(box.root, "data"), { recursive: true });
  fs.writeFileSync(path.join(box.root, "data", "config.json"), JSON.stringify({ setup_complete: true, clawbox_users: [BOB], ui_language_by_user: { bob: "de" } }));
  vi.stubEnv("PRIME_RADIANT_DIR", path.join(box.root, "data", "prime-radiant"));
  vi.useFakeTimers({ toFake: ["Date"], now: MORNING });
  Object.assign(hermes, { prompts: [], run: null, clarifyPending: false });
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  fs.rmSync(box.root, { recursive: true, force: true });
});

describe("what the assistant could not settle, on Hermes", () => {
  it("is asked of the page's owner with the switch on, once that day over all their chats, and the one it left after two days", async () => {
    const { lamp } = await twoOpenQuestions("maria");
    // Off, as it is by default.
    expect(await turn()).toBeUndefined();
    setOutbound(true);
    // Not in a turn of the box's own, nor in one the desktop sent by itself.
    expect(await turn({ who: "agent" })).toBeUndefined();
    expect(await turn({ turnId: `${DESKTOP_OWN_TURN}0123` })).toBeUndefined();
    const asked = await turn();
    expect(asked).toContain(ONE);
    expect(asked).toContain(`Question: ${JSON.stringify("Still true? “The lamp needs two keys.” (The lamp)")}`);
    expect(asked).toContain(lamp);
    // The same day: nothing in another chat, nor again in this one (Hermes keeps the first note in the conversation).
    expect(await turn({ chat: "desktop-m1abc" })).toBeUndefined();
    expect(await turn()).toBeUndefined();
    expect(await turn({ who: "bob" })).toBeUndefined();
    // The next day the other one is still the assistant's; two days after it was sent it is a person's.
    vi.setSystemTime(MORNING.getTime() + 24 * HOUR);
    expect(await turn({ chat: "desktop-m1abc" })).toBeUndefined();
    vi.setSystemTime(TWO_DAYS_LATER);
    expect(await turn({ chat: "desktop-m1abc" })).toContain(`Question: ${JSON.stringify("Still true? “The stove needs two keys.” (The stove)")}`);
    setOutbound(false);
    for (const chat of ["desktop", "desktop-m1abc"]) expect(await turn({ chat })).toBeUndefined();
  });

  it("is asked of another user of the box in their own chat and language", async () => {
    await twoOpenQuestions("Bob");
    setOutbound(true);
    expect(await turn()).toBeUndefined();
    expect(await turn({ who: "bob" })).toContain("Stimmt das noch? „The lamp needs two keys.“ (The lamp)");
  });

  it("is never turned into the other side's once its page is gone: the later turn settles nothing, and that side's owner is asked", async () => {
    const { lamp } = await twoOpenQuestions("maria", "Bob");
    setOutbound(true);
    expect(await turn()).toContain(`"${lamp}", action pick, candidate 1, confirm true`);
    expect(await turn()).toBeUndefined();
    deletePage("lamp");
    // The first note is in the conversation still: it is told to be void.
    const later = await turn();
    expect(later).toContain(`(review item ${lamp}). The wiki has changed since`);
    expect(later).not.toMatch(/action pick|own_answer|confirm true/);
    expect(await turn({ chat: "desktop-m1abc" })).toBeUndefined();
    const bobs = await turn({ who: "bob" });
    expect(bobs).toContain("Stimmt das noch? „The lamp needs three keys.“ (Notes on the lamp)");
    expect(bobs).toContain(`"${lamp}", action pick, candidate 2, confirm true`);
    expect((await fileYes(lamp, 2)).item).toMatchObject({ status: "resolved", resolution: { by: "owner", via: "assistant" } });
    expect(await turn()).toBeUndefined();
    expect(await turn({ who: "bob" })).toBeUndefined();
  });

  it("is asked about the side that still stands once the other was reworded, with a yes that leaves the new words alone, and is not taken back on later turns", async () => {
    const { lamp } = await twoOpenQuestions("maria", "Bob");
    setOutbound(true);
    await rewordSide("lamp", false, "maria", "The lamp opens with one key.");
    expect(await turn()).toBeUndefined();
    // Its first turn fails; the next one asks the same.
    hermes.run = async () => { throw new Error("429 the model is busy"); };
    const bobs = [await turn({ who: "bob" })];
    hermes.run = null;
    bobs.push(await turn({ who: "bob" }));
    for (const told of bobs) {
      expect(told).toContain("Stimmt das noch? „The lamp needs three keys.“ (Notes on the lamp)");
      expect(told).toContain('"answers":[{"number":2,"text":"The lamp needs three keys."}]');
      expect(told).toContain(`- Yes: prime_radiant_claim_verify with id "acme-sales/lamp/b", page "concepts/lamp-notes.md", confirm true, then prime_radiant_review_resolve with id "${lamp}", action dismiss, confirm true.`);
      expect(told).not.toMatch(/two keys|one key|action pick|own_answer/);
    }
    // The note is in the conversation still, and nothing says it is void.
    expect(await turn({ who: "bob" })).toBeUndefined();
    expect(await fileAsSaid(bobs[1], "Yes")).toEqual(["claim_verify", "action dismiss"]);
    expect(pageSays("lamp")).toContain("The lamp opens with one key.");
    expect(pageSays("lamp")).not.toContain("status: verified");
    expect(pageSays("lamp-notes")).toContain("status: verified");
    for (const who of ["maria", "bob"] as const) expect(await turn({ who })).toBeUndefined();
  });

  it("is withdrawn when the other side was reworded after it was asked: its yes was to be a pick", async () => {
    const { lamp } = await twoOpenQuestions("maria", "Bob");
    setOutbound(true);
    expect(await turn()).toContain(`"${lamp}", action pick, candidate 1, confirm true`);
    await rewordSide("lamp", true, "Bob", "The lamp opens with one key.");
    const later = await turn();
    expect(later).toContain(`(review item ${lamp}). The wiki has changed since`);
    expect(later).not.toMatch(/claim_verify|action (?:pick|dismiss)|confirm true/);
    expect(await turn({ who: "bob" })).toBeUndefined();
  });

  it("is not lost with a turn whose model failed: their next one asks the same, in any chat", async () => {
    const { lamp } = await twoOpenQuestions("maria");
    setOutbound(true);
    hermes.run = async () => { throw new Error("429 the model is busy"); };
    expect(await turn()).toContain(lamp);
    hermes.run = null;
    const again = await turn({ chat: "desktop-m1abc" });
    expect(again).toContain(ONE);
    expect(again).toContain(lamp);
    // Asked now: nowhere again that day.
    for (const chat of ["desktop", "desktop-m1abc"]) expect(await turn({ chat })).toBeUndefined();
  });

  it("is not lost with a message that answered what the assistant was waiting for", async () => {
    const { lamp } = await twoOpenQuestions("maria");
    setOutbound(true);
    hermes.clarifyPending = true;
    expect(await turn()).toBeUndefined();
    hermes.clarifyPending = false;
    expect(await turn()).toContain(lamp);
  });
});
