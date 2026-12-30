/**
 * Today's daily questions from the vault as it is: daily.ts's selection over
 * a snapshot of `main`, the open review items and the settings. Read-only —
 * nothing is created, nothing is sent (what a person is asked in chat is
 * person-question.ts's, and only when `verification.outbound` is on).
 *
 * SERVER ONLY.
 */

import { dailyOwners, DEFAULT_DAILY_LANGUAGE, pickDailyQuestions, type DailyLanguage, type DailyPage, type DailyQuestion, type DailyReviewItem } from "./daily";
import { buildLinkGraph, isContentPage } from "./links";
import { vaultDir } from "./paths";
import { listReviewItems, MAX_REVIEW_LIST } from "./review-store";
import { readSettings, type PrimeRadiantSettings } from "./settings";
import { stateDbExists } from "./state-db";
import { readVaultSnapshot, vaultInitialised, type VaultSnapshot } from "./vault";

export interface DailyOwnerEntry {
  owner: string;
  domains: string[];
  pages: number;
  language: DailyLanguage;
  /** Questions waiting for them today (at most the per-owner cap). */
  waiting: number;
}

export interface DailyAnswerBody {
  initialised: boolean;
  /** Whether a page's owner may be asked one question a day in their own chat (the owner's switch; off by default). */
  outbound: boolean;
  perOwner: number;
  owners: DailyOwnerEntry[];
  /** The owner asked about, with their questions; null when none was named. */
  owner: string | null;
  language: DailyLanguage | null;
  questions: DailyQuestion[];
}

export function languageOf(owner: string, settings: Pick<PrimeRadiantSettings, "verification">): DailyLanguage {
  return settings.verification.languages.find((l) => l.owner.toLowerCase() === owner.toLowerCase())?.language ?? DEFAULT_DAILY_LANGUAGE;
}

/** The pages with how many content pages link to each: what makes a hub. */
export function dailyPages(snapshot: VaultSnapshot): DailyPage[] {
  const graph = buildLinkGraph(
    snapshot.pages.map((p) => ({ path: p.path, title: p.parsed.ok ? p.parsed.frontmatter.title : undefined, body: p.parsed.body })),
    snapshot.indexBody,
  );
  const out: DailyPage[] = [];
  for (const p of snapshot.pages) {
    if (!p.parsed.ok) continue;
    const inbound = [...(graph.inbound.get(p.path) ?? [])].filter((from) => from !== p.path && isContentPage(from)).length;
    out.push({ path: p.path, fm: p.parsed.frontmatter, inbound });
  }
  return out;
}

/** Open review items read at most, the oldest included (the list pages newest first). */
const MAX_OPEN_ITEMS = 5_000;

/** Every open review item, up to {@link MAX_OPEN_ITEMS}. A state database that cannot be read throws: no silent empty step. */
function openItems(vault: string): DailyReviewItem[] {
  if (!stateDbExists(vault)) return [];
  const out: DailyReviewItem[] = [];
  for (let offset = 0; offset < MAX_OPEN_ITEMS; offset += MAX_REVIEW_LIST) {
    const page = listReviewItems(vault, { status: "open", limit: MAX_REVIEW_LIST, offset });
    out.push(...page.items);
    if (page.items.length < MAX_REVIEW_LIST || out.length >= page.total) break;
  }
  return out;
}

/**
 * Every owner with today's count, and — when `owner` is named — their
 * questions. An owner no page answers to gets an empty list, not an error.
 */
export async function readDailyQuestions(
  owner: string | null,
  options: { vault?: string; now?: Date; settings?: PrimeRadiantSettings; pick?: boolean } = {},
): Promise<DailyAnswerBody> {
  const vault = options.vault ?? vaultDir();
  const settings = options.settings ?? readSettings();
  const base = { outbound: settings.verification.outbound, perOwner: settings.verification.perOwner };
  if (!(await vaultInitialised(vault).catch(() => false))) {
    return { initialised: false, ...base, owners: [], owner, language: owner ? languageOf(owner, settings) : null, questions: [] };
  }
  const now = options.now ?? new Date();
  const input = { pages: dailyPages(await readVaultSnapshot(vault)), reviewItems: openItems(vault), domains: settings.domains, now };
  const ask = (o: string) => pickDailyQuestions(input, o, { perOwner: settings.verification.perOwner, language: languageOf(o, settings) });
  const owners = dailyOwners(input).map((o) => ({ ...o, language: languageOf(o.owner, settings), waiting: ask(o.owner).length }));
  // `pick`: no owner named, the one the Questions tab shows first — the first with something waiting.
  const named = owner
    ? (owners.find((o) => o.owner.toLowerCase() === owner.toLowerCase())?.owner ?? owner)
    : options.pick
      ? ((owners.find((o) => o.waiting > 0) ?? owners[0])?.owner ?? null)
      : null;
  return {
    initialised: true,
    ...base,
    owners,
    owner: named,
    language: named ? languageOf(named, settings) : null,
    questions: named ? ask(named) : [],
  };
}
