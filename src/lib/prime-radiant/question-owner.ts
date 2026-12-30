/**
 * Whose question an open review item is, and which of its pages the question
 * is about (person-question.ts asks it).
 *
 * THE RULE ({@link questionSide}). An item about a disputed fact is asked about
 * one of its candidates, by a page that stands and SAYS that candidate's fact,
 * in the words the item quotes: the side a person verified first, then the
 * disputed claim's own, then the others; the first with an owner who is a
 * person here. So the fact quoted, the page named and the person asked always
 * belong together, and a fact that was removed from its page, or is in other
 * words there by now, is never quoted, nor listed as an answer.
 *
 * HOW A YES IS FILED ({@link Filing}). As a pick of the item's candidate, which
 * writes over the item's claim and retires every other side. Once a page has one
 * of the item's facts in other words that would take away words nobody was asked
 * about, so a side that stands beside a reworded one is `verify`: its own claim
 * is verified, and the item dismissed. An item that has a fact only in part (an
 * address taken out before a model saw it, a text cut at its most) reads as
 * reworded too.
 *
 * ABOUT THE PAGE. The question is about a page of the item as it is now, and a
 * yes only closes the item, when there is no side to ask about:
 * - no page that stands says any of its facts word for word, or none that does
 *   is a person's here;
 * - a yes could not be filed: the fact is longer than an answer may be, or it
 *   stands beside a reworded one with no claim id of its own, or under one that
 *   a page has in other words (a verified claim is on one page: it would be
 *   taken off that one);
 * - the item is about no fact.
 *
 * ONCE ASKED ({@link sideAsked}). A person's yes is about what they were asked,
 * and the chat was told how to file it, so a question that was given stays about
 * its own side, filed that way: it is that side's on a page of that person's, or
 * nothing. Never the other side, and never a pick once a side was reworded; one
 * given after the rewording is safe to file whatever the other side says next.
 *
 * THE LOOK ({@link openPageLook}). A box can have a thousand open items, almost
 * all of them somebody else's, and the chat turn that looks for its person's
 * one waits. So what the rule needs of a page (its owner, its facts) is
 * kept in the state database (`page_facts`) with the stamp of the file it was
 * read from: a page is read again only when its file changed, which is also how
 * a page that changed owner is found at once. A look has a time limit
 * ({@link PageLook.limit}); what it read by then is kept, so the next turn goes
 * on where it stopped, and every item is reached however many stand before it.
 *
 * SERVER ONLY.
 */

import crypto from "crypto";
import fs from "fs";
import { claimTextKey } from "./claims";
import type { PageFrontmatter } from "./schema";
import { isKnowledgePage, pageAbsPath, safePagePath } from "./paths";
import { candidateText, type ReviewItem } from "./review-store";
import { ownerVerified } from "./schema";
import { readClaimPages, runInTransaction, withStateDb } from "./state-db";
import { readPage, type VaultPage } from "./vault";
import { cleanVerifiedText } from "./verify";

/** What the rule needs to know of a page. */
export interface PageFacts extends Pick<PageFrontmatter, "domain" | "owner"> {
  /** It can be read and is not deprecated: a question may be about it. */
  live: boolean;
  /** The facts on it: each one's id, the {@link printOf} its words, and whether a person verified it. */
  claims: Array<{ id: string; said: string; verified: boolean }>;
}

/** A fact's words, short enough to keep for every page: the same for a claim's text and for a candidate raised from it. */
const printOf = (text: string) => crypto.createHash("sha256").update(claimTextKey(candidateText(text))).digest("hex").slice(0, 16);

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
  return st?.isFile() ? `2:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}` : null;
}

