import { describe, expect, it } from "vitest";
import {
  MAX_PHRASE_LENGTH,
  PHRASE_CATEGORIES,
  isValidPhrase,
  mergeWithPackSync,
  sanitizeCategory,
} from "@/lib/mascot-phrases";
import { en } from "@/lib/mascot-packs/en";
import { neutral } from "@/lib/mascot-packs/neutral";

describe("PHRASE_CATEGORIES", () => {
  it("is exactly the set of keys a pack must define", () => {
    expect([...PHRASE_CATEGORIES].sort()).toEqual(Object.keys(en).sort());
    expect([...PHRASE_CATEGORIES].sort()).toEqual(Object.keys(neutral).sort());
  });
});

describe("isValidPhrase", () => {
  it("accepts a normal line for its own locale", () => {
    expect(isValidPhrase("Ship faster, humans.", "sass", "en")).toBe(true);
    expect(isValidPhrase("Стига си скролвал 😤", "sass", "bg")).toBe(true);
  });

  it("rejects a line written in another script", () => {
    expect(isValidPhrase("Здрасти, {name}! 🇧🇬", "nameGreetings", "en")).toBe(false);
    expect(isValidPhrase("шефе", "nameFallbacks", "en")).toBe(false);
  });

  it("rejects blanks, non-strings and anything that outgrows a speech bubble", () => {
    expect(isValidPhrase("   ", "sass", "en")).toBe(false);
    expect(isValidPhrase(42, "sass", "en")).toBe(false);
    expect(isValidPhrase(null, "sass", "en")).toBe(false);
    expect(isValidPhrase("x".repeat(MAX_PHRASE_LENGTH + 1), "sass", "en")).toBe(false);
    expect(isValidPhrase("x".repeat(MAX_PHRASE_LENGTH), "sass", "en")).toBe(true);
  });

  it("enforces the per-category rules", () => {
    expect(isValidPhrase("Hello!", "nameGreetings", "en")).toBe(false);
    expect(isValidPhrase("Hello {name}!", "nameGreetings", "en")).toBe(true);
    expect(isValidPhrase("dear friend", "nameFallbacks", "en")).toBe(false);
    expect(isValidPhrase("friend", "nameFallbacks", "en")).toBe(true);
  });

  it("rejects placeholder tokens the renderer would never substitute", () => {
    // Only `{name}`, and only in nameGreetings, is ever substituted. Anything
    // else reaches the bubble as literal braces.
    expect(isValidPhrase("Hi {user}!", "sass", "en")).toBe(false);
    expect(isValidPhrase("Working, {name}?", "sass", "en")).toBe(false);
    expect(isValidPhrase("Hey {name} {user}", "nameGreetings", "en")).toBe(false);
    expect(isValidPhrase("Hey {name}!", "nameGreetings", "en")).toBe(true);
  });

  it("classifies decomposed (NFD) accented text by its base script, not as mixed", () => {
    // "Kapitän" with the umlaut as a combining mark: the é/ä accent is its own
    // code point, which the per-character script test would bucket as "other".
    const nfd = "Kapitän";
    expect(nfd.normalize("NFC")).not.toBe(nfd);
    expect(isValidPhrase(nfd, "sass", "de")).toBe(true);
  });
});

describe("sanitizeCategory", () => {
  it("trims, drops invalid entries and de-duplicates while keeping order", () => {
    const out = sanitizeCategory(
      ["  keep me  ", "keep me", "", 7, "x".repeat(80), "Здрасти", "and me"],
      "sass",
      "en",
    );
    expect(out).toEqual(["keep me", "and me"]);
  });

  it("returns an empty array for anything that is not an array", () => {
    expect(sanitizeCategory(null, "sass", "en")).toEqual([]);
    expect(sanitizeCategory("nope", "sass", "en")).toEqual([]);
  });
});

describe("mergeWithPackSync (INV-3 — always complete, never another language)", () => {
  it("fills every missing category from the pack", () => {
    const merged = mergeWithPackSync({ sass: ["a fresh line"] }, en, "en");
    expect(merged.idle).toEqual(en.idle);
    for (const category of PHRASE_CATEGORIES) {
      expect(merged[category].length, category).toBeGreaterThan(0);
    }
  });

  it("ADDS generated lines to the pack rather than replacing it", () => {
    // A full regen used to substitute its output for the pack outright, which
    // SHRANK the repertoire — a measured English box went from 102 hand-written
    // lines to 72 generated ones, most of them near-copies of the pack lines the
    // prompt had shown the model as a tone reference. Net: fewer, samier lines.
    const merged = mergeWithPackSync({ sass: ["a fresh line"] }, en, "en");
    expect(merged.sass).toEqual(["a fresh line", ...en.sass]);
    expect(merged.sass.length).toBeGreaterThan(en.sass.length);
  });

  it("de-duplicates a generated line the model copied straight off the pack", () => {
    const merged = mergeWithPackSync({ sass: [en.sass[0]] }, en, "en");
    expect(merged.sass).toEqual(en.sass);
  });

  it("drops incoming entries in the wrong language and uses the pack instead", () => {
    const merged = mergeWithPackSync({ sass: ["Здрасти!", "шефе"] }, en, "en");
    expect(merged.sass).toEqual(en.sass);
  });

  it("returns a complete set for null / undefined input", () => {
    for (const input of [null, undefined]) {
      const merged = mergeWithPackSync(input, en, "en");
      for (const category of PHRASE_CATEGORIES) {
        expect(merged[category].length, category).toBeGreaterThan(0);
      }
    }
  });

  it("falls back to the neutral pack when the pack itself cannot supply a category", () => {
    const brokenPack = { ...en, sass: ["x".repeat(200)] };
    const merged = mergeWithPackSync(null, brokenPack, "en");
    expect(merged.sass).toEqual(neutral.sass);
  });

  it("never hands out a set that aliases the module-level packs", () => {
    const merged = mergeWithPackSync(null, en, "en");
    merged.sass.push("mutated by a caller");
    expect(en.sass).not.toContain("mutated by a caller");
  });
});
