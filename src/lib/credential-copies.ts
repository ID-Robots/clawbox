/**
 * The copies of a credential a harness keeps BESIDE its live config, for the
 * provider sign-out (src/lib/provider-sign-out.ts).
 *
 * Both harnesses keep rotating whole-file copies of the config that holds the
 * keys, and a sign-out that only edits the live file leaves the key in them:
 *
 *  - OpenClaw: `openclaw.json.bak`, `.bak.1` … (one per config write, so the
 *    sign-out's own `config unset`s fill them with the states in between) and
 *    `openclaw.json.last-good`, which the gateway ROLLS BACK TO when a later
 *    config does not validate — a signed-out key coming back on its own.
 *  - Hermes: `backups/config/config.yaml.good.<stamp>` (its last good parses)
 *    and ClawBox's own `config.yaml.bak` (src/lib/hermes-config-yaml.ts).
 *  - OpenClaw's core, beside its auth store: the legacy `auth-profiles.json`
 *    it archives on import (`.migrated-<time>-<id>`, JSON; ClawBox's own
 *    rolled-back sign-in leaves `.failed-<stamp>`), its doctor's database
 *    copies (`<db>.pre-startup-migration-<id>[.scoped].bak`,
 *    `<db>.doctor-cron-<ms>-<id>.bak`), an update's convergence copy
 *    (`<db>.pre-<version>…convergence`) and an update capture's payload —
 *    the databases SQLite ({@link scrubSqliteCopies}; TASK-3457).
 *
 * Only a value the LIVE files no longer hold ({@link stillLive}): one that is
 * still there is another setting's copy of the same string — the owner's
 * voice using the same key, say — and its backups are that setting's too.
 *
 * The value is what is removed, never the file: each copy stays a valid file
 * of its kind (`"apiKey": ""` in JSON, `api_key: ` — null — in YAML), so a
 * roll-back to it still starts, signed out. Only a value of a plain key shape
 * is handled ({@link isScrubbableSecret}): one with a quote, a backslash or a
 * space could be written escaped, and a text replace over it could miss or
 * break the file. Finding a value needs no such shape: a byte scan and a SQL
 * `replace()` with the value bound take any value long enough not to be a
 * word ({@link isSearchableSecret}).
 *
 * SERVER ONLY.
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { openSqlite } from "@/lib/openclaw-session-store";
import path from "@/lib/runtime-path";

/** Long enough that a match is the key and not a word, and nothing a replace could break. */
const SCRUBBABLE = /^[A-Za-z0-9._~+/=-]{8,512}$/;

export function isScrubbableSecret(value: unknown): value is string {
  return typeof value === "string" && SCRUBBABLE.test(value);
}

/** The longest value a scan looks for: its overlap is held between two chunks. */
const SEARCHABLE_MAX = 64 * 1024;

/**
 * Long enough that a match is the value and not a word: what a byte scan or a
 * SQL `replace()` with the value bound can look for. Unlike a text replace
 * ({@link isScrubbableSecret}) nothing is rewritten around it, so neither its
 * characters nor its length up to {@link SEARCHABLE_MAX} matter.
 */
export function isSearchableSecret(value: unknown): value is string {
  return typeof value === "string" && value.length >= 8 && value.length <= SEARCHABLE_MAX;
}

/**
 * The files in `dir` whose NAME `pattern` matches — the harness's own backup
 * names, never a listing of anything else. A folder that is not there holds
 * none; one that cannot be listed is reported, so the read-back can say it
 * could not check.
 */
export async function listCopies(dir: string, pattern: RegExp): Promise<{ files: string[]; unlisted: boolean }> {
  try {
    const names = await fs.readdir(dir);
    return { files: names.filter((name) => pattern.test(name)).sort().map((name) => path.join(dir, name)), unlisted: false };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { files: [], unlisted: false };
    return { files: [], unlisted: true };
  }
}

/**
 * Which of `secrets` one of the live files still holds. A live file that is
 * there and cannot be read holds them all, as far as this can tell: a key is
 * never taken out of a backup on a guess that nothing else uses it.
 */
export async function stillLive(liveFiles: readonly string[], secrets: readonly string[]): Promise<Set<string>> {
  const live = new Set<string>();
  for (const file of liveFiles) {
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      for (const secret of secrets) live.add(secret);
      continue;
    }
    for (const secret of secrets) if (text.includes(secret)) live.add(secret);
  }
  return live;
}

/**
 * Take every one of `secrets` out of each file that holds it, in place:
 * written beside it at 0600 and renamed over it, like every credential file
 * on the box. Never throws; a file it could not rewrite is the read-back's to
 * report.
 */
