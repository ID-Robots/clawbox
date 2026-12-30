"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Dialog, Loading, Note, PageHeader, Row, Section, Select, Tag } from "./kit";
import { changeText } from "./prime-radiant/changes";
import {
  API,
  PrimeRadiantError,
  errorText,
  formatWhen,
  jsonInit,
  pageLabel,
  pageUrl,
  prJson,
  shortSha,
  verifierKey,
  type CommitInfo,
  type DiffResult,
  type PageListEntry,
  useStableT,
} from "./prime-radiant-ui";

/**
 * History: one page's commits (every change to the vault is one commit by
 * "Prime Radiant"), the diff of any of them, and Undo — a revert of that
 * commit's change to the page, as one new commit, linted like any other.
 * The route is owner-only and refuses an undo that would break a rule. A
 * verification is never undone (its losing answers stay retired, so undoing it
 * would lose the right one): a commit the history marks `noUndo` shows why
 * instead of Undo, and the route's refusal of one (`verification-undo`) says
 * so in the owner's language.
 */

/** The finding the route's refusal of an undo of a verification names (history.ts `VERIFICATION_UNDO_RULE`). */
const VERIFICATION_UNDO_RULE = "verification-undo";

/** A line of the comparison: added, taken out, where it is, or as it was. */
const lineKind = (line: string) => (line.startsWith("+") && !line.startsWith("+++") ? "in" : line.startsWith("-") && !line.startsWith("---") ? "out" : line.startsWith("@@") ? "at" : undefined);

