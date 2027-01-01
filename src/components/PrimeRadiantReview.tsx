"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Field, Icon, Loading, Note, PageHeader, Section, Segments, State, Tag } from "./kit";
import PrimeRadiantLint from "./PrimeRadiantLint";
import {
  API,
  errorText,
  evidenceLine,
  formatCount,
  formatWhen,
  jsonInit,
  keyPart,
  pageLabel,
  prJson,
  type ReviewItem,
  type ReviewStatus,
  type RunRecord,
  useStableT,
} from "./prime-radiant-ui";

interface ReviewList {
  total: number;
  counts: Record<ReviewStatus, number>;
  items: ReviewItem[];
}

const STATUSES: ReviewStatus[] = ["open", "later", "resolved"];

/** Questions read at once. */
const AT_ONCE = 100;

/** One fact a verified answer may be at most this long (the server's own cap). */
const MAX_ANSWER = 240;

/**
 * Review: the questions the vault cannot settle alone — two pages that
 * disagree, a nightly change to a verified page, a lint finding (and an
 * `opus` proposal an older box raised, still shown and settled the same
 * way). Each shows the disputed fact, the candidate answers with their
 * evidence, and three ways out: keep one candidate, write the right answer,
 * or come back later. Keeping or writing an answer is a VERIFICATION — one
 * commit that replaces the claim and retires the losing ids — so it is the
 * owner's word only (the resolve route refuses the agent).
 */
export default function PrimeRadiantReview({ revision, onChanged, onOpenPage, onOpenSettings }: {
  revision: number;
  onChanged: () => void;
  onOpenPage: (path: string) => void;
  onOpenSettings: () => void;
}) {
  const { t, locale } = useT();
  const stableT = useStableT();
  const [status, setStatus] = useState<ReviewStatus>("open");
  /** How many times {@link AT_ONCE} questions are on screen; a re-read after an answer keeps them. */
  const [parts, setParts] = useState(1);
  /** The last answer, and for which filter: its counts stand while the next one is read. */
  const [answer, setAnswer] = useState<{ status: ReviewStatus; parts: number; list: ReviewList } | null>(null);
  const list = answer?.status === status ? answer.list : null;
  const counts = answer?.list.counts;
  const [held, setHeld] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** What the last answer did, since the question itself is gone from the list. */
  const [said, setSaid] = useState<string | null>(null);

  /** Bumped by every read; only the newest one may draw (a filter change or a resolve overtakes the rest). */
  const latest = useRef(0);

  /** One read of the queue and of the held nights, applied together. */
  const load = useCallback((signal?: AbortSignal) => {
    const id = ++latest.current;
    const queue = Promise.all(Array.from({ length: parts }, (_, i) => prJson<ReviewList>(`${API}/review?status=${status}&limit=${AT_ONCE}${i > 0 ? `&offset=${i * AT_ONCE}` : ""}`, { signal })))
      // One that moved between two reads is in both.
      .then((read): ReviewList => ({ ...read[0], items: [...new Map(read.flatMap((r) => r.items).map((item) => [item.id, item])).values()] }));
    // The banner is a pointer; without the nightly list there is nothing to point at.
    const nightly = prJson<{ runs: RunRecord[] }>(`${API}/nightly`, { signal }).catch(() => null);
    return Promise.all([queue, nightly])
      .then(([queued, night]) => {
        if (id !== latest.current) return;
        setAnswer({ status, parts, list: queued });
        setError(null);
        if (night) setHeld((night.runs ?? []).filter((r) => r.status === "held" && r.branch).length);
      })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError" || id !== latest.current) return;
        setError(errorText(err, stableT));
      });
  }, [status, parts, stableT]);

  // A resolve calls `onChanged`, which bumps `revision`: this re-reads,
  // abortably, rather than a second unaborted read racing a filter change.
  useEffect(() => {
    const ctl = new AbortController();
    void load(ctl.signal);
    return () => ctl.abort();
  }, [load, revision]);

  const shown = list?.items.length ?? 0;
  return (
    <div className="k-stack" data-testid="prime-radiant-review">
      <PageHeader title={t("primeRadiant.tab.review")} about={t("primeRadiant.review.about")} />
      {held > 0 && (
        <Note tone="warn" live={false} icon="bedtime" title={t("primeRadiant.home.held")} testId="prime-radiant-held-banner" action={<Button onClick={onOpenSettings}>{t("primeRadiant.review.openNightly")}</Button>}>
          {t("primeRadiant.home.heldHelp")}
        </Note>
      )}
      <Segments label={t("primeRadiant.review.filter")} value={status} onPick={(next) => {
          // The filter that is on already reads again: nothing else would after its error was cleared.
          if (next === status) return void load();
          setSaid(null); setError(null); setParts(1); setStatus(next);
        }}
        options={STATUSES.map((s) => ({ id: s, label: `${t(`primeRadiant.review.status.${s}`)}${counts ? ` ${formatCount(counts[s] ?? 0, locale)}` : ""}`, testId: `prime-radiant-review-status-${s}` }))} />
      {error && <Note tone="bad">{error}</Note>}
      {said && <Note tone="good" testId="prime-radiant-review-said">{said}</Note>}
      {!list && !error && <Section><Loading label={t("primeRadiant.loading")} rows={3} /></Section>}
      {list && list.items.length === 0 && (
        <State icon={status === "open" ? "task_alt" : "inbox"} title={t("primeRadiant.review.empty")} testId="prime-radiant-review-empty">{status === "open" ? t("primeRadiant.review.emptyOpen") : undefined}</State>
      )}
      {list?.items.map((item) => <ReviewCard key={item.id} item={item} onSettled={(what) => { setSaid(what); onChanged(); }} onOpenPage={onOpenPage} />)}
      {list && list.total > shown && (
        <div className="k-split">
          <span className="k-small">{t("primeRadiant.browse.shown", { shown: formatCount(shown, locale), total: formatCount(list.total, locale) })}</span>
          {/* After a read that failed the button asks for the same ones again. */}
          <Button busy={!error && answer?.parts !== parts} onClick={() => (answer?.parts === parts ? setParts(parts + 1) : void load())} testId="prime-radiant-review-more">{t("primeRadiant.browse.more")}</Button>
        </div>
      )}
      <PrimeRadiantLint revision={revision} onOpenPage={onOpenPage} />
    </div>
  );
}

