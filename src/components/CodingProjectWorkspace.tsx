"use client";

/**
 * The project page's workspace: what happened here (Activity), the folder as
 * a tree (Files) and what changed as a diff (Changes) — three tabs, no
 * inputs. The chat composes; this shows (the 2026-10-30 redesign). A fourth,
 * Context, is the host's own: what every task here starts with
 * (coding/ProjectContext.tsx).
 *
 * Files reads the project through `/setup-api/coding-agent/tree`, which is
 * rooted at the PROJECT (a project can live anywhere the owner pointed the
 * agent at, so the Files app's home-rooted route is the wrong walk), with
 * the Files app's own icons so a folder looks the same in both. A file opens
 * READ-ONLY: a run edits, the owner reads — and edits, when they must, in
 * the Files app, which **Open in Files** points at the folder. The editor
 * that saved through the tree route's PUT (dirty dot, Save, the discard bar)
 * went on 2026-10-30 with the owner's ruling that the app carries no inputs;
 * the PUT itself stays for the Files app.
 *
 * Changes reads `/setup-api/coding-agent/git?changes`: the working tree while
 * a run is in flight (polled, so the list grows as the run writes), and once
 * it has settled, the commit it made — a run commits its work the moment it
 * finishes, which leaves the tree clean and the work in history. A quiet
 * **Newer / Older** pair steps through the recent commits (the `<select>` it
 * replaced was an input), and a file in the list opens its unified diff,
 * coloured line by line.
 *
 * In a narrow window each tab shows ONE pane at a time: the tree, then the
 * file it opened with a way back; the list, then the diff. In a wide one the
 * two sit side by side (coding.css, `.co-panes`).
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import type { ChangedFile, ChangeStatus, CommitSummary, FileDiff, GitChanges } from "@/lib/coding-git";
import type { TreeEntry, TreeFile, TreeListing } from "@/lib/coding-project-tree";
import { fileIcon, Icon } from "./file-icons";
import { useSizes } from "./files/size";
import CodeEditor from "./CodeEditor";
import { languageForFile } from "@/lib/code-language";
import { dispatchOpenApp } from "@/lib/ui-events";
import { Button, Loading, Note, tabPanel, Tabs } from "./kit";
import { setVisibleInterval } from "@/lib/visible-interval";
import { saidBy } from "@/lib/failure-words";

/** The Team tab went with the redesign's step 5: a team is a row in Activity and a page of its own (CodingTeamPage). */
export type WorkspaceTab = "activity" | "files" | "changes" | "context";

interface Props {
  /** `projectId=<id>` for a code project, `directory=<abs>` for a folder —
   *  the same query the page's git block sends. */
  query: string;
  /** A run is working in the folder: the change list follows it. */
  live: boolean;
  /** The commit to open the Changes tab on — a settled run's own. */
  initialRef?: string | null;
  initialTab?: WorkspaceTab;
  /** The project's folder, as text in the Files header (the home row and the title block carry no path). */
  directory?: string;
  /** The project's folder as the Files app can be pointed at it; absent, no "Open in Files". */
  filesDirectory?: string;
  /** What happened here — the project's teams and runs as one list — as the
   *  first tab. The page hands the rows in, so they stay the one list it
   *  draws. Absent: no tab (a run's own page). */
  activity?: ReactNode;
  /** Something in it is at work: the tab carries a live dot. */
  activityLive?: boolean;
  /** What every task here starts with, as the last tab, drawn when it is first opened. It is told how to open another tab of these. */
  context?: (show: (tab: WorkspaceTab) => void) => ReactNode;
}

/** How often the change list is re-read while a run is writing. */
const LIVE_POLL_MS = 5000;

/** What happened to a file, as one letter and one colour; the word is its name for a screen reader. */
const STATUS_GLYPH: Record<ChangeStatus, { letter: string; tone: "good" | "warn" | "bad" }> = {
  modified: { letter: "M", tone: "warn" },
  added: { letter: "A", tone: "good" },
  untracked: { letter: "A", tone: "good" },
  deleted: { letter: "D", tone: "bad" },
  conflict: { letter: "!", tone: "bad" },
};

