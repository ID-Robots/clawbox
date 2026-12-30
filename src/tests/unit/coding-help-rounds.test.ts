/**
 * The assistant's help rounds (src/lib/coding-help-rounds.ts, TASK-4088): the
 * record a run or a team keeps of each, when the owner is told, and when a
 * run's own words say that another round cannot help.
 */
import { describe, expect, it } from "vitest";
import { addHelpRound, endHelpRound, handHelpToOwner, HELP_ROUNDS_BEFORE_OWNER, openHelpRounds, ownerToldWords, parseHelpRounds, saysNothingToFix, type HelpRound } from "@/lib/coding-help-rounds";
import { fixRoundsOutDecision, normalizeOpenDecision, parseDecisionEntry, withHelp } from "@/lib/coding-decision-state";

const round = (at: number, over: Partial<HelpRound> = {}) => ({ at, open: "GET /health answers 404.", guidance: "Mount the route.", outcome: "working" as const, ...over });

describe("the record of a help round", () => {
  it("keeps when, the open point in one sentence, the guidance redacted, and how it ended", () => {
    const [kept] = addHelpRound([], round(5, { open: "GET /health answers 404. The log is long.\nAnd more.", guidance: `Use sk-live-abcdefghijkl. ${"x".repeat(2_000)}` }));
    expect(kept).toMatchObject({ at: 5, outcome: "working" });
    expect(kept.open).not.toContain("\n");
    expect(kept.guidance).not.toContain("sk-live-abcdefghijkl");
    // Whole while its round is at work: a team's workers and a review loop's fix run read it there.
    expect(kept.guidance).toMatch(/x{2000}$/);
    expect(parseHelpRounds([kept])).toEqual([kept]);
    // Cut for the record once the round is over.
    expect(endHelpRound([kept], "open")[0].guidance).toHaveLength(1_000);
    expect(addHelpRound([], round(6, { guidance: "x".repeat(2_000), outcome: "owner" }))[0].guidance).toHaveLength(1_000);
  });

  it("takes a credential out of the open point before it is cut to one sentence", () => {
    // The cut at 240 characters falls inside the key.
    const [kept] = addHelpRound([], round(5, { open: `${"x".repeat(230)} sk-live-abcdefghijkl` }));
    expect(kept.open).not.toContain("sk-l");
  });

  it("ends the round at work when the next one starts, and reads back what it stored", () => {
    const rounds = addHelpRound(addHelpRound([], round(1)), round(2));
    expect(rounds.map((r) => r.outcome)).toEqual(["open", "working"]);
    expect(parseHelpRounds(JSON.parse(JSON.stringify(rounds)))).toEqual(rounds);
    expect(parseHelpRounds([{ at: "x" }, null, { at: 1, outcome: "nope" }])).toEqual([]);
  });

  it("counts the rounds that left it open since the owner was told, or since it cleared", () => {
    let rounds: HelpRound[] = [];
    for (let at = 1; at <= HELP_ROUNDS_BEFORE_OWNER; at++) rounds = endHelpRound(addHelpRound(rounds, round(at)), "open");
    expect(openHelpRounds(rounds)).toHaveLength(3);
    const told = handHelpToOwner(rounds);
    expect(told.map((r) => r.outcome)).toEqual(["open", "open", "owner"]);
    expect(openHelpRounds(endHelpRound(addHelpRound(told, round(9)), "open"))).toHaveLength(1);
    expect(openHelpRounds(endHelpRound(addHelpRound(rounds, round(9)), "cleared"))).toEqual([]);
  });

  it("says the owner was not told only while that is true: not after their alert, until the change clears", () => {
    const after = (outcomes: HelpRound["outcome"][]) => ownerToldWords(outcomes.map((outcome, at) => round(at, { outcome })));
    const first = "You are asked first: the owner was not.";
    expect([after([]), after(["open", "open"]), after(["owner", "cleared", "open"])]).toEqual([first, first, first]);
    expect(after(["open", "open", "open"])).toMatch(/^Your last 3 rounds of help did not clear it, so the owner is told too\./);
    for (const told of [after(["open", "open", "owner", "open"]), after(["owner"])]) expect(told).toMatch(/^The owner was already told of it\./);
  });
});

describe("a run that says another round cannot help", () => {
  it.each([
    "Nothing to fix: the route answers 200 here.",
    "There is nothing left to fix; the checker looked at the wrong port.",
    "Cannot be met: c2, this box has no network.",
    "Check c2 can't be satisfied as written.",
    "No code changes are needed.",
    "Tried two more texts.\n\nCannot be met: c1, no such text can be found by hand.\n",
  ])("%s", (text) => expect(saysNothingToFix(text)).toBe(true));

  it.each(["Fixed the route; it answers 200 now.", "Done.", "", null, "The format check says nothing to fix.\nThe integration test still needs a migration."])("not: %s", (text) => expect(saysNothingToFix(text)).toBe(false));

  it("is never told to try again: the card recommends the assistant and says why in one line", () => {
    const base = fixRoundsOutDecision({ runId: "run-ab12cd34", projectId: null, rounds: 2, max: 2 });
    const plain = withHelp(base, { rounds: [], stillOpen: "x" });
    expect(plain.choices).toEqual(base.choices);
    expect(withHelp(base, { rounds: [], stillOpen: "c2: it answers sk-proj-AbCdEf1234567890" }).stillOpen).not.toContain("AbCdEf1234567890");
    const card = withHelp(base, { rounds: [], stillOpen: "x", nothingToFix: true });
    expect(card.choices.map((c) => [c.id, !!c.recommended])).toEqual([["assistant", true], ["anotherRound", false], ["leave", false]]);
    expect(card.unblocks).toBe("The run itself says there is nothing to fix or that a check cannot be met, so another try would not help.");
    // The store takes it, and reads it back whole.
    const stored = { ...normalizeOpenDecision({ ...card, tried: ["Mount it."] })!, id: "dec-abcd1234", createdAt: 1 };
    expect(parseDecisionEntry(JSON.parse(JSON.stringify(stored)))).toMatchObject({ choices: card.choices, tried: ["Mount it."], stillOpen: "x" });
    // Longer than the card quotes: it says so.
    const cut = normalizeOpenDecision({ ...card, tried: ["y".repeat(301), "z".repeat(300)] })!.tried!;
    expect(cut).toEqual([`${"y".repeat(299)}…`, "z".repeat(300)]);
  });
});
