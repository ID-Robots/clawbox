import { describe, expect, it } from "vitest";
import { newWords } from "@/lib/new-words";
import { translations } from "@/lib/translations";

/** The new look's sentences in the eight languages that are not written beside the code (TASK-3907). */
const slots = (said: string) => [...said.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort();
const { en: _en, bg: _bg, ...written } = newWords;

describe("the new look's words", () => {
  it.each(Object.entries(written))("%s says the same keys as German, with English's slots", (_locale, words) => {
    expect(Object.keys(words)).toEqual(Object.keys(newWords.de));
    for (const [key, said] of Object.entries(words)) {
      expect(said.trim(), key).not.toBe("");
      expect(slots(said), key).toEqual(slots(translations.en[key]));
    }
  });
});