export default function PrimeRadiantHistory({ initialPage, revision, onChanged, onOpenPage, onPage }: {
  initialPage: string | null;
  revision: number;
  onChanged: () => void;
  onOpenPage: (path: string) => void;
  /** Another page's history was chosen here. */
  onPage: (path: string, title: string) => void;
}) {
  const { t, locale } = useT();
  const stableT = useStableT();
  const [pages, setPages] = useState<PageListEntry[]>([]);
  const [path, setPath] = useState<string | null>(initialPage);
  const [commits, setCommits] = useState<CommitInfo[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState<DiffResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<CommitInfo | null>(null);
  const [busy, setBusy] = useState(false);
  /** The undo went through; `pending`: the questions the change had settled did not open again. */
  const [done, setDone] = useState<{ text: string; pending: boolean } | null>(null);
  /**
   * Held from the first Confirm until the revert answers. A ref, not `busy`:
   * a double click fires both handlers before React re-renders, and each
   * would read `busy` as false and POST a second, non-idempotent revert.
   */
  const reverting = useRef(false);

  useEffect(() => {
    const ctl = new AbortController();
    prJson<{ pages: PageListEntry[] }>(`${API}/pages?limit=500`, { signal: ctl.signal })
      .then((a) => setPages(a.pages ?? []))
      .catch(() => undefined);
    return () => ctl.abort();
  }, [revision]);

  useEffect(() => {
    if (!path) return;
    const ctl = new AbortController();
    prJson<{ commits: CommitInfo[] }>(pageUrl(`${API}/history`, path), { signal: ctl.signal })
      .then((a) => {
        if (ctl.signal.aborted) return;
        setCommits(a.commits ?? []);
        setError(null);
      })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError") return;
        setCommits(null);
        setError(errorText(err, stableT));
      });
    return () => ctl.abort();
  }, [path, revision, stableT]);

  useEffect(() => {
    if (!selected || !path) return;
    const ctl = new AbortController();
    prJson<DiffResult>(`${API}/diff?${new URLSearchParams({ commit: selected, path })}`, { signal: ctl.signal })
      .then((d) => { if (!ctl.signal.aborted) setDiff(d); })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError") return;
        setDiff(null);
        setError(errorText(err, stableT));
      });
    return () => ctl.abort();
  }, [selected, path, stableT]);

  const revert = async (commit: CommitInfo) => {
    setConfirm(null);
    if (!path || reverting.current) return;
    reverting.current = true;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const r = await prJson<{ commit: string | null; reopenPending?: boolean }>(`${API}/revert`, jsonInit("POST", { commit: commit.sha, path }));
      setDone({ text: r.reopenPending ? t("primeRadiant.history.reopenPending") : t("primeRadiant.history.reverted", { sha: shortSha(r.commit) }), pending: !!r.reopenPending });
      setSelected(null);
      setDiff(null);
      onChanged();
    } catch (err) {
      const rules = err instanceof PrimeRadiantError && Array.isArray(err.body?.findings)
        ? (err.body.findings as Array<{ rule?: string }>).map((f) => f.rule).filter((r): r is string => typeof r === "string" && r !== "")
        : [];
      if (rules.includes(VERIFICATION_UNDO_RULE)) setError(t("primeRadiant.history.verificationRefused"));
      else setError(rules.length > 0 ? `${errorText(err, t)} (${[...new Set(rules)].join(", ")})` : errorText(err, t));
    } finally {
      reverting.current = false;
      setBusy(false);
    }
  };

  const name = (p: string) => pages.find((one) => one.path === p)?.title ?? pageLabel(p);
  return (
    <div className="k-stack" data-testid="prime-radiant-history">
      <PageHeader title={t("primeRadiant.tab.history")} about={t("primeRadiant.history.about")} />
      <Section>
        <Row label={t("primeRadiant.history.page")} stack>
          <span className="pr-pick">
            <Select value={path ?? ""} aria-label={t("primeRadiant.history.page")} testId="prime-radiant-history-page"
              onChange={(e) => { const to = e.target.value; if (to) onPage(to, name(to)); setPath(to || null); setCommits(null); setSelected(null); setDiff(null); setDone(null); setError(null); }}>
              <option value="" disabled>{t("primeRadiant.history.choose")}</option>
              {path && !pages.some((p) => p.path === path) && <option value={path}>{pageLabel(path)}</option>}
              {pages.map((p) => <option key={p.path} value={p.path}>{p.title ?? pageLabel(p.path)}</option>)}
            </Select>
            {path && <Button small onClick={() => onOpenPage(path)}>{t("primeRadiant.history.openPage")}</Button>}
          </span>
        </Row>
      </Section>
      {error && <Note tone="bad">{error}</Note>}
      {done && <Note tone={done.pending ? "warn" : "good"}>{done.text}</Note>}
      {!path && <p className="k-small">{t("primeRadiant.history.hint")}</p>}
      {path && !commits && !error && <Section><Loading label={t("primeRadiant.loading")} rows={3} /></Section>}

      {path && commits && (
        <Section title={name(path)} testId="prime-radiant-commits">
          {commits.length === 0 && <div className="k-pad k-small">{t("primeRadiant.history.none")}</div>}
          {commits.map((c) => (
            <div key={c.sha} className="k-pad pr-commit" data-testid="prime-radiant-commit">
              <div className="k-split">
                <div className="pr-commit-says">
                  <p className="k-plain" title={c.subject}>{changeText(t, c.subject)}{c.noUndo && <> <span data-testid="prime-radiant-revert-locked"><Tag>{t("primeRadiant.history.noUndo")}</Tag></span></>}</p>
                  <p className="k-small">
                    {formatWhen(c.at, locale)} · {c.author}
                    {c.verified && <span data-testid="prime-radiant-commit-verified">{" · "}{t(`primeRadiant.history.verifiedBy${verifierKey(c.verified) ?? ""}`, { by: c.verified.by })}</span>}
                  </p>
                </div>
                <span className="pr-commit-do">
                  <Button kind="quiet" small aria-expanded={selected === c.sha} onClick={() => setSelected(selected === c.sha ? null : c.sha)} testId="prime-radiant-commit-diff">{selected === c.sha ? t("primeRadiant.history.hide") : t("primeRadiant.history.show")}</Button>
                  {!c.noUndo && <Button small icon="undo" disabled={busy} onClick={() => setConfirm(c)} testId="prime-radiant-revert">{t("primeRadiant.history.undo")}</Button>}
                </span>
              </div>
              {c.noUndo && <p className="k-small" data-testid="prime-radiant-revert-locked-why">{t("primeRadiant.history.noUndoWhy")}</p>}
              {selected === c.sha && (diff && diff.to === c.sha ? (
                <>
                  <pre className="k-log pr-diff" tabIndex={0} data-testid="prime-radiant-diff">
                    {diff.diff.split("\n").map((line, j) => <span key={j} data-kind={lineKind(line)}>{line || " "}</span>)}
                  </pre>
                  {diff.truncated && <p className="k-small">{t("primeRadiant.history.truncated")}</p>}
                  <p className="k-small pr-path">{t("primeRadiant.history.id", { sha: shortSha(c.sha) })} · {c.subject}</p>
                </>
              ) : !error && <Loading label={t("primeRadiant.loading")} rows={2} />)}
            </div>
          ))}
        </Section>
      )}

      {confirm && (
        <Dialog open alert onClose={() => setConfirm(null)} title={t("primeRadiant.history.confirmTitle")} testId="prime-radiant-revert-question"
          actions={<><Button kind="quiet" onClick={() => setConfirm(null)}>{t("cancel")}</Button><Button kind="main" onClick={() => void revert(confirm)}>{t("primeRadiant.history.undo")}</Button></>}>
          <p>{t("primeRadiant.history.confirmBody", { subject: changeText(t, confirm.subject) })}</p>
        </Dialog>
      )}
    </div>
  );
}
