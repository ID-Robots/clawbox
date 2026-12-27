"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SearchRequest } from "../PrimeRadiantSearch";
import { API, errorText, prJson, useStableT, type PageListEntry } from "../prime-radiant-ui";

export interface Filters {
  type: string;
  domain: string;
  verified: "" | "true" | "false";
  q: string;
}

export const NO_FILTERS: Filters = { type: "", domain: "", verified: "", q: "" };
/** The most the route gives at once. */
const AT_ONCE = 500;

interface Answer { total: number; pages: PageListEntry[] }

function pagesUrl(filters: Filters, offset: number): string {
  const q = new URLSearchParams();
  if (filters.type) q.set("type", filters.type);
  if (filters.domain) q.set("domain", filters.domain);
  if (filters.verified) q.set("verified", filters.verified);
  if (filters.q.trim()) q.set("q", filters.q.trim());
  q.set("limit", String(AT_ONCE));
  if (offset > 0) q.set("offset", String(offset));
  return `${API}/pages?${q}`;
}

/** The list of pages under the filters the owner set, kept by the window so that a page opened from it leads back to the same list. */
export function usePages(revision: number, on: boolean) {
  const stableT = useStableT();
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [list, setList] = useState<Answer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  /** The search inside pages last asked for. */
  const [searched, setSearched] = useState<SearchRequest | null>(null);
  /** Which list `more` was asked for: another one on screen by then takes nothing from it. */
  const current = useRef<Answer | null>(null);

  const loadList = useCallback(async (signal: AbortSignal) => {
    try {
      const answer = await prJson<Answer>(pagesUrl(filters, 0), { signal });
      // The filters moved on while this answer was in flight: it is not theirs.
      if (signal.aborted) return;
      current.current = answer;
      setList(answer);
      setError(null);
    } catch (err) {
      if ((err as Error)?.name === "AbortError" || signal.aborted) return;
      setError(errorText(err, stableT));
    }
  }, [filters, stableT]);

  useEffect(() => {
    if (!on) return;
    const ctl = new AbortController();
    const timer = setTimeout(() => void loadList(ctl.signal), filters.q ? 200 : 0);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [on, loadList, filters.q, revision]);

  /** The next pages of the same list. */
  const more = async () => {
    const was = current.current;
    if (!was || adding) return;
    setAdding(true);
    try {
      const answer = await prJson<Answer>(pagesUrl(filters, was.pages.length));
      if (current.current !== was) return;
      const known = new Set(was.pages.map((p) => p.path));
      const next = { total: answer.total, pages: [...was.pages, ...answer.pages.filter((p) => !known.has(p.path))] };
      current.current = next;
      setList(next);
      setError(null);
    } catch (err) {
      setError(errorText(err, stableT));
    } finally {
      setAdding(false);
    }
  };

  return {
    filters,
    set: (patch: Partial<Filters>) => {
      // The list on screen is the old filters': `more` waits for the first page of the new ones.
      current.current = null;
      setFilters((f) => ({ ...f, ...patch }));
    },
    filtered: !!(filters.q || filters.type || filters.domain || filters.verified),
    list, error, more, adding, searched, setSearched,
  };
}
export type Pages = ReturnType<typeof usePages>;
