"use client";

import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { dispatchOpenApp, onStandaloneAppPage, standaloneAppHref } from "@/lib/ui-events";
import { Button, Loading, Note, Section } from "./kit";
import { API, PrimeRadiantError, errorText, prJson, useStableT } from "./prime-radiant-ui";
import PageRow from "./prime-radiant/PageRow";

/** One hit as the search route answers it (Memory Shard's engine over the vault). */
interface SearchHit {
  source?: string;
  path: string;
  id: string;
  kind: "page" | "claim";
  type: string;
  title: string;
  snippet: string;
  score: number;
  similarity?: number;
  verified: boolean;
}

interface SearchAnswer {
  initialised?: boolean;
  shardEnabled?: boolean;
  indexing?: boolean;
  results?: SearchHit[];
}

type Notice = "unavailable" | "shardOff" | "indexing" | "noResults" | null;

/**
 * The index stores every chunk led by its page's title (`Title\n\nbody…`,
 * `Title: claim`) so a chunk from the middle of a page still says what it is
 * about. The row already shows the title, so the snippet drops that lead.
 */
function snippetBody(hit: Pick<SearchHit, "title" | "snippet">): string {
  const title = hit.title.trim();
  const text = hit.snippet;
  if (title) {
    for (const lead of [`${title}\n\n`, `${title}: `]) {
      if (text.startsWith(lead)) return text.slice(lead.length).trim();
    }
  }
  return text.trim();
}

/** A content search Pages asked for: the words, and a count so the same words can be asked again. */
export interface SearchRequest {
  q: string;
  n: number;
}

/**
 * Searching inside pages, under the start page's question and the search
 * field of Pages: the vault through Memory Shard's engine (`GET search`), run
 * when the owner presses Enter or the search button (typing alone only
 * filters the list by title).
 * Memory Shard is the search engine; Prime Radiant is one of its sources, so
 * with Memory Shard switched off there is nothing to search: this says so and
 * leads there.
 * A server that predates the route answers 404, which reads as "not on this
 * box yet" rather than as an error.
 */
export default function PrimeRadiantSearch({ request, onOpenPage, onClose, onBusy }: {
  request: SearchRequest;
  onOpenPage: (path: string) => void;
  onClose: () => void;
  onBusy?: (busy: boolean) => void;
}) {
  const { t, locale } = useT();
  const stableT = useStableT();
  /** The answer, and to which question: the old one is no answer to a new question. */
  const [answered, setAnswered] = useState<{ to: SearchRequest; results: SearchHit[] | null; notice: Notice; error: string | null } | null>(null);
  const { results, notice, error } = answered?.to === request ? answered : { results: null, notice: null, error: null };

  useEffect(() => {
    const ctl = new AbortController();
    onBusy?.(true);
    prJson<SearchAnswer>(`${API}/search?${new URLSearchParams({ q: request.q, limit: "20" })}`, { signal: ctl.signal })
      .then((answer) => {
        if (ctl.signal.aborted) return;
        const hits = Array.isArray(answer?.results) ? answer.results : [];
        setAnswered({ to: request, results: hits, error: null, notice: answer?.shardEnabled === false ? "shardOff" : answer?.indexing ? "indexing" : hits.length === 0 ? "noResults" : null });
      })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError" || ctl.signal.aborted) return;
        const missing = err instanceof PrimeRadiantError && err.status === 404;
        setAnswered({ to: request, results: null, notice: missing ? "unavailable" : null, error: missing ? null : errorText(err, stableT) });
      })
      .finally(() => {
        if (!ctl.signal.aborted) onBusy?.(false);
      });
    return () => ctl.abort();
    // `onBusy` is the parent's setter; a new request is what runs a search.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, stableT]);

  const percent = (n: number) => new Intl.NumberFormat(locale, { style: "percent" }).format(Math.max(0, Math.min(1, n)));
  const shard = () => (onStandaloneAppPage() ? window.location.assign(standaloneAppHref("memory-shard")) : dispatchOpenApp("memory-shard"));
  const looking = results === null && !notice && !error;

  return (
    <Section title={t("primeRadiant.search.insideTitle")} testId="prime-radiant-search" bare={!looking && !(results && results.length > 0)}
      action={<Button kind="quiet" small only icon="close" onClick={onClose} aria-label={t("primeRadiant.search.close")} title={t("primeRadiant.search.close")} testId="prime-radiant-search-close" />}>
      {looking && <Loading label={t("primeRadiant.search.searching")} rows={2} />}
      {error && <Note tone="bad" testId="prime-radiant-search-error">{error}</Note>}
      {notice && (
        <div data-testid="prime-radiant-search-notice" data-notice={notice}>
          <Note tone={notice === "shardOff" ? "warn" : undefined} icon={notice === "noResults" ? "search_off" : notice === "indexing" ? "hourglass_top" : undefined}
            action={notice === "shardOff" && <Button onClick={shard}>{t("primeRadiant.search.openShard")}</Button>}>
            {t(`primeRadiant.search.${notice}`, { q: request.q })}
          </Note>
        </div>
      )}
      {results && results.length > 0 && (
        <div data-testid="prime-radiant-search-results" aria-live="polite">
          {results.map((hit) => (
            // A fact is its own answer, with the page it stands on under it; a page is found by its name.
            <PageRow key={`${hit.kind}:${hit.id}:${hit.path}`} path={hit.path} title={hit.kind === "claim" ? snippetBody(hit) : hit.title} verified={hit.verified} onOpen={onOpenPage} testId="prime-radiant-search-hit"
              about={(
                <>
                  {hit.kind === "page" && <span className="pr-passage">{snippetBody(hit)}</span>}
                  <span className="k-small" title={hit.kind === "claim" ? hit.id : hit.path}>{hit.kind === "claim" && `${hit.title} · `}{t("primeRadiant.search.score", { value: percent(hit.score) })}</span>
                </>
              )} />
          ))}
        </div>
      )}
    </Section>
  );
}
