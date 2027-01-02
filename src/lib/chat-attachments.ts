// -- Chat composer attachments ---------------------------------------------
//
// The state behind the attachment strip under the mascot chat composer, kept
// out of the component so the parts that can leak resources or hide a failure
// are testable without rendering a browser.
//
// Two things went wrong in the shipped version and both are fixed here.
//
// 1. There was no preview. An attachment rendered as a material icon plus its
//    file name, and a clipboard paste has no file name — the composer stamps
//    it `paste-<ts>-<idx>.png` so a burst of pastes cannot collide on disk.
//    So the one thing the customer needed to check, "is that the picture I
//    meant to send", was the one thing the interface could not show. With the
//    transcript not echoing the image either (TASK-436), a pasted image was
//    invisible everywhere in the product.
//
// 2. A failed upload was silent. The uploader returned early on a non-OK
//    response and swallowed exceptions into console.error, so a full disk or a
//    rejected file looked exactly like a paste that had not happened yet.
//
// Object URLs are the reason this is a module rather than three lines in the
// component: `URL.createObjectURL` pins the whole Blob in memory until it is
// revoked, and a chat surface that stays open all day pasting screenshots is
// precisely where that turns into a leak on an 8 GB box.

import { sanitizeErrorPayload } from "./safe-error-text";
import { OFFICE_ACCEPT } from "./office-documents";

// -- Limits ------------------------------------------------------------------
//
// The staging route's own ceilings, in one place so the composer can refuse a
// file BEFORE it is sent rather than after 25 MB of it crossed the network.

/** Largest single file the staging route accepts (`chat/attachments`). */
export const CHAT_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;

/**
 * Files one drop may stage, a folder's whole tree included. A folder of
 * thousands is a repository with its dependencies, not something to hand the
 * agent one file at a time; zipping it is the better way in.
 */
export const CHAT_DROP_MAX_FILES = 500;

/**
 * Bytes one drop may stage — HALF of the staging directory's 500 MB retention
 * (`chat/attachments` RETENTION.maxBytes). The sweep runs before every upload
 * and trims oldest-first, so a drop bigger than the budget would sweep its own
 * first files away while its last ones were still arriving.
 */
export const CHAT_DROP_MAX_BYTES = 250 * 1024 * 1024;

/** How many folders deep a drop is read and staged. */
export const CHAT_DROP_MAX_DEPTH = 32;

/** A folder drop's batch id as the staging route accepts it. */
export const CHAT_DROP_BATCH_RE = /^[A-Za-z0-9-]{8,64}$/;

export type ChatAttachment = {
  /** File name as staged on the box. */
  name: string;
  /** Absolute path under the OpenClaw media allowlist, named in the turn. */
  path: string;
  /** MIME type as reported by the browser. */
  type: string;
  /**
   * Object URL for a local thumbnail, present only for images. Undefined when
   * the file is not an image, or when the environment has no
   * `URL.createObjectURL` (jsdom, SSR) — a missing preview must degrade to the
   * icon, never throw.
   */
  previewUrl?: string;
  /**
   * A dropped FOLDER, staged with its structure: `path` is the folder as
   * staged, which is the one path the turn names. Absent for a file.
   */
  kind?: "folder";
  /** For a folder: how many files it holds as staged. */
  fileCount?: number;
};

/** Whether this attachment can be shown as a thumbnail. */
export function isPreviewableImage(type: string | undefined): boolean {
  return typeof type === "string" && type.startsWith("image/");
}

/**
 * A local object URL for `file`, or undefined when one cannot be made.
 *
 * Deliberately local: the staged copy on the box is behind a session-gated
 * route and fetching it back would be a second round trip for bytes the
 * browser already holds.
 */
export function createPreviewUrl(file: Blob & { type?: string }): string | undefined {
  if (!isPreviewableImage(file?.type)) return undefined;
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return undefined;
  try {
    return URL.createObjectURL(file);
  } catch {
    // A browser that refuses to mint the URL still has a perfectly good
    // attachment; it just does not get a thumbnail.
    return undefined;
  }
}

/**
 * Release the object URLs held by `items`.
 *
 * Safe to call with attachments that have no preview, and safe to call twice —
 * revoking an already-revoked URL is a no-op in every browser, and callers
 * revoke on removal, on send and on unmount, which legitimately overlap.
 */
export function revokePreviews(items: readonly { previewUrl?: string }[] | undefined): void {
  if (!items?.length) return;
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  for (const item of items) {
    if (!item?.previewUrl) continue;
    try {
      URL.revokeObjectURL(item.previewUrl);
    } catch {
      // Best effort: a failed revoke must not stop the rest of the list, and
      // must never take down a send.
    }
  }
}

