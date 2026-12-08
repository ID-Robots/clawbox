"use client";

import { createContext, useContext, useState, useCallback, useEffect, useRef, type ReactNode } from "react";
import { UI_LANGUAGE_READ } from "@/lib/ui-language-read";
import { loadLocaleTable } from "@/lib/translation-chunks";

export type Locale = "en" | "bg" | "de" | "es" | "fr" | "it" | "ja" | "nl" | "sv" | "zh";

export interface LangOption {
  code: Locale;
  flag: string;
  label: string;
}

export const LANGUAGES: LangOption[] = [
  { code: "en", flag: "🇬🇧", label: "English" },
  { code: "bg", flag: "🇧🇬", label: "Български" },
  { code: "de", flag: "🇩🇪", label: "Deutsch" },
  { code: "es", flag: "🇪🇸", label: "Español" },
  { code: "fr", flag: "🇫🇷", label: "Français" },
  { code: "it", flag: "🇮🇹", label: "Italiano" },
  { code: "ja", flag: "🇯🇵", label: "日本語" },
  { code: "nl", flag: "🇳🇱", label: "Nederlands" },
  { code: "sv", flag: "🇸🇪", label: "Svenska" },
  { code: "zh", flag: "🇨🇳", label: "中文" },
];

const VALID_LOCALES = new Set<string>(LANGUAGES.map((l) => l.code));

interface I18nContextValue {
  locale: Locale;
  /**
   * False while `locale` is still the provisional "en" every provider starts
   * at, true once the `pref:ui_language` fetch below has answered.
   *
   * Copy does not care — English strings for a few hundred milliseconds are
   * invisible next to the un-styled flash. Anything that acts on the locale
   * does: the mascot would seed itself from the English pack and fire
   * `GET /setup-api/mascot-lines?locale=en` on a Bulgarian box, which also
   * kicks off a three-minute on-device generation for a language that box
   * will never render. Consumers with a side effect must wait for this.
   */
  localeResolved: boolean;
  setLocale: (locale: Locale) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
  /**
   * The language of the table `t` reads, which can lag `locale` or stay
   * behind it: a load that failed (offline mid-update) keeps the previous
   * table. "en" while none, or only the English base, is loaded.
   */
  tableLocale?: Locale;
}

const I18nContext = createContext<I18nContextValue | null>(null);

const fallbackT = (key: string) => key;
// No provider above us: "en" is not provisional here, it is final.
const fallbackCtx: I18nContextValue = { locale: "en", localeResolved: true, setLocale: () => {}, t: fallbackT, tableLocale: "en" };

export function useT() {
  const ctx = useContext(I18nContext);
  return ctx ?? fallbackCtx;
}

function detectLocale(): Locale {
  if (typeof navigator === "undefined") return "en";
  const lang = navigator.language?.slice(0, 2).toLowerCase();
  return VALID_LOCALES.has(lang) ? (lang as Locale) : "en";
}

/**
 * Keep `<html lang>` in step with the locale the UI is actually rendering.
 *
 * The root layout is a server component and every route (desktop, /login, the
 * captive portal) shares it, while the locale is only known on the client —
 * it comes from the `pref:ui_language` preference, falling back to
 * `navigator.language`. So the attribute is written from an effect rather than
 * from render: the server keeps emitting `lang="en"`, hydration sees exactly
 * what was serialized, and the correction lands one commit later. Without it a
 * screen reader pronounces Bulgarian, Japanese or German copy with an English
 * voice — every locale but `en` is affected.
 *
 * Only the OUTERMOST provider writes: SettingsApp mounts nested I18nProviders
 * for the embedded AIModelsStep, and each of those starts at "en" and only
 * learns the real locale after its own fetch resolves, so letting them write
 * would flip the document back to English every time Settings opened.
 */
