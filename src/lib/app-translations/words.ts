import type { Locale } from "../i18n";

/**
 * The apps' new sentences (TASK-3907), beside `settings-translations.ts` and
 * under the same rule: English and Bulgarian are written, the other languages
 * read English until somebody translates them. One line a sentence, both
 * languages on it, so neither can be forgotten.
 */
export type Said = readonly [en: string, bg: string];
export type AppWords = Record<string, Said>;

/**
 * `fresh` are new keys, `plainer` are keys the app already had, said in plainer
 * words for these two languages only (their old sentence stays for the others).
 */
export function words(fresh: AppWords, plainer: AppWords): { fresh: AppWords; plainer: AppWords } {
  return { fresh, plainer };
}

const side = (table: AppWords, at: 0 | 1) => Object.fromEntries(Object.entries(table).map(([key, said]) => [key, said[at]]));

export function tables(apps: readonly { fresh: AppWords; plainer: AppWords }[]): Record<Locale, Record<string, string>> {
  const all = (at: 0 | 1) => Object.assign({}, ...apps.flatMap((app) => [side(app.fresh, at), side(app.plainer, at)])) as Record<string, string>;
  return { en: all(0), bg: all(1), de: {}, es: {}, fr: {}, it: {}, ja: {}, nl: {}, sv: {}, zh: {} };
}
