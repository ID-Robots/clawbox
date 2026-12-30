"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Dialog, Field } from "@/components/kit";
import { fileExtension } from "@/components/file-icons";
import { entryId, isBareName, type FileEntry, type MoveConflict } from "./model";
import { Glyph } from "./Listing";

/** A new folder's name, or another name for a file. */
export function NameQuestion({ entry, onCancel, onName }: { /** What is renamed; none for a new folder. */ entry?: FileEntry; onCancel: () => void; onName: (name: string) => void }) {
  const { t } = useT();
  const [value, setValue] = useState(entry?.name ?? "");
  const form = useId();
  const box = useRef<HTMLFormElement>(null);
  // Typing replaces the name and leaves what kind of file it is.
  useEffect(() => {
    const input = box.current?.querySelector("input");
    if (!input || !entry) return;
    const ext = entry.type === "file" ? fileExtension(entry.name) : "";
    input.setSelectionRange(0, ext && entry.name.length > ext.length + 1 ? entry.name.length - ext.length - 1 : entry.name.length);
  }, [entry]);
  // A rename is a name. `../escape.txt` used to be accepted here and the route
  // moved the file to the parent folder under a "Renamed" — the owner's only
  // sign was the file gone from the folder they were looking at.
  const typed = value.trim();
  const isPath = typed.length > 0 && !isBareName(typed);
  return (
    <Dialog
      open onClose={onCancel} title={entry ? t("files.renameTitle") : t("files.newFolderTitle")} testId="files-name-dialog"
      actions={<><Button onClick={onCancel}>{t("cancel")}</Button><Button kind="main" type="submit" form={form} disabled={!typed || isPath}>{entry ? t("files.rename") : t("files.create")}</Button></>}
    >
      <form id={form} ref={box} onSubmit={(e) => { e.preventDefault(); if (typed && !isPath) onName(typed); }}>
        <Field
          label={entry ? t("files.newName") : t("files.folderName")} quiet placeholder={entry ? t("files.newName") : t("files.folderName")} autoComplete="off" spellCheck={false}
          value={value} onChange={(e) => setValue(e.target.value)}
          error={isPath ? <span data-testid="files-rename-invalid">{t("files.nameNotPath")}</span> : undefined}
        />
      </form>
    </Dialog>
  );
}

/** The first few of several, by name. */
function Names({ entries }: { entries: readonly { id: string; name: string; entry?: FileEntry }[] }) {
  const { t } = useT();
  return (
    <ul className="fl-names">
      {entries.slice(0, 8).map((one) => <li key={one.id}>{one.entry && <Glyph entry={one.entry} />}<span>{one.name}</span></li>)}
      {entries.length > 8 && <li>{t("files.andMore", { count: entries.length - 8 })}</li>}
    </ul>
  );
}

/** One item by name, several by count, before they go. */
export function DeleteQuestion({ entries, onCancel, onDelete }: { entries: readonly FileEntry[]; onCancel: () => void; onDelete: () => void }) {
  const { t } = useT();
  const many = entries.length > 1;
  // "All contents will be deleted" belongs to a delete that takes a folder.
  const takesFolder = entries.some((e) => e.type === "directory");
  return (
    <Dialog
      open alert onClose={onCancel} testId="files-delete-dialog"
      title={many ? t("files.deleteManyTitle", { count: entries.length }) : t("files.deleteTitle", { name: entries[0].name })}
      actions={<><Button onClick={onCancel}>{t("cancel")}</Button><Button kind="danger" onClick={onDelete}>{t("files.delete")}</Button></>}
    >
      <div data-testid="files-delete-body">
        {many && <Names entries={entries.map((entry) => ({ id: entryId(entry), name: entry.name, entry }))} />}
        <p>{t("files.cannotUndo")}{takesFolder ? ` ${t("files.deleteConfirm")}` : ""}</p>
      </div>
    </Dialog>
  );
}

// The destination already holds some of the names: keep both (the moved copy
// takes a number) or skip those. Asked before anything has moved.
export function ConflictQuestion({ conflict, folderName, onAnswer }: { conflict: MoveConflict; folderName: string; onAnswer: (policy: "rename" | "skip" | null) => void }) {
  const { t } = useT();
  const n = conflict.conflicts.length;
  return (
    <Dialog
      open alert onClose={() => onAnswer(null)} title={t("files.conflictTitle", { folder: folderName })} testId="files-conflict-dialog"
      actions={(
        <>
          <Button onClick={() => onAnswer(null)}>{t("cancel")}</Button>
          <Button onClick={() => onAnswer("skip")} testId="files-conflict-skip">{t("files.skipExisting")}</Button>
          <Button kind="main" onClick={() => onAnswer("rename")} testId="files-conflict-keep-both">{t("files.keepBoth")}</Button>
        </>
      )}
    >
      <p>{n === 1 ? t("files.conflictOne", { name: conflict.conflicts[0].name }) : t("files.conflictMany", { count: n })}</p>
      {n > 1 && <Names entries={conflict.conflicts.map((c) => ({ id: c.path, name: c.name }))} />}
      <p className="k-small">{t("files.keepBothHint")}</p>
    </Dialog>
  );
}
