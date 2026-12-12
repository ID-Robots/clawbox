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
 * break the file.
 *
 * SERVER ONLY.
 */

import fs from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { openSqlite } from "@/lib/openclaw-session-store";
import path from "@/lib/runtime-path";

/** Long enough that a match is the key and not a word, and nothing a replace could break. */
const SCRUBBABLE = /^[A-Za-z0-9._~+/=-]{8,512}$/;

export function isScrubbableSecret(value: unknown): value is string {
  return typeof value === "string" && SCRUBBABLE.test(value);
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
 * it is checked again after. Never throws; what it could not clear is the
 * read-back's to report.
 */
export async function scrubSqliteCopies(files: readonly string[], secrets: readonly string[]): Promise<void> {
  const wanted = secrets.filter(isScrubbableSecret);
  if (wanted.length === 0) return;
  for (const file of files) {
    let db: DatabaseSync | null = null;
    try {
      const { holding } = await copiesHolding([file], wanted);
      db = openSqlite(file, false);
      if (!integrityOk(db)) {
        console.warn(`[provider-sign-out] ${path.basename(file)} did not pass its integrity check; left as it is`);
        continue;
      }
      db.exec("PRAGMA secure_delete = ON");
      let changed = 0;
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%'").all() as Array<{ name: string }>;
      for (const { name: table } of tables) {
        for (const { name: column } of db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{ name: string }>) {
          const cell = quoted(column);
          const update = db.prepare(`UPDATE ${quoted(table)} SET ${cell} = replace(${cell}, ?, '') WHERE typeof(${cell}) = 'text' AND instr(${cell}, ?) > 0`);
          for (const secret of wanted) changed += Number(update.run(secret, secret).changes);
        }
      }
      // A value only an old page still holds is found by its bytes.
      if (changed === 0 && holding.length === 0) continue;
      db.exec("VACUUM");
      if (!integrityOk(db)) console.warn(`[provider-sign-out] ${path.basename(file)} did not pass its integrity check after the key was cleared`);
    } catch (err) {
      console.warn(`[provider-sign-out] could not clear a key from ${path.basename(file)}:`, err instanceof Error ? (err as NodeJS.ErrnoException).code ?? "error" : err);
    } finally {
      try {
        db?.close();
      } catch {
        /* closed already */
      }
    }
  }
}

/** How much of a file one read takes: a database can be far bigger than one string may be (~512 MB). */
export const SCAN_CHUNK_BYTES = 8 * 1024 * 1024;

/** Does `file` hold one of `needles`? Read in chunks that overlap by the longest needle, so none is missed at a boundary. */
async function fileHolds(file: string, needles: readonly Buffer[]): Promise<boolean> {
  const overlap = Math.max(...needles.map((needle) => needle.length)) - 1;
  const buffer = Buffer.alloc(SCAN_CHUNK_BYTES + overlap);
  const handle = await fs.open(file, "r");
  try {
    let kept = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, kept, SCAN_CHUNK_BYTES, null);
      const filled = kept + bytesRead;
      const view = buffer.subarray(0, filled);
      if (needles.some((needle) => view.includes(needle))) return true;
      if (bytesRead === 0) return false;
      kept = Math.min(overlap, filled);
      buffer.copy(buffer, 0, filled - kept, filled);
    }
  } finally {
    await handle.close();
  }
}

/** Which of `files` still hold one of `secrets`, and which could not be read to say. */
export async function copiesHolding(
  files: readonly string[],
  secrets: readonly string[],
): Promise<{ holding: string[]; unreadable: string[] }> {
  const wanted = secrets.filter(isScrubbableSecret);
  const holding: string[] = [];
  const unreadable: string[] = [];
  if (wanted.length === 0) return { holding, unreadable };
  const needles = wanted.map((secret) => Buffer.from(secret, "utf8"));
  for (const file of files) {
    try {
      if (await fileHolds(file, needles)) holding.push(file);
    } catch (err) {
      // Rotated away between the listing and the read: nothing left to hold.
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") unreadable.push(file);
    }
  }
  return { holding, unreadable };
}
