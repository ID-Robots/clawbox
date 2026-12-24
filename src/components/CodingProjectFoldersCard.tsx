"use client";

/**
 * A project's FOLDERS on its page (TASK-2757, src/lib/project-folders.ts): the
 * git repositories of the owner's project folder that a run on this project
 * gets a copy of each of, side by side — like a VS Code multi-root workspace.
 *
 * A small list and two gestures, nothing else: "Add folder" picks one of the
 * owner's other project folders, the × beside a folder takes it off the list.
 * A project with no list is a single-folder project and shows its own folder
 * alone; taking every added folder off makes it one again.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useTr } from "@/lib/i18n-floor";
import { SECRET_SCOPE_RE } from "@/lib/project-secrets-shape";
import { Button, Icon, Note, Status } from "./kit";

interface Folder {
  folder: string;
  base?: string;
}

export default function CodingProjectFoldersCard({ project, candidates }: {
  /** The project's folder name. */
  project: string;
  /** The owner's other folder projects — what "Add folder" offers. */
  candidates: string[];
}) {
  const tr = useTr();
  const [folders, setFolders] = useState<Folder[] | null>(null);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A read that started for another project must not paint over this one.
  const scope = useRef(0);

  const load = useCallback(async () => {
    const mine = ++scope.current;
    try {
      const res = await fetch(`/setup-api/coding-agent/project-folders?project=${encodeURIComponent(project)}`, { cache: "no-store" });
      if (mine !== scope.current) return;
      const data = await res.json().catch(() => null) as { folders?: Folder[]; error?: unknown } | null;
      // Asked again after the body: a later read (Retry) may have answered first.
      if (mine !== scope.current) return;
      if (!res.ok || !data) {
        setError(tr("codingAgent.folders.loadFailed", "Could not read this project's folders."));
        return;
      }
      setFolders(Array.isArray(data.folders) ? data.folders : []);
      setError(null);
    } catch {
      if (mine === scope.current) setError(tr("codingAgent.folders.loadFailed", "Could not read this project's folders."));
    }
  }, [project, tr]);

  useEffect(() => {
    if (!SECRET_SCOPE_RE.test(project)) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- A counter, not a node: the newest value is the one to move past.
    return () => { scope.current++; };
  }, [load, project]);

  const change = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/project-folders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project, ...body }),
      });
      const data = await res.json().catch(() => null) as { folders?: Folder[]; error?: unknown } | null;
      if (!res.ok || !data) {
        setError(typeof data?.error === "string" && data.error ? data.error : tr("codingAgent.folders.saveFailed", "The change could not be saved."));
        return;
      }
      setFolders(Array.isArray(data.folders) ? data.folders : []);
      setPicking(false);
    } catch {
      setError(tr("codingAgent.folders.saveFailed", "The change could not be saved."));
    } finally {
      setBusy(false);
    }
  };

  if (!SECRET_SCOPE_RE.test(project)) return null;
  // With no list, the project is its own one folder.
  const shown: Folder[] = folders && folders.length ? folders : [{ folder: project }];
  const multi = !!folders && folders.length > 0;
  const offer = candidates.filter((c) => SECRET_SCOPE_RE.test(c) && !shown.some((f) => f.folder === c));

  return (
    <div className="co-fold" data-testid="coding-project-folders">
      <p className="k-small">{tr("codingAgent.app.foldersAbout", "A task here gets its own copy of each of these folders, and changes them together.")}</p>
      {folders === null && !error && <Status tone="busy">{tr("codingAgent.app.reading", "Reading…")}</Status>}
      <ul className="co-plain" data-testid="coding-project-folders-list">
        {shown.map((f) => (
          <li key={f.folder} data-testid={`coding-project-folder-${f.folder}`}>
            <Icon name="folder" />
            <span className="co-cut">{f.folder}</span>
            {f.base && <span className="k-small">{tr("codingAgent.folders.base", "from {base}", { base: f.base })}</span>}
            {multi && <Button small only kind="quiet" icon="close" disabled={busy} onClick={() => void change({ action: "remove", folder: f.folder })} aria-label={tr("codingAgent.folders.remove", "Remove {folder}", { folder: f.folder })} testId={`coding-project-folder-remove-${f.folder}`} />}
          </li>
        ))}
      </ul>
      {error && (
        <Note
          tone="bad" title={error} testId="coding-project-folders-error"
          // The list could not be read: nothing may change until it is, and this reads it again.
          action={folders === null && <Button small icon="refresh" onClick={() => void load()} testId="coding-project-folders-retry">{tr("retry", "Retry")}</Button>}
        />
      )}
      {offer.length > 0 && <Button small icon="add" disabled={busy || folders === null} aria-expanded={picking} onClick={() => setPicking((on) => !on)} testId="coding-project-folders-add">{tr("codingAgent.folders.add", "Add folder")}</Button>}
      {picking && offer.length > 0 && (
        <div className="co-offer" role="group" aria-label={tr("codingAgent.folders.add", "Add folder")} data-testid="coding-project-folders-pick">
          {offer.map((name) => <Button key={name} small kind="quiet" icon="add" disabled={busy} onClick={() => void change({ action: "add", folder: name })} testId={`coding-project-folders-pick-${name}`}>{name}</Button>)}
        </div>
      )}
    </div>
  );
}
