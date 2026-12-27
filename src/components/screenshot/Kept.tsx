"use client";

import { useState } from "react";
import { Button, ButtonLink, Icon, Loading, Note, Row, Section, State } from "@/components/kit";
import type { Saved, SavedEntry } from "@/components/screenshot/use-saved";
import { useT } from "@/lib/i18n";
import { SCREENSHOTS_DIR, formatByteSize, screenshotUrl } from "@/lib/screenshot/files";
import { RECORDINGS_DIR, recordingUrl } from "@/lib/screenshot/recording-files";

/** What was saved: the pictures, and the videos. */

function useWhen() {
  const { locale } = useT();
  return (modified: number) => {
    try {
      return new Date(modified).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
    } catch {
      return new Date(modified).toLocaleString();
    }
  };
}

/** The name is on the picture itself for whoever needs it: here it is the moment that tells two apart. */
function Card({ entry, busy, onOpen, onDelete }: { entry: SavedEntry; busy: boolean; onOpen: () => void; onDelete: () => void }) {
  const { t } = useT();
  const when = useWhen();
  const [broken, setBroken] = useState(false);
  return (
    <li>
      <button type="button" className="ss-pic" onClick={onOpen} title={entry.name} aria-label={`${t("screenshot.open")} ${entry.name}`} aria-busy={busy || undefined}>
        {broken
          ? <span>{t("screenshot.noPreview")}</span>
          // eslint-disable-next-line @next/next/no-img-element
          : <img src={screenshotUrl(entry.name, entry.modified)} alt="" loading="lazy" onError={() => setBroken(true)} />}
        {busy && <span className="ss-busy"><Icon name="" spin /></span>}
      </button>
      <div>
        <p className="ss-says">{when(entry.modified)}<small>{formatByteSize(entry.size)}</small></p>
        <Button kind="quiet" small only tone="bad" icon="delete" onClick={onDelete} title={t("screenshot.delete")} aria-label={`${t("screenshot.delete")} ${entry.name}`} testId="screenshot-delete" />
      </div>
    </li>
  );
}

export function Pictures({ saved, opening, onOpen, onDelete, onOpenFile, onShowFolder }: {
  saved: Saved;
  /** What is being opened: a picture's name, "" for a file from this device. */
  opening: string | null;
  onOpen: (entry: SavedEntry) => void;
  onDelete: (name: string) => void;
  onOpenFile: () => void;
  /** Only on the desktop: the standalone page has no window manager to open Files in. */
  onShowFolder: (() => void) | null;
}) {
  const { t } = useT();
  const { files, failed, notYours, load } = saved;
  const again = <Button small icon="refresh" onClick={() => void load()}>{t("screenshot.tryAgain")}</Button>;
  // From this device, not from the box: a second user opens one too.
  const openFile = <Button kind="quiet" small icon="upload_file" busy={opening === ""} onClick={onOpenFile} testId="screenshot-open-image">{t("screenshot.openImage")}</Button>;
  if (notYours) return <Section bare title={t("screenshot.recent")} action={<div className="ss-heads">{openFile}</div>}><State icon="lock" title={t("screenshot.notYours")} testId="screenshot-not-yours">{t("screenshot.notYoursHelp")}</State></Section>;
  return (
    <Section
      bare title={t("screenshot.recent")} about={files && files.length > 0 ? t("screenshot.keptIn", { folder: SCREENSHOTS_DIR }) : undefined}
      action={(
        <div className="ss-heads">
          {openFile}
          {onShowFolder && <Button kind="quiet" small icon="folder_open" onClick={onShowFolder} testId="screenshot-open-folder">{t("screenshot.showInFiles")}</Button>}
          <Button kind="quiet" small only icon="refresh" onClick={() => void load()} title={t("screenshot.refresh")} aria-label={t("screenshot.refresh")} />
        </div>
      )}
    >
      {failed && files !== null && files.length > 0 && <Note tone="bad" action={again}>{t("screenshot.recentLoadError")}</Note>}
      {files === null ? (
        <Loading label={t("screenshot.loading")} rows={2} />
      ) : failed && files.length === 0 ? (
        <State icon="error" alert title={t("screenshot.recentLoadError")} action={again} />
      ) : files.length === 0 ? (
        <State icon="photo_library" title={t("screenshot.emptyTitle")} testId="screenshot-recent-empty">{t("screenshot.recentEmpty")}</State>
      ) : (
        <ul className="ss-pics" data-testid="screenshot-recent">
          {files.map((entry) => <Card key={`${entry.name}@${entry.modified}`} entry={entry} busy={opening === entry.name} onOpen={() => onOpen(entry)} onDelete={() => onDelete(entry.name)} />)}
        </ul>
      )}
    </Section>
  );
}

