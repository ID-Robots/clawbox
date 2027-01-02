import { fileExtension, fileIcon } from "@/components/file-icons";
import { openImageInClawdle, prepareBlob } from "@/components/clawdle/open-image";

/** What every part of the Files app knows about a file, a folder and an address. */

export interface FileEntry {
  name: string;
  type: "file" | "directory";
  size: number | null;
  modified: string;
  // Set only on recursive search results: path relative to the files root.
  // When absent, the entry lives in the currently-loaded directory.
  path?: string;
}

export type ViewerKind = "text" | "image" | "pdf" | "video" | "audio" | "toobig" | "binary";
export type ViewMode = "grid" | "list";
export type T = (key: string, params?: Record<string, string | number>) => string;

/** A move, or an upload, the destination refused over names it already holds, waiting on "keep both" or "skip". */
export interface MoveConflict {
  paths: string[];
  dest: string;
  conflicts: { path: string; name: string }[];
  /** An upload's: the files that wait. The others of the batch are already there. */
  files?: File[];
}
export function isMoveConflictItem(v: unknown): v is { path: string; name: string } {
  return !!v && typeof v === "object"
    && typeof (v as { path?: unknown }).path === "string"
    && typeof (v as { name?: unknown }).name === "string";
}

/** `/setup-api/files/<path>`, each segment encoded. */
export function filesUrl(relPath: string): string {
  return `/setup-api/files/${relPath.split("/").map(encodeURIComponent).join("/")}`;
}

// ── Places ──

const PLACES = [
  { labelKey: "files.home", icon: "home", path: "" },
  { labelKey: "files.documents", icon: "description", path: "Documents" },
  { labelKey: "files.downloads", icon: "download", path: "Downloads" },
  { labelKey: "files.desktop", icon: "desktop_windows", path: "Desktop" },
];

/**
 * A member of staff on an organisation box sees their own home and the shared
 * folder (src/lib/files-scope.ts), under `Home/` and `Shared/`: the server says
 * so with `view: "member"` on every listing. `Shared` is the folder's own
 * name on disk, shown as it is.
 */
const MEMBER_PLACES = [
  { labelKey: "files.home", icon: "home", path: "Home" },
  { label: "Shared", icon: "folder_shared", path: "Shared" },
  { labelKey: "files.documents", icon: "description", path: "Home/Documents" },
  { labelKey: "files.downloads", icon: "download", path: "Home/Downloads" },
  { labelKey: "files.desktop", icon: "desktop_windows", path: "Home/Desktop" },
];

export type Place = { labelKey?: string; label?: string; icon: string; path: string };

/** Whether the last listing this page read was a member's view; shared by the window and its pickers. */
let memberViewSeen = false;
export const seenAsMember = () => memberViewSeen;
export function noteView(data: unknown): boolean {
  const member = typeof data === "object" && data !== null && (data as { view?: unknown }).view === "member";
  memberViewSeen = member;
  return member;
}
export const placesFor = (member: boolean): Place[] => (member ? MEMBER_PLACES : PLACES);
/** The top of what one can see: the owner's home, or, for a member, the two places over which there is nothing. */
export const topName = (t: T, member: boolean): string => t(member ? "files.top" : "files.home");
/** Where something new goes from here: a member's top level holds nothing itself. */
export const landing = (path: string, member: boolean): string => (member && !path ? "Home" : path);

// ── Saying it ──

export function formatDate(iso: string, locale?: string): string {
  try {
    return new Date(iso).toLocaleString(locale, {
      year: "numeric", month: "short", day: "numeric",
      hour: "2-digit", minute: "2-digit",
    });
  } catch { return iso; }
}

export function downloadViaLink(url: string, name: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
}

// Parent directory of a root-relative search-result path ("a/b/c.txt" -> "a/b").
export function parentDirOf(p?: string): string {
  if (!p) return "";
  const i = p.lastIndexOf("/");
  return i === -1 ? "" : p.slice(0, i);
}

