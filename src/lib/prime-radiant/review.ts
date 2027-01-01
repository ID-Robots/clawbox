/**
 * Settling a review item: what `POST review/<id>/resolve` does.
 *
 *   pick    — candidate `n` is the true answer: verified under the item's
 *             claim id; every OTHER candidate's claim id is retired (see
 *             verify.ts). One commit, `verify: <claimId>`. Refused
 *             (`reworded`) when a fact it would write over or retire does
 *             not read on its page as the item has it (put in other words
 *             since, or masked or cut in the item): whoever picks never saw
 *             those words. The right fact is verified on its page instead,
 *             and the item dismissed.
 *   new     — none of them: the owner's own text is verified, every
 *             candidate's id retired.
 *
 * `by` is who settled it, as the stamp records it — "owner", or "assistant"
 * when the agent did through the MCP bearer, whose commit then names it.
 *   later   — put off; the item stays in the queue as `later`.
 *   dismiss — nothing to change; resolved with no commit. A contradiction
 *             dismissed so is not raised again while its two texts stay as
 *             they were (review-store.ts `keepDismissed`).
 * Any of them may carry the settler's `reason`, kept as `resolution.note`.
 *   reopen  — a person's: an item the night closed as no contradiction
 *             (auto-settle.ts `both-hold`), or one the assistant dismissed, is
 *             open again, and theirs. What the night settled with a commit is
 *             undone in History instead. The assistant may take back its OWN
 *             dismissal, with a reason: the item is open as it was before.
 *
 * THE ASSISTANT'S OWN ANSWER (`person: false`: the MCP bearer with no
 * `confirm`) is taken only for an item the night put to it
 * (assistant-batch.ts) — a dismissal for any open item, up to
 * {@link MAX_DISMISSALS} in one call ({@link dismissReviewItems}) —, with a
 * reason and the source that proves it, and never for one that is a person's
 * (`onlyForPeople`): a side they verified, or an item they put off, answered
 * or opened again. It may not put an item off; what it cannot settle it answers `cannot` with a reason, and the
 * item stays open for people. All of it is checked here, whatever a caller
 * says, and the verified side again under the vault's lock.
 *
 * Resolutions are serialised (one at a time per process), so two tabs
 * pressing "pick" on the same item verify once: the second finds the item
 * already resolved.
 *
 * SERVER ONLY.
 */

import { processStore } from "@/lib/process-store";
import { createSerialLock, type SerialLock } from "@/lib/serial-lock";
import { onlyForPeople } from "./assistant-batch";
import { isClaimId } from "./claims";
import type { VaultAuthor } from "./git";
import { safePagePath, vaultDir } from "./paths";
import { pickRewords } from "./question-owner";
import { notifyVaultChanged } from "./reindex-hook";
import { verifiedIndex } from "./rejudge";
import {
  addReviewItem,
  assistantDismissed,
  cleanCandidates,
  closeItemsForRetired,
  dismissAsAssistant,
  getReviewItem,
  listReviewItems,
  noteAssistantAnswer,
  reopenDismissed,
  RAISED_REVIEW_KINDS,
  settleReviewItem,
  SETTLE_UNDONE,
  takeBackDismissal,
  type RaisedReviewKind,
  type ReviewItem,
  type ReviewResolution,
} from "./review-store";
import type { ClaimEvidence } from "./schema";
import { readClaimPages, readRetiredLedger } from "./state-db";
import { readPage, readVaultSnapshot, type VaultPage, type VaultSnapshot } from "./vault";
import { cleanVerifiedText, MAX_VERIFIED_TEXT, verifyClaim, VerifyError } from "./verify";

export type ResolveAction = (
  | { action: "pick"; candidate: number }
  | { action: "new"; text: string; page?: string | null }
  | { action: "later" }
  | { action: "dismiss" }
  | { action: "cannot" }
  | { action: "reopen" }
) & {
  /** Why, in the settler's words: kept on the item (`resolution.note`). */
  reason?: string;
  /** What the assistant's own answer rests on: a page, a document, a line in it (`resolution.source`). */
  source?: string;
};

/** The longest reason kept on an item. */
export const MAX_RESOLVE_REASON = 500;
export const MAX_RESOLVE_SOURCE = 300;
/** Items the assistant may dismiss in one call. */
export const MAX_DISMISSALS = 50;

