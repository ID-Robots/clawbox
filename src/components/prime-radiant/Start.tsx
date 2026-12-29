"use client";

import { useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import PrimeRadiantSearch, { type SearchRequest } from "../PrimeRadiantSearch";
import { timeAgo } from "../clawkeep-ui";
import { Button, Facts, Loading, Note, PageHeader, Row, SearchBox, Section, State, type Fact } from "../kit";
import { PRODUCT_NAME, formatCount, type PrimeRadiantStatus, type Tab } from "../prime-radiant-ui";
import PageRow from "./PageRow";
import { useNewest, type Needs } from "./use-needs";

/** A wiki with nothing in it: what it is for, and the one thing to do. */
export function EmptyWiki({ onAdd }: { onAdd: () => void }) {
  const { t } = useT();
  return (
    <State icon="auto_stories" title={t("primeRadiant.browse.emptyTitle")} testId="prime-radiant-empty" action={<Button kind="main" icon="note_add" onClick={onAdd}>{t("primeRadiant.browse.addDocuments")}</Button>}>
      {t("primeRadiant.browse.emptyBody")}
    </State>
  );
}

/** Ask it something; what waits for the owner; how much it knows; what is new. */
/** What was asked here, kept by the window so that a page opened from the answer leads back to it. */
export interface Asked { text: string; searched: SearchRequest | null }

export default function Start({ status, needs, revision, asked, onAsked, onTab, onOpenPage, onRefresh, children }: { status: PrimeRadiantStatus; needs: Needs | null; revision: number; asked: Asked; onAsked: (asked: Asked) => void; onTab: (tab: Tab) => void; onOpenPage: (path: string) => void; onRefresh: () => void; children?: ReactNode }) {
  const { t, locale } = useT();
  const { text, searched } = asked;
  const [searching, setSearching] = useState(false);
  const newest = useNewest(revision);
  const { vault, lint, links, golden } = status;
  const n = (value: number) => formatCount(value, locale);

  const search = () => {
    const q = text.trim();
    if (q) onAsked({ text, searched: { q, n: (searched?.n ?? 0) + 1 } });
  };
  const close = () => { onAsked({ text: "", searched: null }); setSearching(false); };
  const top = (
    <PageHeader title={PRODUCT_NAME} about={t("primeRadiant.home.about")}
      action={<Button kind="quiet" only icon="refresh" aria-label={t("primeRadiant.refresh")} title={t("primeRadiant.refresh")} onClick={onRefresh} testId="prime-radiant-refresh" />} />
  );
  if (vault.pages === 0) return <>{top}{children}<EmptyWiki onAdd={() => onTab("ingest")} /></>;

  const checks = lint.errors + lint.warnings;
  const percent = golden?.last?.percent;
  const facts: Fact[] = [
    { id: "pages", name: t("primeRadiant.tab.browse"), says: n(vault.pages), onPress: () => onTab("browse") },
    { id: "facts", name: t("primeRadiant.page.claims"), says: n(vault.claims) },
    { id: "verified", name: t("primeRadiant.home.confirmed"), says: t("primeRadiant.home.of", { n: n(vault.verifiedPages), total: n(vault.pages) }) },
    ...(typeof percent === "number" ? [{ id: "accuracy", name: t("primeRadiant.questions.accuracy"), says: t("primeRadiant.countAccuracy", { percent: percent.toLocaleString(locale) }), onPress: () => onTab("questions") }] : []),
    ...(links && links.pages > 0 ? [{ id: "links", name: t("primeRadiant.home.links"), says: <span title={t("primeRadiant.countLinksHint", { target: links.target })}>{t("primeRadiant.countLinks", { median: links.median })}</span>, tone: links.median >= links.target ? undefined : ("warn" as const) }] : []),
    { id: "checks", name: t("primeRadiant.tab.lint"), says: checks === 0 ? t("primeRadiant.home.checksFine") : t("primeRadiant.home.checksOpen", { n: n(checks) }), tone: lint.errors > 0 ? "warn" : undefined, onPress: () => onTab("review") },
    ...(needs?.lastNight ? [{ id: "night", name: t("primeRadiant.home.night"), says: timeAgo(Date.parse(needs.lastNight.finishedAt ?? needs.lastNight.startedAt), t), tone: needs.lastNight.status === "failed" ? ("warn" as const) : undefined, onPress: () => onTab("settings") }] : []),
  ];
  return (
    <>
      {top}
      <div className="k-tools">
        <SearchBox value={text} label={t("primeRadiant.home.box")} clear={t("primeRadiant.home.clear")} busy={searching ? t("primeRadiant.search.searching") : null} testId="prime-radiant-home-q"
          onChange={(next) => { if (next) onAsked({ text: next, searched }); else close(); }} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); search(); } }} />
        <Button kind="main" disabled={!text.trim() || searching} onClick={search} testId="prime-radiant-home-go">{t("primeRadiant.home.go")}</Button>
      </div>
      {searched && <PrimeRadiantSearch request={searched} onOpenPage={onOpenPage} onBusy={setSearching} onClose={close} />}
      {children}
      {needs && needs.open > 0 && (
        <Note tone="warn" live={false} icon="how_to_reg" title={needs.open === 1 ? t("primeRadiant.home.needsOne") : t("primeRadiant.home.needs", { n: n(needs.open) })} testId="prime-radiant-needs" action={<Button onClick={() => onTab("review")}>{t("primeRadiant.home.seeThem")}</Button>}>
          {t("primeRadiant.home.needsHelp")}
        </Note>
      )}
      {needs && needs.held > 0 && (
        <Note tone="warn" live={false} icon="bedtime" title={t("primeRadiant.home.held")} testId="prime-radiant-needs-night" action={<Button onClick={() => onTab("settings")}>{t("primeRadiant.home.seeNight")}</Button>}>
          {t("primeRadiant.home.heldHelp")}
        </Note>
      )}
      <Section title={t("primeRadiant.home.new")} testId="prime-radiant-newest" action={<Button icon="note_add" onClick={() => onTab("ingest")} testId="prime-radiant-home-add">{t("primeRadiant.browse.addDocuments")}</Button>}>
        {newest === null ? <Loading label={t("primeRadiant.loading")} rows={3} />
          : newest.length === 0 ? <Row icon="description" label={t("primeRadiant.home.allPages")} onPress={() => onTab("browse")} />
          : newest.map((page) => <PageRow key={page.path} path={page.path} title={page.title} verified={page.verified} broken={!page.valid} about={page.summary && <span className="pr-line">{page.summary}</span>} value={timeAgo(page.mtimeMs, t)} onOpen={onOpenPage} testId="prime-radiant-newest-row" />)}
      </Section>
      <Section title={t("primeRadiant.home.knows")} bare><Facts facts={facts} testId="prime-radiant-count" /></Section>
    </>
  );
}