/** Why an attachment could not be staged, in terms the composer can render. */
export type StagingFailure = {
  /**
   * Translation key for the generic line (`chat.attachment.error.<reason>`).
   * The last three are a DROP's: a folder over the drop's limits, a folder
   * with nothing this box can take, and a folder that staged only in part.
   */
  reason: "tooLarge" | "rejected" | "session" | "box" | "imagesOnly" | "noPictures" | "dropTooBig" | "emptyFolder" | "folderPartial" | "unreadable" | "notKept";
  /** A vetted message from the box, when it gave one that is safe to show. */
  detail: string | null;
  /** Numbers the line names beside the file (`{count}`, `{total}`, `{size}`). */
  params?: Record<string, string | number>;
};

/**
 * Classify a failed staging upload.
 *
 * Split by what the customer can actually do about it, which is the only
 * distinction worth making in a chat composer: shrink the file, pick a
 * different one, sign in again, or try again later. The status codes come from
 * `/setup-api/chat/attachments`, which answers 413 above its size ceiling,
 * 400 for a body only the caller can fix, and 500 for anything that is ours.
 */
export function classifyStagingFailure(status: number | undefined, payload: unknown): StagingFailure {
  const detail = sanitizeErrorPayload(payload);
  if (status === 413) return { reason: "tooLarge", detail };
  // The staging route's own copy of the documents gate. `partitionAttachments`
  // normally refuses these before an upload happens, so a 415 here means the
  // file got past the composer — a drop the partition could not classify, or a
  // request that did not come from it. Same cause, so the same sentence: "this
  // box can look at pictures, but not documents yet".
  if (status === 415) return { reason: "imagesOnly", detail };
  // An office document whose text the box could not take out — password-
  // protected, damaged, or not what its name says (src/lib/office-text.ts).
  // The box's sentence says which; the line says the file was not attached.
  if (status === 422 && (payload as { code?: unknown } | null)?.code === "unreadable_document") {
    return { reason: "unreadable", detail };
  }
  if (status === 401 || status === 403) return { reason: "session", detail };
  if (typeof status === "number" && status >= 400 && status < 500) return { reason: "rejected", detail };
  // No status at all means the request never completed — a dropped connection
  // or a gateway restart mid-upload. That is the box's problem, not the file's.
  return { reason: "box", detail };
}

/**
 * Split a drop/paste/pick into what this box can actually use and what it
 * cannot.
 *
 * Two capabilities, not one, because they can differ: a Hermes box reads a
 * document with its file tools (named in the prompt as `[Attached file: …]`)
 * but looks at a picture only where it has a vision route. A single canAttach
 * flag would force a choice between hiding a working feature and accepting a
 * file that silently never reaches the model.
 *
 * Refusing here rather than at the staging route is deliberate: a document that
 * reached the box would be written to disk, counted against retention and named
 * in a turn the model cannot read it from. The customer is told before any of
 * that happens, and told the real reason.
 */
export function partitionAttachments(
  files: File[],
  caps: { canAttachImages: boolean; canAttachDocuments: boolean },
): { accepted: File[]; refused: File[] } {
  const accepted: File[] = [];
  const refused: File[] = [];
  for (const file of files) {
    // The browser's own MIME label is the only thing available before an
    // upload, and it is enough for this decision: the box re-decides from the
    // staged path afterwards, and the two disagreeing only ever costs an extra
    // refusal, never a wrongly accepted file.
    const isImage = typeof file.type === "string" && file.type.startsWith("image/");
    const allowed = isImage ? caps.canAttachImages : caps.canAttachDocuments;
    (allowed ? accepted : refused).push(file);
  }
  return { accepted, refused };
}

/**
 * Why `partitionAttachments` refused `file`, in the composer's words: a
 * document on a box that takes only pictures, or a picture on one that cannot
 * look at pictures (a Hermes box with no vision route takes documents only).
 */
export function refusalReason(file: File): "imagesOnly" | "noPictures" {
  return typeof file.type === "string" && file.type.startsWith("image/") ? "noPictures" : "imagesOnly";
}

/**
 * The `accept` attribute for the file picker, per capability.
 *
 * The picker's filter is not a security control — a determined user can pick
 * anything — but it is the difference between a customer being told no after
 * choosing a file and never being offered it. `partitionAttachments` is what
 * actually holds.
 */
export function attachmentAcceptAttribute(
  caps: { canAttachImages: boolean; canAttachDocuments: boolean },
): string {
  const parts: string[] = [];
  if (caps.canAttachImages) parts.push("image/*");
  if (caps.canAttachDocuments) parts.push(`.pdf,.txt,.csv,.json,.md,.py,.js,.ts,.html,.css,${OFFICE_ACCEPT}`);
  return parts.join(",");
}

