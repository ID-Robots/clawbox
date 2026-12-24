import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import fsp from "fs/promises";
import path from "@/lib/runtime-path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import Busboy from "busboy";
import { createHash, randomUUID } from "crypto";
import { chatAttachmentDir, pruneMediaDir, type MediaRetention } from "@/lib/harness/media-root";
import { isMediaOwnedBy, recordMediaOwner } from "@/lib/chat-media-owners";
import { personSession } from "@/lib/owner-session";
import { getActiveHarness } from "@/lib/harness";
import { capabilitiesFor, UNKNOWN_FACTS } from "@/lib/harness/capabilities";
import { isImageMedia } from "@/lib/chat-media";
import { CHAT_ATTACHMENT_MAX_BYTES, CHAT_DROP_BATCH_RE, CHAT_DROP_MAX_DEPTH } from "@/lib/chat-attachments";
import { isOfficeDocumentName, officeTextPath } from "@/lib/office-documents";
import { extractOfficeText, type OfficeTextResult } from "@/lib/office-text";
import { uploadTooLargeMessage } from "@/lib/user-limits";
import { readUserLimits, uploadLimitBytes } from "@/lib/user-limits-server";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

// -- Chat attachment staging ------------------------------------------------
//
// Where a file the user attaches in device chat is written so the agent can
// actually open it.
//
// The chat composer uploads the file and then names its absolute path in the
// message (`[Attached file: /abs/path]`), so the path has to be one OpenClaw
// will read. It maintains a fixed allowlist of media roots --
// `buildMediaLocalRoots` in `dist/local-roots-CAoJyC6u.js` on 2026.7.1: the
// openclaw tmp dir, `<configDir>/media`, and
// `<stateDir>/{media,canvas,workspace,sandboxes}`, plus the agent workspace.
// `$HOME/uploads`, which is where `/setup-api/files?dir=uploads` puts it, is on
// none of them, so the `image` tool answers "Local media path is not under an
// allowed directory" and the assistant tells the user it cannot see the
// picture. Reproduced on a real box on 2026-08-21 with the exact path the
// composer produces; see TASK-417.
//
// `<stateDir>/media` is the allowlisted root that is also where OpenClaw keeps
// inbound media of its own, so a subdirectory of it is the natural home. The
// Files API cannot be used for this: file-guard.ts refuses the whole of
// ~/.openclaw there -- correctly, since that tree also holds openclaw.json, the
// identity keys and every transcript -- and relaxing that guard to land one
// attachment would expose the credentials with it. Same reasoning, and the same
// resolved rooting, as the sibling media reader in ../media/route.ts.
//
// Session-gated by middleware, which lists /setup-api/chat among the surfaces
// that stay closed even during the pre-setup AP window.
//
// The root is RESOLVED per request rather than fixed at module load, because
// the answer differs by edition: `~/.openclaw/media` on an OpenClaw box (the
// allowlisted tree described above), and `<DATA_DIR>/chat-media` on a Hermes
// SKU, where `~/.openclaw` holds `openclaw.json` and nothing else. Staging into
// a directory that edition does not have is why a Hermes box could not accept
// an attachment at all. On OpenClaw the resolved value is byte-identical to the
// constant this replaced.

// OpenClaw refuses an inline chat image over 6 MB
// (`attachment-normalize-CpH9LzfB.js`), but this path is not the inline one --
// it stages a file the agent opens by path, and the composer also accepts PDFs
// and text. 25 MB matches the ceiling the sibling media reader uses. The
// composer reads the same constant to refuse a bigger file before sending it.
const MAX_BYTES = CHAT_ATTACHMENT_MAX_BYTES;

// `limits.fileSize` bounds each file, not the request. Without a total-bytes
// guard a caller can stream unbounded data at the disk under one part, or pile
// on parts and fields that never hit the file limit at all. This route is
// session-gated, so this is a resource guard rather than a perimeter, but the
// disk it fills is the customer's.
const MAX_REQUEST_BYTES = MAX_BYTES + 1024 * 1024;
const MAX_FIELDS = 8;
const MAX_FIELD_BYTES = 4096;
const MAX_PARTS = 12;

