"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { loadTheme, useTheme } from "@/lib/theme";

/** Keeps the page in the person's theme: the device's own switch, another tab's pick, and what the box remembers. */
export default function ThemeSync() {
  useTheme();
  const path = usePathname();
  // Where someone is signed in; the sign-in page and the wizard have nobody to ask about.
  const signedIn = path === "/" || path.startsWith("/app/") || path === "/setup/settings";
  useEffect(() => {
    if (signedIn) void loadTheme();
  }, [signedIn]);
  return null;
}
