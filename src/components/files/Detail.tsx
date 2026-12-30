"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Icon } from "@/components/kit";
import type { Doing } from "./doings";
import type { Folder } from "./use-folder";
import { canPeek, filesUrl, formatDate, kindOf, parentDirOf, topName, type FileEntry } from "./model";
import { Glyph } from "./Listing";
import { useSizes } from "./size";

function Known({ facts }: { facts: readonly (readonly [string, string] | null)[] }) {
  return <dl className="fl-known">{facts.map((fact) => fact && <div key={fact[0]}><dt>{fact[0]}</dt><dd>{fact[1]}</dd></div>)}</dl>;
}

/** A small look at a picture; its drawing when it cannot be shown. */
function Peek({ entry, url }: { entry: FileEntry; url: string }) {
  const [failed, setFailed] = useState(false);
  // eslint-disable-next-line @next/next/no-img-element
  return canPeek(entry) && !failed ? <img className="fl-peek" src={url} alt="" draggable={false} onError={() => setFailed(true)} /> : <Glyph entry={entry} />;
}

/**
 * What is chosen, beside the files: one item, several, or, with nothing chosen,
 * the folder itself. It is always there, so choosing moves nothing under the pointer.
 */
export function Detail({ folder, multi, away, doings, onClear }: { folder: Folder; /** A file is open over it. */ away: boolean; /** Several, or one on the way to several. */ multi: boolean; doings: readonly Doing[]; onClear: () => void }) {
  const { t, locale } = useT();
  const formatSize = useSizes();
  const { chosen, path, visible, files, free, shown, relPath } = folder;
  const [entry] = chosen;
  const count = chosen.length;
  if (multi && count > 0) {
    return (
      <aside className="fl-detail" inert={away || undefined} data-testid="files-selection-bar" aria-label={t("files.selectedCount", { count })}>
        <div className="fl-pic" data-many=""><Icon name="library_add_check" /></div>
        <h2 className="k-say" data-testid="files-selection-count">{t("files.selectedOf", { count, total: shown.length })}</h2>
        <Known facts={[[t("files.size"), formatSize(chosen.reduce((sum, e) => sum + (e.size ?? 0), 0))]]} />
        <div className="fl-do">
          {doings.map((one) => <Button key={one.id} kind="quiet" tone={one.tone} icon={one.icon} aria-label={one.full} onClick={one.run} testId={`files-selection-${one.id}`}>{one.label}</Button>)}
          <Button kind="quiet" icon="close" onClick={onClear} testId="files-selection-clear">{t("files.clearSelection")}</Button>
        </div>
      </aside>
    );
  }
  if (entry) {
    const rel = relPath(entry);
    const [open, ...rest] = doings;
    return (
      <aside className="fl-detail" inert={away || undefined} data-testid="files-detail" aria-label={t("files.actionsFor", { name: entry.name })}>
        <div className="fl-pic"><Peek key={rel} entry={entry} url={filesUrl(rel)} /></div>
        <h2 className="k-say">{entry.name}</h2>
        <Button icon={open.icon} onClick={open.run}>{open.label}</Button>
        <Known facts={[
          [t("files.kind"), t(`files.kind.${kindOf(entry).kind}`)],
          entry.type === "file" ? [t("files.size"), formatSize(entry.size)] : null,
          [t("files.modified"), formatDate(entry.modified, locale)],
          entry.path ? [t("files.where"), parentDirOf(entry.path) ? `~/${parentDirOf(entry.path)}` : t("files.home")] : null,
        ]} />
        <div className="fl-do">{rest.map((one) => <Button key={one.id} kind="quiet" tone={one.tone} icon={one.icon} aria-label={one.full} onClick={one.run}>{one.label}</Button>)}</div>
      </aside>
    );
  }
  // A folder that did not open is still the one asked for; nothing more is known of it.
  const at = folder.failed ? folder.failed.dir : path;
  return (
    <aside className="fl-detail" inert={away || undefined} data-testid="files-detail" aria-label={t("files.thisFolder")}>
      <div className="fl-pic"><Glyph entry={{ name: "", type: "directory" }} /></div>
      <h2 className="k-say">{at ? at.split("/").pop() : topName(t, folder.memberView)}</h2>
      {!folder.failed && <Known facts={[
        [t("files.inside"), String(visible.length)],
        files.length > visible.length ? [t("files.hidden"), String(files.length - visible.length)] : null,
        path ? [t("files.where"), `~/${path}`] : null,
        // The whole box's figure: the owner's to know.
        free !== null && !folder.memberView ? [t("files.free"), formatSize(free)] : null,
      ]} />}
      {!folder.failed && visible.length > 0 && <p className="fl-hint">{t("files.hint")}</p>}
    </aside>
  );
}
