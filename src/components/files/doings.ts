import type { FileEntry, T } from "./model";

/** One thing that can be done with what is chosen; the same list feeds the panel, the toolbar and the menu at the pointer. */
export interface Doing {
  id: "open" | "annotate" | "download" | "rename" | "move" | "select" | "delete";
  label: string;
  /** Where there is little room, the word alone. */
  short?: string;
  /** Said to a screen reader and in the tooltip: what exactly, and to how many. */
  full?: string;
  icon: string;
  tone?: "bad";
  run: () => void;
}

/** What each of them does; `annotate` and `select` are left out where they make no sense. */
export type Does = Record<Exclude<Doing["id"], "annotate" | "select">, () => void> & { annotate?: () => void; select?: () => void };

export function doingsFor(t: T, entries: readonly FileEntry[], does: Does): Doing[] {
  const count = entries.length;
  if (count > 1) {
    return [
      { id: "download", icon: "folder_zip", label: t("files.downloadSelection", { count }), short: t("files.download"), run: does.download },
      { id: "move", icon: "drive_file_move", label: t("files.moveTo"), run: does.move },
      { id: "delete", icon: "delete", label: t("files.delete"), full: t("files.deleteManyTitle", { count }), tone: "bad", run: does.delete },
    ];
  }
  const [entry] = entries;
  const folder = entry.type === "directory";
  return [
    { id: "open", icon: folder ? "folder_open" : "open_in_new", label: t("files.open"), run: does.open },
    ...(does.annotate ? [{ id: "annotate" as const, icon: "draw", label: t("screenshot.annotate"), run: does.annotate }] : []),
    folder
      ? { id: "download", icon: "folder_zip", label: t("files.downloadZip"), run: does.download }
      : { id: "download", icon: "download", label: t("files.download"), run: does.download },
    { id: "rename", icon: "edit", label: t("files.rename"), run: does.rename },
    { id: "move", icon: "drive_file_move", label: t("files.moveTo"), run: does.move },
    ...(does.select ? [{ id: "select" as const, icon: "check_box", label: t("files.select"), run: does.select }] : []),
    { id: "delete", icon: "delete", label: t("files.delete"), full: t("files.deleteTitle", { name: entry.name }), tone: "bad", run: does.delete },
  ];
}
