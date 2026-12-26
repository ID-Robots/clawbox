import { UI_THEMES } from "@/lib/preference-schema";

/**
 * The look every page opens in (TASK-3907), for the server and the browser
 * alike: this file has nothing of either. NEXT_PUBLIC_CLAWBOX_DESKTOP_STYLE=shipped
 * at build time gives back the desktop as it was before, which is dark only.
 */
export const newLook = process.env.NEXT_PUBLIC_CLAWBOX_DESKTOP_STYLE !== "shipped";

/** Dark, light, or what the device is set to; the store is src/lib/theme.ts. */
export const THEMES = UI_THEMES;
export type Theme = (typeof THEMES)[number];
export const THEME_STORAGE_KEY = "clawbox-theme";
export const LIGHT_QUERY = "(prefers-color-scheme: light)";

/** Runs in <head>, before anything is painted (src/app/layout.tsx). Dark is what the page is sent in. */
export const THEME_SCRIPT = `try{var t=localStorage.getItem("${THEME_STORAGE_KEY}");if(t==="light"||(t==="system"&&matchMedia("${LIGHT_QUERY}").matches))document.documentElement.dataset.deskTheme="light"}catch(e){}`;