export async function scrubCopies(files: readonly string[], secrets: readonly string[]): Promise<void> {
  const wanted = secrets.filter(isScrubbableSecret);
  if (wanted.length === 0) return;
  for (const file of files) {
    try {
      // Only a text file: a binary one would not survive the round trip, and
      // what is left in it is the read-back's to report.
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await fs.readFile(file));
      let next = text;
      for (const secret of wanted) next = next.split(secret).join("");
      if (next === text) continue;
      const tmp = `${file}.clawbox-scrub-${process.pid}`;
      await fs.rm(tmp, { force: true });
      await fs.writeFile(tmp, next, { mode: 0o600 });
      await fs.rename(tmp, file);
    } catch (err) {
      console.warn(`[provider-sign-out] could not clear a key from ${path.basename(file)}:`, err instanceof Error ? (err as NodeJS.ErrnoException).code ?? "error" : err);
    }
  }
}

/** `PRAGMA integrity_check` answers exactly "ok". */
function integrityOk(db: DatabaseSync): boolean {
  return (db.prepare("PRAGMA integrity_check").get() as Record<string, unknown> | undefined)?.integrity_check === "ok";
}

const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * Take every one of `secrets` out of SQLite database COPIES that nothing has
 * open — a harness's pre-migration backups, never a live store. A text replace
 * would break the file, so each text cell of a plain table that holds one is
 * rewritten without it (`replace(cell, secret, '')`), and the file is then
 * VACUUMed with `secure_delete` on, so neither the old rows nor the pages they
 * stood in keep it. Only a copy whose `integrity_check` is "ok" is touched, and
 * it is checked again after. Never throws: `unverified` names each copy that
 * could not be opened, failed either check or could not be rewritten — one
 * the read-back cannot call clean, since a value split over an overflow page
 * is invisible to a byte scan.
 */
export async function scrubSqliteCopies(files: readonly string[], secrets: readonly string[]): Promise<{ unverified: string[] }> {
  const wanted = secrets.filter(isSearchableSecret);
  const unverified: string[] = [];
  if (wanted.length === 0) return { unverified };
  for (const file of files) {
    let db: DatabaseSync | null = null;
    try {
      const { holding } = await copiesHolding([file], wanted);
      db = openSqlite(file, false);
      if (!integrityOk(db)) {
        console.warn(`[provider-sign-out] ${path.basename(file)} did not pass its integrity check; left as it is`);
        unverified.push(file);
        continue;
      }
      db.exec("PRAGMA secure_delete = ON");
      let changed = 0;
      // A full-text index's shadow tables (an agent database's `*_fts_content`,
      // `*_fts_data` …) no statement may rewrite (node:sqlite's defensive mode
      // refuses it): each is only read, and one that holds a value cannot be
      // cleared, so the copy is not verified.
      let shadowHolds = false;
      const tables = db.prepare("SELECT name, type FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'shadow') AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string; type: string }>;
      for (const { name: table, type } of tables) {
        for (const { name: column } of db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{ name: string }>) {
          const cell = quoted(column);
          if (type === "shadow") {
            const find = db.prepare(`SELECT 1 FROM ${quoted(table)} WHERE typeof(${cell}) IN ('text', 'blob') AND instr(CAST(${cell} AS BLOB), ?) > 0 LIMIT 1`);
            if (wanted.some((secret) => find.get(Buffer.from(secret, "utf8")) !== undefined)) shadowHolds = true;
            continue;
          }
          const update = db.prepare(`UPDATE ${quoted(table)} SET ${cell} = replace(${cell}, ?, '') WHERE typeof(${cell}) = 'text' AND instr(${cell}, ?) > 0`);
          for (const secret of wanted) changed += Number(update.run(secret, secret).changes);
        }
      }
      if (shadowHolds) {
        console.warn(`[provider-sign-out] ${path.basename(file)} holds the key in a full-text index; left there`);
        unverified.push(file);
      }
      // A value only an old page still holds is found by its bytes.
      if (changed === 0 && holding.length === 0) continue;
      db.exec("VACUUM");
      if (!integrityOk(db)) {
        console.warn(`[provider-sign-out] ${path.basename(file)} did not pass its integrity check after the key was cleared`);
        unverified.push(file);
      }
    } catch (err) {
      // Rotated away between the listing and the open: nothing left to hold.
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") unverified.push(file);
      console.warn(`[provider-sign-out] could not clear a key from ${path.basename(file)}:`, err instanceof Error ? (err as NodeJS.ErrnoException).code ?? "error" : err);
    } finally {
      try {
        db?.close();
      } catch {
        /* closed already */
      }
    }
  }
  return { unverified };
}

/** How much of a file one read takes: a database can be far bigger than one string may be (~512 MB). */
export const SCAN_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * Hand `visit` the file in chunks that overlap by `overlap` bytes, so nothing
 * that long is missed at a boundary; stop early when it answers true.
 */
async function scanChunks(file: string, overlap: number, visit: (view: Buffer) => boolean): Promise<boolean> {
  const buffer = Buffer.alloc(SCAN_CHUNK_BYTES + overlap);
  const handle = await fs.open(file, "r");
  try {
    let kept = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, kept, SCAN_CHUNK_BYTES, null);
      const filled = kept + bytesRead;
      if (visit(buffer.subarray(0, filled))) return true;
      if (bytesRead === 0) return false;
      kept = Math.min(overlap, filled);
      buffer.copy(buffer, 0, filled - kept, filled);
    }
  } finally {
    await handle.close();
  }
}

