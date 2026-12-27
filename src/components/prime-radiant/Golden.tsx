"use client";

import { useEffect, useId, useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Dialog, Field, Fold, Loading, Menu, Note, Row, Section, Tag, type Tone } from "../kit";
import { API, errorText, formatCount, jsonInit, pageLabel, prJson, useStableT, type GoldenListAnswer, type GoldenQuestion, type GoldenVerdict } from "../prime-radiant-ui";

const VERDICT_TONE: Record<GoldenVerdict | "none", Exclude<Tone, "busy"> | undefined> = { correct: "good", wrong: "bad", missing: "warn", stale: "warn", none: undefined };
/** So many questions at once; the rest when asked. */
const AT_ONCE = 20;

interface Draft {
  question: string;
  expected: string;
  domain: string;
  owner: string;
  claimId: string;
  page: string;
}

const emptyDraft = (domain: string): Draft => ({ question: "", expected: "", domain, owner: "", claimId: "", page: "" });

const draftOf = (q: GoldenQuestion): Draft => ({ question: q.question, expected: q.expected, domain: q.domain, owner: q.owner === "unassigned" ? "" : q.owner, claimId: q.claimId ?? "", page: q.page ?? "" });

/** The question, the answer the owner expects and the subject; whose it is and where the answer stands, folded. */
function GoldenForm({ initial, isNew, domains, error, onSave, onCancel, busy }: { initial: Draft; isNew: boolean; domains: string[]; error: string | null; onSave: (d: Draft) => void; onCancel: () => void; busy: boolean }) {
  const { t } = useT();
  const id = useId();
  const [d, setD] = useState<Draft>(initial);
  const set = (k: keyof Draft) => (e: { target: { value: string } }) => setD((x) => ({ ...x, [k]: e.target.value }));
  const area = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(d.domain);
  const ready = d.question.trim() !== "" && d.expected.trim() !== "" && area;
  return (
    <Dialog open onClose={onCancel} locked={busy} title={t(isNew ? "primeRadiant.questions.add" : "primeRadiant.questions.change1")} testId="prime-radiant-golden-form"
      actions={<><Button kind="quiet" onClick={onCancel} disabled={busy}>{t("primeRadiant.questions.cancel")}</Button><Button kind="main" type="submit" form={id} busy={busy} disabled={!ready || busy} testId="prime-radiant-golden-save">{t("primeRadiant.questions.save")}</Button></>}>
      <form id={id} className="k-form" onSubmit={(e) => { e.preventDefault(); if (ready && !busy) onSave(d); }}>
        <Field autoFocus label={t("primeRadiant.questions.question")} value={d.question} onChange={set("question")} maxLength={300} testId="prime-radiant-golden-question" />
        <Field label={t("primeRadiant.questions.expected")} value={d.expected} onChange={set("expected")} maxLength={500} testId="prime-radiant-golden-expected" />
        <Field label={t("primeRadiant.questions.domain")} help={t("primeRadiant.questions.domainHelp")} error={d.domain !== "" && !area ? t("primeRadiant.questions.domainHelp") : undefined} value={d.domain} onChange={set("domain")} list={`${id}-domains`} maxLength={64} testId="prime-radiant-golden-domain" />
        <datalist id={`${id}-domains`}>{domains.map((x) => <option key={x} value={x} />)}</datalist>
        <Field label={t("primeRadiant.questions.ownerOptional")} value={d.owner} onChange={set("owner")} maxLength={80} testId="prime-radiant-golden-owner" />
        <Fold title={t("primeRadiant.questions.where")} open={!!(d.page || d.claimId)}>
          <div className="k-pad k-form">
            <Field label={t("primeRadiant.questions.pageOptional")} value={d.page} onChange={set("page")} maxLength={512} testId="prime-radiant-golden-page" />
            <Field label={t("primeRadiant.questions.claimOptional")} help={t("primeRadiant.questions.claimHelp")} value={d.claimId} onChange={set("claimId")} maxLength={200} spellCheck={false} testId="prime-radiant-golden-claim" />
          </div>
        </Fold>
        {error && <Note tone="bad">{error}</Note>}
      </form>
    </Dialog>
  );
}

function bodyOf(d: Draft, editing: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = { question: d.question.trim(), expected: d.expected.trim(), domain: d.domain.trim() };
  const owner = d.owner.trim();
  const page = d.page.trim();
  const claimId = d.claimId.trim();
  if (owner) out.owner = owner;
  else if (editing) out.owner = null;
  if (page) out.page = page;
  else if (editing) out.page = null;
  if (claimId) out.claimId = claimId;
  else if (editing) out.claimId = null;
  return out;
}

/**
 * The owner's own test: questions with the answers they expect. Each night
 * they are asked again and the wiki's answers compared. Add, change and
 * delete: one commit each, undone by its id.
 */
