"use client";

import { useT } from "@/lib/i18n";
import { Button, Dialog, Icon, Note } from "../kit";

export interface BrowseAnswer {
  root: string;
  path: string;
  parent: string | null;
  entries: { name: string; path: string }[];
}

/** Choosing a folder on the box: go in and out, then "use this one". */
export default function FolderPicker({ at, locked, adding, error, testId = "memory-shard-picker", pickId = "memory-shard-pick", onGo, onPick, onClose }: { testId?: string; pickId?: string; at: BrowseAnswer; locked: boolean; adding: boolean; error: string | null; onGo: (dir: string) => void; onPick: (dir: string) => void; onClose: () => void }) {
  const { t } = useT();
  const name = at.path.slice(at.path.lastIndexOf("/") + 1) || at.path;
  return (
    <Dialog open onClose={onClose} locked={locked} title={t("mem.folders.choose")} testId={testId}
      actions={<><Button kind="quiet" onClick={onClose} disabled={locked}>{t("cancel")}</Button><Button kind="main" busy={adding} disabled={locked} onClick={() => onPick(at.path)} testId={pickId}>{adding ? t("clawkeep.memory.folders.adding") : t("clawkeep.memory.setup.useFolder")}</Button></>}>
      <div className="ms-pick">
        <p className="ms-pick-at"><Icon name="folder_open" /><span><strong>{name}</strong><span className="ms-from">{at.path}</span></span></p>
        <ul className="k-plate ms-pick-list" aria-label={t("mem.folders.inside", { name })}>
          {at.parent && <li><button type="button" className="ms-pick-row" disabled={locked} onClick={() => onGo(at.parent as string)}><Icon name="arrow_upward" />{t("clawkeep.memory.setup.up")}</button></li>}
          {at.entries.map((entry) => <li key={entry.path}><button type="button" className="ms-pick-row" disabled={locked} onClick={() => onGo(entry.path)}><Icon name="folder" /><span>{entry.name}</span><Icon name="chevron_right" /></button></li>)}
          {at.entries.length === 0 && <li className="k-small ms-pick-none">{t("mem.folders.noneInside")}</li>}
        </ul>
        {error && <Note tone="bad">{error}</Note>}
      </div>
    </Dialog>
  );
}
