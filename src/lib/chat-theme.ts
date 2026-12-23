"use client";

import { useCallback, useSyncExternalStore } from "react";

/**
 * The chat's appearance: dark (the default, and what the desktop around it is),
 * light, or whatever the device is set to. This browser's own choice, like the
 * phone's text size (chat-phone-layout.ts) — it says how THIS screen reads, and
 * a phone in the sun and a desktop at night want different answers.
 *
 * The resolved theme goes on <html> as `data-chat-theme`, because the chat's
 * sheets and menus are portalled to <body>; app/chat.css reads it only under
 * `.chat-surface`, so nothing outside a chat changes.
 */
export const CHAT_THEMES = ["dark", "light", "system"] as const;
export type ChatTheme = (typeof CHAT_THEMES)[number];
export const CHAT_THEME_STORAGE_KEY = "clawbox-chat-theme";
export const DEFAULT_CHAT_THEME: ChatTheme = "dark";

const LIGHT_QUERY = "(prefers-color-scheme: light)";
const listeners = new Set<() => void>();
/** The query the change listener was added to: `matchMedia` hands out a new one per call. */
let watched: MediaQueryList | null = null;
/** What this page chose when the browser would not keep it. */
let held: ChatTheme | null = null;

export function parseChatTheme(raw: string | null | undefined): ChatTheme {
  return CHAT_THEMES.find((theme) => theme === raw) ?? DEFAULT_CHAT_THEME;
}

function lightQuery(): MediaQueryList | null {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(LIGHT_QUERY) ?? null : null;
}

export function readChatTheme(): ChatTheme {
  if (held) return held;
  try {
    return parseChatTheme(window.localStorage?.getItem(CHAT_THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_CHAT_THEME;
  }
}

export function resolveChatTheme(theme: ChatTheme): "dark" | "light" {
  if (theme !== "system") return theme;
  return lightQuery()?.matches ? "light" : "dark";
}

function apply(): void {
  if (typeof document === "undefined") return;
  const resolved = resolveChatTheme(readChatTheme());
  if (resolved === "light") document.documentElement.dataset.chatTheme = "light";
  else delete document.documentElement.dataset.chatTheme;
}

function announce(): void {
  apply();
  for (const listener of [...listeners]) listener();
}

export function writeChatTheme(theme: ChatTheme): void {
  try {
    window.localStorage.setItem(CHAT_THEME_STORAGE_KEY, theme);
    held = null;
  } catch {
    held = theme;
  }
  announce();
}

function onStorage(event: StorageEvent): void {
  if (event.key === null || event.key === CHAT_THEME_STORAGE_KEY) announce();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener("storage", onStorage);
    watched = lightQuery();
    watched?.addEventListener?.("change", announce);
    apply();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    window.removeEventListener("storage", onStorage);
    watched?.removeEventListener?.("change", announce);
    watched = null;
  };
}

/** The owner's choice, and the way to change it. Mounting it applies the theme. */
export function useChatTheme(): [ChatTheme, (theme: ChatTheme) => void] {
  const theme = useSyncExternalStore(subscribe, readChatTheme, () => DEFAULT_CHAT_THEME);
  const set = useCallback((next: ChatTheme) => writeChatTheme(next), []);
  return [theme, set];
}
