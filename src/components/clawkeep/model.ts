import { inClawBoxApp } from "@/lib/clawbox-app";
import { isBackupRunning } from "@/lib/clawkeep-protection";
import { saidBy } from "@/lib/failure-words";
import { formatBytesApart } from "@/lib/format-bytes";
import { formatBytes } from "../clawkeep-ui";

/** What the box says about its backups, and the owner's words for it: no drawing here. */

/**
 * Is anything still missing before a backup can run?
 *
 * Reads the server's answer when it gave one, and otherwise falls back to the
 * pre-Hermes meaning of the status object — "the openclaw CLI is on PATH" —
 * so a browser holding a cached bundle against an older server still gates the
 * button the way that server intends, rather than enabling it on a box that
 * cannot archive.
 */
export function archiverReady(status: ClawKeepStatus): boolean {
  return status.archiverReady ?? status.openclawInstalled;
}

export type ScheduleFrequency = "daily" | "weekly";
export interface ClawKeepSchedule {
  enabled: boolean;
  frequency: ScheduleFrequency;
  timeOfDay: string;
  weekday: number;
  /** Auto-cleanup window: keep the newest N unlocked snapshots. 0 disables. */
  retentionKeepLast: number;
}
export interface ClawKeepStatus {
  paired: boolean;
  /** False until the owner has been through the setup wizard. Optional so a
   *  status from an older server still renders the dashboard. */
  setupComplete?: boolean;
  configured: boolean;
  server: string;
  lastBackupAtMs: number;
  lastHeartbeatAtMs: number;
  lastHeartbeatStatus: string;
  currentStep: string;
  currentStepAtMs: number;
  cloudBytes: number;
  snapshotCount: number;
  uploadBytesTotal: number;
  uploadBytesDone: number;
  uploadStartedAtMs: number;
  openclawInstalled: boolean;
  daemonInstalled: boolean;
  /** Which agent this box archives — decides the wording throughout. */
  agent?: "openclaw" | "hermes";
  /** Everything the archiver needs is present. On OpenClaw that means the
   *  `openclaw` CLI; on Hermes the archiver is inside the daemon, so there is
   *  nothing extra to install. Optional so a status from an older server
   *  (which had neither field) still renders. */
  archiverReady?: boolean;
  /** A snapshot from this box carries provider keys. Drives the warning that
   *  a backup is a credential. */
  backupContainsCredentials?: boolean;
  schedule: ClawKeepSchedule;
  nextRunAtMs: number;
  /** When auto-backup was last armed or tightened. Optional so a status from
   *  an older server still renders; see deriveProtection() for what it guards. */
  scheduleArmedAtMs?: number;
  /** Auto-backup was switched off while the account was full, and the box
   *  switches it back on by itself once backups can run again. 0 or absent
   *  for any other "off", and from older servers. */
  scheduleQuotaHoldSinceMs?: number;
  /** True when the device has a stored backup-encryption passphrase. The
   * "Run a backup now" button is gated on this; without it the runner
   * refuses to run since unencrypted backups would leak to the operator. */
  encryptionConfigured: boolean;
  /** The box's own backup archives the last archive build left out, and
   *  their size. Optional, like every field an older server did not send. */
  leftOutCount?: number;
  leftOutBytes?: number;
  /** Snapshot-sized archive files the last archive still carried: the five
   *  largest named, all of them counted. */
  largeArchives?: { path: string; bytes: number }[];
  largeArchiveCount?: number;
  largeArchiveBytes?: number;
  /** Symbolic links the last archive build skipped — pointing outside the
   *  backed-up folders, or at nothing — the first twenty named, all counted. */
  skippedLinks?: SkippedLink[];
  skippedLinkCount?: number;
  /** Why the last run would not upload, with the sizes it decided on; null or
   *  absent (older servers) when it was not refused before the upload. */
  lastRefusal?: BackupRefusal | null;
}

/** One symbolic link a backup did not carry: where it is, and its text. */
export interface SkippedLink {
  path: string;
  target: string;
}

/** A backup the daemon would not upload: the account cannot hold it, or its
 *  usage could not be counted. Exact byte counts — `refusalText` formats them. */
export interface BackupRefusal {
  kind: "quota_full" | "usage_unverified";
  neededBytes: number;
  usedBytes: number;
  quotaBytes: number;
}

/** A refusal as it arrives in a JSON body, or null for anything else — an
 *  older server sends none, and a kind this build has no words for is not
 *  shown as one it does. */
export function readRefusal(value: unknown): BackupRefusal | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (raw.kind !== "quota_full" && raw.kind !== "usage_unverified") return null;
  const bytes = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);
  return {
    kind: raw.kind,
    neededBytes: bytes(raw.neededBytes),
    usedBytes: bytes(raw.usedBytes),
    quotaBytes: bytes(raw.quotaBytes),
  };
}