export class ReviewError extends Error {
  constructor(
    readonly code: "invalid" | "not_found" | "already_resolved" | "no_claim" | "verify_failed" | "not_sent" | "person_verified" | "reworded",
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ReviewError";
  }
}

/** A resolve body read strictly. Throws {@link ReviewError} `invalid`. */
export function readResolveAction(body: unknown): ResolveAction {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (b.reason !== undefined && b.reason !== null && typeof b.reason !== "string") throw new ReviewError("invalid", "reason must be text.", 400);
  if (b.source !== undefined && b.source !== null && typeof b.source !== "string") throw new ReviewError("invalid", "source must be text.", 400);
  const line = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
  const reason = line(b.reason, MAX_RESOLVE_REASON);
  const source = line(b.source, MAX_RESOLVE_SOURCE);
  return { ...readAction(b), ...(reason ? { reason } : {}), ...(source ? { source } : {}) };
}

function readAction(b: Record<string, unknown>): ResolveAction {
  switch (b.action) {
    case "pick":
      if (typeof b.candidate !== "number" || !Number.isInteger(b.candidate) || b.candidate < 0) {
        throw new ReviewError("invalid", "Name the candidate to keep by its number.", 400);
      }
      return { action: "pick", candidate: b.candidate };
    case "new": {
      const text = cleanVerifiedText(b.text);
      if (!text) throw new ReviewError("invalid", `Write the fact as one line of 1 to ${MAX_VERIFIED_TEXT} characters.`, 400);
      return { action: "new", text, page: typeof b.page === "string" ? b.page : null };
    }
    case "later":
      return { action: "later" };
    case "dismiss":
      return { action: "dismiss" };
    case "cannot":
      return { action: "cannot" };
    case "reopen":
      return { action: "reopen" };
    default:
      throw new ReviewError("invalid", "action must be pick, new, later, dismiss or reopen.", 400);
  }
}

const lockStore = processStore("prime-radiant:review-lock", () => ({ lock: createSerialLock() as SerialLock }));

export interface ResolveResult {
  item: ReviewItem;
  commit: string | null;
  retired: string[];
}

/** Refuse the assistant's own answer to an item it may not answer. */
function assistantMayAnswer(item: ReviewItem, action: ResolveAction): void {
  if (action.action === "later") throw new ReviewError("invalid", "Only a person puts an item off. Answer cannot with a reason when you cannot settle it.", 400);
  if (!item.sentAt && action.action !== "dismiss") throw new ReviewError("not_sent", "This item was not put to you: you may only dismiss it, when the sources show there is no conflict. Any other answer is a person's.", 409);
  if (item.assistant?.answer === "cannot") throw new ReviewError("not_sent", "You answered that you cannot settle this item: it waits for a person's answer.", 409);
  if (!action.reason) throw new ReviewError("invalid", "Say why: an answer of your own needs a reason.", 400);
  if (action.action !== "cannot" && !action.source) throw new ReviewError("invalid", "Name the source that proves it: an answer of your own needs one.", 400);
}

const reworded = () =>
  new ReviewError(
    "reworded",
    "A fact this answer would replace does not read on its page as this item has it: it was put in other words since the item was raised, or the item has it masked or cut short. Nobody was asked about the words on the page. Settle it with verify: verify the right fact on its own page, then dismiss this item.",
    409,
  );

const notFound = () => new ReviewError("not_found", "No such review item.", 404);
const alreadyResolved = () => new ReviewError("already_resolved", "That item was already resolved.", 409);

const personsOwn = (item: ReviewItem) =>
  new ReviewError(
    "person_verified",
    item.status === "later" || item.resolution || item.evidence.some((e) => e.kind === SETTLE_UNDONE)
      ? "A person put this item off, answered it or opened it again: only a person can answer it."
      : "A person verified a side of this item: only a person can answer it.",
    409,
  );

/** One item the assistant asks to dismiss on its own answer. */
export interface Dismissal {
  id: string;
  reason?: string;
  source?: string;
}

/**
 * The assistant's own dismissals, under the review lock: what may be closed
 * is, in one write; each other one is left as it is, with why in its place.
 */