/** Does `file` hold one of `needles` — outside every place one of `around` stands, when any is given? */
async function fileHolds(file: string, needles: readonly Buffer[], around: readonly Buffer[]): Promise<boolean> {
  if (around.length === 0) {
    return scanChunks(file, Math.max(...needles.map((needle) => needle.length)) - 1, (view) => needles.some((needle) => view.includes(needle)));
  }
  // Where each needle and each surrounding value starts in the file: the chunks
  // overlap by the longest, so each is seen whole in one of them.
  const all = [...needles, ...around];
  const overlap = Math.max(...all.map((needle) => needle.length)) - 1;
  const starts = all.map(() => new Set<number>());
  let offset = 0;
  await scanChunks(file, overlap, (view) => {
    all.forEach((needle, i) => {
      for (let at = view.indexOf(needle); at >= 0; at = view.indexOf(needle, at + 1)) starts[i].add(offset + at);
    });
    offset += view.length - Math.min(overlap, view.length);
    return false;
  });
  const covered = (at: number, length: number) => around.some((value, j) =>
    [...starts[needles.length + j]].some((from) => from <= at && at + length <= from + value.length));
  return needles.some((needle, i) => [...starts[i]].some((at) => !covered(at, needle.length)));
}

/**
 * Which of `files` still hold one of `secrets`, and which could not be read to
 * say. One found only inside one of `around` (a live value that holds it) is
 * not held there.
 */
export async function copiesHolding(
  files: readonly string[],
  secrets: readonly string[],
  around: readonly string[] = [],
): Promise<{ holding: string[]; unreadable: string[] }> {
  const wanted = secrets.filter(isSearchableSecret);
  const holding: string[] = [];
  const unreadable: string[] = [];
  if (wanted.length === 0) return { holding, unreadable };
  const needles = wanted.map((secret) => Buffer.from(secret, "utf8"));
  const arounds = around.filter(isSearchableSecret).map((value) => Buffer.from(value, "utf8"));
  for (const file of files) {
    try {
      if (await fileHolds(file, needles, arounds)) holding.push(file);
    } catch (err) {
      // Rotated away between the listing and the read: nothing left to hold.
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") unreadable.push(file);
    }
  }
  return { holding, unreadable };
}

/**
 * What a later sign-out may keep of a removed value to find its copies again,
 * after the live stores have forgotten it: its first characters (the public
 * prefix of every key shape here — `sk-ant-o`, `sk-or-v1`, a JWT's `eyJhbGci`),
 * its length in bytes and its digest. Never the value: only one whose hidden
 * rest is too long to be guessed from the digest has one ({@link canFingerprint}).
 */
export interface CopyFingerprint {
  head: string;
  bytes: number;
  sha256: string;
}

const FINGERPRINT_HEAD = 8;
/** The bytes a fingerprint never shows: 24 of them, beyond any search of its digest. */
const FINGERPRINT_HIDDEN = 24;

const sha256Hex = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/**
 * Long enough that its fingerprint gives nothing of it away: every key shape
 * here is. Never one with a backslash — a JSON-escaped form is longer than the
 * value it hides.
 */
export function canFingerprint(value: string): boolean {
  return !value.includes("\\") && Buffer.byteLength(value, "utf8") >= FINGERPRINT_HEAD + FINGERPRINT_HIDDEN;
}

/** Only for a value {@link canFingerprint} accepts. */
export function copyFingerprint(value: string): CopyFingerprint {
  const bytes = Buffer.from(value, "utf8");
  // Its first bytes, one character each (latin1): never half a character.
  return { head: bytes.subarray(0, FINGERPRINT_HEAD).toString("latin1"), bytes: bytes.length, sha256: sha256Hex(bytes) };
}