function factsOf({ parsed }: VaultPage): PageFacts {
  if (!parsed.ok) return { domain: "", owner: "", live: false, claims: [] };
  const fm = parsed.frontmatter;
  return {
    domain: fm.domain,
    owner: fm.owner,
    live: fm.status !== "deprecated",
    claims: fm.claims.map((c) => ({ id: c.id, said: printOf(c.text), verified: ownerVerified(c, fm) })),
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

/** How a yes to a side goes back: a `pick` of the item's candidate, or `verify` for its own claim alone. */
export type Filing = "pick" | "verify";

/** What an item's question is about, and whose it is. */
export interface QuestionSide {
  /** The person of the box who answers for `page`. */
  person: string;
  page: string;
  /** The candidate quoted, which `page` says; null when the question is about the page itself. */
  candidate: number | null;
  /** How a yes goes back; null when the question is about the page itself: it only closes the item then. */
  filing: Filing | null;
  /** Every candidate some page still says, when one is quoted: no other is told as what the wiki says. */
  said: number[];
}

/** The username a page's owner is, when they are one. */
type Whose = (page: PageFacts) => string | undefined;

interface StandingPage {
  page: string;
  facts: PageFacts;
}

/** What the pages of an item say now. */
interface ItemNow {
  /** The pages of it that stand: those it names, and where its facts were last recorded (a rename, a merge). */
  standing: StandingPage[];
  /** Those of them that have one of its facts, in whatever words. */
  having: StandingPage[];
  /** The candidates a page that stands says word for word, each with those pages, the one it names first. `alone`: it has a claim id of its own, which no page has in other words. */
  sides: Array<{ candidate: number; on: StandingPage[]; verified: boolean; alone: boolean }>;
  /** A page has a fact of the item in other words by now, whether that page stands or not. */
  reworded: boolean;
}

async function itemNow(item: ReviewItem, look: PageLook): Promise<ItemNow> {
  const ids = new Set([item.claimId, ...item.candidates.map((c) => c.claimId)].filter((id): id is string => !!id));
  const named = [...item.pages, ...item.candidates.map((c) => c.page), ...[...ids].map((id) => look.lastOn(id))];
  const pages: StandingPage[] = [];
  for (const page of new Set(named)) {
    const facts = page ? await look.facts(page) : null;
    if (page && facts) pages.push({ page, facts });
  }
  const standing = pages.filter(({ facts }) => facts.live);
  const having = standing.filter(({ facts }) => facts.claims.some((f) => ids.has(f.id)));
  const prints = item.candidates.map((c) => printOf(c.text));
  // What each fact said when the item was raised; an answer without an id of its own is one to the item's.
  const asRaised = (id: string, said: string) => item.candidates.some((c, i) => prints[i] === said && (c.claimId ?? item.claimId) === id);
  const reworded = new Set(pages.flatMap(({ facts }) => facts.claims.filter((f) => ids.has(f.id) && !asRaised(f.id, f.said)).map((f) => f.id)));
  // An answer is filed under the item's claim: with none, the question is about the page.
  if (!item.claimId) return { standing, having, sides: [], reworded: reworded.size > 0 };
  const sides = item.candidates.flatMap((c, candidate) => {
    if (!cleanVerifiedText(c.text)) return [];
    const id = c.claimId ?? (c.page ? null : item.claimId);
    const saying = standing.map((p) => ({ ...p, claim: p.facts.claims.find((f) => f.said === prints[candidate] && (id === null || f.id === id)) })).filter((p) => p.claim);
    const on = [...saying.filter((p) => p.page === c.page), ...saying.filter((p) => p.page !== c.page)];
    return on.length > 0 ? [{ candidate, on, verified: on.some((p) => p.claim?.verified), alone: !!c.claimId && !reworded.has(c.claimId) }] : [];
  });
  return { standing, having, sides, reworded: reworded.size > 0 };
}

/** The sides a yes can be filed for, that way. */
const fileable = ({ sides, reworded }: ItemNow, filing: Filing) => (filing === "verify" ? sides.filter((s) => s.alone) : reworded ? [] : sides);

/** Whose question `item` is and about what; null when no page of it is a person's here. */
export async function questionSide(item: ReviewItem, look: PageLook, whose: Whose): Promise<QuestionSide | null> {
  const now = await itemNow(item, look);
  const { standing, having, sides } = now;
  const filing: Filing = now.reworded ? "verify" : "pick";
  const rank = (s: ItemNow["sides"][number]) => (s.verified ? 0 : item.candidates[s.candidate].claimId === item.claimId ? 1 : 2);
  for (const { candidate, on } of [...fileable(now, filing)].sort((a, b) => rank(a) - rank(b) || a.candidate - b.candidate)) {
    for (const { page, facts } of on) {
      const person = whose(facts);
      if (person) return { person, page, candidate, filing, said: sides.map((s) => s.candidate) };
    }
  }
  for (const { page, facts } of having.length > 0 || sides.length > 0 ? having : standing) {
    const person = whose(facts);
    if (person) return { person, page, candidate: null, filing: null, said: [] };
  }
  return null;
}

/**
 * The side `asked` was about, as it is now: the same candidate, on a page of
 * that person's that says it (the one it was asked about, or the one the fact
 * moved to), while a yes can be filed the way the chat was told; or the same
 * page, still theirs. Null when that is no more.
 */
export async function sideAsked(item: ReviewItem, asked: Pick<QuestionSide, "person" | "page" | "candidate" | "filing">, look: PageLook, whose: Whose): Promise<QuestionSide | null> {
  const { person, candidate } = asked;
  if (candidate === null) {
    const facts = await look.facts(asked.page);
    return facts?.live && whose(facts) === person ? { person, page: asked.page, candidate, filing: null, said: [] } : null;
  }
  const filing = asked.filing ?? "pick";
  const now = await itemNow(item, look);
  const theirs = fileable(now, filing).find((s) => s.candidate === candidate)?.on.filter(({ facts }) => whose(facts) === person) ?? [];
  const page = (theirs.find((p) => p.page === asked.page) ?? theirs[0])?.page;
  return page ? { person, page, candidate, filing, said: now.sides.map((s) => s.candidate) } : null;
}