export default function CodingProjectWorkspace({ query, live, initialRef = null, initialTab, directory, filesDirectory, activity, activityLive = false, context }: Props) {
  const { t } = useT();
  // The project page opens on its ACTIVITY — what happened and what is
  // happening here, teams and runs in one list — then the files and the
  // changes one tab away; a host that hands no activity (a run's own page)
  // opens on the files.
  const [tab, setTab] = useState<WorkspaceTab>(initialTab ?? (activity ? "activity" : "files"));
  // A host may ask for a tab after mount too — a run's **See the diff**
  // opening Changes on its commit — through the same prop, one shot at a time.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (initialTab) setTab(initialTab);
  }, [initialTab]);
  // Not read before somebody asks for it, and kept from then on, as the other panes are.
  const [contextSeen, setContextSeen] = useState(false);
  if (tab === "context" && !contextSeen) setContextSeen(true);
  const base = "coding-agent-workspace";
  const panel = (id: WorkspaceTab, children: ReactNode) => <div {...tabPanel(base, id)} hidden={tab !== id}>{children}</div>;
  return (
    <div className="co-work" data-testid="coding-agent-workspace">
      <Tabs
        label={t("codingAgent.workspaceTitle")} base={base} value={tab} onPick={setTab}
        tabs={[
          // Activity first and by default: the teams and the runs of this project, live first.
          ...(activity ? [{ id: "activity" as const, label: t(activityLive ? "codingAgent.app.activityLive" : "codingAgent.activityTab"), testId: `${base}-runs` }] : []),
          { id: "files" as const, label: t("codingAgent.filesTab"), testId: `${base}-files` },
          { id: "changes" as const, label: t("codingAgent.changesTab"), testId: `${base}-changes` },
          ...(context ? [{ id: "context" as const, label: t("codingAgent.app.context"), testId: `${base}-context` }] : []),
        ]}
      />
      {/* The panes stay mounted: a tree that was opened three folders deep would otherwise fold every time the owner glanced at the diff. */}
      {activity && panel("activity", activity)}
      {panel("files", <FilesPane query={query} directory={directory} filesDirectory={filesDirectory} />)}
      {panel("changes", <ChangesPane query={query} live={live} initialRef={initialRef} active={tab === "changes"} />)}
      {context && (tab === "context" || contextSeen) && panel("context", context(setTab))}
    </div>
  );
}

/** What could not be read, and the way to ask again. */
function Unread({ says, again }: { says: string; again: () => void }) {
  const { t } = useT();
  return <div className="co-in"><Note tone="bad" title={says} testId="coding-agent-workspace-error" action={<Button small onClick={again}>{t("codingAgent.app.again")}</Button>} /></div>;
}

// ─── Files ──────────────────────────────────────────────────────────────────

type Node = { path: string; entry: TreeEntry; depth: number };