async function dismissOwn(vault: string, asked: readonly Dismissal[], at: string): Promise<Array<ReviewError | null>> {
  // The pages first: nothing may come between looking at the items and closing them.
  const verified = verifiedIndex(await readVaultSnapshot(vault));
  const items = new Map(listReviewItems(vault, { status: "all", ids: asked.map((a) => a.id), limit: asked.length }).items.map((item) => [item.id, item]));
  const closing = new Map<string, { id: string; reason: string; source: string }>();
  const refuse = ({ id, reason = "", source = "" }: Dismissal): ReviewError | null => {
    const item = items.get(id);
    if (!item) return notFound();
    if (item.status === "resolved" || closing.has(id)) return alreadyResolved();
    try {
      assistantMayAnswer(item, { action: "dismiss", reason, source });
    } catch (err) {
      if (err instanceof ReviewError) return err;
      throw err;
    }
    if (item.status !== "open" || onlyForPeople(item, verified)) return personsOwn(item);
    closing.set(id, { id, reason, source });
    return null;
  };
  const refused = asked.map(refuse);
  const closed = dismissAsAssistant(vault, [...closing.values()], at);
  return refused.map((error, i) => error ?? (closed.has(asked[i].id) ? null : alreadyResolved()));
}

/** A dismiss body read: up to {@link MAX_DISMISSALS} items. What one of them lacks is that item's refusal, not the call's. */
export function readDismissals(body: unknown): Dismissal[] {
  const list = body && typeof body === "object" ? (body as { items?: unknown }).items : undefined;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_DISMISSALS) {
    throw new ReviewError("invalid", `Name between 1 and ${MAX_DISMISSALS} items, each with its id, reason and source.`, 400);
  }
  const words = (v: unknown) => (typeof v === "string" ? v : undefined);
  return list.map((raw) => {
    const e = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const { reason, source } = readResolveAction({ action: "dismiss", reason: words(e.reason), source: words(e.source) });
    return { id: words(e.id)?.slice(0, 40) ?? "", reason, source };
  });
}

/** Dismiss several items on the assistant's own answer; why each one that was not is in `error`. */
export async function dismissReviewItems(asked: readonly Dismissal[], options: { vault?: string; now?: Date } = {}): Promise<Array<{ id: string; error: ReviewError | null }>> {
  const refused = await lockStore.lock(() => dismissOwn(options.vault ?? vaultDir(), asked, (options.now ?? new Date()).toISOString()));
  return asked.map(({ id }, i) => ({ id, error: refused[i] }));
}

