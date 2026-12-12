/**
 * The hard cap on review-and-fix rounds, its pure half (src/lib/coding-fix-rounds.ts).
 *
 * Pinned here: the cap's default and range (2, 0 = off, at most 6), that a
 * value an owner stored before the default moved is kept, that a project's own
 * cap wins over the owner's, that every source counts against one number, and
 * that a stop says its open point in ONE sentence followed by the three choices.
 */
import { describe, expect, it } from "vitest";
import {
  clampFixRounds,
  countFixRound,
  decideFixRound,
  DEFAULT_FIX_ROUNDS,
  FIX_CAP_CHOICES,
  FIX_CAP_CHOICES_SENTENCE,
  FIX_CAP_REASON_KEYS,
  FIX_ROUND_SOURCES,
  fixCapDetail,
  fixCapSentence,
  fixCapStop,
  isFixRoundProject,
  MAX_FIX_ROUNDS,
  MIN_FIX_ROUNDS,
  oneSentence,
  parseFixCapStop,
  parseFixRounds,
  parseFixRoundsByProject,
  resolveFixRounds,
} from "@/lib/coding-fix-rounds";
import { DEFAULT_REVIEW_ROUNDS, MAX_REVIEW_ROUNDS, MIN_REVIEW_ROUNDS } from "@/lib/coding-review-state";
import { translations } from "@/lib/translations";
import { LANGUAGES } from "@/lib/i18n";

describe("the cap's numbers", () => {
  it("defaults to 2, offers 0 (off) to 6, and is the review loop's own rounds setting", () => {
    expect(DEFAULT_FIX_ROUNDS).toBe(2);
    expect(MIN_FIX_ROUNDS).toBe(0);
    expect(MAX_FIX_ROUNDS).toBe(6);
    // One number, not two that could drift: the loop's constants ARE the cap's.
    expect(DEFAULT_REVIEW_ROUNDS).toBe(DEFAULT_FIX_ROUNDS);
    expect(MIN_REVIEW_ROUNDS).toBe(MIN_FIX_ROUNDS);
    expect(MAX_REVIEW_ROUNDS).toBe(MAX_FIX_ROUNDS);
  });

  it("clamps to the range and reads anything unreadable as the default", () => {
    expect(clampFixRounds(0)).toBe(0);
    expect(clampFixRounds(9)).toBe(6);
    expect(clampFixRounds(-1)).toBe(0);
    expect(clampFixRounds(2.6)).toBe(3);
    expect(clampFixRounds("junk")).toBe(DEFAULT_FIX_ROUNDS);
    expect(clampFixRounds(undefined)).toBe(DEFAULT_FIX_ROUNDS);
    expect(clampFixRounds(null)).toBe(DEFAULT_FIX_ROUNDS);
    expect(clampFixRounds("3")).toBe(3);
    expect(clampFixRounds(" ")).toBe(DEFAULT_FIX_ROUNDS);
  });

  it("never throws on a hand-edited cap: a value that cannot be converted is the default, and the record still loads", () => {
    const unconvertible = JSON.parse('{"toString": null}');
    expect(() => Number(unconvertible)).toThrow(TypeError);
    expect(clampFixRounds(unconvertible)).toBe(DEFAULT_FIX_ROUNDS);
    expect(clampFixRounds([3])).toBe(DEFAULT_FIX_ROUNDS);
    expect(parseFixRounds({ used: 1, max: unconvertible, bySource: {}, stop: null })).toMatchObject({ used: 1, max: DEFAULT_FIX_ROUNDS });
  });
});

