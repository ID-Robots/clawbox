/**
 * Whose question an open review item is, and which of its pages the question
 * is about (person-question.ts asks it).
 *
 * THE RULE ({@link questionSide}). An item about a disputed fact is asked about
 * one of its candidates, by the page that holds that candidate's fact: the side
 * a person verified first, then the disputed claim's own, then the others; the
 * first whose page stands and has an owner who is a person here. So the fact
 * quoted, the page named and the person asked always belong together. An item
 * about no fact is about the first such page.
 *
 * THE LOOK ({@link openPageLook}). A box can have a thousand open items, almost
 * all of them somebody else's, and the chat turn that looks for its person's
 * one waits. So what the rule needs of a page (its owner, its facts' ids) is
 * kept in the state database (`page_facts`) with the stamp of the file it was
 * read from: a page is read again only when its file changed, which is also how
 * a page that changed owner is found at once. A look has a time limit
 * ({@link PageLook.limit}); what it read by then is kept, so the next turn goes
 * on where it stopped, and every item is reached however many stand before it.
 *
 * SERVER ONLY.
 */

import fs from "fs";
import type { PageFrontmatter } from "./schema";
import { isKnowledgePage, pageAbsPath, safePagePath } from "./paths";
import type { ReviewCandidate, ReviewItem } from "./review-store";
import { ownerVerified } from "./schema";
import { readClaimPages, runInTransaction, withStateDb } from "./state-db";
import { readPage, type VaultPage } from "./vault";

/** What the rule needs to know of a page. */
export interface PageFacts extends Pick<PageFrontmatter, "domain" | "owner"> {
  /** It can be read and is not deprecated: a question may be about it. */
  live: boolean;
  /** The ids of the facts on it, and of those a person verified. */
  claims: string[];
  verified: string[];
}

/** The look's time is over: what it read is kept, the next one goes on from there. */
export class LookOver extends Error {}

/** Pages a look reads at least, however slow the box: the next one gets further. */
export const MIN_PAGES_READ = 20;

export interface PageLook {
  /** What is known of a page now; null when there is none. Throws {@link LookOver} past the limit. */
  facts: (rel: string) => Promise<PageFacts | null>;
  /** Learn, in one go, where the facts these items name were last recorded. */
  about: (items: readonly ReviewItem[]) => void;
  /** The page a fact was last recorded on, for an item `about` was told of. */
  lastOn: (claimId: string) => string | undefined;
  /** Read no more pages after this (`performance.now()` time), past the first {@link MIN_PAGES_READ}; null: no limit. */
  limit: (until: number | null) => void;
  /** Keep what was read for the next look. */
  keep: () => void;
}

/** The file a page's facts were read from: any change to it changes this. Null when there is none. The number in front is the form of the facts kept. */
function stampOf(vault: string, rel: string): string | null {
  const st = fs.lstatSync(pageAbsPath(vault, rel), { throwIfNoEntry: false });
  return st?.isFile() ? `1:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}` : null;
}

function factsOf({ parsed }: VaultPage): PageFacts {
  if (!parsed.ok) return { domain: "", owner: "", live: false, claims: [], verified: [] };
  const fm = parsed.frontmatter;
  return {
    domain: fm.domain,
    owner: fm.owner,
    live: fm.status !== "deprecated",
    claims: fm.claims.map((c) => c.id),
    verified: fm.claims.filter((c) => ownerVerified(c, fm)).map((c) => c.id),
  };
}

