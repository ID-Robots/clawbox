"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { DAILY_LANGUAGE_NAMES, DAILY_LANGUAGES, type DailyLanguage } from "@/lib/prime-radiant/daily";
import { Button, Loading, Note, Pad, Row, Section, Select, Switch } from "../kit";
import { API, errorText, jsonInit, prJson, useStableT, type DailyAnswerBody, type PrimeRadiantSettings } from "../prime-radiant-ui";

/**
 * What each owner is asked to confirm today, one owner at a time, in their
 * language — open review items, unverified key facts, pages due a re-check —
 * each opening the page or the question itself, where it is answered like any
 * other. The switch for asking in chat sits here, off until turned on: then a
 * page's owner gets at most one open question a day, inside a chat they
 * already have; no message is ever sent for one.
 */
export default function Daily({ revision, onOpenPage, onOpenReview }: { revision: number; onOpenPage: (path: string) => void; onOpenReview: () => void }) {
  const { t } = useT();
  const stableT = useStableT();
  const [owner, setOwner] = useState<string | null>(null);
  const [answer, setAnswer] = useState<DailyAnswerBody | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const latest = useRef(0);
  /** The owner the server picked with the first read: their questions are already on screen, not read again. */
  const picked = useRef<string | null>(null);

  const load = useCallback(
    (who: string | null, signal?: AbortSignal) => {
      const n = ++latest.current;
      // No owner yet: the server answers for the one shown first, in the same read (B12).
      const url = who ? `${API}/daily?owner=${encodeURIComponent(who)}` : `${API}/daily?pick=1`;
      prJson<DailyAnswerBody>(url, { signal })
        .then((r) => {
          if (n !== latest.current) return;
          setAnswer(r);
          setError(null);
          // The first owner with something to ask is the one shown first (an older server names none: read again for them).
          if (!who && r.owners.length > 0) {
            const first = r.owner ?? (r.owners.find((o) => o.waiting > 0) ?? r.owners[0]).owner;
            if (r.owner) picked.current = first;
            setOwner(first);
          }
        })
        .catch((err) => {
          if ((err as Error)?.name === "AbortError" || n !== latest.current) return;
          setError(errorText(err, stableT));
        });
    },
    [stableT],
  );

  useEffect(() => {
    if (owner !== null && picked.current === owner) {
      picked.current = null;
      return;
    }
    const ctl = new AbortController();
    load(owner, ctl.signal);
    return () => ctl.abort();
  }, [owner, revision, load]);

  /** Settings changed here: the language of one owner's questions, and (the box owner alone) whether people are asked in chat. */
  const saveSettings = async (patch: (s: PrimeRadiantSettings) => Record<string, unknown>) => {
    setSaving(true);
    try {
      const current = await prJson<{ settings: PrimeRadiantSettings }>(`${API}/settings`);
      await prJson(`${API}/settings`, jsonInit("PUT", patch(current.settings)));
      setError(null);
      load(owner);
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setSaving(false);
    }
  };

  const setLanguage = (language: DailyLanguage) => {
    if (!owner) return;
    void saveSettings((s) => {
      const others = s.verification.languages.filter((l) => l.owner.toLowerCase() !== owner.toLowerCase());
      return { verification: { languages: language === "en" ? others : [...others, { owner, language }] } };
    });
  };

  const owners = useMemo(() => answer?.owners ?? [], [answer]);
  const current = useMemo(() => owners.find((o) => o.owner === owner) ?? null, [owners, owner]);
  const outbound = answer?.outbound ?? false;

  return (
    <Section title={t("primeRadiant.questions.daily")} about={t("primeRadiant.questions.dailyHint")} testId="prime-radiant-daily">
      {error && <div className="k-pad"><Note tone="bad">{error}</Note></div>}
      {!answer && !error && <Loading label={t("primeRadiant.loading")} rows={2} />}
      {answer && owners.length === 0 && <Pad><p data-testid="prime-radiant-daily-none">{t("primeRadiant.questions.dailyNone")}</p></Pad>}
      {owners.length > 0 && (
        <>
          <Row label={t("primeRadiant.questions.dailyOwner")} stack>
            <Select value={owner ?? ""} aria-label={t("primeRadiant.questions.dailyOwner")} onChange={(e) => setOwner(e.target.value)} testId="prime-radiant-daily-owner">
              {owners.map((o) => <option key={o.owner} value={o.owner}>{`${o.owner} (${o.waiting})`}</option>)}
            </Select>
          </Row>
          <Row label={t("primeRadiant.questions.language")} stack>
            <Select value={current?.language ?? "en"} disabled={!current || saving} aria-label={t("primeRadiant.questions.language")} onChange={(e) => setLanguage(e.target.value as DailyLanguage)} testId="prime-radiant-daily-language">
              {DAILY_LANGUAGES.map((l) => <option key={l} value={l}>{DAILY_LANGUAGE_NAMES[l]}</option>)}
            </Select>
          </Row>
        </>
      )}
      {answer && owner && answer.owner === owner && (answer.questions.length === 0 ? (
        <Pad><p data-testid="prime-radiant-daily-empty">{t("primeRadiant.questions.dailyEmpty", { owner })}</p></Pad>
      ) : (
        <ol className="pr-daily">
          {answer.questions.map((q, i) => (
            <li key={`${q.kind}-${q.reviewId ?? q.claimId ?? q.page}`} className="k-row" data-wrap="" data-testid="prime-radiant-daily-question" data-kind={q.kind}>
              <span className="pr-n" aria-hidden="true">{i + 1}</span>
              <div className="k-row-text">
                <p className="k-row-label" lang={answer.language ?? undefined}>{q.question}</p>
                {q.options && q.options.length > 1 && <ul className="k-list k-row-help">{q.options.map((o, j) => <li key={j}>{o}</li>)}</ul>}
                {/* The question itself names the day in every language it is worded in; a second line would repeat it. */}
                {q.due && !q.question.includes(q.due) && <p className="k-row-help">{t("primeRadiant.questions.due", { date: q.due })}</p>}
              </div>
              <span className="k-row-side">
                {q.kind === "review"
                  ? <Button small onClick={onOpenReview} testId="prime-radiant-daily-open-review">{t("primeRadiant.questions.openReview")}</Button>
                  : <Button small onClick={() => onOpenPage(q.page)} testId="prime-radiant-daily-open">{t("primeRadiant.questions.open")}</Button>}
              </span>
            </li>
          ))}
        </ol>
      ))}
      {answer?.initialised && (
        <Row label={t("primeRadiant.questions.sendLabel")} help={t(outbound ? "primeRadiant.questions.sendOn" : "primeRadiant.questions.sendOff")}>
          <Switch on={outbound} busy={saving} label={t("primeRadiant.questions.sendLabel")} onChange={(on) => void saveSettings(() => ({ verification: { outbound: on } }))} testId="prime-radiant-daily-outbound" />
        </Row>
      )}
    </Section>
  );
}
