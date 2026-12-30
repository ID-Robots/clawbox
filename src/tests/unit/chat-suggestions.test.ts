import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_SUGGESTIONS, draftWithSuggestion, endSuggestions, pickSuggestions, suggestionsFor, type ChatSuggestion } from "@/lib/chat-suggestions";
import { LANGUAGES } from "@/lib/i18n";
import { translations } from "@/lib/translations";

const chats = [
  ["the owner on OpenClaw", { user: null, owner: true, hermes: false }],
  ["the owner on Hermes", { user: null, owner: true, hermes: true }],
  ["another user on OpenClaw", { user: "maria", owner: false, hermes: false }],
  ["another user on Hermes", { user: "maria", owner: false, hermes: true }],
] as const;
const allowedFor = ({ owner, hermes }: { owner: boolean; hermes: boolean }) => CHAT_SUGGESTIONS.filter((s) => (owner || !s.owner) && !(hermes && s.openclaw));

describe.each(chats)("what an empty chat offers %s", (_who, who) => {
  const allowed = allowedFor(who);

  it("is four of what they may ask, from four groups, and none twice before all were shown", () => {
    // Many boxes, and many chats on each.
    for (let box = 0; box < 60; box++) {
      let shown: string[] = [];
      let round = new Set<string>();
      for (let chat = 0; chat < 40; chat++) {
        const next = pickSuggestions(allowed, shown);
        expect(new Set(next.picked.map((s) => s.group)).size).toBe(4);
        expect(next.picked).toHaveLength(4);
        expect(next.picked.every((s) => allowed.includes(s))).toBe(true);
        const fresh = next.picked.filter((s) => !round.has(s.id));
        for (const s of fresh) round.add(s.id);
        // One seen before is there only in the chat that shows the last new ones.
        if (fresh.length < 4) expect(round.size).toBe(allowed.length);
        if (round.size === allowed.length) round = new Set(fresh.length < 4 ? next.picked.map((s) => s.id) : []);
        shown = next.shown;
      }
    }
  });
});

describe("the four of one chat", () => {
  const owner = chats[0][1];
  let kept: Map<string, string>;
  beforeEach(() => {
    kept = new Map();
    vi.stubGlobal("window", { localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); } } });
  });
  afterEach(() => { vi.unstubAllGlobals(); for (const chat of ["main", "a", "b"]) endSuggestions(chat); });
  const ids = (list: ChatSuggestion[]) => list.map((s) => s.id);

  it("stay while it is empty, and the next chat gets others", () => {
    const first = ids(suggestionsFor("main", owner));
    expect(ids(suggestionsFor("a", owner)).some((id) => first.includes(id))).toBe(false);
    expect(ids(suggestionsFor("main", owner))).toEqual(first);
    endSuggestions("main");
    expect(ids(suggestionsFor("main", owner)).some((id) => first.includes(id))).toBe(false);
  });

  it("are remembered for each user apart, and survive a store that holds something else or nothing", () => {
    suggestionsFor("main", owner);
    suggestionsFor("a", chats[2][1]);
    expect([...kept.keys()]).toEqual(["clawbox-chat-suggestions-shown", "clawbox-chat-suggestions-shown:user:maria"]);
    kept.set("clawbox-chat-suggestions-shown", "{not ours");
    expect(suggestionsFor("b", owner)).toHaveLength(4);
    endSuggestions("b");
    vi.stubGlobal("window", { get localStorage(): Storage { throw new Error("off"); } });
    expect(suggestionsFor("b", owner)).toHaveLength(4);
  });

  it("do not repeat in a browser that refuses to store them, until it stores again", () => {
    const full = { getItem: (k: string) => kept.get(k) ?? null, setItem: () => { throw new Error("QuotaExceededError"); } };
    vi.stubGlobal("window", { localStorage: full });
    const who = { user: "full", owner: true, hermes: false };
    const seen: string[] = [];
    const next = () => { seen.push(...ids(suggestionsFor("a", who))); endSuggestions("a"); };
    for (let chat = 0; chat < 4; chat++) next();
    vi.stubGlobal("window", { localStorage: { ...full, setItem: (k: string, v: string) => { kept.set(k, v); } } });
    next();
    expect(new Set(seen).size).toBe(20);
    expect(JSON.parse(kept.get("clawbox-chat-suggestions-shown:user:full")!).sort()).toEqual([...seen].sort());
  });

  it("leave the marks of what is not on offer now", () => {
    const key = "clawbox-chat-suggestions-shown:user:both";
    kept.set(key, JSON.stringify(["installApps", "mail"]));
    suggestionsFor("a", { user: "both", owner: true, hermes: true });
    expect(JSON.parse(kept.get(key)!)).toEqual(expect.arrayContaining(["installApps", "mail"]));
  });
});

describe("a suggestion that cannot go out", () => {
  it("goes under the words already there, once", () => {
    expect(draftWithSuggestion("", "Hello")).toBe("Hello");
    expect(draftWithSuggestion("Dear all", "Hello")).toBe("Dear all\n\nHello");
    expect(draftWithSuggestion("Dear all\n\nHello", "Hello")).toBe("Dear all\n\nHello");
    expect(draftWithSuggestion("Hello", "Hello")).toBe("Hello");
    // The owner's own sentence that ends in the same words is not the idea.
    expect(draftWithSuggestion("Say Hello", "Hello")).toBe("Say Hello\n\nHello");
  });
});

describe("the words", () => {
  it.each(LANGUAGES.map((l) => l.code))("every suggestion has its own text in %s", (code) => {
    const own = translations[code] as Record<string, string>;
    const texts = CHAT_SUGGESTIONS.map((s) => own[`chat.suggest.${s.id}`]);
    for (const [i, text] of texts.entries()) {
      expect(text, CHAT_SUGGESTIONS[i].id).toBeTruthy();
      if (code === "en") expect(text).toBe(CHAT_SUGGESTIONS[i].fallback);
      else expect(text).not.toBe(CHAT_SUGGESTIONS[i].fallback);
    }
    expect(new Set(texts).size).toBe(texts.length);
  });
});