export default function Golden({ revision, domains, onChanged, onOpenPage }: { revision: number; domains: string[]; onChanged: () => void; onOpenPage: (path: string) => void }) {
  const { t, locale } = useT();
  const stableT = useStableT();
  const [list, setList] = useState<GoldenListAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The form on screen: a new question, or this one changed. */
  const [form, setForm] = useState<"new" | GoldenQuestion | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  /** The question that is about to be deleted. */
  const [going, setGoing] = useState<GoldenQuestion | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const ctl = new AbortController();
    prJson<GoldenListAnswer>(`${API}/golden`, { signal: ctl.signal })
      .then((r) => {
        setList(r);
        setError(null);
      })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError") return;
        setError(errorText(err, stableT));
      });
    return () => ctl.abort();
  }, [revision, stableT]);

  /** One change; whether it was saved (a refused one keeps its form open). */
  const write = async (url: string, init: RequestInit): Promise<boolean> => {
    setBusy(true);
    try {
      await prJson(url, init);
      setError(null);
      setFormError(null);
      setForm(null);
      setGoing(null);
      onChanged();
      return true;
    } catch (err) {
      // Beside what the owner was doing: in the form they are still in, or on the page.
      (form ? setFormError : setError)(errorText(err, t));
      setGoing(null);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const questions = list?.questions ?? [];
  const [all, setAll] = useState(false);
  const shown = all ? questions : questions.slice(0, AT_ONCE);
  return (
    <Section title={t("primeRadiant.questions.golden")} about={t("primeRadiant.questions.goldenHint")} testId="prime-radiant-golden"
      action={<Button icon="add" disabled={!list || (list.skipped ?? 0) > 0} onClick={() => { setFormError(null); setForm("new"); }} testId="prime-radiant-golden-add">{t("primeRadiant.questions.add")}</Button>}>
      {error && <div className="k-pad"><Note tone="bad">{error}</Note></div>}
      {(list?.skipped ?? 0) > 0 && <div className="k-pad"><Note tone="warn" live={false} testId="prime-radiant-golden-unreadable">{t("primeRadiant.questions.unreadable")}</Note></div>}
      {!list && !error && <Loading label={t("primeRadiant.loading")} rows={3} />}
      {list && questions.length === 0 && <Row icon="quiz" label={<span data-testid="prime-radiant-golden-empty">{t("primeRadiant.questions.goldenEmpty")}</span>} help={t("primeRadiant.questions.goldenEmptyHelp")} />}
      {shown.map((q) => {
        const verdict = list?.verdicts[q.id]?.verdict ?? null;
        return (
          <div key={q.id} className="k-row pr-golden" data-testid="prime-radiant-golden-row" data-verdict={verdict ?? "none"}>
            <div className="k-row-text">
              <p className="k-row-label">{q.question}</p>
              <p className="k-row-help">{t("primeRadiant.questions.expects", { answer: q.expected })}</p>
              <p className="k-small pr-bits">
                <Tag tone={VERDICT_TONE[verdict ?? "none"]}>{t(`primeRadiant.questions.verdict.${verdict ?? "none"}`)}</Tag>
                <span>{q.domain}</span>
                <span>{q.owner === "unassigned" ? t("primeRadiant.questions.noOwner") : q.owner}</span>
                {q.page && <button type="button" className="pr-link" onClick={() => onOpenPage(q.page as string)}>{pageLabel(q.page)}</button>}
                {q.claimId && <span className="pr-path" data-testid="prime-radiant-golden-row-claim">{q.claimId}</span>}
              </p>
            </div>
            <Menu label={t("primeRadiant.questions.menu", { question: q.question })} busy={busy} disabled={(list?.skipped ?? 0) > 0} testId="prime-radiant-golden-menu"
              items={[
                { id: "edit", label: t("primeRadiant.questions.edit"), icon: "edit", testId: "prime-radiant-golden-edit", onPick: () => { setFormError(null); setForm(q); } },
                { id: "delete", label: t("primeRadiant.questions.delete"), icon: "delete", tone: "bad", testId: "prime-radiant-golden-delete", onPick: () => setGoing(q) },
              ]} />
          </div>
        );
      })}
      {questions.length > shown.length && <div className="k-pad"><Button onClick={() => setAll(true)}>{t("primeRadiant.questions.all", { n: formatCount(questions.length, locale) })}</Button></div>}
      {form && (
        <GoldenForm initial={form === "new" ? emptyDraft(domains[0] ?? "") : draftOf(form)} isNew={form === "new"} domains={domains} busy={busy} error={formError} onCancel={() => setForm(null)}
          // The form stays open (with what was typed) until the change is saved.
          onSave={(d) => void (form === "new" ? write(`${API}/golden`, jsonInit("POST", bodyOf(d, false))) : write(`${API}/golden/${encodeURIComponent(form.id)}`, jsonInit("PATCH", bodyOf(d, true))))} />
      )}
      {going && (
        <Dialog open alert onClose={() => setGoing(null)} locked={busy} title={t("primeRadiant.questions.deleteTitle")} testId="prime-radiant-golden-delete-question"
          actions={<><Button kind="quiet" disabled={busy} onClick={() => setGoing(null)}>{t("primeRadiant.questions.cancel")}</Button><Button kind="danger" busy={busy} onClick={() => void write(`${API}/golden/${encodeURIComponent(going.id)}`, { method: "DELETE" })} testId="prime-radiant-golden-delete-confirm">{t("primeRadiant.questions.delete")}</Button></>}>
          <p>{t("primeRadiant.questions.deleteBody", { question: going.question })}</p>
        </Dialog>
      )}
    </Section>
  );
}
