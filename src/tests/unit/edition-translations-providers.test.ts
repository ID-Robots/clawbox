import { describe, expect, it } from "vitest";
import { settingsTranslations } from "@/lib/settings-translations";
import { translations } from "@/lib/translations";
import { desktopTranslations } from "@/lib/desktop-translations";
import { clawkeepTranslations } from "@/lib/clawkeep-translations";
import { editionEn } from "@/lib/edition-translations";
import { settingsSecurityEn } from "@/lib/edition-translations/en-settings-security";
import { bg } from "@/lib/edition-translations/bg";
import { de } from "@/lib/edition-translations/de";
import { es } from "@/lib/edition-translations/es";
import { fr } from "@/lib/edition-translations/fr";
import { it as itLocale } from "@/lib/edition-translations/it";
import { ja } from "@/lib/edition-translations/ja";
import { nl } from "@/lib/edition-translations/nl";
import { sv } from "@/lib/edition-translations/sv";
import { zh } from "@/lib/edition-translations/zh";
import type { Locale } from "@/lib/i18n";

/**
 * The cloud-provider list in Settings → AI (AiProviderList) shipped with every
 * string hardcoded in English — heading, helper sentence, both error lines, the
 * "Switched off" state, "Make default", the locked-switch hint and the empty
 * line — on a Settings page where every neighbouring card was translated.
 *
 * `edition-translations.test.ts` holds each namespace of that catalogue to one
 * bar: every locale carries copy of its OWN, checked against the per-locale
 * module rather than the merged table (the merge layers English underneath as
 * a runtime safety net, which would mask exactly this regression). This file
 * holds `settings.providers.*` to the same bar.
 *
 * One string on the card is NOT this catalogue's: the "Default" badge reads
 * `settings.providers.default`, which desktop-translations already carries for
 * ProviderDefaultHero's badge. The edition catalogue merges last in
 * translations.ts, so a second copy here would silently shadow the hero's and
 * the two would drift — the last block below keeps every edition key out of
 * the other catalogues for exactly that reason.
 */

const OVERRIDES: Record<Exclude<Locale, "en">, Record<string, string>> = {
  bg, de, es, fr, it: itLocale, ja, nl, sv, zh,
};
const NON_EN = Object.keys(OVERRIDES) as Exclude<Locale, "en">[];

const KEYS = Object.keys(editionEn).filter((k) => k.startsWith("settings.providers."));

/** Every string the component renders through THIS catalogue, by key. */
const RENDERED = [
  "settings.providers.title",
  "settings.providers.hint",
  "settings.providers.readError",
  "settings.providers.changeFailed",
  "settings.providers.enable",
  "settings.providers.switchedOff",
  "settings.providers.makeDefault",
  "settings.providers.lockedHint",
  "settings.providers.empty",
  "settings.providers.signOut",
  "settings.providers.signOutConfirm",
  // The button's own short words (TASK-2246) and its name while armed: the
  // provider moved off the button into its name and tooltip.
  "settings.providers.signOutShort",
  "settings.providers.signOutConfirmNamed",
  "settings.providers.signOutFailed",
  "settings.providers.signedOut",
  // The sign-out in hand (TASK-2126): the spinner's words, the line under it
  // while the gateway restarts behind the sign-out, and what a request that
  // never answered left behind.
  "settings.providers.signingOut",
  "settings.providers.signOutRestarting",
  "settings.providers.signOutTimedOut",
  // A provider the box is connecting as a background task (TASK-2148): the
  // spinner's words on its row, also after Settings was closed and reopened.
  "settings.providers.connecting",
  // Which credential runs (TASK-2055 keeps OpenAI to one row): the lane beside
  // the connection state, so two credentials under one provider cannot look
  // like one. Rendered by ProviderConnectionLabel, read through THIS catalogue.
  "settings.providers.laneApiKey",
  "settings.providers.laneSignIn",
];

/** The sign-out strings that name the row they are on. */
const NAMED_SIGN_OUT = [
  "settings.providers.signOut",
  "settings.providers.signOutConfirmNamed",
  "settings.providers.signOutFailed",
  "settings.providers.signedOut",
  "settings.providers.signOutTimedOut",
] as const;

