"use client";

import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { dispatchOpenApp, onStandaloneAppPage, standaloneAppHref } from "@/lib/ui-events";
import { Button, Row } from "./kit";
import { API, PRIME_RADIANT_CHANGED_EVENT, PRODUCT_NAME, type PrimeRadiantStatus } from "./prime-radiant-ui";

/**
 * One row on Memory Shard's page: the Prime Radiant wiki is one of the
 * sources it searches, with the page count and a way into the wiki app.
 *
 * Drawn only once the wiki exists — the status read creates nothing, and a
 * box that never opened Prime Radiant has no wiki for Memory Shard to search.
 * A server that predates Prime Radiant answers 404, and the line simply is
 * not drawn.
 *
 * Read again when the window comes back into view and when a Prime Radiant
 * window on this desktop makes or changes the vault, so a Memory Shard window
 * that was open before the wiki existed does not keep leaving it out.
 */
export default function PrimeRadiantShardSource({ onPages }: { onPages?: (pages: number) => void } = {}) {
  const { t, locale } = useT();
  const [pages, setPages] = useState<number | null>(null);
  useEffect(() => { onPages?.(pages ?? 0); }, [pages, onPages]);

  useEffect(() => {
    let ctl: AbortController | null = null;
    const read = () => {
      ctl?.abort();
      const mine = new AbortController();
      ctl = mine;
      fetch(`${API}/status`, { cache: "no-store", signal: mine.signal })
        .then((res) => (res.ok ? (res.json() as Promise<PrimeRadiantStatus>) : null))
        .then((s) => {
          if (mine.signal.aborted || !s) return;
          if (s.initialised === true && typeof s.vault?.pages === "number") setPages(s.vault.pages);
          else if (s.initialised === false) setPages(null);
        })
        .catch(() => undefined);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") read();
    };
    read();
    window.addEventListener(PRIME_RADIANT_CHANGED_EVENT, read);
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      ctl?.abort();
      window.removeEventListener(PRIME_RADIANT_CHANGED_EVENT, read);
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const open = () => {
    // `/app/memory-shard` has no desktop listening for the open-app event.
    if (onStandaloneAppPage()) window.location.assign(standaloneAppHref("prime-radiant"));
    else dispatchOpenApp("prime-radiant");
  };

  if (pages === null) return null;
  return (
    <Row icon="auto_stories" label={PRODUCT_NAME} help={t("mem.wiki", { n: pages.toLocaleString(locale) })} testId="memory-shard-prime-radiant-source" wrap>
      <Button kind="quiet" small onClick={open} testId="memory-shard-prime-radiant-open">{t("primeRadiant.shardSourceOpen")}</Button>
    </Row>
  );
}
