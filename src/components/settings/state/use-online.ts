"use client";

import { useEffect, useState } from "react";
import type { SettingsContext } from "./context";

/** The AIs that answer without the internet: the box's own, and the owner's server on their network. */
const NEEDS_NO_INTERNET = new Set(["llamacpp", "ollama", "clawlocal", "clawext"]);
export const needsInternet = (provider: string | null | undefined): boolean => !!provider && !NEEDS_NO_INTERNET.has(provider);

/** Is the box online? Asked when a page that says so opens; null while nobody has answered. */
export function useOnline({ reads, page }: SettingsContext): boolean | null {
  const [online, setOnline] = useState<boolean | null>(null);
  const asks = reads && (page === "home" || page === "ai");
  useEffect(() => {
    if (!asks) return;
    let alive = true;
    fetch("/setup-api/network/internet", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive && typeof d?.online === "boolean") setOnline(d.online); })
      .catch(() => {});
    return () => { alive = false; };
    // `page` too: from one of the two to the other is a new look, and the answer can have changed.
  }, [asks, page]);
  return online;
}
