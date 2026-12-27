"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { saidBy } from "@/lib/failure-words";
import { Button, Dialog, Icon, Note } from "./kit";
import "./coding/coding.css";

export type BrowseAnswer = {
  root: string;
  path: string;
  parent: string | null;
  entries: { name: string; path: string }[];
  truncated?: boolean;
};

/**
 * The Coding Agent's folder picker, as a sheet.
 *
 * ONE picker for the two places the owner chooses the project folder — the
 * Settings face's folder row and the wizard's project step — over the same
 * route both already used (`/setup-api/coding-agent/browse`, directories
 * only, rooted at the owner's home by `filesBrowseRoot()`). Until the
 * 2026-10-30 redesign each place also had a typed path field and the wizard
 * a "Create folder" name field: typing a path is not a thing an owner does on
 * a phone, and a folder that is not there yet is created when the choice is
 * saved (the enable route makes it inside the owner's home), so the picker
 * lists EXISTING folders and nothing else — no field of any kind.
 *
 * The kit's dialog: focus trapped, Escape closes, the page behind inert, and every row a finger can hit on a phone.
 *
 * The listing opens at `initialDir`; a folder that does not exist yet (the
 * wizard's proposed ~/Projects before anything saved it) answers 404, and the
 * picker falls back to the root rather than showing an error for a folder the
 * box itself proposed.
 */
export default function CodingAgentFolderPicker({ initialDir, onPick, onClose, testId }: {
  /** Where the listing opens; null or a folder that is not there opens at the root. */
  initialDir: string | null;
  /** The owner's choice — the ABSOLUTE path of the folder on screen. */
  onPick: (path: string) => void;
  onClose: () => void;
  /** The sheet's id; its rows and buttons hang `-up`, `-entry`, `-use`, `-close` off it. */
  testId: string;
}) {
  const { t } = useT();
  const [browse, setBrowse] = useState<BrowseAnswer | null>(null);
  /** What could not be read, and which folder it was. */
  const [error, setError] = useState<{ says: string; dir: string | null } | null>(null);
  /** The folder being read: the list keeps what it shows, and says which one is on its way. */
  const [going, setGoing] = useState(false);
  const abort = useRef<AbortController | null>(null);

  const open = useCallback(async (dir: string | null) => {
    abort.current?.abort();
    const ctl = new AbortController();
    abort.current = ctl;
    setError(null);
    setGoing(true);
    try {
      const qs = dir ? `?dir=${encodeURIComponent(dir)}` : "";
      let res = await fetch(`/setup-api/coding-agent/browse${qs}`, { signal: ctl.signal });
      if (res.status === 404 && dir) res = await fetch("/setup-api/coding-agent/browse", { signal: ctl.signal });
      if (!res.ok) throw new Error(t("codingAgent.wizardBrowseFailed"));
      setBrowse((await res.json()) as BrowseAnswer);
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return;
      setError({ says: saidBy(err, t("codingAgent.wizardBrowseFailed")), dir });
    } finally {
      if (abort.current === ctl) setGoing(false);
    }
  }, [t]);

  // The first listing, once; the owner walks from there. `initialDir` is read
  // on open only — a parent that re-renders with a new value while the sheet
  // is up must not yank the listing out from under the owner.
  const initial = useRef(initialDir);
  useEffect(() => {
    // The sheet's first read: it has no other moment to ask.
    void open(initial.current);
    return () => abort.current?.abort();
  }, [open]);

  const row = (key: string, icon: string, name: string, path: string | null, id: string) => (
    <li key={key}><button type="button" className="co-leaf" onClick={() => void open(path)} data-testid={id}><Icon name={icon} /><span className="co-cut">{name}</span></button></li>
  );
  return (
    <Dialog
      open onClose={onClose} title={t("codingAgent.app.chooseFolderTitle")} testId={testId}
      actions={
        <>
          <Button onClick={onClose} testId={`${testId}-close`}>{t("cancel")}</Button>
          <Button kind="main" disabled={!browse} busy={going} onClick={() => { if (browse) onPick(browse.path); }} testId={`${testId}-use`}>{t("codingAgent.wizardPickerUse")}</Button>
        </>
      }
    >
      {/* The folder on screen — what "Use this folder" chooses. */}
      <p className="k-mono k-small co-here" data-testid={`${testId}-path`}>{browse?.path ?? "…"}</p>
      <div className="co-work co-pick">
        <ul data-testid={`${testId}-list`} aria-busy={going || undefined}>
          {browse?.parent && row("..", "arrow_upward", t("codingAgent.wizardPickerUp"), browse.parent, `${testId}-up`)}
          {browse?.entries.map((entry) => row(entry.path, "folder", entry.name, entry.path, `${testId}-entry`))}
          {browse && browse.entries.length === 0 && <li className="k-small co-in">{t("codingAgent.wizardPickerEmpty")}</li>}
          {!browse && !error && <li className="k-small co-in">{t("codingAgent.app.reading")}</li>}
        </ul>
      </div>
      {error && <Note tone="bad" action={<Button small onClick={() => void open(error.dir)} testId={`${testId}-again`}>{t("codingAgent.app.again")}</Button>}>{error.says}</Note>}
    </Dialog>
  );
}