describe("the cloud-provider list is translated everywhere", () => {
  it("English defines every key the component renders, in the Settings module", () => {
    for (const key of RENDERED) {
      expect(settingsSecurityEn[key], `en["${key}"] should exist`).toBeTruthy();
      // Settings says some of them in plainer words (settings-translations.ts); none may go missing.
      expect(translations.en[key], `en["${key}"] missing from the merged table`).toBe(settingsTranslations.en[key] ?? settingsSecurityEn[key]);
    }
    expect(KEYS.sort()).toEqual([...RENDERED].sort());
  });

  // The sign-out shows a word or two and names the provider only for
  // assistive tech and in its tooltip (TASK-2246). That name must carry the
  // words on the button — WCAG's label-in-name — or a voice user saying what
  // they see does not reach it.
  it("the sign-out's names carry the words on the button, in every language", () => {
    for (const table of [editionEn, ...NON_EN.map((locale) => OVERRIDES[locale])]) {
      expect(table["settings.providers.signOutConfirmNamed"].startsWith(table["settings.providers.signOutConfirm"])).toBe(true);
      expect(table["settings.providers.signOut"].toLowerCase()).toContain(table["settings.providers.signOutShort"].toLowerCase());
    }
  });

  it("the switch's name carries the provider's own label", () => {
    expect(editionEn["settings.providers.enable"]).toContain("{name}");
  });

  // Every connected row has its own sign-out (TASK-2114): the button, its
  // failure and its note name THAT row's provider, never ClawBox AI's alone.
  it("the sign-out names the row's own provider", () => {
    for (const key of NAMED_SIGN_OUT) {
      expect(editionEn[key], key).toContain("{name}");
      expect(editionEn[key], key).not.toContain("ClawBox AI");
    }
  });

  for (const locale of NON_EN) {
    it(`'${locale}' translates every key, in its own words`, () => {
      const table = OVERRIDES[locale];
      const missing = KEYS.filter((k) => typeof table[k] !== "string" || table[k].length === 0);
      expect(missing, `${locale} is missing ${missing.length} key(s)`).toEqual([]);
      const english = KEYS.filter((k) => table[k] === editionEn[k]);
      expect(english, `${locale} still renders English for ${english.length} key(s)`).toEqual([]);
    });

    it(`'${locale}' keeps the {name} placeholder`, () => {
      expect(OVERRIDES[locale]["settings.providers.enable"]).toContain("{name}");
      for (const key of NAMED_SIGN_OUT) {
        expect(OVERRIDES[locale][key], key).toContain("{name}");
        expect(OVERRIDES[locale][key], key).not.toContain("ClawBox AI");
      }
    });
  }

  // The badge is the desktop catalogue's word, shared with ProviderDefaultHero
  // so both surfaces can never disagree on what "Default" is called.
  it("the Default badge is the desktop catalogue's, in every locale", () => {
    const key = "settings.providers.default";
    expect(editionEn[key]).toBeUndefined();
    for (const locale of Object.keys(translations) as Locale[]) {
      expect(desktopTranslations[locale][key], `desktop.${locale}["${key}"]`).toBeTruthy();
      expect(translations[locale][key]).toBe(settingsTranslations[locale][key] ?? desktopTranslations[locale][key]);
    }
  });
});

describe("the edition catalogue shadows nothing", () => {
  // translations.ts merges the edition catalogue LAST, so an edition key that
  // also exists in desktop or clawkeep silently wins for EVERY consumer of
  // that key — the per-catalogue parity suites only compare locales within one
  // catalogue and would never notice. Keep the collision set empty.
  it("no edition key also exists in the desktop or clawkeep catalogue", () => {
    const editionKeys = Object.keys(editionEn);
    const inDesktop = editionKeys.filter((k) => k in desktopTranslations.en);
    const inClawkeep = editionKeys.filter((k) => k in clawkeepTranslations.en);
    expect(inDesktop, "edition keys shadowing desktop-translations").toEqual([]);
    expect(inClawkeep, "edition keys shadowing clawkeep-translations").toEqual([]);
  });
});