/** A page of the wiki, by name, in the middle of a text. */
function PageLink({ path, onOpen }: { path: string; onOpen: (path: string) => void }) {
  return <button type="button" className="pr-chip" onClick={() => onOpen(path)}><Icon name="description" />{pageLabel(path)}</button>;
}

function ReviewCard({ item, onSettled, onOpenPage }: {
  item: ReviewItem;
  onSettled: (said: string) => void;
  onOpenPage: (path: string) => void;
}) {
  const { t, locale } = useT();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const [answer, setAnswer] = useState("");
  const open = item.status !== "resolved";
  const canVerify = open && !!item.claimId;
  // Closed by the night as no contradiction (auto-settle.ts): nothing was written, so it opens again here and not in History.
  const bothHold = !open && item.resolution?.settled === "both-hold";
  // Settled on the assistant's own answer. Its dismissal wrote nothing either, so it opens again here too; not one about a fact that is gone.
  const assistants = !open && item.resolution?.by === "assistant" ? item.resolution : null;
  const canReopen = bothHold || (assistants?.action === "dismiss" && !assistants.retired?.length && !assistants.removed?.length);
  // What the page says now (the server's join); an older server's item: the text it was raised about.
  const claimText = item.claimId
    ? (item.claimText ?? item.candidates.find((c) => c.claimId === item.claimId)?.text ?? null)
    : null;

  const resolve = async (body: Record<string, unknown>, label: string) => {
    if (busy) return;
    setBusy(label);
    setError(null);
    try {
      await prJson(`${API}/review/${encodeURIComponent(item.id)}/resolve`, jsonInit("POST", body));
      onSettled(t(`primeRadiant.review.done.${String(body.action)}`));
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(null);
    }
  };

  return (
    <article className="k-plate pr-ask-owner" data-testid="prime-radiant-review-item" data-kind={item.kind}>
      <div className="k-pad">
        <p className="k-split k-small">
          <span><Tag tone="warn">{t(`primeRadiant.review.kind.${keyPart(item.kind)}`)}</Tag> {formatWhen(item.createdAt, locale)}</span>
          {item.status === "resolved" && item.resolution && <Tag tone="good">{t(`primeRadiant.review.resolved.${item.resolution.action}`)}</Tag>}
        </p>
        {/* The fact in words; its id (a slug of the words it was first written with) only on hover. */}
        <h3 className="k-sec-title pr-claim" title={claimText && item.claimId ? item.claimId : undefined} data-testid="prime-radiant-review-claim" data-claim-id={item.claimId ?? undefined}>
          {claimText ?? item.claimId ?? t("primeRadiant.review.noClaim")}
        </h3>
        {item.evidence.length > 0 && <ul className="k-small pr-from">{item.evidence.map((e, i) => <li key={i}>{evidenceLine(t, e, ["kind", "verdict", "note", "page", "source"])}</li>)}</ul>}
        {item.pages.length > 0 && <div className="pr-links">{item.pages.map((p) => <PageLink key={p} path={p} onOpen={onOpenPage} />)}</div>}
      </div>

      {item.candidates.length > 0 && (
        <div className="k-pad">
          <p className="k-small">{t("primeRadiant.review.candidates")}</p>
          <ol className="pr-answers">
            {item.candidates.map((c, i) => (
              <li key={i} title={c.claimId ?? undefined} data-testid="prime-radiant-review-candidate" data-claim-id={c.claimId ?? undefined}>
                <div>
                  <p className="k-plain">{c.text}</p>
                  {c.evidence.length > 0 && <ul className="k-small pr-from">{c.evidence.map((e, j) => <li key={j}>{evidenceLine(t, e, ["kind", "verdict", "note", "source"])}</li>)}</ul>}
                  {c.page ? <PageLink path={c.page} onOpen={onOpenPage} /> : <span className="k-small">{t("primeRadiant.review.newAnswer")}</span>}
                </div>
                {canVerify && <Button busy={busy === `pick-${i}`} disabled={busy !== null} onClick={() => void resolve({ action: "pick", candidate: i }, `pick-${i}`)} testId="prime-radiant-review-pick">{busy === `pick-${i}` ? t("primeRadiant.review.saving") : t("primeRadiant.review.pick")}</Button>}
              </li>
            ))}
          </ol>
        </div>
      )}

      {open && writing && canVerify && (
        <form className="k-pad k-form" onSubmit={(e) => { e.preventDefault(); const text = answer.trim(); if (text) void resolve({ action: "new", text }, "new"); }}>
          <Field autoFocus label={t("primeRadiant.review.answerLabel")} value={answer} maxLength={MAX_ANSWER} onChange={(e) => setAnswer(e.target.value)} testId="prime-radiant-review-answer" />
          <div className="k-btns">
            <Button type="submit" kind="main" busy={busy === "new"} disabled={busy !== null || !answer.trim()} testId="prime-radiant-review-save-new">{busy === "new" ? t("primeRadiant.review.saving") : t("primeRadiant.review.saveNew")}</Button>
            <Button kind="quiet" onClick={() => setWriting(false)}>{t("primeRadiant.cancel")}</Button>
          </div>
        </form>
      )}

      {(open || error || bothHold || assistants) && (
        <div className="k-pad">
          {error && <Note tone="bad">{error}</Note>}
          {bothHold && <p className="k-small pr-note">{t("primeRadiant.review.bothHold")}</p>}
          {assistants && (
            <div className="k-small pr-note" data-testid="prime-radiant-review-by-assistant">
              <p>{t("primeRadiant.review.byAssistant")}</p>
              {(assistants.note || assistants.source) && (
                <ul className="pr-from">
                  {assistants.note && <li>{assistants.note}</li>}
                  {assistants.source && <li>{evidenceLine(t, { kind: "source", note: assistants.source }, ["kind", "note"])}</li>}
                </ul>
              )}
            </div>
          )}
          {canReopen && (
            <div className="k-btns">
              <Button kind="quiet" icon="undo" busy={busy === "reopen"} onClick={() => void resolve({ action: "reopen" }, "reopen")} disabled={busy !== null} testId="prime-radiant-review-reopen">{t("primeRadiant.review.reopen")}</Button>
            </div>
          )}
          {open && (
            <div className="k-btns">
              {canVerify && !writing && <Button icon="edit" onClick={() => setWriting(true)} disabled={busy !== null} testId="prime-radiant-review-add-new">{t("primeRadiant.review.addNew")}</Button>}
              {item.status === "open" && <Button kind="quiet" icon="schedule" busy={busy === "later"} onClick={() => void resolve({ action: "later" }, "later")} disabled={busy !== null} testId="prime-radiant-review-later">{t("primeRadiant.review.later")}</Button>}
              <Button kind="quiet" busy={busy === "dismiss"} onClick={() => void resolve({ action: "dismiss" }, "dismiss")} disabled={busy !== null} testId="prime-radiant-review-dismiss">{t("primeRadiant.review.dismiss")}</Button>
            </div>
          )}
          {open && canVerify && <p className="k-small pr-note">{t("primeRadiant.review.verifyNote")}</p>}
        </div>
      )}
    </article>
  );
}
