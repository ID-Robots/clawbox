import { describe, expect, it } from "vitest";
import { APP_WORDS, appTranslations } from "@/lib/app-translations";
import { translations } from "@/lib/translations";

/** The apps' new words (TASK-3907): both languages said, the same slots in each, no key said twice. */
const slots = (said: string) => [...said.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort();
const entries = APP_WORDS.flatMap(({ fresh, plainer }) => [...Object.entries(fresh), ...Object.entries(plainer)]);

describe("the apps' words", () => {
  it("has English and Bulgarian for every key, with the same slots", () => {
    for (const [key, [en, bg]] of entries) {
      expect(en.trim(), key).not.toBe("");
      expect(bg.trim(), key).not.toBe("");
      expect(slots(bg), key).toEqual(slots(en));
    }
  });
  it("has no key in two places", () => {
    const keys = entries.map(([key]) => key);
    expect(keys.filter((key, i) => keys.indexOf(key) !== i)).toEqual([]);
  });
  it("only rewords keys the app already had, and keeps their slots", () => {
    for (const { fresh, plainer } of APP_WORDS) {
      // German is one of the languages that keeps the old sentence, so a key it lacks was never there.
      for (const [key, [en]] of Object.entries(plainer)) {
        expect(translations.de[key], `${key} is not an old key`).toBeTruthy();
        expect(slots(en).filter((slot) => !slots(translations.de[key]).includes(slot)), key).toEqual([]);
      }
      for (const key of Object.keys(fresh)) expect(translations.de[key], `${key} is an old key: it belongs in plainer`).toBeUndefined();
    }
  });
  it("reaches the merged tables", () => {
    for (const [key, said] of Object.entries(appTranslations.bg)) expect(translations.bg[key], key).toBe(said);
  });
});