// -- Retention --------------------------------------------------------------
//
// Every accepted upload stays here for as long as the chat message that names
// it is useful, and nothing else ever removes one. Per-request limits bound a
// single upload; they say nothing about the total. On a Jetson this directory
// shares a disk with openclaw.json, the identity keys and every transcript, so
// left alone it is a slow way to fill the box.
//
// Age first, then a total-size cap on what age left behind. Both are swept
// before a new file is staged, best effort: a failed sweep must never turn a
// good upload into an error.
//
// The sweep itself lives in `media-root` and is shared with the generated-
// picture directory on the other side of the same tree: same policy, different
// numbers. Only the numbers are this route's business.
//
// A dropped FOLDER is staged as a folder (see `relativePath` below), so this
// directory holds batch folders beside the loose files, and each one is swept
// as ONE item — its age is its newest file's, its size the whole tree's. A
// sweep that skipped directories would leave every dropped folder on the disk
// for good; one that went file by file would thin a folder out from the
// oldest end while the agent is still reading it.
const RETENTION: MediaRetention = {
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  maxBytes: 500 * 1024 * 1024,
  folders: true,
};

/** Raised for input the client got wrong (400) as opposed to a failure of ours (500). */
class BadUpload extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) {
    super(message);
    this.name = "BadUpload";
  }
}

/** Why an office document's text could not be had, in the customer's words (the composer shows it under its own line). */
const UNREADABLE_DOCUMENT: Record<Extract<OfficeTextResult, { ok: false }>["reason"], string> = {
  encrypted: "The file is password-protected, so its text cannot be read. Save a copy without a password and attach that.",
  too_large: "The file unpacks to more than the box reads from one document. Split it, or save the part you need on its own.",
  unreadable: "The file is damaged or is not really a Word, Excel, PowerPoint or OpenDocument file.",
};

/**
 * An office document (src/lib/office-documents.ts) is a ZIP of XML no model
 * reads by itself, on either runtime: its text is taken out once, here, and
 * left beside it as `<path>.txt` — which the Hermes prompt quotes and the
 * OpenClaw turn names. A file whose text cannot be had is refused (422
 * `unreadable_document`) rather than handed to an agent that would answer
 * from the name alone. Returns the text's path. A file of that name already
 * there (only a dropped folder that carries its own `<name>.txt` can do that)
 * is refused 409: the agent would be pointed at it as the document's text.
 */
async function stageOfficeText(staged: string): Promise<string> {
  // At most CHAT_ATTACHMENT_MAX_BYTES: busboy's limit already held the file to it.
  const bytes = await fsp.readFile(staged);
  const result = extractOfficeText(bytes, staged);
  if (!result.ok) throw new BadUpload(UNREADABLE_DOCUMENT[result.reason], 422, "unreadable_document");
  const body = (result.text || "(This document holds no text — only pictures or empty pages.)")
    + (result.truncated ? "\n\n[… the document goes on; only its beginning was kept here]" : "")
    + "\n";
  const textPath = officeTextPath(staged);
  try {
    await fsp.writeFile(textPath, body, { flag: "wx" });
  } catch (err) {
    // A file of that name was there before us — only a dropped folder that
    // carries its own `<name>.txt` can do that. It is theirs and is left
    // alone; the document is refused rather than handed over with a text
    // that is not its own.
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      throw new BadUpload(`A file called ${path.basename(textPath)} is already beside it, so its text could not be saved there. Rename one of the two and attach it again.`, 409, "office_text_exists");
    }
    // A write that failed part-way (a full disk) leaves nothing behind: the
    // staged file goes too (the caller's cleanup), and a later upload of the
    // same name must not find a half-written text and trust it.
    await fsp.unlink(textPath).catch(() => {});
    throw err;
  }
  return textPath;
}

/**
 * The errors busboy 1.6.0's multipart parser raises for input it cannot read.
 *
 * Verified against busboy 1.6.0 rather than taken from the docs, because where
 * they surface is not obvious: with no file part open both arrive on the Busboy
 * instance, but a body truncated *while a file part is open* is emitted on that
 * file's stream instead. So the same client mistake reaches this route by two
 * different paths and has to be classified in both.
 */
const PARSER_FAULTS = new Set(["Malformed part header", "Unexpected end of form"]);

/**
 * Re-label a parser fault as client input; leave everything else alone.
 *
 * A malformed or truncated multipart body is something the caller can fix, so
 * it is a 400. Anything else reaching the same handlers -- a write failure, a
 * dead socket, a bug of ours -- keeps its identity and is reported as a 500,
 * because telling the user to fix a request that was fine sends them nowhere.
 */
