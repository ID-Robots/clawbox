"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Note, Row } from "./kit";
import FolderPicker, { type BrowseAnswer } from "./memory-shard/FolderPicker";
import "./memory-shard/memory-shard.css";

/**
 * Folders in rows on a plate, with the picker Memory Shard's folders use, over
 * the same route (`/setup-api/coding-agent/browse`, the browse root's rule):
 * Remove per row and "Add a folder" opening a walkable listing. The list
 * itself belongs to the host — the ingest form holds it in memory, the
 * settings page saves it — so this only reports the change. "Your home
 * folder" adds the browse root (the owner's home) in one click.
 */
export default function PrimeRadiantFolderPicker({ folders, onChange, max, disabled, testId }: {
  folders: string[];
  onChange: (next: string[]) => void;
  max: number;
  disabled?: boolean;
  testId: string;
}) {
  const { t } = useT();
  const [browse, setBrowse] = useState<BrowseAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [home, setHome] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const open = useCallback(async (dir?: string) => {
    abort.current?.abort();
    const ctl = new AbortController();
    abort.current = ctl;
    setError(null);
    try {
      const qs = dir ? `?dir=${encodeURIComponent(dir)}` : "";
      let res = await fetch(`/setup-api/coding-agent/browse${qs}`, { signal: ctl.signal });
      if (res.status === 404 && dir) res = await fetch("/setup-api/coding-agent/browse", { signal: ctl.signal });
      if (!res.ok) throw new Error("browse");
      const answer = (await res.json()) as BrowseAnswer;
      setHome(answer.root);
      setBrowse(answer);
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return;
      setError(t("primeRadiant.folders.browseFailed"));
    }
  }, [t]);

  // The host as it is now: the home folder is asked for, and the host's list
  // and its other fields can change before the answer comes.
  const host = useRef({ folders, onChange });
  useEffect(() => { host.current = { folders, onChange }; });
  const add = (dir: string) => {
    const now = host.current;
    if (!now.folders.includes(dir)) now.onChange([...now.folders, dir]);
    setBrowse(null);
  };

  /** The browse root is the owner's home folder: ask for it (once) and add it. */
  const addHome = async () => {
    if (home) return add(home);
    abort.current?.abort();
    const ctl = new AbortController();
    abort.current = ctl;
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/browse", { signal: ctl.signal });
      if (!res.ok) throw new Error("browse");
      const { root } = (await res.json()) as BrowseAnswer;
      setHome(root);
      add(root);
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return;
      setError(t("primeRadiant.folders.browseFailed"));
    }
  };

  const full = folders.length >= max;
  const name = (folder: string) => (folder === home ? t("primeRadiant.folders.home") : folder.slice(folder.lastIndexOf("/") + 1) || folder);
  return (
    <div className="pr-folders" data-testid={testId}>
      {folders.map((folder) => (
        <Row key={folder} icon={folder === home ? "home" : "folder"} label={name(folder)} help={<span className="pr-path">{folder}</span>} wrap>
          <Button kind="quiet" small disabled={disabled} aria-label={t("primeRadiant.folders.removeOne", { name: name(folder) })} onClick={() => onChange(folders.filter((f) => f !== folder))}>{t("primeRadiant.folders.remove")}</Button>
        </Row>
      ))}
      {folders.length === 0 && <Row icon="folder_off" label={t("primeRadiant.folders.none")} />}
      <div className="k-pad k-btns">
        <Button icon="create_new_folder" disabled={disabled || full} onClick={() => void open()} testId={`${testId}-add`}>{t("primeRadiant.folders.add")}</Button>
        <Button kind="quiet" icon="home" disabled={disabled || full || (home !== null && folders.includes(home))} onClick={() => void addHome()} testId={`${testId}-home`}>{t("primeRadiant.folders.home")}</Button>
        {full && <span className="k-small">{t("primeRadiant.folders.full", { n: max })}</span>}
      </div>
      {error && !browse && <div className="k-pad"><Note tone="bad">{error}</Note></div>}
      {browse && <FolderPicker at={browse} locked={false} adding={false} error={error} testId={`${testId}-browser`} pickId={`${testId}-use`} onGo={(dir) => void open(dir)} onPick={add} onClose={() => { setError(null); setBrowse(null); }} />}
    </div>
  );
}