export async function resolveReviewItem(
  id: string,
  action: ResolveAction,
  options: { by: string; via?: string; author?: VaultAuthor; person?: boolean; vault?: string; now?: Date } = { by: "owner" },
): Promise<ResolveResult> {
  const vault = options.vault ?? vaultDir();
  return lockStore.lock(async () => {
    const item = getReviewItem(vault, id);
    if (!item) throw notFound();
    const own = options.person === false;
    const at = (options.now ?? new Date()).toISOString();
    if (action.action === "reopen") {
      // Its fact was retired since: nothing could be picked for it any more.
      const gone = () => {
        if (item.status === "resolved" && item.claimId && readRetiredLedger(vault).includes(item.claimId)) throw new ReviewError("invalid", "The fact this question is about is gone: it was replaced or removed since.", 409);
      };
      if (own) {
        if (!assistantDismissed(item)) throw new ReviewError("invalid", "You open again only a question you dismissed yourself. Any other is a person's to open.", 403);
        if (!action.reason) throw new ReviewError("invalid", "Say why: opening your own dismissal again needs a reason.", 400);
        gone();
        takeBackDismissal(vault, id, action.reason, at);
      } else {
        gone();
        // (Open already and a person's: a second tab, and nothing to do.)
        if (!reopenDismissed(vault, id, { by: options.by, ...(options.via ? { via: options.via } : {}) }, at) && item.status !== "open") {
          throw new ReviewError("invalid", "Only a question the night closed as no contradiction, or one the assistant dismissed, can be opened again.", 409);
        }
      }
      return { item: getReviewItem(vault, id) ?? item, commit: null, retired: [] };
    }
    if (own && action.action === "dismiss") {
      const [refused] = await dismissOwn(vault, [{ id, reason: action.reason, source: action.source }], at);
      if (refused) throw refused;
      return { item: getReviewItem(vault, id) ?? item, commit: null, retired: [] };
    }
    if (item.status === "resolved") throw alreadyResolved();
    if (own) assistantMayAnswer(item, action);
    // The page an answer of its own words names is a side too: it may be where the fact lands.
    const named = action.action === "new" ? safePagePath(action.page) : null;
    const allowed = (snapshot: VaultSnapshot) => {
      if (onlyForPeople(named ? { ...item, pages: [...item.pages, named] } : item, verifiedIndex(snapshot))) throw personsOwn(item);
    };
    // An answer that writes the vault is checked under its lock; this writes none.
    if (own && action.action === "cannot") allowed(await readVaultSnapshot(vault));
    const answered = { at, reason: action.reason ?? "", ...(action.source ? { source: action.source } : {}) };

    if (action.action === "cannot") {
      if (!own) throw new ReviewError("invalid", "Only the assistant answers cannot; put the item off with later instead.", 400);
      noteAssistantAnswer(vault, id, { answer: "cannot", ...answered });
      return { item: getReviewItem(vault, id) ?? item, commit: null, retired: [] };
    }
    if (action.action === "later" || action.action === "dismiss") {
      const resolution: ReviewResolution = {
        action: action.action,
        by: options.by,
        ...(options.via ? { via: options.via } : {}),
        ...(action.reason ? { note: action.reason } : {}),
      };
      settleReviewItem(vault, id, action.action === "later" ? "later" : "resolved", resolution, at);
      return { item: getReviewItem(vault, id) ?? item, commit: null, retired: [] };
    }

    if (!item.claimId) throw new ReviewError("no_claim", "This item is not about one claim; dismiss it once it is dealt with.", 409);
    let text: string;
    let evidence: ClaimEvidence[] = [];
    let page: string | null = null;
    let pickedFrom: string | null = null;
    if (action.action === "pick") {
      const chosen = item.candidates[action.candidate];
      if (!chosen) throw new ReviewError("invalid", "There is no candidate with that number.", 400);
      const cleaned = cleanVerifiedText(chosen.text);
      if (!cleaned) throw new ReviewError("invalid", `That candidate is longer than ${MAX_VERIFIED_TEXT} characters; write it as a new answer.`, 400);
      text = cleaned;
      evidence = chosen.evidence.map((e) => ({ kind: e.kind, ...(e.page ? { path: e.page } : {}), ...(e.note ? { note: e.note } : {}) }));
      page = chosen.claimId === item.claimId ? chosen.page : null;
      // The disputed claim may be on no page that stands any more: the answer stays where it was read then.
      pickedFrom = chosen.page;
    } else {
      text = action.text;
      page = action.page ?? null;
    }
    // Every other id a candidate was filed under loses: the fact lives on under
    // the item's claim id alone (also when the winning text came from another id).
    const retire = item.candidates.map((c) => c.claimId).filter((cid): cid is string => isClaimId(cid) && cid !== item.claimId);
    let verified;
    try {
      verified = await verifyClaim({
        claimId: item.claimId,
        text,
        by: options.by,
        ...(options.via ? { via: options.via } : {}),
        retire,
        page: page ?? item.pages[0] ?? null,
        pickedFrom,
        evidence,
        note: `verified by ${options.via ? `${options.by} via ${options.via}` : options.by} from review ${item.id}${own ? `, source: ${action.source}` : ""}`,
        author: options.author,
        person: options.person,
        // Under the lock of the write: what is looked at is what it would change.
        allowed: (snapshot) => {
          if (own) allowed(snapshot);
          if (action.action === "pick" && pickRewords(item, snapshot)) throw reworded();
        },
        vault,
        now: options.now,
      });
    } catch (err) {
      if (err instanceof VerifyError) {
        throw new ReviewError(err.code === "invalid" ? "invalid" : "verify_failed", err.message, err.code === "invalid" ? 400 : 409);
      }
      throw err;
    }
    const resolution: ReviewResolution = {
      action: action.action,
      text,
      ...(action.action === "pick" ? { candidate: action.candidate } : {}),
      commit: verified.commit,
      retired: verified.retired,
      by: options.by,
      ...(options.via ? { via: options.via } : {}),
      ...(action.reason ? { note: action.reason } : {}),
      ...(own && action.source ? { source: action.source } : {}),
    };
    settleReviewItem(vault, id, "resolved", resolution, at);
    if (own) noteAssistantAnswer(vault, id, { answer: "settled", ...answered });
    // Items still waiting on a claim this verification retired ask about nothing now.
    try {
      closeItemsForRetired(vault, verified.retired, options.by, at);
    } catch {
      /* they can be dismissed by hand */
    }
    await notifyVaultChanged(verified.changed);
    return { item: getReviewItem(vault, id) ?? item, commit: verified.commit, retired: verified.retired };
  });
}