describe("whose cap a change gets", () => {
  it("is the default when nobody set one", () => {
    expect(resolveFixRounds({ project: null, stored: undefined, byProject: undefined })).toBe(2);
    expect(resolveFixRounds({ project: "shop", stored: undefined, byProject: {} })).toBe(2);
  });

  it("keeps a value an owner stored before the default moved — 3, and 0 (off) too", () => {
    expect(resolveFixRounds({ project: null, stored: 3, byProject: undefined })).toBe(3);
    expect(resolveFixRounds({ project: "shop", stored: 0, byProject: {} })).toBe(0);
  });

  it("lets a project's own cap override the owner's, and only for that project", () => {
    const byProject = { shop: 1, blog: 0 };
    expect(resolveFixRounds({ project: "shop", stored: 4, byProject })).toBe(1);
    expect(resolveFixRounds({ project: "blog", stored: 4, byProject })).toBe(0);
    expect(resolveFixRounds({ project: "other", stored: 4, byProject })).toBe(4);
    expect(resolveFixRounds({ project: null, stored: 4, byProject })).toBe(4);
  });

  it("drops a per-project entry that is not a project's name or not a number", () => {
    expect(parseFixRoundsByProject({ shop: 9, ".clawbox": 1, "../x": 1, "a/b": 1, blog: "2", ok: 2 })).toEqual({ shop: 6, ok: 2 });
    expect(parseFixRoundsByProject([1, 2])).toEqual({});
    expect(parseFixRoundsByProject(null)).toEqual({});
    expect(isFixRoundProject("my shop_2.0")).toBe(true);
    expect(isFixRoundProject(".hidden")).toBe(false);
    expect(isFixRoundProject("a..b")).toBe(false);
  });

  it("takes any folder name a run can carry as its project, in any alphabet, and still no path", () => {
    for (const name of ["Café", "Client (2024)", "Моят сайт", "店舗", "_drafts", "a".repeat(100)]) expect(isFixRoundProject(name), name).toBe(true);
    for (const name of ["", " shop", "shop ", "shop/api", "shop\\api", "shop\napi", ".git", "..", "a".repeat(101), 7, null]) expect(isFixRoundProject(name), String(name)).toBe(false);
    expect(parseFixRoundsByProject({ "Café": 1, "Client (2024)": 9 })).toEqual({ "Café": 1, "Client (2024)": 6 });
    expect(resolveFixRounds({ project: "Café", stored: 4, byProject: { "Café": 1 } })).toBe(1);
    // A folder may be called __proto__: it is a key like any other, never the object's prototype.
    const odd = parseFixRoundsByProject(JSON.parse('{"__proto__": 3, "shop": 1}'));
    expect(Object.keys(odd).sort()).toEqual(["__proto__", "shop"]);
    expect(Object.getPrototypeOf(odd)).toBe(Object.prototype);
    expect(resolveFixRounds({ project: "__proto__", stored: 4, byProject: odd })).toBe(3);
  });
});

describe("one more round, or the cap", () => {
  it("is off at 0 — nothing counted, nothing stopped", () => {
    expect(decideFixRound(5, 0)).toEqual({ action: "off" });
  });

  it("hands out rounds 1..max, then stops", () => {
    expect(decideFixRound(0, 2)).toEqual({ action: "fix", round: 1, max: 2 });
    expect(decideFixRound(1, 2)).toEqual({ action: "fix", round: 2, max: 2 });
    expect(decideFixRound(2, 2)).toEqual({ action: "stop", rounds: 2, max: 2 });
    expect(decideFixRound(3, 2)).toEqual({ action: "stop", rounds: 3, max: 2 });
  });

  it("counts every source against ONE number per change", () => {
    let rounds = countFixRound(null, "finish_step", 2);
    rounds = countFixRound(rounds, "review_loop", 9);
    expect(rounds.used).toBe(2);
    // The cap is the one frozen when the change started counting.
    expect(rounds.max).toBe(2);
    expect(rounds.bySource).toEqual({ finish_step: 1, review_loop: 1 });
    expect(decideFixRound(rounds.used, rounds.max).action).toBe("stop");
    expect(FIX_ROUND_SOURCES).toEqual(["review_loop", "finish_step", "team_review", "checker"]);
  });
});