export function openPageLook(vault: string): PageLook {
  type Kept = { page: string; stamp: string; facts: string };
  let kept: Map<string, Kept> | null = null;
  const keptPage = (page: string) =>
    (kept ??= new Map(withStateDb(vault, (db) => db.prepare("SELECT page, stamp, facts FROM page_facts").all() as unknown as Kept[]).map((r) => [r.page, r]))).get(page);
  const seen = new Map<string, PageFacts | null>();
  const fresh = new Map<string, { stamp: string; facts: PageFacts }>();
  const gone: string[] = [];
  const last = new Map<string, string>();
  let until: number | null = null;
  let read = 0;

  async function look(page: string): Promise<PageFacts | null> {
    // Taken before the read: a page written meanwhile is read again next time.
    const stamp = stampOf(vault, page);
    const known = keptPage(page);
    if (!stamp) {
      if (known) gone.push(page);
      return null;
    }
    if (known?.stamp === stamp) return JSON.parse(known.facts) as PageFacts;
    if (until !== null && read >= MIN_PAGES_READ && performance.now() > until) throw new LookOver();
    read += 1;
    const file = await readPage(page, vault).catch(() => null);
    if (!file) return null;
    const facts = factsOf(file);
    fresh.set(page, { stamp, facts });
    return facts;
  }

  return {
    async facts(rel) {
      const page = safePagePath(rel);
      if (!page || !isKnowledgePage(page)) return null;
      const known = seen.get(page);
      if (known !== undefined) return known;
      const facts = await look(page);
      seen.set(page, facts);
      return facts;
    },
    about(items) {
      for (const [id, page] of readClaimPages(vault, items.flatMap((i) => [i.claimId, ...i.candidates.map((c) => c.claimId)]).filter((id): id is string => !!id))) last.set(id, page);
    },
    lastOn: (id) => last.get(id),
    limit(at) {
      until = at;
    },
    keep() {
      if (fresh.size === 0 && gone.length === 0) return;
      withStateDb(vault, (db) => {
        const put = db.prepare("INSERT INTO page_facts (page, stamp, facts) VALUES (?, ?, ?) ON CONFLICT(page) DO UPDATE SET stamp = excluded.stamp, facts = excluded.facts");
        const drop = db.prepare("DELETE FROM page_facts WHERE page = ?");
        runInTransaction(db, () => {
          for (const [page, { stamp, facts }] of fresh) put.run(page, stamp, JSON.stringify(facts));
          for (const page of gone) drop.run(page);
        });
      });
      fresh.clear();
      gone.length = 0;
    },
  };
}

/** What an item's question is about, and whose it is. */
export interface QuestionSide {
  /** The person of the box who answers for `page`. */
  person: string;
  page: string;
  /** The candidate quoted, which `page` holds; null when the question is about the page itself. */
  candidate: number | null;
}

/**
 * The pages a candidate's fact is on: the one it names while that page has the
 * fact, else the one that has it now (its page was renamed or merged). When
 * none has it any more (`gone`), the page it was raised about.
 */
async function pagesHolding(item: ReviewItem, c: ReviewCandidate, look: PageLook): Promise<{ pages: string[]; gone: boolean }> {
  const id = c.claimId ?? (c.page ? null : item.claimId);
  const named = c.page ? [c.page] : item.pages;
  if (!id) return { pages: named, gone: false };
  const last = look.lastOn(id);
  const known = [...new Set([...named, ...(last ? [last] : []), ...item.pages])];
  for (const page of known) if ((await look.facts(page))?.claims.includes(id)) return { pages: [page], gone: false };
  return { pages: named.length > 0 ? named : known, gone: true };
}

/** The candidates in the order one is asked about: a person's verified side, the disputed claim's own, the others, then one no page says any more. */
async function sidesInOrder(item: ReviewItem, look: PageLook): Promise<Array<{ candidate: number; pages: string[] }>> {
  const sides = [];
  for (const [candidate, c] of item.candidates.entries()) {
    const { pages, gone } = await pagesHolding(item, c, look);
    const verified = !gone && !!c.claimId && !!(await look.facts(pages[0]))?.verified.includes(c.claimId);
    sides.push({ candidate, pages, rank: gone ? 3 : verified ? 0 : c.claimId === item.claimId ? 1 : 2 });
  }
  return sides.sort((a, b) => a.rank - b.rank || a.candidate - b.candidate);
}

/** Whose question `item` is and about what; null when no page of it is a person's here. `whose`: the username a page's owner is, when they are one. */
export async function questionSide(item: ReviewItem, look: PageLook, whose: (page: PageFacts) => string | undefined): Promise<QuestionSide | null> {
  const last = item.claimId ? look.lastOn(item.claimId) : undefined;
  const sides: Array<{ candidate: number | null; pages: string[] }> =
    // An answer is filed under the item's claim: with none, the question is about the page.
    item.claimId && item.candidates.length > 0
      ? await sidesInOrder(item, look)
      : [{ candidate: null, pages: [...item.pages, ...item.candidates.flatMap((c) => (c.page ? [c.page] : [])), ...(last ? [last] : [])] }];
  for (const { candidate, pages } of sides) {
    for (const page of pages) {
      const facts = await look.facts(page);
      const person = facts?.live ? whose(facts) : undefined;
      if (person) return { person, page, candidate };
    }
  }
  return null;
}