/** Played through a route that answers byte ranges, so the player seeks. */
export function Videos({ saved, playing, onPlay, onDelete }: { saved: Saved; playing: SavedEntry | null; onPlay: (entry: SavedEntry | null) => void; onDelete: (name: string) => void }) {
  const { t } = useT();
  const when = useWhen();
  const { files, failed, notYours, load } = saved;
  const again = <Button small icon="refresh" onClick={() => void load()}>{t("screenshot.tryAgain")}</Button>;
  // Said once, above, for both.
  if (notYours) return null;
  return (
    <Section
      testId="screenshot-recordings-section" bare title={t("screenshot.recordings")} about={files && files.length > 0 ? t("screenshot.keptIn", { folder: RECORDINGS_DIR }) : undefined}
      action={<Button kind="quiet" small only icon="refresh" onClick={() => void load()} title={t("screenshot.refresh")} aria-label={t("screenshot.refresh")} />}
    >
      {failed && files !== null && files.length > 0 && <Note tone="bad" testId="screenshot-recordings-error" action={again}>{t("screenshot.recordingsLoadError")}</Note>}
      {files === null ? (
        <Loading label={t("screenshot.loading")} rows={1} />
      ) : failed && files.length === 0 ? (
        <Note tone="bad" action={again}>{t("screenshot.recordingsLoadError")}</Note>
      ) : files.length === 0 ? (
        <p className="ss-kept" data-testid="screenshot-recordings-empty">{t("screenshot.recordingsEmpty")}</p>
      ) : (
        <>
          {playing && (
            <div className="k-plate ss-video" data-testid="screenshot-recording-player">
              <video key={playing.name} src={recordingUrl(playing.name, { version: playing.modified })} controls autoPlay preload="metadata" aria-label={playing.name} />
              <Row label={when(playing.modified)} help={playing.name}>
                <Button kind="quiet" small only icon="close" onClick={() => onPlay(null)} title={t("screenshot.recordingClose")} aria-label={t("screenshot.recordingClose")} />
              </Row>
            </div>
          )}
          <ul className="k-plate" data-testid="screenshot-recordings">
            {files.map((entry) => (
              <li key={entry.name} title={entry.name} aria-current={playing?.name === entry.name || undefined}>
                <Row
                  label={when(entry.modified)} help={formatByteSize(entry.size)}
                  mark={<Button small only icon="play_arrow" onClick={() => onPlay(entry)} title={t("screenshot.recordingPlay")} aria-label={`${t("screenshot.recordingPlay")} ${entry.name}`} testId="screenshot-recording-play" />}
                >
                  <ButtonLink kind="quiet" small data-only="" icon="download" href={recordingUrl(entry.name, { download: true })} download={entry.name} title={t("screenshot.download")} aria-label={`${t("screenshot.download")} ${entry.name}`} testId="screenshot-recording-download" />
                  <Button kind="quiet" small only tone="bad" icon="delete" onClick={() => onDelete(entry.name)} title={t("screenshot.delete")} aria-label={`${t("screenshot.delete")} ${entry.name}`} testId="screenshot-recording-delete" />
                </Row>
              </li>
            ))}
          </ul>
        </>
      )}
    </Section>
  );
}
