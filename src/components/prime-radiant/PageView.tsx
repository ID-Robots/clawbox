"use client";

import { useEffect, useState } from "react";
import { renderText } from "@/lib/chat-markdown";
import { useT } from "@/lib/i18n";
import { recheckOf } from "@/lib/prime-radiant/recheck";
import { Button, CopyButton, Fold, Icon, Loading, Note, PageHeader, Row, Section, State, Status, Tag, type Tone } from "../kit";
import {
  API, errorText, evidenceLine, formatWhen, keyPart, localizeGeneratedHeadings, pageLabel, pageUrl, prJson, useStableT, verifierKey,
  type PageDetail,
} from "../prime-radiant-ui";
import { ruleText } from "./rules";

type T = (key: string, vars?: Record<string, string | number>) => string;

/** The page's re-check day: its own date, else the one its type gives it (a record: never, "—"). */
function recheckLabel(fm: Parameters<typeof recheckOf>[0], t: T): string {
  try {
    const r = recheckOf(fm);
    if (!r.date) return "—";
    return r.by === "type" ? t("primeRadiant.page.recheckByType", { date: r.date }) : r.date;
  } catch {
    return fm.stale_after ?? "—";
  }
}

const sure = (c: number): Tone => (c >= 0.8 ? "good" : c >= 0.5 ? "warn" : "bad");
/** Why the night settled a fact by itself (auto-settle.ts); a reason this app does not know is left out. */
const SYSTEM_REASONS: Readonly<Record<string, string>> = { "same-fact": "sameFact", "older-value": "olderValue", "same-document": "sameDocument", "own-source": "ownSource" };
const systemReason = (t: T, why: string) => (SYSTEM_REASONS[why] ? t(`primeRadiant.page.systemWhy.${SYSTEM_REASONS[why]}`) : "");
/** So many facts at once; the rest when asked. */
const FACTS = 12;