export function useSyncHtmlLang(locale: Locale, isRootProvider: boolean) {
  useEffect(() => {
    if (!isRootProvider || typeof document === "undefined") return;
    document.documentElement.setAttribute("lang", locale);
  }, [locale, isRootProvider]);
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>("en");
  const [localeResolved, setLocaleResolved] = useState(false);
  const [translations, setTranslations] = useState<Record<string, string> | null>(null);
  const [tableLocale, setTableLocale] = useState<Locale>("en");
  // Read BEFORE this provider's own value is published, so it sees the parent
  // context (null when this is the outermost provider on the page).
  useSyncHtmlLang(locale, useContext(I18nContext) === null);

  /** Set once the user picks a language by hand; see `resolve` below. */
  const explicitPickRef = useRef(false);

  // Load saved preference or detect from browser. Every exit — including the
  // failure one — must flip `localeResolved`, or a consumer that waits for it
  // (the mascot) would stay silent forever on a box whose preferences endpoint
  // is briefly unreachable.
  useEffect(() => {
    const resolve = (next: Locale) => {
      // The user got there first: their pick is already saved and rendered,
      // and this fetch answers with the value from BEFORE that write.
      if (explicitPickRef.current) return;
      setLocaleState(next);
      setLocaleResolved(true);
    };
    // The one preference read the middleware answers with no session, built
    // from the same object the middleware and the route use: /login mounts
    // this provider too, and before that carve-out it was answered 401 and
    // fell back to the browser's language — so a box set to German greeted
    // its owner in English. A key added HERE alone would put it back there;
    // see src/lib/ui-language-read.ts.
    //
    // The answer is the SIGNED-IN person's language: the box default (the
    // owner's) with no session, a ClawBox user's own pick with theirs
    // (src/lib/user-language.ts). Never from a cache, which would hand the
    // previous person's answer to the next one on a shared browser.
    fetch(UI_LANGUAGE_READ.url, { cache: "no-store" })
      .then((r) => r.json())
      .then((data) => {
        const saved = data.ui_language;
        resolve(saved && VALID_LOCALES.has(saved) ? (saved as Locale) : detectLocale());
      })
      .catch(() => resolve(detectLocale()));
  }, []);

  // Load translations when locale changes. Layer the active locale on
  // top of English so any key missing from the active locale falls back
  // to the English copy instead of rendering as the raw key string.
  //
  // One chunk per locale (src/lib/translation-chunks.ts): the generated table
  // already carries English under every key the locale lacks, so a page parses
  // ~300 KB for the locale it renders instead of the 3.5 MB aggregate module.
  // The aggregate stays the fallback, so a stale or missing chunk (a build
  // without the generated files, a mid-update deploy) still renders.
  useEffect(() => {
    let cancelled = false;
    loadLocaleTable(locale)
      .then((table) => ({ table, loaded: locale }))
      .catch(() => import("@/lib/translations").then((mod) => {
        const enBase = mod.translations.en ?? {};
        const active = mod.translations[locale] ?? enBase;
        return { table: { ...enBase, ...active }, loaded: mod.translations[locale] ? locale : ("en" as Locale) };
      }))
      .then(({ table, loaded }) => {
        if (cancelled) return;
        setTranslations(table);
        setTableLocale(loaded);
      })
      // A chunk load can fail for reasons that are not bugs: the device is
      // offline mid-update, or the page is being torn down while this is in
      // flight. Keep whatever copy is already in state (English, or the raw
      // keys on a first load) rather than turning it into an unhandled
      // rejection — nothing here is recoverable by retrying.
      .catch(() => {});
    return () => { cancelled = true; };
  }, [locale]);

  const setLocale = useCallback((newLocale: Locale) => {
    setLocaleState(newLocale);
    // An explicit pick is as resolved as it gets, and it wins over the
    // in-flight preference fetch (see `explicitPickRef` above).
    explicitPickRef.current = true;
    setLocaleResolved(true);
    // The route decides whose pick this is from the session: the owner's sets
    // the box default and the agent's persona, any other user's is their own.
    fetch("/setup-api/preferences", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ui_language: newLocale }),
    }).catch(() => {});
  }, []);

  const t = useCallback(
    (key: string, params?: Record<string, string | number>): string => {
      let str = translations?.[key] ?? key;
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          str = str.replaceAll(`{${k}}`, String(v));
        }
      }
      return str;
    },
    [translations],
  );

  return (
    <I18nContext.Provider value={{ locale, localeResolved, setLocale, t, tableLocale }}>
      {children}
    </I18nContext.Provider>
  );
}
