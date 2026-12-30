"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { Button, Note, Row, Section } from "./kit";
import FolderPicker, { type BrowseAnswer } from "./memory-shard/FolderPicker";
import "./memory-shard/memory-shard.css";

/**
 * The folders Memory Shard reads beside the box's own notes and conversations:
 * the list, Remove per row, and "Add a folder" with the picker behind it.
 *
 * ONE component for the wizard's folders step and the app's own page, so the
 * two cannot drift — before this the list lived only in the
 * wizard, and once setup was over there was no way to see or change it
 * (ms-findings F-D).
 *
 * ONE busy state for everything here. A write to the list is a ~5 s CLI spawn
 * the gateway restarts on, and the sweep watched a second click land while
 * the first was still going: the buttons were merely `disabled`, with no
 * word about what was happening, and the picker stayed open inviting the
 * next tap (F-A). So while an add or a remove is in flight every folder
 * control is disabled, the pressed button says what it is doing, the picker
 * closes only when the add SUCCEEDED, and a refused add or remove says so
 * (F-G) — the route's own sentence when it sent one.
 */

/** What is in flight, if anything: the add, or the remove of ONE folder. */
type Busy = { kind: "add" } | { kind: "remove"; folder: string };

interface SourcesAnswer { paths?: string[]; error?: string; kind?: string }

/** The refusals the route names, in the owner's language; any other keeps the route's own sentence. */
const REFUSED: Record<string, string> = { read_failed: "mem.folders.readFailed", write_failed: "mem.folders.writeFailed", not_found: "mem.folders.notFound", hidden: "mem.folders.hidden" };

/**
 * `onBusyChange` tells a host whether a write is in flight, so a control the
 * host owns can wait too — the wizard's Next, which used to let the owner
 * leave the step while an add was still being answered and never see its
 * refusal.
 */