describe("what a stop says", () => {
  it("cuts a checker's page of output to ONE sentence", () => {
    expect(oneSentence("tests/a.test.ts failed: expected 2.\nStack:\n  at x\n  at y")).toBe("tests/a.test.ts failed: expected 2.");
    expect(oneSentence("Lint failed on 3 files")).toBe("Lint failed on 3 files.");
    expect(oneSentence("   ")).toBe("The last check still failed.");
    expect(oneSentence(null, "Nothing said.")).toBe("Nothing said.");
    const long = oneSentence("x".repeat(1_000));
    expect(long.length).toBeLessThanOrEqual(241);
    expect(long.endsWith("…")).toBe(true);
    // A version number is not a sentence end.
    expect(oneSentence("Node 20.11 is required here. Then more.")).toBe("Node 20.11 is required here.");
  });

  it("names the rounds and the open point in one sentence, then the three choices", () => {
    const sentence = fixCapSentence(2, "The build still fails on main.ts. Second sentence.");
    expect(sentence).toBe("2 fix rounds did not clear it: the build still fails on main.ts.");
    expect(sentence.match(/[.!?](\s|$)/g)).toHaveLength(1);
    expect(fixCapSentence(1, "Lint")).toBe("1 fix round did not clear it: lint.");
    // An acronym keeps its capitals.
    expect(fixCapSentence(2, "CI tests failed")).toBe("2 fix rounds did not clear it: CI tests failed.");
    expect(fixCapSentence(2, "API returned 500")).toBe("2 fix rounds did not clear it: API returned 500.");
    const detail = fixCapDetail(sentence);
    expect(detail).toBe(`${sentence} ${FIX_CAP_CHOICES_SENTENCE}`);
    expect(detail).toMatch(/one more round, accept it as it is, or stop/);
    expect(FIX_CAP_CHOICES).toEqual(["continue", "accept", "stop"]);
  });

  it("records a stop with its open point already made one sentence", () => {
    const stop = fixCapStop({ source: "checker", rounds: 2, max: 2, openPoint: "a\nb", at: 5 });
    expect(stop).toEqual({ source: "checker", rounds: 2, max: 2, openPoint: "a b.", taskId: null, at: 5 });
  });
});

describe("reading a stored count back", () => {
  it("round-trips a count and its stop", () => {
    const rounds = {
      used: 2,
      max: 2,
      bySource: { team_review: 2 },
      stop: { source: "team_review", rounds: 2, max: 2, openPoint: "Still wrong.", taskId: "t2", at: 9 },
    };
    expect(parseFixRounds(JSON.parse(JSON.stringify(rounds)))).toEqual(rounds);
  });

  it("degrades what it cannot word to nothing, never to a card that cannot render", () => {
    expect(parseFixRounds(null)).toBeNull();
    expect(parseFixRounds("x")).toBeNull();
    expect(parseFixCapStop({ source: "somewhere", rounds: 1 })).toBeNull();
    expect(parseFixRounds({ used: -3, max: 99, bySource: { nope: 1, checker: 2 }, stop: { source: "nope" } }))
      .toEqual({ used: 0, max: 6, bySource: { checker: 2 }, stop: null });
  });
});

describe("the card's words (TASK-3448)", () => {
  const KEYS = ["codingAgent.fixCap.title", "codingAgent.fixCap.count", ...Object.values(FIX_CAP_REASON_KEYS), "codingAgent.fixCap.choices"];

  it("has a reason for every source", () => {
    expect(Object.keys(FIX_CAP_REASON_KEYS).sort()).toEqual([...FIX_ROUND_SOURCES].sort());
  });

  it("words a stop in every app language, each its own, keeping the placeholders", () => {
    const table = translations as unknown as Record<string, Record<string, string>>;
    for (const { code } of LANGUAGES) {
      for (const key of KEYS) {
        const text = table[code]?.[key];
        expect(text, `${code} ${key}`).toBeTruthy();
        if (code !== "en") expect(text, `${code} ${key}`).not.toBe(table.en[key]);
      }
      expect(table[code]["codingAgent.fixCap.count"]).toContain("{count}");
      expect(table[code]["codingAgent.fixCap.count"]).toContain("{max}");
      expect(table[code]["codingAgent.fixCap.source.teamReview"]).toContain("{task}");
    }
  });
});