/** A fingerprint as {@link copyFingerprint} makes one — anything else read back from disk is dropped. */
export function isCopyFingerprint(value: unknown): value is CopyFingerprint {
  const f = value as CopyFingerprint | null;
  return !!f && typeof f === "object" && typeof f.head === "string" && f.head.length === FINGERPRINT_HEAD
    && Number.isInteger(f.bytes) && f.bytes >= FINGERPRINT_HEAD + FINGERPRINT_HIDDEN && f.bytes <= SEARCHABLE_MAX * 4
    && typeof f.sha256 === "string" && /^[0-9a-f]{64}$/.test(f.sha256);
}

/**
 * The values behind `fingerprints` that `files` still hold, read back out of
 * the copies themselves — each candidate found by its head and proven by its
 * digest — and the files that could not be read to say. Never throws.
 */
export async function valuesByFingerprint(
  files: readonly string[],
  fingerprints: readonly CopyFingerprint[],
): Promise<{ values: string[]; holding: string[]; unreadable: string[] }> {
  const found = new Map<string, string>();
  const holding: string[] = [];
  const unreadable: string[] = [];
  if (fingerprints.length === 0) return { values: [], holding, unreadable };
  const overlap = Math.max(...fingerprints.map((f) => f.bytes)) - 1;
  for (const file of files) {
    let held = false;
    try {
      await scanChunks(file, overlap, (view) => {
        for (const f of fingerprints) {
          const head = Buffer.from(f.head, "latin1");
          for (let at = view.indexOf(head); at >= 0 && at + f.bytes <= view.length; at = view.indexOf(head, at + 1)) {
            const candidate = view.subarray(at, at + f.bytes);
            if (sha256Hex(candidate) !== f.sha256) continue;
            found.set(f.sha256, candidate.toString("utf8"));
            held = true;
            break;
          }
        }
        return false;
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") unreadable.push(file);
    }
    if (held) holding.push(file);
  }
  return { values: [...found.values()], holding, unreadable };
}

/**
 * Which of the SQLite database COPIES in `files` are proven to hold none of
 * the values behind `fingerprints` — an earlier sign-out's, whose values the
 * live stores have forgotten, kept for a copy it could not verify clean. Every
 * cell is read through SQLite, so a value split over overflow pages is seen
 * where a byte scan is blind; the copy is then VACUUMed with `secure_delete`
 * on, so no freed page keeps one, and must pass `integrity_check` before and
 * after. One that holds a value, is not UTF-8, or could not be opened, read
 * or checked is not proven. Never throws.
 */
export async function sqliteCopiesWithout(files: readonly string[], fingerprints: readonly CopyFingerprint[]): Promise<string[]> {
  const proven: string[] = [];
  const heads = [...new Set(fingerprints.map((f) => f.head))].map((head) => Buffer.from(head, "latin1"));
  for (const file of files) {
    let db: DatabaseSync | null = null;
    try {
      // Never created by the open: one that is gone is not proven here.
      await fs.stat(file);
      db = openSqlite(file, false);
      if ((db.prepare("PRAGMA encoding").get() as { encoding?: string } | undefined)?.encoding !== "UTF-8" || !integrityOk(db)) continue;
      let held = false;
      const tables = heads.length === 0 ? [] : db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'shadow') AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
      for (const { name: table } of tables) {
        for (const { name: column } of db.prepare("SELECT name FROM pragma_table_xinfo(?)").all(table) as Array<{ name: string }>) {
          const cell = quoted(column);
          const any = heads.map(() => `instr(CAST(${cell} AS BLOB), ?) > 0`).join(" OR ");
          const find = db.prepare(`SELECT CAST(${cell} AS BLOB) AS v FROM ${quoted(table)} WHERE typeof(${cell}) IN ('text', 'blob') AND (${any})`);
          for (const { v } of find.iterate(...heads) as Iterable<{ v: Uint8Array }>) {
            const bytes = Buffer.from(v);
            held = fingerprints.some((f) => {
              for (let at = bytes.indexOf(f.head, 0, "latin1"); at >= 0 && at + f.bytes <= bytes.length; at = bytes.indexOf(f.head, at + 1, "latin1")) {
                if (sha256Hex(bytes.subarray(at, at + f.bytes)) === f.sha256) return true;
              }
              return false;
            });
            if (held) break;
          }
          if (held) break;
        }
        if (held) break;
      }
      if (held) continue;
      db.exec("PRAGMA secure_delete = ON");
      db.exec("VACUUM");
      if (integrityOk(db)) proven.push(file);
    } catch (err) {
      console.warn(`[provider-sign-out] could not check ${path.basename(file)} for an earlier sign-out's key:`, err instanceof Error ? (err as NodeJS.ErrnoException).code ?? "error" : err);
    } finally {
      try {
        db?.close();
      } catch {
        /* closed already */
      }
    }
  }
  return proven;
}