// -- Drops -------------------------------------------------------------------
//
// Files AND folders dragged onto the composer. A folder is read as its tree
// (src/lib/dropped-files.ts) and staged as a folder, so the agent is handed
// one path with the structure intact rather than a heap of loose files — on a
// box that can read documents. Where it cannot (pictures only), a folder has
// no way into the turn, so its pictures go in as pictures.

/** One file of a dropped folder: the file, and its place inside the folder (`site/src/app.js`). */
export interface DroppedFile {
  file: File;
  relativePath: string;
}

/** What one drop held: loose files, and folders read as their trees. */
export type DroppedItem =
  | { kind: "file"; file: File }
  | {
      kind: "folder";
      name: string;
      files: DroppedFile[];
      /** Entries passed over on purpose — hidden ones, dependency and cache folders. */
      skipped: number;
      /** The walk stopped at the drop's file limit: there is more than a drop may hold. */
      truncated: boolean;
    };

/** A folder the drop will stage, with what it could not take. */
export interface PlannedFolder {
  name: string;
  files: DroppedFile[];
  /** Files left out because this box cannot take them (too large, a document where only pictures go). */
  left: number;
}

export interface ChatDropPlan {
  /** Loose files to stage the way a picked file is staged. */
  files: File[];
  folders: PlannedFolder[];
  /** The first thing the drop could not take, worded for the composer's error line; null when it took everything. */
  refusal: (StagingFailure & { file: string }) | null;
}

export interface ChatDropLimits {
  maxFiles: number;
  maxBytes: number;
  maxFileBytes: number;
}

export const CHAT_DROP_LIMITS: ChatDropLimits = {
  maxFiles: CHAT_DROP_MAX_FILES,
  maxBytes: CHAT_DROP_MAX_BYTES,
  maxFileBytes: CHAT_ATTACHMENT_MAX_BYTES,
};

/**
 * Decide what a drop stages, BEFORE a byte is sent: the same capability
 * partition a picked file gets, the staging route's per-file ceiling, and the
 * drop's own totals. A folder over the totals is refused WHOLE — half a folder
 * handed to the agent reads as the whole folder and is worse than none.
 */
export function planChatDrop(
  items: readonly DroppedItem[],
  caps: { canAttachImages: boolean; canAttachDocuments: boolean },
  limits: ChatDropLimits = CHAT_DROP_LIMITS,
): ChatDropPlan {
  const allowed = (file: File) =>
    typeof file.type === "string" && file.type.startsWith("image/") ? caps.canAttachImages : caps.canAttachDocuments;
  const tooBig = (name: string): StagingFailure & { file: string } => ({
    reason: "dropTooBig",
    detail: null,
    file: name,
    params: { count: limits.maxFiles, size: `${Math.round(limits.maxBytes / (1024 * 1024))} MB` },
  });
  const plan: ChatDropPlan = { files: [], folders: [], refusal: null };
  const refuse = (failure: StagingFailure & { file: string }) => {
    plan.refusal ??= failure;
  };
  let count = 0;
  let bytes = 0;
  for (const item of items) {
    if (item.kind === "file") {
      const { file } = item;
      if (!allowed(file)) { refuse({ reason: refusalReason(file), detail: null, file: file.name }); continue; }
      if (file.size > limits.maxFileBytes) { refuse({ reason: "tooLarge", detail: null, file: file.name }); continue; }
      if (count + 1 > limits.maxFiles || bytes + file.size > limits.maxBytes) { refuse(tooBig(file.name)); continue; }
      count += 1;
      bytes += file.size;
      plan.files.push(file);
      continue;
    }
    if (item.truncated) { refuse(tooBig(item.name)); continue; }
    const usable: DroppedFile[] = [];
    let left = 0;
    for (const dropped of item.files) {
      if (!allowed(dropped.file) || dropped.file.size > limits.maxFileBytes) { left += 1; continue; }
      usable.push(dropped);
    }
    if (usable.length === 0) { refuse({ reason: "emptyFolder", detail: null, file: item.name }); continue; }
    const folderBytes = usable.reduce((sum, d) => sum + d.file.size, 0);
    if (count + usable.length > limits.maxFiles || bytes + folderBytes > limits.maxBytes) { refuse(tooBig(item.name)); continue; }
    count += usable.length;
    bytes += folderBytes;
    if (caps.canAttachDocuments) {
      plan.folders.push({ name: item.name, files: usable, left });
    } else {
      plan.files.push(...usable.map((d) => d.file));
      if (left > 0) refuse({ reason: "folderPartial", detail: null, file: item.name, params: { count: left, total: item.files.length } });
    }
  }
  return plan;
}

/**
 * A fresh batch id for a folder drop. `crypto.randomUUID` exists only in a
 * secure context, and the box is usually reached over plain http on the LAN,
 * so the id is built from `getRandomValues`, which exists in both.
 */
export function newDropBatchId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