// Stable identity for selection + React keys. In a folder listing the name is
// unique; in recursive search results two files can share a name across
// directories, so the full relative path is the unique key.
export const entryId = (e: FileEntry): string => e.path ?? e.name;

/** A name, not a path: what a rename may be. The route refuses the rest. */
export const isBareName = (name: string): boolean => !name.includes("/") && name !== "." && name !== "..";

/** Folders first, then by name. */
export function sortEntries(files: readonly FileEntry[], by: (e: FileEntry) => string = (e) => e.name): FileEntry[] {
  return [...files].sort((a, b) => (a.type !== b.type ? (a.type === "directory" ? -1 : 1) : by(a).localeCompare(by(b))));
}

// ── The list view's columns ──

export type Column = "name" | "type" | "size" | "changed";
export interface Sort { by: Column; down: boolean }

/** A column pressed: the one already sorted by turns round; another starts A to Z, or with the largest or newest. */
export const pressColumn = (was: Sort, by: Column): Sort => ({ by, down: was.by === by ? !was.down : by === "size" || by === "changed" });

/** What the Type column says: the name's ending in capitals, else "Folder" or "File". A leading dot hides a file, it is no ending. */
export function typeLabel(t: T, entry: Pick<FileEntry, "name" | "type">): string {
  if (entry.type === "directory") return t("files.kind.folder");
  return (entry.name.lastIndexOf(".") > 0 && fileExtension(entry.name).toUpperCase()) || t("files.kind.file");
}

/** As the list view shows them: folders first either way, and equals by name, A to Z. */
export function sortByColumn(files: readonly FileEntry[], { by, down }: Sort, t: T, locale?: string): FileEntry[] {
  const words = new Intl.Collator(locale, { numeric: true });
  const compare: Record<Column, (a: FileEntry, b: FileEntry) => number> = {
    name: (a, b) => words.compare(a.name, b.name),
    type: (a, b) => words.compare(typeLabel(t, a), typeLabel(t, b)),
    // An unknown size or time comes below every known one.
    size: (a, b) => (a.size ?? -1) - (b.size ?? -1),
    changed: (a, b) => (Date.parse(a.modified) || 0) - (Date.parse(b.modified) || 0),
  };
  return [...files].sort((a, b) =>
    a.type !== b.type ? (a.type === "directory" ? -1 : 1)
      : compare[by](a, b) * (down ? -1 : 1) || words.compare(a.name, b.name) || words.compare(entryId(a), entryId(b)));
}

const KIND_OF_ICON: Record<string, string> = {
  picture_as_pdf: "pdf", article: "document", table_chart: "table", slideshow: "slides", text_snippet: "text", image: "picture",
  movie: "video", music_note: "sound", folder_zip: "archive", code: "code", data_object: "code", terminal: "code", settings: "code",
};
/** What it is, in a word (`files.kind.<this>`), beside the icon the whole desktop draws it with. */
export function kindOf(entry: Pick<FileEntry, "name" | "type">): { icon: string; kind: string } {
  const { icon } = fileIcon(entry.name, entry.type);
  return { icon, kind: entry.type === "directory" ? "folder" : KIND_OF_ICON[icon] ?? "file" };
}

/**
 * Why the box said no, in the reader's language: by the route's code, else by
 * the few plain sentences it answers with. `null`: nobody has translated this
 * one, so the caller shows the route's own words.
 */
export function refusalWords(t: T, data: { code?: unknown; error?: unknown }): string | null {
  switch (data.code) {
    case "into_itself": return t("files.moveIntoItself");
    case "protected_container": return t("files.protectedFolder");
    case "cross_device": return t("files.moveCrossDevice");
    case "permission_denied": return t("files.permissionDenied");
    case "conflict": return t("files.nameTaken");
    case "not_found": return t("files.gone");
    case "upload_in_progress": return t("files.stillUploading");
    case "virtual_root": return t("files.chooseHomeOrShared");
    case "disk_full": return t("files.diskFull");
  }
  switch (data.error) {
    case "Already exists": return t("files.nameTaken");
    case "Not found": case "Directory not found": return t("files.gone");
    case "Permission denied": return t("files.permissionDenied");
    case "Failed to read directory": return t("files.notDone");
    default: return null;
  }
}

