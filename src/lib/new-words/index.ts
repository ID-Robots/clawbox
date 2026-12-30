import type { Locale } from "../i18n";
import { de } from "./de";
import { es } from "./es";
import { fr } from "./fr";
import { it } from "./it";
import { ja } from "./ja";
import { nl } from "./nl";
import { sv } from "./sv";
import { zh } from "./zh";

/**
 * Every sentence the new look brought, in the eight languages that are not
 * written beside it: `settings-translations.ts` and `app-translations/` carry
 * English and Bulgarian. A key added there is added in each file here
 * (new-words.test.ts holds them to it, slots included).
 */
export const newWords: Record<Locale, Record<string, string>> = { en: {}, bg: {}, de, es, fr, it, ja, nl, sv, zh };
