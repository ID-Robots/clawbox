"use client";

import { useEffect, useMemo, useState } from "react";
import { useT } from "@/lib/i18n";
import { Fold, Icon, Loading, Note, Row, Section, Tag } from "./kit";
import { ruleText } from "./prime-radiant/rules";
import { API, errorText, formatCount, pageLabel, prJson, type LintFinding, type LintReport, useStableT } from "./prime-radiant-ui";

/**
 * Checks: the whole vault against its rules — size caps, summaries, orphans,
 * sources, staleness, secrets and the claim-id namespace. An error holds the
 * nightly merge; a "blocks saving" rule refuses the change outright. A page
 * over its cap carries the split the rule suggests: headings as child pages,
 * the page itself left as the hub.
 */
export default function PrimeRadiantLint({ revision, onOpenPage }: { revision: number; onOpenPage: (path: string) => void }) {
  const { t, locale } = useT();
  const stableT = useStableT();
  const [report, setReport] = useState<LintReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    prJson<LintReport>(`${API}/lint`, { signal: ctl.signal })
      .then((r) => { setReport(r); setError(null); })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError") return;
        setError(errorText(err, stableT));
      });
    return () => ctl.abort();
  }, [revision, stableT]);

  const byPage = useMemo(() => {
    const groups = new Map<string, LintFinding[]>();
    for (const f of report?.findings ?? []) groups.set(f.path, [...(groups.get(f.path) ?? []), f]);
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [report]);

  const errors = report?.errors ?? 0;
  return (
    <Section title={t("primeRadiant.tab.lint")} about={t("primeRadiant.lint.about")} testId="prime-radiant-review-checks">
      <div data-testid="prime-radiant-lint">
        {error && <div className="k-pad"><Note tone="bad">{error}</Note></div>}
        {!report && !error && <Loading label={t("primeRadiant.loading")} rows={2} />}
        {report && report.findings.length === 0 && <Row icon="task_alt" label={<span data-testid="prime-radiant-lint-clean">{t("primeRadiant.lint.clean")}</span>} help={t("primeRadiant.lint.checkedN", { n: formatCount(report.checked, locale) })} />}
        {report && report.findings.length > 0 && <Row icon={errors > 0 ? "error" : "info"} label={t("primeRadiant.lint.open", { n: formatCount(byPage.length, locale) })} help={t("primeRadiant.lint.tally", { checked: formatCount(report.checked, locale), errors: formatCount(errors, locale), warnings: formatCount(report.warnings, locale) })} />}
        {byPage.map(([path, findings]) => (
          <Fold key={path} plain title={pageLabel(path)} open={findings.some((f) => f.severity === "error")} about={t("primeRadiant.lint.onPage", { n: findings.length })} testId="prime-radiant-lint-page">
            <div className="k-pad pr-rules">
              {findings.map((f, i) => {
                const { says, more } = ruleText(t, f);
                return (
                  <div key={`${f.rule}:${i}`}>
                    <p className="k-plain"><Tag tone={f.severity === "error" ? "bad" : "warn"}>{f.severity === "error" ? t("primeRadiant.lint.error") : t("primeRadiant.lint.warning")}</Tag> {says}{f.blocksCommit && <span className="k-small"> · {t("primeRadiant.lint.blocks")}</span>}</p>
                    {more && <p className="k-small">{more} <code className="k-code">{f.rule}</code></p>}
                    {f.split && f.split.children.length > 0 && (
                      <div className="k-small">
                        <p>{t("primeRadiant.lint.split", { n: f.split.children.length })}</p>
                        <ul className="k-list">{f.split.children.map((c) => <li key={c.path}>{c.title}</li>)}</ul>
                      </div>
                    )}
                  </div>
                );
              })}
              <button type="button" className="pr-chip" onClick={() => onOpenPage(path)}><Icon name="description" />{t("primeRadiant.history.openPage")}</button>
            </div>
          </Fold>
        ))}
      </div>
    </Section>
  );
}
