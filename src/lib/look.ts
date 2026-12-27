import { UI_THEMES } from "@/lib/preference-schema";

/**
 * The look every page opens in (TASK-3907), for the server and the browser
 * alike: this file has nothing of either. NEXT_PUBLIC_CLAWBOX_DESKTOP_STYLE=shipped
 * at build time gives back the desktop as it was before, which is dark only.
 */
export const newLook = process.env.NEXT_PUBLIC_CLAWBOX_DESKTOP_STYLE !== "shipped";

/** Dark or light; the store is src/lib/theme.ts. */
export const THEMES = UI_THEMES;
export type Theme = (typeof THEMES)[number];
/** What people read: names, so the same in every language. */
export const THEME_NAMES: Record<Theme, string> = { dark: "Anthropomorphic", light: "Open Air" };
export const THEME_STORAGE_KEY = "clawbox-theme";

/** Runs in <head>, before anything is painted (src/app/layout.tsx). Dark is what the page is sent in. */
export const THEME_SCRIPT = `try{if(localStorage.getItem("${THEME_STORAGE_KEY}")==="light")document.documentElement.dataset.deskTheme="light"}catch(e){}`;