/** One page of the wiki: what it says, its facts and who confirmed them, where it came from, and what it is linked with. */
export default function PageView({ path, revision, onOpen, onHistory, onTitle }: { path: string; revision: number; onOpen: (path: string) => void; onHistory: () => void; /** Told once it is read: what the page calls itself. */ onTitle?: (path: string, title: string) => void }) {
  const { t, locale } = useT();
  const stableT = useStableT();
  const [page, setPage] = useState<PageDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  const [all, setAll] = useState(false);

  useEffect(() => {
    const ctl = new AbortController();
    prJson<PageDetail>(pageUrl(`${API}/pages`, path), { signal: ctl.signal })
      .then((p) => {
        if (ctl.signal.aborted) return;
        setPage(p);
        setError(null);
        if (p.frontmatter?.title) onTitle?.(path, p.frontmatter.title);
      })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError") return;
        setError(errorText(err, stableT));
      });
    return () => ctl.abort();
  }, [path, revision, again, stableT, onTitle]);

  const fm = page?.frontmatter ?? null;
  const percent = (n: number) => new Intl.NumberFormat(locale, { style: "percent" }).format(Math.max(0, Math.min(1, n)));

  if (!page) {
    return (
      <div className="k-stack" data-testid="prime-radiant-page">
        <PageHeader title={pageLabel(path)} />
        {error
          ? <State icon="cloud_off" alert title={t("primeRadiant.page.unread")} action={<Button kind="main" icon="refresh" onClick={() => { setError(null); setAgain((n) => n + 1); }}>{t("primeRadiant.retry")}</Button>}>{error}</State>
          : <Section><Loading label={t("primeRadiant.loading")} rows={6} /></Section>}
      </div>
    );
  }
  const claims = fm?.claims ?? [];
  return (
    <div className="k-stack" data-testid="prime-radiant-page">
      <PageHeader
        title={fm?.title ?? pageLabel(page.path)}
        about={page.nodeSummary && <span title={t("primeRadiant.page.generatedSummary")} data-testid="prime-radiant-page-summary"><span className="k-sr">{t("primeRadiant.page.generatedSummary")}: </span>{page.nodeSummary.text}</span>}
        action={<>{page.verified && <Tag tone="good">{t("primeRadiant.verified")}</Tag>}<Button icon="history" onClick={onHistory} testId="prime-radiant-page-history">{t("primeRadiant.tab.history")}</Button></>}
      />
      {/* The page is still there; only this reading of it did not come. */}
      {error && <Note tone="bad">{error}</Note>}
      {!fm && (
        <Note tone="bad" live={false} title={t("primeRadiant.page.invalid")} testId="prime-radiant-page-errors">
          <ul className="k-list">{page.errors?.map((e) => <li key={`${e.field}:${e.message}`}><code className="k-code">{e.field}</code> {e.message}</li>)}</ul>
        </Note>
      )}
      {page.lint.findings.length > 0 && (
        <Note tone={page.lint.findings.some((f) => f.severity === "error") ? "bad" : "warn"} live={false} title={t("primeRadiant.page.checks")}>
          <ul className="k-list">
            {page.lint.findings.map((f, i) => { const { says, more } = ruleText(t, f); return <li key={`${f.rule}:${i}`} title={more ?? f.rule}>{says}</li>; })}
          </ul>
        </Note>
      )}

      <Section><div className="k-pad k-art pr-body" data-testid="prime-radiant-page-body">{renderText(localizeGeneratedHeadings(page.body, t), t("chat.table"))}</div></Section>

      {claims.length > 0 && (
        <Section title={t("primeRadiant.page.claims")} about={t("primeRadiant.page.claimsHelp")} testId="prime-radiant-claims">
          {(all ? claims : claims.slice(0, FACTS)).map((c) => (
            <div key={c.id} className="k-row pr-fact" data-testid="prime-radiant-claim" title={c.id}>
              <Icon name={c.verified ? "verified" : "radio_button_unchecked"} />
              <div>
                <p className="k-plain">{c.text}</p>
                <p className="k-small pr-bits">
                  {c.verified
                    ? <span data-testid="prime-radiant-claim-verified">{t(`primeRadiant.page.verifiedBy${verifierKey(c.verified) ?? ""}`, { by: c.verified.by, at: formatWhen(c.verified.at, locale) })}</span>
                    : <span>{t(`primeRadiant.claimStatus.${c.status}`)}</span>}
                  <Status tone={sure(c.confidence)}>{t("primeRadiant.page.confidence", { value: percent(c.confidence) })}</Status>
                </p>
                {/* Not a person's word: its own sign, its own colour, and its reason beside it. An older server sends neither. */}
                {page.systemChecks?.[c.id] && (
                  <p className="k-small pr-system" data-testid="prime-radiant-claim-system">
                    <Icon name="settings" />
                    <span><strong>{t("primeRadiant.page.systemChecked", { at: formatWhen(page.systemChecks[c.id].at, locale) })}</strong> {systemReason(t, page.systemChecks[c.id].why)}</span>
                  </p>
                )}
                {page.ratings?.[c.id] && (
                  <p className="k-small pr-rating" data-testid="prime-radiant-claim-rating" data-level={page.ratings[c.id].level}>
                    <span className="pr-rate" aria-hidden="true"><i /><i /><i /></span>
                    <span><strong>{t(`primeRadiant.rating.${page.ratings[c.id].level}`)}</strong> {page.ratings[c.id].reasons.map((r) => t(`primeRadiant.rating.why.${r}`)).join(", ")}</span>
                  </p>
                )}
                {c.evidence.length > 0 && <ul className="k-small pr-from">{c.evidence.map((e, i) => <li key={i}>{evidenceLine(t, e, ["kind", "where", "lines", "note"])}</li>)}</ul>}
              </div>
            </div>
          ))}
          {!all && claims.length > FACTS && <div className="k-pad"><Button onClick={() => setAll(true)}>{t("primeRadiant.page.allClaims", { n: claims.length })}</Button></div>}
        </Section>
      )}

      <Section title={t("primeRadiant.page.sources")} testId="prime-radiant-sources">
        {fm && fm.sources.length > 0
          ? fm.sources.map((s) => <Row key={s} icon="draft" label={s.slice(s.lastIndexOf("/") + 1) || s} help={s.includes("/") ? <span className="pr-path">{s}</span> : undefined} />)
          : <div className="k-pad k-small">{t("primeRadiant.page.noSources")}</div>}
      </Section>

      <LinkList title={t("primeRadiant.page.backlinks")} empty={t("primeRadiant.page.noBacklinks")} paths={page.backlinks} onOpen={onOpen} testId="prime-radiant-backlinks" />
      <LinkList title={t("primeRadiant.page.links")} empty={t("primeRadiant.page.noLinks")} paths={page.links} onOpen={onOpen} testId="prime-radiant-links" />

      <Fold title={t("primeRadiant.page.about")} icon="info" buttonTestId="prime-radiant-page-meta">
        {fm && ([
          ["primeRadiant.page.type", t(`primeRadiant.type.${fm.type}`)],
          ["primeRadiant.page.domain", fm.domain],
          ["primeRadiant.page.owner", fm.owner],
          ["primeRadiant.page.status", t(`primeRadiant.status.${fm.status}`)],
          ["primeRadiant.page.privacy", t(`primeRadiant.privacy.${keyPart(fm.privacy)}`)],
          ["primeRadiant.page.checkedBy", t(`primeRadiant.checkedBy.${fm.checked_by}`)],
          ["primeRadiant.page.generated", formatWhen(fm.generated?.at, locale)],
          ["primeRadiant.page.staleAfter", recheckLabel(fm, t)],
        ] as const).map(([key, value]) => <Row key={key} label={t(key)} value={<span data-testid="prime-radiant-page-meta-value">{value}</span>} />)}
        <Row label={t("primeRadiant.page.file")} help={<span className="pr-path">{page.path}</span>} />
        {claims.length > 0 && (
          <div className="k-pad">
            <p className="k-small">{t("primeRadiant.page.factIds")}</p>
            <ul className="pr-ids">{claims.map((c) => <li key={c.id}><code className="k-code">{c.id}</code><CopyButton text={c.id} label={t("primeRadiant.page.copy")} done={t("primeRadiant.page.copied")} /></li>)}</ul>
          </div>
        )}
      </Fold>
    </div>
  );
}

function LinkList({ title, empty, paths, onOpen, testId }: { title: string; empty: string; paths: string[]; onOpen: (path: string) => void; testId: string }) {
  return (
    <Section title={title} testId={testId}>
      {paths.length === 0 ? <div className="k-pad k-small">{empty}</div> : (
        <div className="k-pad pr-links">{paths.map((p) => <button key={p} type="button" className="pr-chip" onClick={() => onOpen(p)}><Icon name="description" />{pageLabel(p)}</button>)}</div>
      )}
    </Section>
  );
}
