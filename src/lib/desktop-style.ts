"use client";

/**
 * Desktop style directions (TASK-3837): a second look for the shell's icons and
 * menus, OFF unless something turns one on. With none on, every reader here
 * answers null and the shell draws exactly what it always drew.
 *
 * This module is the only part the desktop always loads, so it holds no
 * drawing: the icons, the stylesheet and the menu keys live in
 * src/components/desk/ and arrive by a dynamic import when a direction is
 * asked for, by NEXT_PUBLIC_CLAWBOX_DESKTOP_STYLE (a build-time flag:
 * "keycap", "cutout" or "drafting", with "-light" for the light theme) or by
 * the mockup page (src/app/desktop-mockups).
 */

import type { NewAppWizardCardProps } from "@/components/NewAppWizardCard";
import { useSyncExternalStore, type ReactNode } from "react";
import type { StoreApp } from "@/components/AppStore";
import type { UISettings } from "@/components/SettingsApp";
import type { SavedTerminalTabs } from "@/lib/desktop-state";

/** The second round (TASK-3837): each lives in its own folder, src/components/desk/styles/<id>. */
export const SECOND_STYLE_IDS = ["glass", "clay", "chrome", "station", "neon", "pixel", "aurora", "comic", "sticker", "shell",
  // The desktop as it is, better made: src/components/desk/styles/_current holds what these four share.
  "polish", "jewel", "noir", "porcelain",
  // The new interface in today's colours (TASK-3907), beside Jewel.
  "classic"] as const;
export type SecondStyleId = (typeof SECOND_STYLE_IDS)[number];
export const DESKTOP_STYLE_IDS = ["keycap", "cutout", "drafting", ...SECOND_STYLE_IDS] as const;
export type DesktopStyleId = (typeof DESKTOP_STYLE_IDS)[number];
export type DesktopStyleTheme = "dark" | "light";
export interface DesktopStyleChoice {
  style: DesktopStyleId;
  theme: DesktopStyleTheme;
}

export interface DesktopStylePack extends DesktopStyleChoice {
  /** A built-in app's whole icon, tile included, filling its box. Null: the shipped one. */
  appIcon(appId: string): ReactNode | null;
  /** A shell glyph by its Material Symbols name. Null: the shipped glyph. */
  glyph(name: string, size: number): ReactNode | null;
  /** Wire a menu that just opened: roles, arrow keys, focus. Returns the undo. */
  openMenu(el: HTMLElement): () => void;
}

/** The looks whose apps are drawn in today's ClawBox colours. */
const CLASSIC_COLOURS: ReadonlySet<DesktopStyleId> = new Set(["classic"]);

let active: DesktopStylePack | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Turn a direction on (or, with null, back to the shipped look). */
export function setDesktopStylePack(pack: DesktopStylePack | null): void {
  active = pack;
  const root = document.documentElement;
  if (pack) {
    root.dataset.desk = pack.style;
    root.dataset.deskTheme = pack.theme;
    // The apps' own colours (src/components/kit): today's ClawBox ones, or without this Jewel's.
    if (CLASSIC_COLOURS.has(pack.style)) root.dataset.deskColours = "classic";
    else delete root.dataset.deskColours;
  } else {
    delete root.dataset.desk;
    delete root.dataset.deskTheme;
    delete root.dataset.deskColours;
  }
  for (const listener of [...listeners]) listener();
}

export function useDesktopStylePack(): DesktopStylePack | null {
  return useSyncExternalStore(subscribe, () => active, () => null);
}

/** "drafting-light" → the direction and its theme; anything else → null. */
export function parseDesktopStyle(value: string | null | undefined): DesktopStyleChoice | null {
  const match = /^([a-z]+)(?:-(dark|light))?$/.exec(value ?? "");
  const style = DESKTOP_STYLE_IDS.find((id) => id === match?.[1]);
  return style ? { style, theme: match?.[2] === "light" ? "light" : "dark" } : null;
}

/** The direction this build was made with, or null: the shipped look. */
export function builtInDesktopStyle(): DesktopStyleChoice | null {
  return parseDesktopStyle(process.env.NEXT_PUBLIC_CLAWBOX_DESKTOP_STYLE);
}

/**
 * What the mockup page puts inside a window in place of the app (which would
 * ask the box for the owner's real data). Never set on a desktop.
 */
/** What the window's own app would be given, for a demo that draws it itself; `pack` is the look that is on. */
export interface MockWindow { pack?: DesktopStylePack | null; meta?: Record<string, string>; installedApps?: string[]; storeApp?: StoreApp; icon?: ReactNode; terminal?: SavedTerminalTabs; onTerminalState?: (state: SavedTerminalTabs) => void; close?: () => void; planner?: NewAppWizardCardProps;
  actions?: { openApp: (appId: string, forceNew?: boolean, meta?: Record<string, string>) => void; installApp: (app: StoreApp) => void; requestUninstall: (appId: string) => void } }
/** An app this look still opens in a window of its own, where the desktop would open a page of Settings (`updates-in-settings.ts`). */
let mockOwnWindow: ((appId: string) => boolean) | null = null;
export function setMockOwnWindow(keeps: ((appId: string) => boolean) | null): void {
  mockOwnWindow = keeps;
}
export const keepsOwnWindow = (appId: string): boolean => mockOwnWindow?.(appId) ?? false;
type MockWindowContent = (app: { id: string; type: string; name: string }, settings?: UISettings, own?: MockWindow) => ReactNode | null;
let mockContent: MockWindowContent | null = null;
export function setMockWindowContent(render: MockWindowContent | null): void {
  mockContent = render;
}
export function mockWindowContent(app: { id: string; type: string; name: string }, settings?: UISettings, own?: MockWindow): ReactNode | null {
  return mockContent?.(app, settings, own) ?? null;
}