export default function MemoryShardFolders({ onBusyChange, onChanged, under, note }: {
  onBusyChange?: (busy: boolean) => void;
  /** The box took a folder in, or let one go. */
  onChanged?: () => void;
  /** What is read beside the folders, in rows of its own. */
  under?: ReactNode;
  note?: ReactNode;
} = {}) {
  const { t } = useT();
  const [sources, setSources] = useState<string[]>([]);
  const [browse, setBrowse] = useState<BrowseAnswer | null>(null);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The list could not be read, which is not the same as a list with nothing in it. */
  const [unread, setUnread] = useState(false);
  const browseAbort = useRef<AbortController | null>(null);
  // Bumped by every write that landed. A read that BEGAN before a write is
  // answered from the list as it was then, and applied late it would put that
  // older list over the write's own answer — the folder just added gone
  // from the card until the next mount. So a read is applied only while no
  // write has landed since it started.
  const sourcesRevision = useRef(0);

  const loadSources = useCallback(async () => {
    const revision = sourcesRevision.current;
    try {
      const res = await fetch("/setup-api/clawkeep/memory/sources");
      if (!res.ok) throw new Error("sources");
      const paths = ((await res.json()) as SourcesAnswer).paths ?? [];
      if (revision !== sourcesRevision.current) return;
      setUnread(false);
      setSources(paths);
    } catch {
      // The controls still work; the page says that the list is not known.
      if (revision === sourcesRevision.current) setUnread(true);
    }
  }, []);
  useEffect(() => { void loadSources(); }, [loadSources]);
  useEffect(() => () => browseAbort.current?.abort(), []);
  // Reported from an effect rather than beside each setBusy, so the host is
  // told on the render that shows the lock and told "free" once on unmount
  // mid-write — the write goes on, but nothing here is left to lock.
  useEffect(() => {
    onBusyChange?.(busy !== null);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);

  const openBrowse = useCallback(async (dir?: string) => {
    browseAbort.current?.abort();
    const ctl = new AbortController();
    browseAbort.current = ctl;
    setError(null);
    try {
      const qs = dir ? `?dir=${encodeURIComponent(dir)}` : "";
      let res = await fetch(`/setup-api/coding-agent/browse${qs}`, { signal: ctl.signal });
      // A folder that has gone since it was listed: fall back to the root
      // rather than leaving the picker on a listing that cannot be opened.
      if (res.status === 404 && dir) res = await fetch("/setup-api/coding-agent/browse", { signal: ctl.signal });
      if (!res.ok) throw new Error(t("clawkeep.memory.setup.browseFailed"));
      setBrowse((await res.json()) as BrowseAnswer);
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return;
      setError(t("clawkeep.memory.setup.browseFailed"));
    }
  }, [t]);

  const mutate = async (method: "POST" | "DELETE", folder: string, fallbackKey: string): Promise<boolean> => {
    setError(null);
    try {
      const res = await fetch("/setup-api/clawkeep/memory/sources", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: folder }),
      });
      const out = (await res.json().catch(() => null)) as SourcesAnswer | null;
      if (!res.ok) throw new Error((out?.kind && REFUSED[out.kind] ? t(REFUSED[out.kind]) : out?.error) || t(fallbackKey));
      sourcesRevision.current += 1;
      setSources(out?.paths ?? []);
      setUnread(false);
      onChanged?.();
      return true;
    } catch (err) {
      // No answer at all: the browser's own English is not a sentence for the owner.
      setError(err instanceof Error && !(err instanceof TypeError) ? err.message : t(fallbackKey));
      return false;
    }
  };

  const addSource = async (folder: string) => {
    if (busy) return;
    setBusy({ kind: "add" });
    try {
      // The picker closes on SUCCESS only: closed on a refusal, the owner
      // would be looking at a list without the folder and no way to tell
      // whether the click was taken.
      if (await mutate("POST", folder, "clawkeep.memory.setup.addFolderFailed")) setBrowse(null);
    } finally {
      setBusy(null);
    }
  };

  const removeSource = async (folder: string) => {
    if (busy) return;
    setBusy({ kind: "remove", folder });
    try {
      await mutate("DELETE", folder, "clawkeep.memory.folders.removeFailed");
    } finally {
      setBusy(null);
    }
  };

  const locked = busy !== null;
  const removing = (folder: string) => busy?.kind === "remove" && busy.folder === folder;

  return (
    <Section title={t("clawkeep.memory.folders.title")} about={t("clawkeep.memory.folders.hint")} testId="memory-shard-folders-card"
      action={<Button icon="create_new_folder" disabled={locked} onClick={() => void openBrowse()} testId="memory-shard-browse">{t("clawkeep.memory.setup.addFolder")}</Button>}>
      <div data-testid="memory-shard-sources">
        {sources.map((folder) => (
          <Row key={folder} icon="folder" label={folder.slice(folder.lastIndexOf("/") + 1) || folder} help={<span className="ms-from">{folder}</span>} wrap>
            <Button kind="quiet" small busy={removing(folder)} disabled={locked} aria-label={t("mem.folders.stop", { name: folder.slice(folder.lastIndexOf("/") + 1) || folder })} onClick={() => void removeSource(folder)} testId="memory-shard-folder-remove">
              {removing(folder) ? t("clawkeep.memory.folders.removing") : t("clawkeep.memory.setup.removeFolder")}
            </Button>
          </Row>
        ))}
        {sources.length === 0 && !unread && <Row icon="folder_off" label={t("mem.folders.none")} help={t("clawkeep.memory.setup.noFolders")} />}
      </div>
      {under}
      {(unread || (error && !browse) || note) && (
        <div className="k-pad ms-notes">
          {unread && <Note tone="warn" testId="memory-shard-folders-unread" action={<Button small onClick={() => void loadSources()}>{t("mem.tryAgain")}</Button>}>{t("mem.folders.readFailed")}</Note>}
          {error && !browse && <Note tone="bad">{error}</Note>}
          {note}
        </div>
      )}
      {browse && <FolderPicker at={browse} locked={locked} adding={busy?.kind === "add"} error={error} onGo={(dir) => void openBrowse(dir)} onPick={(dir) => void addSource(dir)} onClose={() => { setError(null); setBrowse(null); }} />}
    </Section>
  );
}
