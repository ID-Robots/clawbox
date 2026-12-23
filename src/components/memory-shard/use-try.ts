"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";

const SEARCH = "/setup-api/clawkeep/memory/search";

/** One passage that was found. `path` is a name the index gave it, not a place on the disk. */
export interface Found { path: string; title?: string; snippet: string; source?: string }

/**
 * Who answers a question here: this page (`search`), or the assistant in the
 * chat (`chat`: the index is OpenClaw's, and it searches it while it talks).
 */
export type AnsweredBy = "unknown" | "search" | "chat";

/** Trying the memory out: one question, the passages that answer it. */
export function useTry(on: boolean) {
  const { t } = useT();
  const [by, setBy] = useState<AnsweredBy>("unknown");
  const [asked, setAsked] = useState("");
  const [found, setFound] = useState<Found[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [looking, setLooking] = useState(false);
  const ctl = useRef<AbortController | null>(null);
  useEffect(() => () => ctl.current?.abort(), []);

  // Asked with no question in it: the route says at once who searches here (409 `edition`) or that
  // the question is missing (400), and never wakes the model for it.
  useEffect(() => {
    if (!on) return;
    const mine = new AbortController();
    fetch(SEARCH, { signal: mine.signal })
      .then(async (res) => {
        const body = await res.json().catch(() => null) as { code?: unknown } | null;
        if (mine.signal.aborted) return;
        if (res.status === 409 && body?.code === "edition") setBy("chat");
        else if (res.status === 400 || res.ok) setBy("search");
      })
      .catch(() => undefined);
    return () => mine.abort();
  }, [on]);

  const clear = useCallback(() => {
    ctl.current?.abort();
    setLooking(false);
    setFound(null);
    setError(null);
    setAsked("");
  }, []);

  const ask = useCallback(async (question: string) => {
    const q = question.trim();
    if (!q) return;
    ctl.current?.abort();
    const mine = new AbortController();
    ctl.current = mine;
    setLooking(true);
    setError(null);
    setAsked(q);
    try {
      const res = await fetch(`${SEARCH}?q=${encodeURIComponent(q)}&limit=6`, { signal: mine.signal });
      const body = await res.json().catch(() => null) as { results?: unknown; code?: unknown } | null;
      if (mine.signal.aborted) return;
      if (res.status === 409 && body?.code === "edition") { setBy("chat"); setFound(null); return; }
      if (!res.ok || !Array.isArray(body?.results)) {
        setFound(null);
        setError(t(res.status === 409 ? "clawkeep.memory.disabledError" : "mem.try.failed"));
        return;
      }
      setFound(body.results.flatMap((raw) => {
        const r = raw as Partial<Found> | null;
        return typeof r?.path === "string" && r.path ? [{ path: r.path, title: typeof r.title === "string" && r.title ? r.title : undefined, snippet: typeof r.snippet === "string" ? r.snippet : "", source: typeof r.source === "string" ? r.source : undefined }] : [];
      }));
    } catch {
      if (!mine.signal.aborted) { setFound(null); setError(t("mem.try.failed")); }
    } finally {
      if (!mine.signal.aborted) setLooking(false);
    }
  }, [t]);

  return { by, asked, found, error, looking, ask, clear };
}
