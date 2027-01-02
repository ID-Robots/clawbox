"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";
import { formatLimitBytes } from "@/lib/limit-bytes";
import { isInsideOrSame, parentOf } from "@/lib/files-selection";
import type { Folder, Say } from "./use-folder";
import { downloadViaLink, filesUrl, isMoveConflictItem, refusalWords, topName, type FileEntry, type MoveConflict } from "./model";
import { formatBytesApart } from "@/lib/format-bytes";
import { useSizes } from "./size";

type Answer = Record<string, unknown> & { code?: unknown; error?: unknown };
const JSON_BODY = { "Content-Type": "application/json" };

/** Everything the Files app does to files: get them, put them, move, name and remove them. What came of it goes to `say`. */
export function useActions(folder: Folder, say: Say) {
  const { t, locale } = useT();
  const formatSize = useSizes();
  const { path, relPath, refreshView, refreshLatest, announce, clearSelection, reload } = folder;
  /** Moves and uploads waiting on the owner's answer about names the destination already holds, asked one after another. */
  const [conflicts, setConflicts] = useState<MoveConflict[]>([]);
  const conflict = conflicts[0] ?? null;

  /** The status line's name for a folder: its own name, or Home. */
  const folderLabel = (rel: string) => (rel ? rel.split("/").pop() ?? rel : topName(t, folder.memberView));

  /**
   * A refusal by the per-user limits the box's owner set (TASK-2446): a file
   * over the upload limit, or a home folder at its quota — in the person's
   * own language, with the numbers the route sent. Null for any other answer.
   */
  const limitRefusal = (data: Answer, name?: string): string | null => {
    if (data.code === "upload_too_large" && typeof data.limitBytes === "number") {
      return t("users.limits.fileTooLarge", { name: name ?? "", limit: formatLimitBytes(data.limitBytes) });
    }
    if (data.code === "quota_exceeded" && typeof data.usedBytes === "number" && typeof data.quotaBytes === "number") {
      return t("users.limits.homeFull", { used: formatLimitBytes(data.usedBytes), quota: formatLimitBytes(data.quotaBytes) });
    }
    return null;
  };
  /** Why the box said no, in the owner's words; the route's own text is the last resort. */
  const refusal = (data: Answer, name?: string): string =>
    limitRefusal(data, name) ?? refusalWords(t, data) ?? (typeof data.error === "string" && data.error ? t("files.errorPrefix", { message: data.error }) : t("files.notDone"));
  const bad = (text: string) => say({ tone: "bad", text });
  const good = (text: string, ms: number) => say({ tone: "good", text }, ms);
  const busy = (text: string) => say({ tone: "busy", text });

  /** Ask the box. An answer that never came is an answer too: it used to end in silence. */
  const ask = async (url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: Answer }> => {
    try {
      const res = await fetch(url, init);
      return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) as Answer };
    } catch {
      return { ok: false, status: 0, data: { code: "no_answer" } };
    }
  };
  const why = (data: Answer, name?: string) => (data.code === "no_answer" ? t("files.noAnswer") : refusal(data, name));

  // ── Download ──

  const downloadFile = (entry: FileEntry) => downloadViaLink(filesUrl(relPath(entry)), entry.name);
  const zipStarted = (name: string, data: Answer) => good(t("files.zipStarted", {
    name,
    count: typeof data.files === "number" ? data.files : 0,
    size: formatSize(typeof data.bytes === "number" ? data.bytes : 0),
  }), 5000);

  // A folder goes down as one ZIP. The box is asked first what it would hold,
  // so "too many files" is said here instead of as a failed download in the
  // browser's list, and the owner sees how big it is before it starts.
  const downloadFolderZip = async (rel: string, name: string) => {
    const url = `${filesUrl(rel)}?zip=1`;
    busy(t("files.zipPreparing", { name: `${name}.zip` }));
    const { ok, data } = await ask(`${url}&check=1`);
    if (!ok) {
      bad(data.code === "too_many_entries" ? t("files.zipTooMany", { max: typeof data.limit === "number" ? data.limit.toLocaleString() : "" }) : why(data));
      return;
    }
    downloadViaLink(url, `${name}.zip`);
    zipStarted(`${name}.zip`, data);
  };

  // A selection of several goes down as ONE ZIP. The list travels in a POST
  // that answers what the archive would hold and a ticket; the download is a
  // plain link that redeems it, so the browser streams it to disk. See
  // src/lib/zip-tickets.ts for why the list is not in the link.
  const downloadSelectionZip = async (entries: FileEntry[]) => {
    const folderName = path ? path.split("/").pop() : "";
    busy(t("files.zipPreparing", { name: folderName ? `${folderName}-selection.zip` : "selection.zip" }));
    const { ok, data } = await ask(`/setup-api/files?dir=${encodeURIComponent(path)}`, {
      method: "POST",
      headers: JSON_BODY,
      body: JSON.stringify({ action: "zip", paths: entries.map(relPath) }),
    });
    if (!ok || typeof data.ticket !== "string") {
      bad(data.code === "too_many_entries" ? t("files.zipSelectionTooMany", { max: typeof data.limit === "number" ? data.limit.toLocaleString() : "" }) : why(data));
      return;
    }
    const name = typeof data.name === "string" ? data.name : "selection.zip";
    downloadViaLink(`/setup-api/files?zip=${encodeURIComponent(data.ticket)}`, name);
    zipStarted(name, data);
  };

  /** Download what is selected: a file as itself, a folder as its ZIP, several as one ZIP. */
  const download = (entries: FileEntry[]) => {
    if (entries.length === 0) return;
    if (entries.length > 1) { void downloadSelectionZip(entries); return; }
    const [only] = entries;
    if (only.type === "directory") void downloadFolderZip(relPath(only), only.name);
    else downloadFile(only);
  };

  // ── Upload ──

  /**
   * Upload into `destDir` — the folder on screen unless the upload dialog, or
   * a drop onto a folder, chose another one. Names it already holds are asked
   * about once the others are up; "keep both" sends those again with `rename`.
   */
  const upload = async (fileList: FileList | File[] | null, destDir: string = path, policy: "fail" | "rename" = "fail") => {
    if (!fileList || fileList.length === 0) return;
    const total = fileList.length;
    const totalSize = Array.from(fileList).reduce((sum, f) => sum + f.size, 0);

    // Check available disk space — on the destination's disk.
    try {
      const checkRes = await fetch(`/setup-api/files?dir=${encodeURIComponent(destDir)}`);
      if (checkRes.ok) {
        const checkData = await checkRes.json();
        if (checkData.availableSpace && totalSize > checkData.availableSpace) {
          const [need, available] = formatBytesApart(totalSize, checkData.availableSpace, locale);
          bad(t("files.noDiskSpace", { need, available }));
          return;
        }
      }
    } catch { /* proceed anyway */ }

    let ok = 0;
    const taken: File[] = [];
    const askAboutTaken = () => {
      if (taken.length === 0) return;
      const waiting = { paths: [], dest: destDir, conflicts: taken.map((f, i) => ({ path: `${i}/${f.name}`, name: f.name })), files: taken };
      setConflicts((was) => [...was, waiting]);
    };
    for (let i = 0; i < total; i++) {
      const file = fileList[i];
      say({ tone: "busy", text: t("files.uploadingFile", { name: file.name, index: i + 1, total }), at: { done: i, total } });
      const put = await ask(
        `/setup-api/files?dir=${encodeURIComponent(destDir)}&name=${encodeURIComponent(file.name)}&conflict=${policy}`,
        { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: file },
      );
      if (put.ok) { ok++; continue; }
      if (policy === "fail" && put.status === 409 && put.data.code === "conflict") { taken.push(file); continue; }
      // The box said why: the rest would hear the same, so it stops here.
      if (put.data.code !== "no_answer" && (put.data.code || put.data.error)) {
        const reason = refusal(put.data, file.name);
        bad(total > 1 ? `${reason} ${t("files.uploadStopped", { ok, total })}` : reason);
        askAboutTaken();
        refreshLatest();
        if (ok > 0) announce();
        return;
      }
    }
    // What did not arrive is not a passing remark: it stays until it is read.
    if (ok + taken.length < total) bad(ok === 0 ? t("files.uploadNone") : t("files.uploadPart", { ok, total }));
    else if (ok === 0) say(null);
    else good(destDir === path ? t("files.uploadedCount", { ok, total }) : t("files.uploadedTo", { ok, total, folder: folderLabel(destDir) }), 2500);
    askAboutTaken();
    refreshLatest();
    if (ok > 0) announce();
  };

  // ── Move ──

  /**
   * Move `paths` into `dest`. Asked first without a conflict policy: a name
   * the destination already holds comes back as a question (keep both or
   * skip) before anything has moved, and the answer re-sends the move.
   */
  const move = async (paths: string[], dest: string, policy: "fail" | "rename" | "skip" = "fail") => {
    // The route refuses both too; saying it here is saying it without a trip.
    if (paths.some((p) => isInsideOrSame(dest, p))) { say({ tone: "bad", text: t("files.moveIntoItself") }, 4000); return; }
    const movable = paths.filter((p) => parentOf(p) !== dest);
    if (movable.length === 0) { good(t("files.moveSameFolder"), 2500); return; }
    busy(t("files.moving", { count: movable.length }));
    const { ok, status, data } = await ask(`/setup-api/files?dir=${encodeURIComponent(dest)}`, {
      method: "POST",
      headers: JSON_BODY,
      body: JSON.stringify({ action: "move", paths: movable, conflict: policy }),
    });
    if (status === 409 && data.code === "conflict" && Array.isArray(data.conflicts)) {
      say(null);
      const waiting = { paths: movable, dest, conflicts: data.conflicts.filter(isMoveConflictItem) };
      setConflicts((was) => [...was, waiting]);
      return;
    }
    if (!ok && data.code !== "no_answer") { bad(refusal(data)); return; }
    if (ok) {
      const moved = Array.isArray(data.moved) ? data.moved.length : 0;
      const failed = Array.isArray(data.failed) ? data.failed as Answer[] : [];
      clearSelection();
      if (failed.length > 0) bad(t("files.moveSomeFailed", { moved, total: movable.length, failed: failed.length, message: refusal(failed[0]) }));
      else good(t("files.movedTo", { count: moved, folder: folderLabel(dest) }), 3000);
    } else bad(t("files.noAnswer"));
    // No answer is not "nothing happened": what is there now is read again.
    refreshLatest();
    announce();
  };
  const answerConflict = (policy: "rename" | "skip" | null) => {
    if (!conflict) return;
    const { paths, dest, files } = conflict;
    setConflicts((was) => was.slice(1));
    // Of an upload the other files are already there: a skip has nothing left to send.
    if (files) { if (policy === "rename") void upload(files, dest, policy); }
    else if (policy) void move(paths, dest, policy);
  };

  // ── Make, name, remove ──

  const createFolder = async (name: string) => {
    const { ok, data } = await ask(`/setup-api/files?dir=${encodeURIComponent(path)}`, {
      method: "POST",
      headers: JSON_BODY,
      body: JSON.stringify({ action: "mkdir", name }),
    });
    if (!ok) { bad(why(data)); return; }
    good(t("files.folderCreated"), 2000);
    reload();
    announce();
  };

  const rename = async (entry: FileEntry, newName: string) => {
    const { ok, data } = await ask(filesUrl(relPath(entry)), { method: "PUT", headers: JSON_BODY, body: JSON.stringify({ newName }) });
    if (!ok) { bad(why(data)); return; }
    good(t("files.renamed"), 2000);
    refreshView();
    announce();
  };

  /**
   * One request per item through the same route (and the same guards) whether
   * one goes or many, carrying on past a refusal so one protected folder does
   * not keep the rest, and saying how many went.
   */
  const remove = async (entries: FileEntry[]) => {
    const total = entries.length;
    if (total === 0) return;
    if (total === 1) {
      const { ok, data } = await ask(filesUrl(relPath(entries[0])), { method: "DELETE" });
      if (!ok) { bad(why(data)); return; }
      good(t("files.deleted"), 2000);
      refreshView();
      announce();
      return;
    }
    busy(t("files.deletingCount", { count: total }));
    let deleted = 0;
    let firstError: string | null = null;
    for (const entry of entries) {
      const { ok, data } = await ask(filesUrl(relPath(entry)), { method: "DELETE" });
      if (ok) deleted++;
      else firstError ??= why(data);
    }
    clearSelection();
    if (deleted < total) bad(t("files.deleteSomeFailed", { deleted, total, failed: total - deleted, message: firstError ?? "" }));
    else good(t("files.deletedCount", { count: deleted }), 2500);
    refreshLatest();
    announce();
  };

  return { download, upload, move, conflict, answerConflict, createFolder, rename, remove, folderLabel };
}
export type Actions = ReturnType<typeof useActions>;
