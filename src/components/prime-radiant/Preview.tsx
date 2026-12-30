"use client";

import { useT } from "@/lib/i18n";
import { Fold, Note, Row } from "../kit";
import { formatCount, skipEntries, type IngestPreview, type SkipCounts } from "../prime-radiant-ui";

/** What a job left out, by reason: one muted line, nothing when nothing was left out. */
export function SkipLine({ skips, testId }: { skips: Partial<SkipCounts> | null | undefined; testId: string }) {
  const { t, locale } = useT();
  const entries = skipEntries(skips);
  if (entries.length === 0) return null;
  return <p className="k-small" data-testid={testId}>{t("primeRadiant.ingest.leftOut")} {entries.map(([reason, n]) => t(`primeRadiant.ingest.skip.${reason}`, { n: formatCount(n, locale) })).join(" · ")}</p>;
}

/** The chosen folders, counted: what Start would read, where it is, and what is left out and why. */
export default function Preview({ preview }: { preview: IngestPreview }) {
  const { t, locale } = useT();
  const entries = skipEntries(preview.skips);
  const left = entries.reduce((sum, [, n]) => sum + n, 0);
  return (
    <div data-testid="prime-radiant-ingest-preview" data-state="ready" data-documents={preview.documents}>
      <Row icon={preview.documents === 0 ? "folder_off" : "task"}
        label={preview.documents === 0 ? t("primeRadiant.ingest.previewNone") : t("primeRadiant.ingest.previewDocuments", { n: formatCount(preview.documents, locale) })}
        help={preview.topFolders.length > 0 && (
          <>
            {t("primeRadiant.ingest.previewTopFolders")}
            <span className="pr-tops" data-testid="prime-radiant-ingest-preview-folders">{preview.topFolders.map((f) => <span key={f.label}><span className="pr-path">{f.label}</span><span>{formatCount(f.documents, locale)}</span></span>)}</span>
          </>
        )} />
      {preview.truncated && <div className="k-pad"><Note tone="warn">{t("primeRadiant.ingest.previewTruncated", { max: formatCount(preview.limit, locale) })}</Note></div>}
      {preview.notes.length > 0 && <div className="k-pad"><Note tone="warn"><ul className="k-list">{preview.notes.map((n) => <li key={n}>{n}</li>)}</ul></Note></div>}
      {entries.length > 0 && (
        <Fold plain title={t("primeRadiant.ingest.leftOutN", { n: formatCount(left, locale) })} testId="prime-radiant-ingest-left-out">
          <div className="k-pad k-small pr-left">
            <ul className="k-list" data-testid="prime-radiant-ingest-preview-skips">{entries.map(([reason, n]) => <li key={reason} data-reason={reason}>{t(`primeRadiant.ingest.skip.${reason}`, { n: formatCount(n, locale) })}</li>)}</ul>
            {preview.codeProjects.length > 0 && (
              <>
                <p>{t("primeRadiant.ingest.previewProjects", { n: formatCount(preview.skips.codeProject, locale) })}</p>
                <ul className="k-list pr-projects">{preview.codeProjects.map((p) => <li key={p} className="pr-path">{p}</li>)}</ul>
                <p>{t("primeRadiant.ingest.previewProjectsHelp")}</p>
              </>
            )}
          </div>
        </Fold>
      )}
    </div>
  );
}
