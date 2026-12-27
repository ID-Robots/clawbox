"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { isInsideOrSame, parentOf } from "@/lib/files-selection";
import { Button, Dialog, Field, Icon, Loading } from "@/components/kit";
import { isBareName, noteView, placesFor, refusalWords, seenAsMember, topName, type FileEntry } from "./model";
import { Glyph } from "./Listing";
import { useSizes } from "./size";

/**
 * Choose a folder: where a selection moves to ("Move to…"), where an upload
 * lands. It browses the same Files API the window does — the places one
 * click away, a trail to walk back up, and a new folder made on the spot —
 * and never offers a folder that is itself being moved.
 */
export function FolderPicker({
  testId, title, sectionLabel, confirmLabel, initialDir, showHidden,
  movingPaths = [], canConfirm, confirmDisabled, onCancel, onConfirm, children,
}: {
  testId: string;
  title: string;
  /** A heading over the folder list, when the dialog holds more than the picker. */
  sectionLabel?: string;
  confirmLabel: string;
  initialDir: string;
  showHidden: boolean;
  /** Items being moved: never a place to go into. */
  movingPaths?: string[];
  /** Whether the folder on screen is an answer at all (a move into where the items already are is not). */
  canConfirm?: (dir: string) => boolean;
  /** Something besides the folder holds the confirm back (an upload with no files chosen). */
  confirmDisabled?: boolean;
  onCancel: () => void;
  onConfirm: (dir: string) => void;
  children?: ReactNode;
}) {
  const { t } = useT();
  const [dir, setDir] = useState(initialDir);
  const [folders, setFolders] = useState<FileEntry[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  // Only the newest listing lands: a quick click through two folders must not
  // leave the first one's answer on screen under the second one's name.
  const requestRef = useRef(0);

  const open = useCallback(async (next: string) => {
    const request = ++requestRef.current;
    setDir(next);
    setState("loading");
    setCreating(false);
    setCreateError(null);
    try {
      const res = await fetch(`/setup-api/files?dir=${encodeURIComponent(next)}`);
      const data = await res.json().catch(() => ({})) as { files?: unknown };
      if (request !== requestRef.current) return;
      if (res.ok) noteView(data);
      if (!res.ok || !Array.isArray(data.files)) throw new Error(String(res.status));
      setFolders((data.files as FileEntry[])
        .filter((f) => f.type === "directory" && (showHidden || !f.name.startsWith(".")))
        .sort((a, b) => a.name.localeCompare(b.name)));
      setState("ready");
    } catch {
      if (request !== requestRef.current) return;
      setFolders([]);
      setState("error");
    }
  }, [showHidden]);

  useEffect(() => { void open(initialDir); }, [open, initialDir]);

  const createFolder = async () => {
    const name = newName.trim();
    if (!name) return;
    if (!isBareName(name)) { setCreateError(t("files.nameNotPath")); return; }
    try {
      const res = await fetch(`/setup-api/files?dir=${encodeURIComponent(dir)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "mkdir", name }),
      });
      const data = await res.json().catch(() => ({})) as { error?: unknown; code?: unknown };
      if (!res.ok) {
        setCreateError(refusalWords(t, data) ?? (typeof data.error === "string" ? t("files.errorPrefix", { message: data.error }) : t("files.notDone")));
        return;
      }
      setNewName("");
      void open(dir ? `${dir}/${name}` : name);
    } catch {
      setCreateError(t("files.noAnswer"));
    }
  };

  const segs = dir.split("/").filter(Boolean);
  const places = placesFor(seenAsMember()).map((f) => ({ ...f, name: f.labelKey ? t(f.labelKey) : f.label ?? f.path }));
  const blocked = (rel: string) => movingPaths.some((p) => isInsideOrSame(rel, p));
  const ready = state === "ready" && !blocked(dir) && (canConfirm ? canConfirm(dir) : true);
  const top = topName(t, seenAsMember());
  const here = dir ? `~/${dir}` : top;

  return (
    <Dialog
      // While a new folder is being named, "no" takes back the name and not the whole question.
      open onClose={creating ? () => setCreating(false) : onCancel} title={title} testId={testId}
      actions={(
        <>
          <span className="fl-to" data-testid="files-picker-destination" title={here}>{here}</span>
          <Button onClick={onCancel}>{t("cancel")}</Button>
          <Button kind="main" onClick={() => onConfirm(dir)} disabled={!ready || confirmDisabled} testId={`${testId}-confirm`}>{confirmLabel}</Button>
        </>
      )}
    >
      {children}
      <div className="fl-picker">
        {sectionLabel && <h4 className="k-field-label">{sectionLabel}</h4>}
        <div className="fl-chips" data-testid="files-picker-places">
          {places.map((p) => <Button key={p.path} small icon={p.icon} aria-pressed={p.path === dir} onClick={() => void open(p.path)} disabled={blocked(p.path)} title={p.path ? `~/${p.path}` : t("files.home")}>{p.name}</Button>)}
        </div>
        <div className="fl-crumbs" data-testid="files-picker-trail">
          <Button kind="quiet" small only icon="arrow_upward" onClick={() => void open(parentOf(dir))} disabled={!dir} title={t("files.goUp")} aria-label={t("files.goUp")} />
          <span className={segs.length ? "min-w-0 shrink" : "shrink-0"}><button type="button" onClick={() => void open("")}>{top}</button></span>
          {segs.map((seg, i) => (
            <span key={segs.slice(0, i + 1).join("/")} className={i === segs.length - 1 ? "shrink-0" : "min-w-0 shrink"}>
              <Icon name="chevron_right" />
              <button type="button" onClick={() => void open(segs.slice(0, i + 1).join("/"))} title={seg} aria-current={i === segs.length - 1 ? "location" : undefined}>{seg}</button>
            </span>
          ))}
        </div>
        <div className="fl-folders" data-testid="files-picker-list">
          {state === "loading" ? <Loading label={t("files.loading")} rows={3} />
            : state === "error" ? <div className="k-state" role="alert"><p>{t("files.cannotOpen")}</p><Button small onClick={() => void open(dir)}>{t("files.retry")}</Button></div>
              : folders.length === 0 ? <div className="k-state"><Icon name="folder_open" /><p>{t("files.pickerNoFolders")}</p></div>
                : (
                  <ul>
                    {folders.map((f) => {
                      const rel = dir ? `${dir}/${f.name}` : f.name;
                      const isBlocked = blocked(rel);
                      return (
                        <li key={f.name}>
                          <button type="button" onClick={() => void open(rel)} disabled={isBlocked} title={isBlocked ? t("files.pickerBeingMoved") : `~/${rel}`} data-testid="files-picker-folder" data-name={f.name}>
                            <Glyph entry={f} /><span>{f.name}</span>{!isBlocked && <Icon name="chevron_right" />}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
        </div>
        {creating ? (
          <form className="fl-make" onSubmit={(e) => { e.preventDefault(); void createFolder(); }}>
            <Field label={t("files.folderName")} quiet placeholder={t("files.folderName")} autoFocus autoComplete="off" value={newName} onChange={(e) => { setNewName(e.target.value); setCreateError(null); }} error={createError ?? undefined} testId="files-picker-new-name" />
            <Button type="submit" disabled={!newName.trim()}>{t("files.create")}</Button>
          </form>
        ) : (
          <Button kind="quiet" small icon="create_new_folder" onClick={() => setCreating(true)} disabled={state !== "ready" || blocked(dir)} testId="files-picker-new-folder">{t("files.newFolder")}</Button>
        )}
      </div>
    </Dialog>
  );
}

// The files first, then where they go — the folder on screen unless the owner
// picks another one.
export function UploadQuestion({ initialDir, showHidden, onCancel, onUpload }: { initialDir: string; showHidden: boolean; onCancel: () => void; onUpload: (files: File[], dir: string) => void }) {
  const { t } = useT();
  const formatSize = useSizes();
  const inputRef = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<File[]>([]);
  return (
    <FolderPicker
      testId="files-upload-dialog" title={t("files.uploadTitle")} sectionLabel={t("files.uploadTo")} confirmLabel={t("files.upload")}
      initialDir={initialDir} showHidden={showHidden} confirmDisabled={chosen.length === 0} onCancel={onCancel} onConfirm={(dir) => onUpload(chosen, dir)}
    >
      <div className="fl-choose">
        <Button icon="attach_file" onClick={() => inputRef.current?.click()} testId="files-upload-choose">{t("files.chooseFiles")}</Button>
        <span data-testid="files-upload-chosen">{chosen.length > 0 ? t("files.chosenFiles", { count: chosen.length, size: formatSize(chosen.reduce((sum, f) => sum + f.size, 0)) }) : t("files.noFilesChosen")}</span>
        {chosen.length > 0 && (
          <ul className="fl-names">
            {chosen.slice(0, 6).map((f, i) => <li key={`${f.name}-${i}`}><Glyph entry={{ name: f.name, type: "file" }} /><span>{f.name}</span></li>)}
            {chosen.length > 6 && <li>{t("files.andMore", { count: chosen.length - 6 })}</li>}
          </ul>
        )}
        <input
          ref={inputRef} type="file" multiple hidden data-testid="files-upload-input"
          onChange={(e) => {
            const picked = Array.from(e.target.files ?? []);
            if (picked.length > 0) setChosen(picked);
            e.target.value = "";
          }}
        />
      </div>
    </FolderPicker>
  );
}