export const failureText = (e: unknown, t: Translate): string => {
  const said = saidBy(e, t("ck.silent"));
  // The box's own English for a full account names a bigger plan; the Android app does not.
  return inClawBoxApp() && /upgrade the plan/i.test(said) ? t("inApp.backupNoSpace") : said;
};

export type Translate = (key: string, params?: Record<string, string | number>) => string;

/**
 * Why a backup was not uploaded, in the owner's language and in sizes a person
 * reads — "needs 1.2 GB, only 300 MB of 5.0 GB free", never a byte count.
 *
 * Two sentences for a backup that does not fit, because the remedy differs: an
 * archive larger than the whole plan cannot be made room for by deleting
 * snapshots, and telling the owner to delete some would cost them backups for
 * nothing.
 */
export function refusalText(refusal: BackupRefusal, t: Translate, locale = "en"): string {
  if (refusal.kind === "usage_unverified") return t("clawkeep.error.usageUnverified");
  // The two figures a sentence compares are printed apart: a backup that
  // misses by a little must not read "needs 1.2 GB, but only 1.2 GB is free".
  if (refusal.neededBytes > refusal.quotaBytes) {
    const [needed, quota] = formatBytesApart(refusal.neededBytes, refusal.quotaBytes, locale);
    return t(inClawBoxApp() ? "inApp.backupTooLarge" : "clawkeep.error.largerThanPlan", { needed, quota });
  }
  const [needed, free] = formatBytesApart(
    refusal.neededBytes,
    Math.max(0, refusal.quotaBytes - refusal.usedBytes),
    locale,
  );
  return t(inClawBoxApp() ? "inApp.backupNoRoomFor" : "clawkeep.error.noRoomFor", { needed, free, quota: formatBytes(refusal.quotaBytes, locale) });
}

// Map the daemon's phase id to an i18n key for the progress panel.
// Keys must match clawkeep/clawkeep/runner.py: STEP_* constants — keep in
// lockstep when adding/renaming phases. The values resolve to translated
// labels at render time via t().
export const STEP_LABEL_KEYS: Record<string, string> = {
  starting: "clawkeep.step.starting",
  archiving: "clawkeep.step.archiving",
  encrypting: "clawkeep.step.encrypting",
  uploading: "clawkeep.step.uploading",
  "checking-stats": "clawkeep.step.checkingStats",
};

// Show a "Looks stuck?" reset button after this much wall-clock time on
// the same heartbeat. Tighter than STALE_RUNNING_MS so the user has a
// recovery path *before* the panel auto-hides.
export const RESET_HINT_AFTER_MS = 6 * 60 * 1000;

export interface CloudSnapshot {
  name: string;
  size_bytes: number;
  last_modified_ms: number;
  /** Human label from the manifest; null/absent = unnamed. */
  label?: string | null;
  /** Protected flag — locked snapshots can't be deleted or auto-pruned. */
  locked?: boolean;
}

export interface RestoreResponse {
  ok: true;
  archive: string;
  archiveBytes: number;
  assets: { kind: string; targetPath: string; backupPath: string | null; bytesRestored: number }[];
  /** Restarts that could NOT be taken — the owner has to act. */
  restartErrors: string[];
  /**
   * Restarts that WERE taken and have not finished. Absent from older servers,
   * which folded these into `restartErrors` and told the owner to run
   * `systemctl restart` over a service that was already restarting.
   */
  restartPending?: string[];
  /** Members the daemon could not recreate. Absent from older servers. */
  skippedMembers?: string[];
  /** Symbolic links the BACKUP skipped, so this snapshot never carried them.
   *  Absent from older servers. */
  skippedLinks?: SkippedLink[];
  skippedLinkCount?: number;
}


export interface PairPollResponse {
  status: "pending" | "configuring" | "complete" | "error";
  error?: string;
}

/**
 * The owner-facing sentence for a failed backup, in the owner's own language.
 *
 * The route classifies `clawkeepd`'s `EXIT_*` taxonomy into a stable `code`
 * (TASK-672); this is the one place that turns a code into words. Several codes
 * share a sentence on purpose — "the archive could not be built" and "openssl
 * refused" are the same fact to the person looking at the panel, and inventing
 * a distinct line per exit code in ten languages would say less, not more. The
 * server's English sentence is the fallback, for a code from a newer build.
 */
