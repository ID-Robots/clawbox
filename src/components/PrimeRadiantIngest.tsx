"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Dialog, Hero, Icon, Loading, Note, PageHeader, Section, Working } from "./kit";
import { formatCount } from "./prime-radiant-ui";
import PrimeRadiantFolderPicker from "./PrimeRadiantFolderPicker";
import Jobs from "./prime-radiant/Jobs";
import Preview, { SkipLine } from "./prime-radiant/Preview";
import { DROP_EXTENSIONS, MAX_FOLDERS, useIngest } from "./prime-radiant/use-ingest";

/**
 * Add: documents into the vault. Single documents are dropped (or chosen)
 * here, each uploaded on its own (9 MB at most — larger files go in through
 * their folder); folders are picked with the picker Memory Shard uses. What
 * runs now stands above both, the imports before it below.
 */
export default function PrimeRadiantIngest({ onChanged }: { onChanged: () => void }) {
  const { t, locale } = useT();
  const ingest = useIngest(onChanged);
  const { running, busy, folders, preview, counting, lines } = ingest;
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  /** Elements of the drop zone a drag has entered and not left yet. */
  const dragDepth = useRef(0);
  const taken = busy !== null || !!running;
  const percent = running && running.total > 0
    ? Math.min(100, Math.round(((running.done + running.failed + running.skipped + running.duplicates) / running.total) * 100))
    : null;
  const used = running && ingest.tokens(running.id);
  /** Started from the folders below, the work appears above them: it comes into view. */
  const work = useRef<HTMLDivElement>(null);
  const runningId = running?.id;
  useEffect(() => { if (runningId) work.current?.scrollIntoView?.({ block: "nearest" }); }, [runningId]);

  return (
    <div className="k-stack" data-testid="prime-radiant-ingest">
      <PageHeader title={t("primeRadiant.browse.addDocuments")} about={t("primeRadiant.ingest.about")} />
      {ingest.error && <Note tone="bad">{ingest.error}</Note>}

      {running && (
        <div ref={work} data-testid="prime-radiant-ingest-running" data-status={running.status}>
          <Hero tone="busy" title={t("primeRadiant.ingest.running")} actions={<Button icon="stop" busy={busy === "stop"} disabled={busy === "stop"} onClick={() => void ingest.stop()} testId="prime-radiant-ingest-stop">{busy === "stop" ? t("primeRadiant.ingest.stopping") : t("primeRadiant.ingest.stop")}</Button>}>
            <Working percent={percent} label={t("primeRadiant.ingest.progress")} />
            <p className="pr-work">
              {t(`primeRadiant.ingest.phase.${running.phase}`)} · {t("primeRadiant.ingest.tally", { done: running.done, total: running.total, failed: running.failed, skipped: running.skipped + running.duplicates, pages: running.pages })}
              {used && <span data-testid="prime-radiant-ingest-tokens"> · {used}</span>}
            </p>
            <p>{t("primeRadiant.ingest.mayClose")}</p>
            <SkipLine skips={running.skips} testId="prime-radiant-ingest-skips" />
          </Hero>
          {lines.length > 0 && (
            <ul className="k-log pr-lines" tabIndex={0} aria-label={t("primeRadiant.ingest.files")} data-testid="prime-radiant-ingest-files">
              {lines.map((l) => <li key={`${l.seq}:${l.status}`} data-status={l.status}>{t(`primeRadiant.ingest.file.${l.status}`)} · {l.label}{l.reason ? ` — ${l.reason}` : ""}</li>)}
            </ul>
          )}
        </div>
      )}

      {/* Every drag event over the zone stops HERE: the desktop under it has a
          drop zone of its own ("saved to Downloads") that would otherwise light
          up over this one and — never hearing the drop taken here — stay lit. */}
      <section
        className="pr-drop" aria-label={t("primeRadiant.ingest.dropTitle")}
        onDragEnter={(e) => {
          e.preventDefault();
          e.stopPropagation();
          dragDepth.current += 1;
          setDragging(true);
        }}
        onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }}
        onDragLeave={(e) => {
          e.stopPropagation();
          // Crossing onto a child of the zone leaves the zone too: lit until the last one is left.
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDragging(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          dragDepth.current = 0;
          setDragging(false);
          void ingest.uploadFiles(Array.from(e.dataTransfer.files ?? []));
        }}
        data-testid="prime-radiant-dropzone"
        data-dragging={dragging ? "true" : undefined}
      >
        <Icon name="upload_file" />
        <div>
          <p className="k-sec-title">{t("primeRadiant.ingest.dropTitle")}</p>
          <p className="k-small">{t("primeRadiant.ingest.dropBody")}</p>
          {running && <p className="k-small">{t("primeRadiant.ingest.oneAtATime")}</p>}
        </div>
        <input
          ref={fileInput} type="file" multiple hidden accept={DROP_EXTENSIONS.join(",")} aria-label={t("primeRadiant.ingest.choose")}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            void ingest.uploadFiles(files);
          }}
          data-testid="prime-radiant-file-input"
        />
        <Button kind={folders.length === 0 && !running ? "main" : "key"} busy={busy === "upload"} disabled={taken} onClick={() => fileInput.current?.click()} testId="prime-radiant-ingest-choose">
          {busy === "upload" ? t("primeRadiant.ingest.uploadingShort") : t("primeRadiant.ingest.choose")}
        </Button>
      </section>
      {ingest.uploadNote && <Note tone={busy === "upload" ? undefined : "warn"} testId="prime-radiant-upload-note">{ingest.uploadNote}</Note>}

      <Section title={t("primeRadiant.ingest.foldersTitle")} about={t("primeRadiant.ingest.foldersBody")}>
        <PrimeRadiantFolderPicker folders={folders} onChange={ingest.setFolders} max={MAX_FOLDERS} disabled={busy !== null} testId="prime-radiant-ingest-folders" />
        {counting && <div data-testid="prime-radiant-ingest-preview" data-state="counting"><Loading label={t("primeRadiant.ingest.previewCounting")} rows={2} /></div>}
        {preview?.error && <div className="k-pad" data-testid="prime-radiant-ingest-preview" data-state="failed"><Note tone="bad">{preview.error}</Note></div>}
        {preview?.data && <Preview preview={preview.data} />}
        {folders.length > 0 && (
          <div className="k-pad k-btns">
            <Button kind="main" icon="drive_folder_upload" busy={busy === "folders"} disabled={counting || preview?.data?.documents === 0 || taken} onClick={ingest.startFolders} testId="prime-radiant-ingest-start">
              {busy === "folders" ? t("primeRadiant.ingest.starting") : t("primeRadiant.ingest.start")}
            </Button>
          </div>
        )}
      </Section>

      <Jobs ingest={ingest} />

      {ingest.confirming && (
        <Dialog open alert onClose={ingest.cancelConfirm} testId="prime-radiant-ingest-confirm"
          title={preview?.data ? t("primeRadiant.ingest.confirmTitle", { n: formatCount(preview.data.documents, locale) }) : t("primeRadiant.ingest.confirmUnknown")}
          actions={(
            <>
              <Button kind="quiet" onClick={ingest.cancelConfirm} testId="prime-radiant-ingest-confirm-cancel">{t("primeRadiant.ingest.confirmCancel")}</Button>
              <Button kind="main" busy={busy === "folders"} disabled={taken} onClick={ingest.startFolders} testId="prime-radiant-ingest-confirm-start">{t("primeRadiant.ingest.confirmStart")}</Button>
            </>
          )}>
          <p>{t("primeRadiant.ingest.confirmBody")}</p>
        </Dialog>
      )}
    </div>
  );
}