function FilesPane({ query, directory, filesDirectory }: { query: string; directory?: string; filesDirectory?: string }) {
  const { t } = useT();
  const formatSize = useSizes();
  const [listings, setListings] = useState<Record<string, TreeListing>>({});
  const [open, setOpen] = useState<Set<string>>(() => new Set([""]));
  /** What did not work, and what it was, for the way to try it again. */
  const [failed, setFailed] = useState<{ says: string; was: "folder" | "file" | "openInFiles"; path?: string } | null>(null);
  const [file, setFile] = useState<TreeFile | null>(null);
  const [fileBusy, setFileBusy] = useState<string | null>(null);
  const [filesBusy, setFilesBusy] = useState(false);
  // Which opening of a file the viewer shows: a read that lands after
  // another file was tapped is dropped rather than drawn over it.
  const opening = useRef(0);

  const load = useCallback(async (rel: string) => {
    try {
      const res = await fetch(`/setup-api/coding-agent/tree?${query}&path=${encodeURIComponent(rel)}`, { cache: "no-store" });
      const data = await res.json().catch(() => null) as { listing?: TreeListing; error?: string } | null;
      if (!res.ok || !data?.listing) throw new Error(data?.error ?? t("codingAgent.workspaceError"));
      setListings((prev) => ({ ...prev, [rel]: data.listing! }));
      setFailed(null);
    } catch (err) {
      setFailed({ says: saidBy(err, t("codingAgent.workspaceError")), was: "folder", path: rel });
    }
  }, [query, t]);

  useEffect(() => { void (async () => { await load(""); })(); }, [load]);

  const toggle = (rel: string) => {
    // The updater stays pure — React may run it twice — and the read
    // happens once, here, only when the folder opens for the first time.
    const opening = !open.has(rel);
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(rel)) next.delete(rel);
      else next.add(rel);
      return next;
    });
    if (opening && !listings[rel]) void load(rel);
  };

  const openFile = async (rel: string) => {
    const mine = ++opening.current;
    setFileBusy(rel);
    try {
      const res = await fetch(`/setup-api/coding-agent/tree?${query}&file=${encodeURIComponent(rel)}`, { cache: "no-store" });
      const data = await res.json().catch(() => null) as { file?: TreeFile; error?: string } | null;
      if (!res.ok || !data?.file) throw new Error(data?.error ?? t("codingAgent.workspaceError"));
      if (opening.current !== mine) return;
      setFile(data.file);
      setFailed(null);
    } catch (err) {
      if (opening.current !== mine) return;
      setFailed({ says: saidBy(err, t("codingAgent.workspaceError")), was: "file", path: rel });
    } finally {
      if (opening.current === mine) setFileBusy(null);
    }
  };

  // The Files app browses from the owner's home; the project folder is
  // named to it as the Files route knows it, then a Files window of its
  // own opens there (a plain `openApp` would only raise the one already up).
  // Editing belongs there: this pane reads.
  const openInFiles = async () => {
    if (!filesDirectory || filesBusy) return;
    setFilesBusy(true);
    try {
      const res = await fetch("/setup-api/files?dir=", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "resolve", filePath: filesDirectory }),
      });
      const data = await res.json().catch(() => null) as { relPath?: string; error?: string } | null;
      if (!res.ok || typeof data?.relPath !== "string") throw new Error(t("codingAgent.openInFilesFailed"));
      setFailed((prev) => (prev?.was === "openInFiles" ? null : prev));
      dispatchOpenApp("files", { forceNew: true, meta: { path: data.relPath } });
    } catch (err) {
      setFailed({ says: saidBy(err, t("codingAgent.openInFilesFailed")), was: "openInFiles" });
    } finally {
      setFilesBusy(false);
    }
  };
  const again = () => void (failed?.was === "openInFiles" ? openInFiles() : failed?.was === "file" ? openFile(failed.path ?? "") : load(failed?.path ?? ""));

  // The tree, flattened in render order: a folder's children follow it while
  // it is open. Depth draws the indent.
  const rows = useMemo(() => {
    const out: Node[] = [];
    const walk = (rel: string, depth: number) => {
      const listing = listings[rel];
      if (!listing) return;
      for (const entry of listing.entries) {
        const p = rel ? `${rel}/${entry.name}` : entry.name;
        out.push({ path: p, entry, depth });
        if (entry.type === "directory" && open.has(p)) walk(p, depth + 1);
      }
    };
    walk("", 0);
    return out;
  }, [listings, open]);

  const root = listings[""];
  return (
    <div className="k-plate co-files" data-testid="coding-agent-files" data-pane={file ? "file" : "tree"}>
      {/* The folder, as text, and the one way to edit it. */}
      {(directory || filesDirectory) && (
        <div className="co-bar">
          <span className="k-i material-symbols-rounded" aria-hidden="true">folder</span>
          {directory && <span className="k-mono co-cut" title={directory} data-testid="coding-agent-project-path">{directory}</span>}
          {filesDirectory && <Button small kind="quiet" icon="open_in_new" busy={filesBusy} onClick={() => void openInFiles()} testId="coding-agent-open-in-files">{t("codingAgent.openInFiles")}</Button>}
        </div>
      )}
      {failed && (!root || !file) && <Unread says={failed.says} again={again} />}
      {!root && !failed && <Loading label={t("codingAgent.app.readingFiles")} rows={3} />}
      {root && (
        <div className="co-panes" data-second={file ? "" : undefined}>
          {/* One pane at a time where it is narrow: the tree gives way to the file it opened, and the file's header leads back. */}
          <div className="co-list" data-testid="coding-agent-file-tree">
            {root.entries.length === 0 && <p className="co-in k-small">{t("codingAgent.emptyFolder")}</p>}
            <ul role="tree" aria-label={t("codingAgent.filesTab")}>
              {rows.map(({ path, entry, depth }) => {
                const isDir = entry.type === "directory";
                const expanded = isDir && open.has(path);
                const icon = fileIcon(entry.name, entry.type);
                return (
                  <li key={path} role="presentation">
                    <button
                      type="button" role="treeitem" className="co-leaf" aria-level={depth + 1} aria-expanded={isDir ? expanded : undefined} aria-selected={file?.path === path || undefined}
                      onClick={() => (isDir ? toggle(path) : void openFile(path))} data-testid={`coding-agent-tree-${path}`} title={path} style={{ paddingLeft: `${10 + depth * 15}px` }}
                    >
                      <span className="k-i material-symbols-rounded" aria-hidden="true">{fileBusy === path ? "hourglass_top" : isDir ? (expanded ? "expand_more" : "chevron_right") : ""}</span>
                      <Icon name={expanded ? "folder_open" : icon.icon} size={17} color={icon.color} />
                      <span className="co-cut">{entry.name}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {root.truncated && <p className="co-in k-small">{t("codingAgent.listTruncated")}</p>}
          </div>
          <div className="co-view" data-testid="coding-agent-file-view">
            {failed && file && <Unread says={failed.says} again={again} />}
            {!file ? <p className="co-in k-small">{t("codingAgent.pickFile")}</p> : (
              <>
                <div className="co-bar">
                  <span className="co-to-list"><Button small only kind="quiet" icon="arrow_back" aria-label={t("codingAgent.filesBack")} onClick={() => setFile(null)} testId="coding-agent-file-back" /></span>
                  <span className="k-mono co-cut" title={file.path}>{file.path}</span>
                  <span className="k-small">{formatSize(file.size)}</span>
                  {file.truncated && <span className="k-small co-warn">{t("codingAgent.fileTruncated")}</span>}
                </div>
                {file.binary
                  ? <p className="co-in k-small">{t("codingAgent.binaryFile")}</p>
                  // Read-only: no `onChange`, so the editor draws no textarea.
                  : <CodeEditor value={file.content} language={languageForFile(file.path)} testId="coding-agent-file-editor" className="flex-1" />}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Changes ────────────────────────────────────────────────────────────────

function ChangesPane({ query, live, initialRef, active }: { query: string; live: boolean; initialRef: string | null; active: boolean }) {
  const { t } = useT();
  // "" is the working tree; otherwise a commit's sha.
  const [ref, setRef] = useState<string>(initialRef ?? "");
  const [changes, setChanges] = useState<GitChanges | null>(null);
  const [log, setLog] = useState<CommitSummary[]>([]);
  const [failed, setFailed] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [diffBusy, setDiffBusy] = useState(false);
  const generation = useRef(0);
  // Opened with nothing at work and nothing uncommitted, the tab steps to
  // the newest commit by itself — ONCE — because a settled run leaves the
  // tree clean and the work in history, and an empty "Working tree" said
  // nothing. A run's own page names its commit (`initialRef`) instead.
  const stepped = useRef(false);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    try {
      const res = await fetch(`/setup-api/coding-agent/git?${query}&changes=1${ref ? `&ref=${encodeURIComponent(ref)}` : ""}`, { cache: "no-store" });
      const data = await res.json().catch(() => null) as { changes?: GitChanges; log?: CommitSummary[]; error?: string } | null;
      if (mine !== generation.current) return;
      if (!res.ok || !data?.changes) throw new Error(data?.error ?? t("codingAgent.workspaceError"));
      setChanges(data.changes);
      const commits = data.log ?? [];
      setLog(commits);
      setFailed(null);
      if (!ref && !live && !initialRef && !stepped.current && data.changes.available && data.changes.files.length === 0 && commits.length > 0) {
        stepped.current = true;
        setRef(commits[0].sha);
      }
    } catch (err) {
      if (mine !== generation.current) return;
      setFailed(saidBy(err, t("codingAgent.workspaceError")));
    }
  }, [query, ref, live, initialRef, t]);

  // Read only once the tab is open: the page's git block is read on every
  // project page, and a second git read for a pane nobody is looking at is
  // three more spawns on a Jetson.
  useEffect(() => { if (active) void (async () => { await load(); })(); }, [active, load]);

  // A run in flight writes as it goes; the list follows while it is on screen
  // — and not while nobody can see the page (visible-interval.ts).
  useEffect(() => {
    if (!live || !active || ref) return;
    return setVisibleInterval(() => { void load(); }, LIVE_POLL_MS);
  }, [live, active, ref, load]);

  // A settled run's commit arrives after the page opened on the working tree.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- The commit is the host's news; the owner may have picked another since.
    if (initialRef) { setRef(initialRef); setSelected(null); setDiff(null); }
  }, [initialRef]);

  /** Which file's difference is wanted: an answer that comes after another file was picked is dropped. */
  const wanted = useRef(0);
  const shut = () => { wanted.current += 1; setSelected(null); setDiff(null); setDiffBusy(false); };
  const show = (next: string) => { setRef(next); shut(); };

  const openDiff = useCallback(async (file: string) => {
    const mine = ++wanted.current;
    setSelected(file);
    setDiff(null);
    setDiffBusy(true);
    try {
      const res = await fetch(`/setup-api/coding-agent/git?${query}&diff=${encodeURIComponent(file)}${ref ? `&ref=${encodeURIComponent(ref)}` : ""}`, { cache: "no-store" });
      const data = await res.json().catch(() => null) as { diff?: FileDiff; error?: string } | null;
      if (!res.ok || !data?.diff) throw new Error(data?.error ?? t("codingAgent.workspaceError"));
      if (mine !== wanted.current) return;
      setDiff(data.diff);
      setFailed(null);
    } catch (err) {
      if (mine !== wanted.current) return;
      setDiff(null);
      setFailed(saidBy(err, t("codingAgent.workspaceError")));
    } finally {
      if (mine === wanted.current) setDiffBusy(false);
    }
  }, [query, ref, t]);

  // Where the ref sits in the recent log: -1 is the working tree. A commit
  // older than the log (a run's own, past the twenty) can only step back up
  // to the working tree.
  const index = ref === "" ? -1 : log.findIndex((c) => c.sha === ref);
  const current = index >= 0 ? log[index] : null;
  const newer: string | null = ref === "" ? null : index <= 0 ? "" : log[index - 1].sha;
  const older: string | null = ref !== "" && index === -1 ? null : index + 1 < log.length ? log[index + 1].sha : null;
  const label = ref === "" ? t("codingAgent.uncommitted") : current ? `${current.sha.slice(0, 7)} · ${current.subject}` : ref.slice(0, 7);

  const files = changes?.files ?? [];
  return (
    <div className="k-plate co-files" data-testid="coding-agent-changes" data-pane={selected ? "diff" : "list"}>
      <div className="co-bar">
        <span className="k-i material-symbols-rounded" aria-hidden="true">commit</span>
        <span className="co-cut" title={label} data-testid="coding-agent-change-label">{label}</span>
        <span className="k-small" data-testid="coding-agent-change-totals">
          {changes?.available && files.length > 0 && <>{t("codingAgent.filesChanged", { n: files.length })} <Lines more={changes.additions} less={changes.deletions} /></>}
        </span>
        {/* Newer / Older: the last twenty commits and the working tree, one step at a time. Off at either end. */}
        {(log.length > 0 || ref !== "") && (
          <span className="co-steps" data-testid="coding-agent-change-steps">
            <Button small kind="quiet" icon="chevron_left" onClick={() => newer !== null && show(newer)} disabled={newer === null} testId="coding-agent-change-newer">{t("codingAgent.changeNewer")}</Button>
            <Button small kind="quiet" onClick={() => older !== null && show(older)} disabled={older === null} testId="coding-agent-change-older">{t("codingAgent.changeOlder")}<span className="k-i material-symbols-rounded" aria-hidden="true">chevron_right</span></Button>
          </span>
        )}
      </div>
      {failed && (!changes || !selected) && <Unread says={failed} again={() => void load()} />}
      {!changes && !failed && <Loading label={t("codingAgent.app.readingChanges")} rows={3} />}
      {changes && !changes.available && <p className="co-in k-small">{t("codingAgent.noGitHistory")}</p>}
      {changes?.available && files.length === 0 && <p className="co-in k-small">{t("codingAgent.noChanges")}</p>}
      {files.length > 0 && (
        <div className="co-panes" data-second={selected ? "" : undefined}>
          <div className="co-list" data-testid="coding-agent-change-list">
            <ul>{files.map((f) => <ChangeRow key={f.path} file={f} selected={selected === f.path} onOpen={() => void openDiff(f.path)} />)}</ul>
            {changes?.truncated && <p className="co-in k-small">{t("codingAgent.listTruncated")}</p>}
          </div>
          <div className="co-view" data-testid="coding-agent-diff-view">
            {!selected ? <p className="co-in k-small">{t("codingAgent.pickDiff")}</p> : (
              <>
                <div className="co-bar">
                  <span className="co-to-list"><Button small only kind="quiet" icon="arrow_back" aria-label={t("codingAgent.diffBack")} onClick={shut} testId="coding-agent-diff-back" /></span>
                  <span className="k-mono co-cut" title={diff?.path ?? selected}>{diff?.path ?? selected}</span>
                  {diff?.truncated && <span className="k-small co-warn">{t("codingAgent.diffTruncated")}</span>}
                </div>
                {failed && <Unread says={failed} again={() => void openDiff(selected)} />}
                {diffBusy && !diff ? <Loading label={t("codingAgent.app.readingChanges")} rows={3} />
                  : diff && (diff.binary ? <p className="co-in k-small">{t("codingAgent.binaryFile")}</p> : diff.diff ? <DiffView text={diff.diff} /> : <p className="co-in k-small">{t("codingAgent.noChanges")}</p>)}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Lines({ more, less }: { more: number | null; less: number | null }) {
  return <span className="k-mono co-lines">{more !== null && <i data-tone="good">+{more}</i>}{less !== null && less > 0 && <i data-tone="bad"> −{less}</i>}</span>;
}

function ChangeRow({ file, selected, onOpen }: { file: ChangedFile; selected: boolean; onOpen: () => void }) {
  const { t } = useT();
  const glyph = STATUS_GLYPH[file.status];
  const dir = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/") + 1) : "";
  return (
    <li>
      <button type="button" className="co-leaf" onClick={onOpen} data-testid={`coding-agent-change-${file.path}`} title={file.path} aria-current={selected || undefined}>
        <span className="k-mono co-letter" data-tone={glyph.tone} title={t(`codingAgent.change.${file.status}`)} aria-label={t(`codingAgent.change.${file.status}`)} role="img">{glyph.letter}</span>
        <span className="co-cut">{dir && <span className="co-dim">{dir}</span>}{file.path.slice(dir.length)}</span>
        <Lines more={file.additions} less={file.deletions} />
      </button>
    </li>
  );
}

/**
 * A unified diff, line by line: additions green, removals red, hunk headers
 * muted, the file header folded away. Text only — `git diff` output is what
 * a run wrote, and it is never rendered as anything but characters.
 */
export function DiffView({ text }: { text: string }) {
  const lines = text.split("\n");
  return (
    <pre className="co-diff" data-testid="coding-agent-diff">
      {lines.map((line, i) => {
        if (/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename from|rename to)/.test(line)) return null;
        const kind = line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
        return <div key={i} data-diff-line={kind}>{line === "" ? " " : line}</div>;
      })}
    </pre>
  );
}
