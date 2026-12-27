"use client";

import { useCallback, useSyncExternalStore } from "react";
import { LIGHT_QUERY, newLook, THEMES, THEME_STORAGE_KEY, type Theme } from "@/lib/look";

/**
 * How ClawBox reads: dark (the default), light, or whatever the device is set
 * to. One value for all of it — the desktop, every app, the chat, the Vault,
 * the sign-in page — chosen in Settings > Look & language.
 *
 * It is each person's own and the box remembers it (`ui_theme`, the preferences
 * route keeps one per user). This browser holds a copy, for two reasons: the
 * script in the page's head puts it on <html> before the first paint, so no
 * other theme flashes by, and other tabs and the Vault's frame hear of a change
 * through `storage`. The resolved theme is `<html data-desk-theme>`.
 */
export const DEFAULT_THEME: Theme = "dark";
const THEME_PREFERENCE = "ui_theme";

const listeners = new Set<() => void>();
/** What this page chose when the browser would not keep it. */
let held: Theme | null = null;
/** The person picked one on this page: an answer still on its way from the box is older. */
let picked = false;

export function parseTheme(raw: unknown): Theme {
  return THEMES.find((theme) => theme === raw) ?? DEFAULT_THEME;
}

function lightQuery(): MediaQueryList | null {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(LIGHT_QUERY) ?? null : null;
}

export function readTheme(): Theme {
  if (held) return held;
  try {
    return parseTheme(window.localStorage?.getItem(THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_THEME;
  }
}

export function resolveTheme(theme: Theme): "dark" | "light" {
  if (theme !== "system") return theme;
  return lightQuery()?.matches ? "light" : "dark";
}

/** The shipped look has one theme. */
function apply(): void {
  if (typeof document === "undefined" || !newLook) return;
  const shown = resolveTheme(readTheme());
  document.documentElement.dataset.deskTheme = shown;
  // A phone's own bar around the page.
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", shown === "light" ? "#f5f6f8" : "#0a0f1a");
}

function announce(): void {
  apply();
  for (const listener of [...listeners]) listener();
}

function keep(theme: Theme): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    held = null;
  } catch {
    held = theme;
  }
  announce();
}

/** The person's pick: on screen at once, and kept on the box as theirs. */
export function writeTheme(theme: Theme): void {
  picked = true;
  keep(theme);
  void fetch("/setup-api/preferences", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ [THEME_PREFERENCE]: theme }),
  }).catch(() => {});
}

/** What the box holds for whoever is signed in; no answer changes nothing. */
export async function loadTheme(): Promise<void> {
  try {
    const answer = await fetch(`/setup-api/preferences?keys=${THEME_PREFERENCE}`, { cache: "no-store" });
    if (!answer.ok) return;
    const theme = parseTheme(((await answer.json()) as Record<string, unknown>)[THEME_PREFERENCE]);
    if (!picked && theme !== readTheme()) keep(theme);
  } catch {
    // The copy this browser holds stands.
  }
}

function onStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
  // Chosen in another tab: later than any answer this one still waits for.
  if (event.key !== null) picked = true;
  announce();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener("storage", onStorage);
    lightQuery()?.addEventListener?.("change", announce);
    apply();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    window.removeEventListener("storage", onStorage);
    lightQuery()?.removeEventListener?.("change", announce);
  };
}

/** The person's choice, and the way to change it. Mounting it applies the theme. */
export function useTheme(): [Theme, (theme: Theme) => void] {
  const theme = useSyncExternalStore(subscribe, readTheme, () => DEFAULT_THEME);
  const set = useCallback((next: Theme) => writeTheme(next), []);
  return [theme, set];
}