export function backupErrorText(
  code: string | undefined,
  serverSentence: string | undefined,
  t: Translate,
  refusal: BackupRefusal | null = null,
  locale = "en",
): string {
  switch (code) {
    case "quota_full":
      // The daemon's own check knows what THIS backup needs and says so; the
      // portal refusing credentials for a full account knows only "full".
      return refusal?.kind === "quota_full"
        ? refusalText(refusal, t, locale)
        : t(inClawBoxApp() ? "inApp.backupNoSpace" : "clawkeep.error.outOfSpace");
    case "usage_unverified":
      // Not "could not reach ClawKeep": the portal may be fine. The usage could
      // not be counted, so nothing was uploaded.
      return t("clawkeep.error.usageUnverified");
    case "already_running":
      // Not a failure — the scheduled run, or an earlier click, is in flight.
      return t("clawkeep.error.alreadyRunning");
    case "tier_limit":
      // A different remedy from "out of space": the account has room, the plan
      // does not cover this backup.
      return t("clawkeep.error.planLimit");
    case "pairing_revoked":
      return t("clawkeep.error.pairingRejected");
    case "token_unreadable":
      return t("clawkeep.error.pairingFile");
    case "offline":
    case "timed_out":
    case "portal_error":
      return t("clawkeep.error.cannotReach");
    // TASK-1000: three archive failures with a remedy of their own — wait for
    // the next slot, get the database repaired, fix the named path.
    case "archive_busy":
      return t("clawkeep.error.filesChanging");
    case "database_damaged":
      return t("clawkeep.error.databaseDamaged");
    case "archive_conflict":
      return t("clawkeep.error.archiveConflict");
    case "backup_failed":
    case "archive_failed":
    case "upload_failed":
    case "encryption_failed":
    case "config_error":
    case "daemon_missing":
      return t("clawkeep.error.didNotFinish");
    default:
      // `not_paired` keeps the server's sentence: it is the one failure the
      // panel already had words for, and its own card says the same thing.
      return serverSentence || t("clawkeep.error.didNotFinish");
  }
}

/**
 * A backup that WORKED. Since TASK-672 a failed run is a non-2xx carrying one
 * owner-facing sentence and a stable `code`, so `jsonOrError` throws it into
 * the page's error banner — the same place every other ClawKeep failure lands
 * — instead of this card rendering `ok:false` over the daemon's raw log line.
 */
export interface BackupResponse {
  ok: true;
  exitCode: number;
  stdoutTail: string;
  stderrTail: string;
}

export function agentLabelFor(agent: ClawKeepStatus["agent"]): string {
  return agent === "hermes" ? "Hermes" : "OpenClaw";
}

/** What PUT /setup-api/clawkeep/schedule answers with. `scheduleArmedAtMs` is
 *  load-bearing — the shield reads it — so it is declared, not assumed. */
export interface ScheduleSaveResponse {
  schedule: ClawKeepSchedule;
  nextRunAtMs: number;
  scheduleArmedAtMs: number;
  /** Optional: an older server does not send it. */
  scheduleQuotaHoldSinceMs?: number;
}

export function sameSchedule(a: ClawKeepSchedule, b: ClawKeepSchedule): boolean {
  return a.enabled === b.enabled && a.frequency === b.frequency
    && a.timeOfDay === b.timeOfDay && a.weekday === b.weekday
    && a.retentionKeepLast === b.retentionKeepLast;
}

/** The unit named by the first restart entry (`"<unit>: <detail>"`), so the
 *  remedy — or the "still coming back" line — names the one that is actually
 *  involved rather than a guess that is wrong on half the fleet. Falls back to
 *  the OpenClaw unit only when the string is not in the expected shape. */
export function restartUnit(entries: string[]): string {
  const unit = entries[0]?.split(":")[0]?.trim();
  return unit && unit.length > 0 ? unit : "clawbox-gateway.service";
}

/**
 * The day and the hour in a copy's file name: `2026-04-29T09-37-13.020Z-…`, and
 * `2026-09-04T10-35-23.004+00-00-…`, the form the box writes. The second was
 * not known here, so an owner saw the whole file name in place of the day.
 * Null for any other name, which is then shown as it is.
 */
export function parseSnapshotName(name: string, locale?: string): { date: string; time: string; raw: string } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})(?:\.\d+)?(?:Z|\+00-00)-/.exec(name);
  if (!m) return null;
  const [, y, mo, d, h, min] = m;
  const dt = new Date(Date.UTC(+y, +mo - 1, +d, +h, +min));
  if (Number.isNaN(dt.getTime())) return null;
  return {
    date: dt.toLocaleDateString(locale, { weekday: "short", month: "short", day: "numeric" }),
    time: dt.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }),
    raw: name,
  };
}
/** What a copy is called: its own name, or its day, or (a name nobody knows how to read) the file's. */
export function copyTitle(copy: Pick<CloudSnapshot, "name" | "label">, locale?: string): string {
  const stamp = parseSnapshotName(copy.name, locale);
  return copy.label?.trim() || (stamp ? `${stamp.date} · ${stamp.time}` : copy.name);
}

/** The one install command this card may print — see the note in SystemCard. */
export const OPENCLAW_INSTALL_COMMAND = "sudo bash ~/clawbox/install.sh --step openclaw_install";

/**
 * What the box is doing with the copies. A run that goes on without this window
 * is just as busy: `busy` only knows the press that was made here, before the
 * box has said "running".
 */
export function workingOn(busy: string, status: ClawKeepStatus, nowMs: number): "backup" | "restore" | null {
  return busy === "restore" ? "restore" : busy === "backup" || isBackupRunning(status, nowMs) ? "backup" : null;
}