/** A review item a caller raises by hand (`POST review`), read strictly. */
export function readNewItem(body: unknown): {
  kind: RaisedReviewKind;
  claimId: string | null;
  pages: string[];
  candidates: ReturnType<typeof cleanCandidates>;
  note: string | null;
} {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const kind = b.kind ?? "contradiction";
  if (typeof kind !== "string" || !(RAISED_REVIEW_KINDS as readonly string[]).includes(kind)) {
    throw new ReviewError("invalid", `kind must be one of ${RAISED_REVIEW_KINDS.join(", ")}.`, 400);
  }
  if (b.claimId !== undefined && b.claimId !== null && !isClaimId(b.claimId)) throw new ReviewError("invalid", "claimId is not a claim id.", 400);
  if (b.pages !== undefined && !Array.isArray(b.pages)) throw new ReviewError("invalid", "pages must be a list.", 400);
  if (b.candidates !== undefined && !Array.isArray(b.candidates)) throw new ReviewError("invalid", "candidates must be a list.", 400);
  const candidates = cleanCandidates((b.candidates as unknown[] | undefined) ?? []);
  const pages = ((b.pages as unknown[] | undefined) ?? []).filter((p): p is string => typeof p === "string");
  const claimId = isClaimId(b.claimId) ? b.claimId : null;
  if (!claimId && candidates.length === 0 && pages.length === 0) {
    throw new ReviewError("invalid", "Say what the item is about: a claim, a page or candidates.", 400);
  }
  const note = typeof b.note === "string" && b.note.trim() !== "" ? b.note.trim().slice(0, 500) : null;
  return { kind: kind as RaisedReviewKind, claimId, pages, candidates, note };
}

export function createReviewItem(body: unknown, options: { by: string; vault?: string; now?: Date }): { item: ReviewItem; created: boolean } {
  const input = readNewItem(body);
  const vault = options.vault ?? vaultDir();
  return addReviewItem(
    vault,
    {
      kind: input.kind,
      claimId: input.claimId,
      pages: input.pages,
      candidates: input.candidates,
      evidence: [{ kind: "raised-by", source: options.by, ...(input.note ? { note: input.note } : {}) }],
      dedupeKey: input.claimId ? `manual:${input.kind}:${input.claimId}` : null,
    },
    (options.now ?? new Date()).toISOString(),
  );
}

/** A review item as the Review screen shows it: the disputed fact in words, not only its id. */
export interface ReviewItemView extends ReviewItem {
  /**
   * The disputed claim's text as its page says it NOW (an edit keeps the id
   * but changes the words); else the text it was raised about; null when the
   * item is about no one fact or neither is known.
   */
  claimText: string | null;
}

/** Pages one listing reads at most to word its disputed facts; past it, the raised text stands. */
const MAX_CLAIM_TEXT_PAGES = 100;

/**
 * Each item with its disputed fact's words. Only the pages the items name
 * (and, for a fact none of them holds, the page the claim registry last saw
 * it on) are read — never the whole vault — once each, however many items
 * share them.
 */
export async function withClaimTexts(items: readonly ReviewItem[], vault: string = vaultDir()): Promise<ReviewItemView[]> {
  let registry: Map<string, string>;
  try {
    registry = readClaimPages(vault, items.flatMap((i) => (i.claimId ? [i.claimId] : [])));
  } catch {
    registry = new Map();
  }
  const pages = new Map<string, Promise<VaultPage | null>>();
  const read = (rel: string): Promise<VaultPage | null> | null => {
    if (!pages.has(rel)) {
      if (pages.size >= MAX_CLAIM_TEXT_PAGES) return null;
      pages.set(rel, readPage(rel, vault).catch(() => null));
    }
    return pages.get(rel) ?? null;
  };
  return Promise.all(
    items.map(async (item): Promise<ReviewItemView> => {
      if (!item.claimId) return { ...item, claimText: null };
      const raised = item.candidates.find((c) => c.claimId === item.claimId);
      // The claim's own page first: the one it was raised on, then the item's pages.
      const recorded = registry.get(item.claimId);
      const where = [...new Set([...(raised?.page ? [raised.page] : []), ...item.pages, ...(recorded ? [recorded] : [])])];
      for (const rel of where) {
        const page = await read(rel);
        const claim = page?.parsed.ok ? page.parsed.frontmatter.claims.find((c) => c.id === item.claimId) : undefined;
        if (claim) return { ...item, claimText: claim.text };
      }
      return { ...item, claimText: raised?.text ?? null };
    }),
  );
}