function asBadUpload(err: unknown): unknown {
  if (err instanceof BadUpload) return err;
  if (err instanceof Error && PARSER_FAULTS.has(err.message)) return new BadUpload(err.message);
  return err;
}

// -- Documents on a harness that has no way to read one ----------------------
//
// `partitionAttachments` already refuses these in the composer, and refusing
// there is the better place: nothing is uploaded, nothing is written to the
// customer's disk, and the reason can be shown next to the file. This is the
// second gate, for a request that did not come from that composer.
//
// Both editions read documents today (Hermes since 2026-10-13: the file is
// named in the prompt as `[Attached file: …]` and opened with the agent's own
// file tools), so the gate is held for a harness whose table says no. Such a
// file would be named in a turn that cannot carry it, and nothing is gained by
// keeping it.
//
// Deliberately NOT gated on `canAttachImages`. That capability is per-box (it
// depends on the installed agent's flag and on a configured vision route), and
// this route is the wrong place to spend a CLI probe per upload; the composer
// owns that gate. `canAttachDocuments` is a fixed property of the harness, so
// it costs one already-cached harness lookup to enforce here.

/** The bytes a picture starts with, for the extensions the turn will resolve. */
const IMAGE_SNIFF_BYTES = 16;

/**
 * Do these leading bytes look like a picture?
 *
 * The CLIENT'S MIME LABEL IS NOT CONSULTED anywhere in this decision. It is a
 * request header on a request that has already shown it did not come from our
 * composer, so `Content-Type: image/png` on a text file would defeat the gate
 * it is supposed to pass. The name is checked (that is what decides whether the
 * agent's own resolver would pick the file up) and then the bytes are, because
 * only the bytes say what the file IS.
 *
 * The formats are exactly the ones `isImageMedia` claims, so the two gates
 * cannot disagree about what an image is. A file too short to carry a signature
 * is not one.
 */
function looksLikeImage(head: Buffer): boolean {
  const startsWith = (...bytes: number[]) =>
    head.length >= bytes.length && bytes.every((b, i) => head[i] === b);
  const ascii = (offset: number, length: number) =>
    head.length >= offset + length ? head.toString("latin1", offset, offset + length) : "";

  // PNG, JPEG, GIF87a/89a, BMP.
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return true;
  if (startsWith(0xff, 0xd8, 0xff)) return true;
  if (ascii(0, 4) === "GIF8") return true;
  if (ascii(0, 2) === "BM") return true;
  // WebP is a RIFF container; the form type at byte 8 is what makes it one.
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return true;
  // AVIF is ISO-BMFF: a `ftyp` box whose major brand names the flavour. `mif1`
  // is accepted because that is the brand a still AVIF from a phone carries.
  if (ascii(4, 4) === "ftyp") {
    const brand = ascii(8, 4);
    if (brand === "avif" || brand === "avis" || brand === "mif1") return true;
  }
  return false;
}