// ── Opening ──

// Anything bigger than this won't open in the in-browser text editor — it would
// be sluggish and risks the gateway buffering a huge string. Such files fall
// back to a download prompt.
const TEXT_MAX = 2 * 1024 * 1024;

// The file-serving route reads the whole file into memory (no Range streaming),
// so cap inline media too — pointing a <video>/<img> at a multi-hundred-MB file
// would buffer it all into the Jetson's RAM. Above this, offer a download.
const MEDIA_MAX = 50 * 1024 * 1024;
/** The small picture beside a chosen file is a courtesy: only what is quick to read. */
const PEEK_MAX = 6 * 1024 * 1024;

const IMAGE_EXT = new Set(["jpg", "jpeg", "png", "gif", "webp", "bmp", "ico", "avif"]);
// What the Screenshot app's editor can open for annotation (TASK-1475). Not
// .ico: an icon is a bundle of sizes, not a picture to mark up.
const ANNOTATE_EXT = new Set(["jpg", "jpeg", "png", "gif", "webp", "bmp", "avif"]);
const PDF_EXT = new Set(["pdf"]);
const VIDEO_EXT = new Set(["mp4", "webm", "ogv", "mov", "m4v"]);
const AUDIO_EXT = new Set(["mp3", "wav", "ogg", "oga", "m4a", "flac", "aac"]);

/**
 * Whether "Annotate" can be offered for this file: a picture small enough to
 * load, on a desktop to open Clawdle on (the Screenshot overlay is mounted
 * with the desktop; the standalone /app/files page has no window to open it in).
 */
export function canAnnotate(name: string, size: number | null | undefined, screenshotReady: boolean): boolean {
  return screenshotReady && ANNOTATE_EXT.has(fileExtension(name)) && (size ?? 0) <= MEDIA_MAX;
}
export const canPeek = (entry: FileEntry): boolean => entry.type === "file" && IMAGE_EXT.has(fileExtension(entry.name)) && (entry.size ?? 0) <= PEEK_MAX;

/**
 * Annotate: the picture becomes a Clawdle canvas of its own, its size, with
 * the picture on it, and the Clawdle window opens there (TASK-2881). False
 * when the file could not be read or handed over.
 */
export async function annotateInClawdle(relPath: string, name: string): Promise<boolean> {
  try {
    const res = await fetch(filesUrl(relPath), { cache: "no-store" });
    if (!res.ok) return false;
    await openImageInClawdle(await prepareBlob(await res.blob()), name);
    return true;
  } catch {
    return false;
  }
}

export function resolveViewerKind(name: string, size: number | null): ViewerKind {
  const ext = fileExtension(name);
  const media: ViewerKind | null = IMAGE_EXT.has(ext) ? "image"
    : PDF_EXT.has(ext) ? "pdf"
    : VIDEO_EXT.has(ext) ? "video"
    : AUDIO_EXT.has(ext) ? "audio"
    : null;
  if (media) return size != null && size > MEDIA_MAX ? "toobig" : media;
  if (size != null && size > TEXT_MAX) return "toobig";
  // Known-text, no-extension config/scripts, and unknown-but-small files all
  // attempt the text editor; a binary sniff after fetch reclassifies if needed.
  return "text";
}

// Cheap heuristic: a NUL byte or a high ratio of U+FFFD replacement chars (from
// decoding non-UTF-8 bytes as text) means this isn't editable text.
export function looksBinary(text: string): boolean {
  const sample = text.slice(0, 8000);
  let replacement = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c === 0) return true;
    if (c === 0xfffd) replacement++;
  }
  return replacement > sample.length * 0.02;
}
