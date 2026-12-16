/**
 * The Store's search, made to find an app by its slug.
 *
 * The search itself is the portal's (clawbox.com/api/store/apps?q=), and it
 * matches words, not slugs: "audiobook player" finds Audiobook Player while
 * "audiobook-player" — the id the app is installed, linked and talked about
 * under — finds nothing. Turning every '-' into a space is not the answer
 * either: "one-mail" finds One-mail and "one mail" does not.
 *
 * So a slug-shaped query is asked three ways and the answers merged: as typed,
 * as words, and as an exact slug (the listing's own record). Never fewer
 * results than the query alone gave. Everything else goes to the portal as it
 * always did.
 */

import { CLAWBOX_APP_SOURCE } from "./store-categories";

/** Lower-case words joined by single '-' or '_', the shape a Store slug has. */
const SLUG_QUERY_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/;
const MAX_SLUG_CHARS = 64;

export interface SlugSearch {
  /** The query as a slug, for the portal's per-app record. */
  slug: string;
  /** The same query as words, for the portal's search. */
  words: string;
}

/** A slug-shaped query's two other spellings; null for any other query. */
export function slugSearch(q: string): SlugSearch | null {
  const slug = q.trim().toLowerCase();
  if (slug.length > MAX_SLUG_CHARS || !SLUG_QUERY_RE.test(slug)) return null;
  return { slug, words: slug.replace(/[-_]/g, " ") };
}

type Listing = Record<string, unknown>;

function listingsOf(body: unknown): Listing[] {
  const apps = (body as { apps?: unknown } | null)?.apps;
  return Array.isArray(apps) ? apps.filter((a): a is Listing => !!a && typeof a === "object") : [];
}

/** A record's kind in the words of the portal's `kind` filter. */
function kindOf(listing: Listing): unknown {
  if (listing.source === CLAWBOX_APP_SOURCE) return "app";
  return listing.kind ?? "skill";
}

/**
 * One list out of the three answers: the exact slug first, then the query's
 * own results, then the words', each app once and at most `limit` of them —
 * one more on a page of the newer list API (`paged`), when the exact record
 * leads.
 *
 * The exact record joins only when the search would have shown it: its slug
 * is the query, it is not hidden, it sits in the category being browsed, it
 * is of the kind asked for, and it is validated unless everything was asked.
 */
export function mergeSlugSearch(input: {
  slug: string;
  limit: number;
  category: string | null;
  kind?: string | null;
  scope?: string | null;
  paged?: boolean;
  asTyped: unknown;
  asWords: unknown;
  exact: unknown;
}): { total: number; apps: Listing[] } {
  const exact = input.exact && typeof input.exact === "object" ? (input.exact as Listing) : null;
  const exactShown = exact
    && exact.slug === input.slug
    && exact.hidden !== true
    && (!input.category || exact.category === input.category)
    // An explicit kind admits that kind only. An older portal names no kind on
    // a skill, and a ClawBox app's `kind` is its manifest's (webapp, server).
    && (input.kind === "all" || (input.kind ? kindOf(exact) === input.kind : exact.kind !== "plugin"))
    && (input.scope === "all" || exact.validated !== false);
  const seen = new Set<string>();
  const apps: Listing[] = [];
  // One more when the exact record leads on a page: it must not push the
  // query's own last result off a page the portal's cursor has already moved
  // past. A call without paging (app_search) keeps its `limit`.
  const cap = input.limit + (exactShown && input.paged ? 1 : 0);
  for (const app of [...(exactShown ? [exact] : []), ...listingsOf(input.asTyped), ...listingsOf(input.asWords)]) {
    const key = typeof app.slug === "string" ? app.slug : null;
    if (key !== null) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    apps.push(app);
    if (apps.length >= cap) break;
  }
  const reported = Number((input.asTyped as { total?: unknown } | null)?.total);
  return { total: Math.max(Number.isFinite(reported) ? reported : 0, apps.length), apps };
}