/** Read the first bytes of a staged file, for the signature check above. */
async function readHead(file: string): Promise<Buffer> {
  const handle = await fsp.open(file, "r");
  try {
    const buffer = Buffer.alloc(IMAGE_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, IMAGE_SNIFF_BYTES, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

const MAX_TURNED_PIXELS = 64_000_000;

/**
 * A phone held on its side leaves the photo's pixels lying down and says so in
 * EXIF. Hermes' own resizing drops that note, so the model would look at the
 * picture sideways: the turn is made in the pixels here. Best effort — a photo
 * that cannot be turned stays as it was sent, and so does one too big to decode
 * in this device's memory or one that would outgrow what the chat can show.
 */
async function standUpright(staged: string): Promise<void> {
  const turned = `${staged}.upright`;
  try {
    const { default: sharp } = await import("sharp");
    const { format, orientation = 1, width, height } = await sharp(staged).metadata();
    if (format !== "jpeg" || orientation === 1 || width * height > MAX_TURNED_PIXELS) return;
    const { size } = await sharp(staged).rotate().jpeg({ quality: 90 }).toFile(turned);
    if (size > MAX_BYTES) throw new Error("the turned photo is over the size limit");
    await fsp.rename(turned, staged);
  } catch {
    await fsp.unlink(turned).catch(() => {});
  }
}

/** One message for both halves of the gate: the customer's fix is the same. */
const IMAGE_ONLY_MESSAGE = "This device can only attach images";

// A file name is capped at 255 BYTES on the common filesystems, not characters.
// The staged name is `<uuid>-<leaf>` (37 bytes of prefix), and a Cyrillic letter
// is two bytes, so 120 Cyrillic characters would not fit.
const MAX_LEAF_BYTES = 200;

const MAX_LEAF_CHARS = 120;
const HASH_CHARS = 8;

/**
 * `name` as-is when it fits the character and byte caps; otherwise a prefix
 * within the caps, a short hash of the FULL original, and the extension.
 *
 * A plain cut makes two long names that differ only past the cut collide, and
 * in a folder drop (where segments are not uuid-prefixed) the second upload
 * then meets the "wx" refusal and answers 409. The hash keeps them distinct.
 * The cut is on a character boundary, never inside a UTF-8 sequence.
 */
function shortenName(name: string): string {
  if ([...name].length <= MAX_LEAF_CHARS && Buffer.byteLength(name) <= MAX_LEAF_BYTES) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && Buffer.byteLength(name.slice(dot)) <= 12 ? name.slice(dot) : "";
  const hash = createHash("sha256").update(name).digest("hex").slice(0, HASH_CHARS);
  const tail = `-${hash}${ext}`;
  const maxBytes = MAX_LEAF_BYTES - Buffer.byteLength(tail);
  const maxChars = MAX_LEAF_CHARS - [...tail].length;
  let out = "";
  let bytes = 0;
  let chars = 0;
  for (const ch of name.slice(0, dot > 0 && ext ? dot : name.length)) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > maxBytes || chars + 1 > maxChars) break;
    out += ch;
    bytes += size;
    chars += 1;
  }
  return `${out}${tail}`;
}

/**
 * A filesystem-safe leaf name for an uploaded file.
 *
 * The name arrives from a browser file picker or a clipboard paste, so it is
 * attacker-influenced in the same way any upload name is. `path.basename`
 * drops any directory part, the character class removes separators and control
 * bytes that survive it on some platforms, and leading dots are stripped so an
 * upload cannot land as a dotfile. Returns null when nothing usable is left --
 * the caller rejects rather than inventing a name, so the client never gets
 * back a path it did not send a file for.
 *
 * Containment is still re-checked against the resolved directory after the
 * join; this is the first of two gates, not the only one.
 */
function safeLeafName(raw: string): string | null {
  const base = path.basename(String(raw ?? "").trim());
  const full = base
    .replace(/[\u0000-\u001f\u007f/\\]/g, "")
    .replace(/^\.+/, "")
    .trim();
  const cleaned = full ? shortenName(full).trim() : "";
  if (!cleaned || cleaned === "." || cleaned === "..") return null;
  return cleaned;
}

/**
 * `<dir>/<name>`, or null when the join escapes `dir`.
 *
 * Belt and braces over `safeLeafName`. An exact-match check is not enough on
 * its own: without the separator a sibling like `.../chat-attachments-evil`
 * would pass a bare `startsWith`.
 */
function resolveDest(dirReal: string, name: string): string | null {
  const dest = path.resolve(dirReal, name);
  if (dest !== dirReal && !dest.startsWith(dirReal + path.sep)) return null;
  return dest;
}

/**
 * A folder drop's `relativePath` (`site/src/app.js`) as the segments it will
 * be staged under, each one a `safeLeafName` — or null when any segment has
 * nothing usable left, or the path is deeper than a drop may be. The same
 * leaf rule as a loose file, one segment at a time, so no segment can be
 * `..`, carry a separator or land as a dotfile.
 */
function safeRelativePath(raw: string): string[] | null {
  const parts = String(raw).split("/").filter((p) => p.length > 0);
  if (parts.length === 0 || parts.length > CHAT_DROP_MAX_DEPTH) return null;
  const out: string[] = [];
  for (const part of parts) {
    const leaf = safeLeafName(part);
    if (!leaf) return null;
    out.push(leaf);
  }
  return out;
}

// POST /setup-api/chat/attachments
// Body: multipart/form-data with one `file` part.
// Returns { ok, name, path } -- the same shape the composer already reads back
// from the Files API, so only the URL changes on the client.
//
// A FOLDER dropped on the composer arrives one file per request, each carrying
// two fields ahead of its file part: `batch`, one id for the whole drop, and
// `relativePath`, the file's place inside the dropped folder. Every file of a
// batch lands under `<staging>/<batch>/`, rebuilt as the folder it came from,
// and the answer adds `root` — the dropped folder as staged — which is the
// one path the turn names, so the agent opens the folder with its structure
// intact instead of a heap of loose files.
export async function POST(req: NextRequest) {
  if (!isSameOriginRequest(req)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.includes("multipart/form-data")) {
    return NextResponse.json({ error: "Expected multipart/form-data" }, { status: 400 });
  }
  // A multipart type with no boundary is malformed input, not a server fault:
  // busboy's constructor throws on it, and that throw would otherwise surface
  // as a 500 for a request the caller can fix.
  if (!/;\s*boundary=/i.test(contentType)) {
    return NextResponse.json({ error: "Expected multipart/form-data with a boundary" }, { status: 400 });
  }
  if (!req.body) return NextResponse.json({ error: "No body" }, { status: 400 });

  // What THIS box may be handed, resolved before a byte is read. The facts are
  // the cautious ones on purpose: `canAttachDocuments` is a property of the
  // harness and reads none of them, so resolving the real ones would spend a
  // CLI probe per upload to compute a value that cannot change.
  const documentsAllowed = capabilitiesFor(await getActiveHarness(), UNKNOWN_FACTS)
    .canAttachDocuments;

  // Preparing the staging directory is our side of the contract, not the
  // caller's: a read-only filesystem or a bad permission here is a 500, and it
  // has to be caught, or the rejection escapes the route with no JSON body at
  // all.
  let dirReal: string;
  try {
    const attachmentDir = await chatAttachmentDir();
    await fsp.mkdir(attachmentDir, { recursive: true });
    // Resolve AFTER mkdir: realpath on a directory that does not exist yet
    // throws, and ~/.openclaw is a symlink on shared-identity installs.
    dirReal = await fsp.realpath(attachmentDir);
  } catch (err) {
    return NextResponse.json(
      { error: `Could not prepare the attachment directory: ${err instanceof Error ? err.message : String(err)}` },
      { status: 500 },
    );
  }

  // Before staging anything new, not after: the point is to make room, and a
  // sweep that only ran on the way out would leave the last upload of a session
  // sitting on the disk until the next one arrived.
  await pruneMediaDir(dirReal, RETENTION);

  // Who is staging: a ClawBox user other than the owner has what they stage
  // recorded as theirs (src/lib/chat-media-owners.ts), and may add to a
  // dropped folder's batch only when that batch is new or already theirs.
  const person = await personSession(req);
  // A session cookie whose person could not be resolved just now (the user
  // registry unreadable for a moment) is not the owner's: refused, never
  // staged as the owner's upload past that user's limits.
  if (!person && /(?:^|;\s*)clawbox_session=/.test(req.headers.get("cookie") ?? "")) {
    return NextResponse.json(
      { error: "Who is signed in could not be checked just now. Try again in a moment.", code: "session_unknown" },
      { status: 503 },
    );
  }
  const user = person && !person.isOwner ? person.username : null;
  let batchDirUsed: string | null = null;

  // A user other than the owner is held to the owner's upload limit for them
  // as well (src/lib/user-limits.ts), when it is below this route's own
  // ceiling; the refusal then names THEIR limit, not the route's.
  const userLimit = user ? uploadLimitBytes(await readUserLimits()) : null;
  const byUserLimit = userLimit !== null && userLimit < MAX_BYTES;
  const maxBytes = byUserLimit ? userLimit : MAX_BYTES;
  const maxRequestBytes = byUserLimit ? userLimit + (MAX_REQUEST_BYTES - MAX_BYTES) : MAX_REQUEST_BYTES;
  const tooLarge = (fallback: string) =>
    byUserLimit ? new BadUpload(uploadTooLargeMessage(userLimit), 413, "upload_too_large") : new BadUpload(fallback, 413);
  const declared = parseInt(req.headers.get("content-length") ?? "0", 10);
  if (byUserLimit && Number.isFinite(declared) && declared > maxRequestBytes) {
    return NextResponse.json({ error: uploadTooLargeMessage(userLimit), code: "upload_too_large", limitBytes: userLimit }, { status: 413 });
  }

  let written: string | null = null;
  // Hoisted so the cleanup below can wait for the write to stop before
  // unlinking. Rejecting on a limit does not halt the pipeline synchronously,
  // and an unlink that races it just gets the bytes written back underneath it.
  const pendingWrites: Promise<unknown>[] = [];
  try {
    const result = await new Promise<{ name: string; path: string; root: string | null }>((resolve, reject) => {
      const busboy = Busboy({
        headers: { "content-type": contentType },
        // Browsers send a multipart `filename` as raw UTF-8; busboy's default
        // `defParamCharset` is latin1, which turns a Cyrillic name into mojibake
        // (SUP-1026). RFC 5987 `filename*` values still carry their own charset.
        defParamCharset: "utf8",
        limits: {
          files: 1,
          // One sentinel byte over, as the Files route does: busboy raises
          // `limit` when a part REACHES its fileSize, so a file of exactly the
          // limit would otherwise be refused.
          fileSize: maxBytes + 1,
          fields: MAX_FIELDS,
          fieldSize: MAX_FIELD_BYTES,
          parts: MAX_PARTS,
        },
      });
      let settled = false;
      let fileName = "";
      let destPath = "";
      let rootPath: string | null = null;
      let sawFile = false;
      // A folder drop's two fields. Read only AHEAD of the file part — the
      // composer appends them first — so a field that trails the file cannot
      // re-route bytes that are already being written.
      let relativeSegments: string[] | null = null;
      let batch: string | null = null;
      const writes: Promise<void>[] = [];
      // The file stream currently being written, so an abort can stop it at the
      // source rather than wait for bytes nobody wants any more.
      let activeFileStream: Readable | null = null;
      // Assigned once the request body is adapted, below. Hoisted so the abort
      // helper can reach it: nothing can emit before `pipe`, so it is never
      // still null by the time an abort can fire.
      let nodeStream: Readable | null = null;

      /**
       * The single way this upload fails.
       *
       * Rejecting on its own is not enough, because rejecting stops nothing.
       * Two failures were reproduced against the previous reject-and-hope
       * version:
       *
       *  - `fieldsLimit` ends `field` events but not `file` ones. With the body
       *    split across chunks the way a real connection delivers it, the route
       *    answered 400 and busboy then handed over the file part anyway,
       *    staging a file on the customer's disk that nothing would ever come
       *    back for. It only looked clean under test because a single-chunk
       *    body let the `file` event land before the catch read `written`.
       *  - a source error mid-file (client hung up) left busboy and the file
       *    stream alive, so the write never settled, the awaited cleanup never
       *    returned, and the route answered *nothing at all* — not a slow 500,
       *    a permanent hang.
       *
       * So every limit, parser, file, write and source error comes through
       * here, and it tears down all three stages before rejecting. Destroying
       * the file stream with the error is what makes an in-flight write settle,
       * which is what lets the cleanup unlink the partial file rather than wait
       * on it forever. Idempotent, because the teardown makes other handlers
       * fire in turn.
       */
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        const cause = error instanceof Error ? error : new Error(String(error));
        // The claim is synchronous, the teardown one tick later: busboy emits
        // `limit` from inside its own write loop and dereferences the part it
        // just emitted on right after (busboy 1.6.0, multipart.js:480), so
        // destroying it from within the handler throws inside the parser —
        // an uncaught error with the caller already answered, which is a
        // web-server crash under Node's default rejection handling. Nothing
        // can resolve in the gap, because `settled` is already taken. The
        // files route's upload path carries the same shape for the same reason.
        process.nextTick(() => {
          nodeStream?.unpipe(busboy);
          nodeStream?.destroy();
          activeFileStream?.destroy(cause);
          busboy.destroy();
          reject(error);
        });
      };

      // busboy stops emitting past a limit rather than failing, so a request
      // that trips one would otherwise look like a well-formed short upload.
      busboy.on("filesLimit", () => fail(new BadUpload("Only one file per request")));
      busboy.on("partsLimit", () => fail(new BadUpload("Too many multipart parts")));
      busboy.on("fieldsLimit", () => fail(new BadUpload("Too many form fields")));

      busboy.on("field", (name, value) => {
        if (sawFile || settled) return;
        if (name === "relativePath") {
          relativeSegments = safeRelativePath(value);
          if (!relativeSegments) fail(new BadUpload("Invalid relative path"));
        } else if (name === "batch") {
          if (!CHAT_DROP_BATCH_RE.test(value)) {
            fail(new BadUpload("Invalid batch"));
            return;
          }
          batch = value;
        }
      });

      busboy.on("file", (_field, fileStream, info) => {
        sawFile = true;
        // Registered before the first thing that can reject, so an abort on
        // this part stops it at the source instead of leaving it draining.
        activeFileStream = fileStream as unknown as Readable;
        // A body truncated while this part is open surfaces here rather than on
        // busboy, so the classifier has to run on this path too.
        fileStream.on("error", (err) => fail(asBadUpload(err)));
        if (settled) {
          fileStream.resume();
          return;
        }
        const segments: string[] | null = relativeSegments;
        if (segments && !batch) {
          fail(new BadUpload("A folder upload needs its batch"));
          return;
        }
        // In a folder drop the file's own name is the last segment of its
        // place in the folder; the part's filename is the same name as the
        // browser read it, and is not what decides where it lands. A part that
        // sends no filename at all (busboy still hands an octet-stream part to
        // `file`, with `filename` undefined) is not a file upload, and is
        // refused on either path.
        const leaf = !info.filename ? null : segments ? segments[segments.length - 1] : safeLeafName(info.filename);
        if (!leaf) {
          fail(new BadUpload("Invalid filename"));
          return;
        }
        // Refused BEFORE the write stream is opened, so a document on a harness
        // that cannot read one never lands on the customer's disk at all. The
        // name is the right test for this half: it is what decides whether the
        // agent's own path-in-prompt resolver would ever pick the file up.
        if (!documentsAllowed && !isImageMedia(leaf)) {
          fail(new BadUpload(IMAGE_ONLY_MESSAGE, 415));
          return;
        }
        // Storage name is ours, display name is theirs. Deriving the path from
        // the client filename alone means two uploads called screenshot.png
        // land on the same file, and the second silently rewrites the bytes an
        // earlier chat message already points at — `createWriteStream` opens
        // "w", which truncates. The uuid prefix also makes the exclusive open
        // below a genuine collision check rather than a formality.
        //
        // A folder drop's files keep the names they have: the batch folder is
        // the uuid, and "wx" below still refuses the one collision it can
        // meet, the same relative path sent twice.
        let dest: string | null;
        if (segments && batch) {
          const batchDir = resolveDest(dirReal, batch);
          // A batch id is the composer's own and travels in paths, so a
          // member who learnt someone else's could otherwise stage a file
          // into that folder and have the folder recorded as theirs. An
          // existing batch they do not own is refused.
          if (user && batchDir && fs.existsSync(/* turbopackIgnore: true */ batchDir)) {
            let owned = false;
            try {
              owned = isMediaOwnedBy(user, fs.realpathSync(/* turbopackIgnore: true */ batchDir), dirReal);
            } catch { /* vanished: refused below like any other */ }
            if (!owned) {
              fail(new BadUpload("That folder is already being staged by someone else. Drop it again.", 409, "batch_in_use"));
              return;
            }
          }
          batchDirUsed = batchDir;
          dest = batchDir;
          for (const segment of segments) {
            dest = dest ? resolveDest(dest, segment) : null;
          }
          // The dropped folder is the first segment; a caller that sent a bare
          // name put the file straight into the batch, which is then the folder.
          rootPath = batchDir ? (segments.length > 1 ? resolveDest(batchDir, segments[0]) : batchDir) : null;
          if (dest) {
            try {
              fs.mkdirSync(path.dirname(dest), { recursive: true });
            } catch (err) {
              fail(err);
              return;
            }
            // Recorded in the same tick it was checked and made: a drop's
            // files arrive as concurrent requests, and the next one must find
            // the batch already theirs.
            if (user && batchDir) recordMediaOwner(user, [batchDir]);
          }
        } else {
          dest = resolveDest(dirReal, `${randomUUID()}-${leaf}`);
        }
        if (!dest) {
          fail(new BadUpload("Invalid destination"));
          return;
        }
        fileName = leaf;
        destPath = dest;
        written = dest;
        // busboy raises `limit` and then ends the stream, so the pipeline would
        // otherwise resolve on a truncated file and hand back a path to it.
        fileStream.on("limit", () => fail(tooLarge("File exceeds the size limit")));
        // "wx": never clobber. A path we just generated should not exist, and
        // if it does, something is wrong enough that overwriting is the worst
        // available answer.
        const write = pipeline(fileStream, fs.createWriteStream(dest, { flags: "wx" })).then(() => {});
        writes.push(write);
        pendingWrites.push(write);
        write.catch(fail);
      });

      busboy.on("finish", () => {
        if (!sawFile) {
          fail(new BadUpload("No file part"));
          return;
        }
        void Promise.all(writes)
          .then(() => {
            if (settled) return;
            settled = true;
            resolve({ name: fileName, path: destPath, root: rootPath });
          })
          .catch(fail);
      });
      // Malformed headers and a body that ends early are the caller's mistake,
      // not ours; unclassified they left this route answering 500 for a request
      // no server change could ever make work.
      busboy.on("error", (err) => fail(asBadUpload(err)));

      const source = Readable.fromWeb(req.body as unknown as import("stream/web").ReadableStream);
      nodeStream = source;
      // Total-request guard. Per-file and per-field limits leave the sum
      // unbounded, so count what actually arrives and cut the stream off.
      let receivedBytes = 0;
      source.on("data", (chunk: Buffer) => {
        receivedBytes += chunk.length;
        if (receivedBytes > maxRequestBytes) {
          fail(tooLarge("Request exceeds the size limit"));
        }
      });
      source.on("error", fail);
      source.pipe(busboy);
    });
    // The second half of the gate, and the one a rename cannot pass: a document
    // called `invoice.png` clears the name check above. Run once the bytes are
    // on disk rather than off the stream, so the check reads exactly what was
    // written; a failure throws into the catch below, whose cleanup unlinks the
    // partial file it would otherwise leave behind.
    if (!documentsAllowed && !looksLikeImage(await readHead(result.path))) {
      throw new BadUpload(IMAGE_ONLY_MESSAGE, 415);
    }
    // A dropped folder's files are the owner's own and stay byte for byte.
    if (!result.root && isImageMedia(result.path)) await standUpright(result.path);
    const textPath = documentsAllowed && isOfficeDocumentName(result.path) ? await stageOfficeText(result.path) : undefined;
    // Staged for a ClawBox user other than the owner: theirs, so the media
    // route serves it back to them on an organisation box and to no other
    // member. A dropped folder by its batch, which holds everything of it.
    if (user) recordMediaOwner(user, [result.path, batchDirUsed ?? result.root, textPath]);
    return NextResponse.json({
      ok: true,
      name: result.name,
      path: result.path,
      ...(result.root ? { root: result.root } : {}),
      ...(textPath ? { textPath } : {}),
    });
  } catch (err) {
    // A rejected upload must not leave a partial file behind: the composer
    // would be told nothing, but a later request reusing the name would
    // silently inherit whatever bytes did land.
    // EXCEPT when the exclusive open itself was refused: then the file at that
    // path is the earlier upload of the same relative path, which a chat
    // message may already name, and nothing of this request was written.
    if (written && (err as NodeJS.ErrnoException)?.code !== "EEXIST") {
      await Promise.allSettled(pendingWrites);
      try { await fsp.unlink(written); } catch { /* best effort */ }
    }
    // 400/413 only for input the caller can fix. Anything else is ours —
    // a full disk, a permission problem — and reporting it as a client error
    // sends the user off debugging a request that was fine.
    // The same relative path twice in one batch: "wx" refused to clobber the
    // first copy, which is the caller's doing, not the box's.
    const status = err instanceof BadUpload ? err.status : (err as NodeJS.ErrnoException)?.code === "EEXIST" ? 409 : 500;
    // A refusal with a code is a sentence written for the customer: shown as is.
    if (err instanceof BadUpload && err.code) {
      const limit = err.code === "upload_too_large" && userLimit !== null ? { limitBytes: userLimit } : {};
      return NextResponse.json({ error: err.message, code: err.code, ...limit }, { status });
    }
    return NextResponse.json(
      { error: `Upload failed: ${err instanceof Error ? err.message : String(err)}` },
      { status },
    );
  }
}
