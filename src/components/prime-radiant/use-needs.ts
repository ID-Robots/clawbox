"use client";

import { useEffect, useState } from "react";
import { API, prJson, type PageListEntry, type ReviewStatus, type RunRecord } from "../prime-radiant-ui";

export interface Needs {
  /** Facts that wait for the owner's word. */
  open: number;
  /** Nights whose changes wait to be taken in. */
  held: number;
  /** The last night that ended, for "tidied today". */
  lastNight: RunRecord | null;
}

/** What waits for the owner, for the start page and the mark in the list: a pointer, so an answer that does not come is only left out. */
export function useNeeds(revision: number, on: boolean): Needs | null {
  const [needs, setNeeds] = useState<Needs | null>(null);
  useEffect(() => {
    if (!on) return;
    const ctl = new AbortController();
    const init = { signal: ctl.signal };
    void Promise.all([
      prJson<{ counts?: Partial<Record<ReviewStatus, number>> }>(`${API}/review?status=open&limit=1`, init).catch(() => null),
      prJson<{ runs?: RunRecord[] }>(`${API}/nightly`, init).catch(() => null),
    ]).then(([review, nightly]) => {
      if (ctl.signal.aborted) return;
      const runs = nightly?.runs ?? [];
      setNeeds({
        open: review?.counts?.open ?? 0,
        held: runs.filter((r) => r.status === "held" && r.branch).length,
        lastNight: runs.find((r) => r.status !== "running") ?? null,
      });
    });
    return () => ctl.abort();
  }, [revision, on]);
  return needs;
}

const NEWEST = 6;
/** Beyond this many pages the newest ones are not looked for: it would mean reading the whole list, a request for every 500. */
const SOUGHT = 2000;

/** The pages written or changed last; none when they cannot be told, null while they are looked for. */
export function useNewest(revision: number): PageListEntry[] | null {
  const [newest, setNewest] = useState<PageListEntry[] | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    (async () => {
      const all: PageListEntry[] = [];
      for (let total = 1; all.length < total; ) {
        const got = await prJson<{ total: number; pages: PageListEntry[] }>(`${API}/pages?limit=500${all.length ? `&offset=${all.length}` : ""}`, { signal: ctl.signal });
        if (!Array.isArray(got?.pages) || got.pages.length === 0) break;
        if (got.total > SOUGHT) { setNewest([]); return; }
        all.push(...got.pages);
        total = got.total;
      }
      if (!ctl.signal.aborted) setNewest(all.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, NEWEST));
    })().catch(() => { if (!ctl.signal.aborted) setNewest((was) => was ?? []); });
    return () => ctl.abort();
  }, [revision]);
  return newest;
}
