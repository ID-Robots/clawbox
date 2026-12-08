"""One backup run: mint creds → openclaw backup → s3 upload → stats → heartbeat.

Section 8 of clawkeep-plan.md drives this. The daemon module wires it up
to the systemd timer and exits with the appropriate code so systemd can
schedule the next run.

"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import re
import shutil
import stat
import tempfile
import threading
import time
from pathlib import Path

from . import agent, api, backup_guard, crypto, openclaw, passphrase, s3, state, token
from .api import ApiError
from .config import Config

log = logging.getLogger(__name__)

# Auto-cleanup retention default: keep the newest N unlocked snapshots after
# each successful backup. Locked snapshots are always kept and never counted
# against N. 0 (or negative) disables retention entirely. The user-facing
# value is persisted by the TS bridge into schedule.json as
# `retentionKeepLast`; we read it there so the device and UI stay in sync.
DEFAULT_RETENTION_KEEP_LAST = 10

# Exit codes — surfaceable to systemd via daemon.py.
EXIT_OK = 0
EXIT_BACKUP_FAILED = 1
EXIT_QUOTA_FULL = 2
EXIT_AUTH_REVOKED = 3
EXIT_TIER = 4
EXIT_SERVER = 5
EXIT_NETWORK = 6
EXIT_OPENCLAW = 7   # building the archive failed (either edition's backend)
EXIT_UPLOAD = 8     # S3 PUT failed
EXIT_NEED_PASSPHRASE = 9  # encryption is mandatory but no passphrase set on device
EXIT_ENCRYPTION_FAILED = 10  # openssl enc returned non-zero (corrupt openssl, disk full, …)
# Three archive failures with a remedy of their own, split out of EXIT_OPENCLAW
# (`openclaw.Failure.kind`) so the bridge can say which one it was.
EXIT_ARCHIVE_BUSY = 11        # files kept changing through every bounded rebuild
EXIT_ARCHIVE_DB_DAMAGED = 12  # a database failed the integrity gate; left untouched
EXIT_ARCHIVE_CONFLICT = 13    # two sources claim one archive path, or a link out of it
# Not a failed backup: another run on this box holds the run lock, so this one
# left before it read or wrote anything. Its own code, because "it did not
# work" (1) is also what a crash answers and the bridge must tell them apart.
EXIT_ALREADY_RUNNING = 14
EXIT_UNKNOWN = 99

# Backup phase identifiers — kept in lockstep with `STEP_LABELS` in
# src/components/ClawKeepApp.tsx. The strings are persisted to state.json
# and read by the UI, so renaming requires a coordinated TS-side change.
STEP_STARTING = "starting"
STEP_ARCHIVING = "archiving"
STEP_ENCRYPTING = "encrypting"
STEP_UPLOADING = "uploading"
STEP_CHECKING_STATS = "checking-stats"

ARCHIVE_RACE_ATTEMPTS = 4
ARCHIVE_RACE_DELAYS = (1.0, 5.0, 15.0)

#: The lock one whole backup run holds, in the device data dir. Not
#: `backup_guard.LOCK_NAME`: that one covers the archive build alone and is
#: waited for; this one covers the run from its first state write to its last
#: and is never waited for.
RUN_LOCK_NAME = "backup-run.lock"

# The listing the admission check decides on is tried this many times, this
# far apart, before the run fails closed. By then the box has spent minutes to
# hours building and encrypting the archive, so one failed LIST must not throw
# that away; botocore's own retries (`s3.LIST_MAX_ATTEMPTS`) already sit inside
# each attempt, so three spaced attempts ride out a link that drops for a
# moment without holding a broken run open for long (ADMISSION_LIST_DEADLINE).
ADMISSION_LIST_ATTEMPTS = 3
ADMISSION_LIST_DELAYS = (5.0, 30.0)

# A store that takes the connection and never answers a LIST must not hold the
# run — and with it the run lock, so every "Back up now" and scheduled slot —
# for long: one such LIST used to cost botocore's retries about 19 minutes, and
# a run asked four times. So a usage recount may take this long, and the
# admission check this long in all, its attempts and the waits between them,
# before the listing counts as failed. Both leave room for one full
# `s3.READ_TIMEOUT`, so a slow store that does answer is still counted.
USAGE_RECOUNT_DEADLINE = 150.0
ADMISSION_LIST_DEADLINE = 240.0


def _create_archive_with_race_retry(cfg: Config, staging: Path) -> openclaw.Archive:
    """Rebuild the archive when the tree changed under the walk — bounded.

    A live agent keeps writing while the archiver reads: sessions rotate and
    prune their transcripts, lock files come and go, a database is replaced
    between discovery and snapshot. The archiver reports that as ENOENT on a
    path it had just listed, or with its own "retry backup" sentences
    (`openclaw.Failure.transient`), and a fresh walk is safe. Any path, not a
    list of suffixes: the box that failed every night was failing on a file no
    suffix list had named yet. Configuration, permission, disk, integrity and
    timeout errors still fail at once, and a race that outlasts every attempt
    ends the run as EXIT_ARCHIVE_BUSY — it is the next slot's to try again, not
    a fault anyone has to fix.
    """
    for attempt in range(ARCHIVE_RACE_ATTEMPTS):
        try:
            return agent.create_archive(cfg, output_dir=staging)
        except agent.ARCHIVE_ERRORS as exc:
            failure = openclaw.failure_of(exc)
            if not failure.transient or attempt + 1 >= ARCHIVE_RACE_ATTEMPTS:
                raise
            delay = ARCHIVE_RACE_DELAYS[attempt]
            log.warning(
                "the tree changed while the archive was being built (%s); rebuilding it "
                "(%d/%d) in %.0fs: %s",
                ", ".join(failure.paths) or "a file the archiver had listed",
                attempt + 1,
                ARCHIVE_RACE_ATTEMPTS,
                delay,
                exc,
            )
            time.sleep(delay)

    raise AssertionError("archive retry loop exhausted")


def _archive_exit_code(exc: BaseException) -> int:
    """The exit code for an archive build that failed for good."""
    failure = openclaw.failure_of(exc)
    if failure.transient:
        return EXIT_ARCHIVE_BUSY
    if failure.kind == openclaw.FAILURE_SQLITE:
        return EXIT_ARCHIVE_DB_DAMAGED
    if failure.kind in (openclaw.FAILURE_SYMLINK, openclaw.FAILURE_DUPLICATE):
        return EXIT_ARCHIVE_CONFLICT
    return EXIT_OPENCLAW


def _skipped_record(archive: openclaw.Archive) -> dict[str, object]:
    """What a snapshot's sidecar-manifest record says about the symbolic links
    it does not carry, so a restore can name them. The count is in the clear;
    the links are SEALED with the backup passphrase, because they are file
    names and the manifest is plaintext in the bucket — the portal operator
    reads neither a snapshot nor what it left out. Best effort: a seal that
    fails costs the names, never the count or the backup."""
    if not archive.skipped_link_count:
        return {}
    record: dict[str, object] = {s3.RECORD_SKIPPED_LINK_COUNT: archive.skipped_link_count}
    listed = [{"path": path, "target": target} for path, target in archive.skipped_links]
    try:
        record[s3.RECORD_SKIPPED_LINKS] = crypto.seal_text(
            json.dumps(listed), password_file=passphrase.default_passphrase_path(),
        )
    except (crypto.CryptoError, OSError) as e:
        log.warning("could not seal the skipped links into the snapshot's record: %s", e)
    return record


def _heartbeat_safe(server: str, token: str, **kwargs: object) -> bool:
    """Section 9: don't retry heartbeat aggressively. Log + move on.

    Returns True on success, False if the call failed. Callers that persist
    last_heartbeat_* fields use the result to avoid stamping "ok" onto state
    when the portal never actually saw the heartbeat.
    """
    try:
        api.heartbeat(server, token, **kwargs)  # type: ignore[arg-type]
        return True
    except ApiError as e:
        log.warning("heartbeat failed (status=%s, kind=%s): %s", kwargs.get("status"), e.kind, e)
        return False


def _retry_credentials(server: str, token: str, attempts: int = 3) -> api.Credentials:
    """Mint creds with exponential backoff for transient (network/server) errors.

    Auth/quota/tier errors are NOT retried — they need user action.
    Backoff: 1s, 5s, 30s (matches section 10).
    """
    delays = [1.0, 5.0, 30.0]
    last: ApiError | None = None
    for i in range(attempts):
        try:
            return api.mint_credentials(server, token)
        except ApiError as e:
            last = e
            if e.kind in ("auth", "quota_full", "tier"):
                raise
            if i + 1 < attempts:
                time.sleep(delays[min(i, len(delays) - 1)])
            log.warning("credentials attempt %d/%d failed (%s): %s", i + 1, attempts, e.kind, e)
    assert last is not None
    raise last


def _note_credentials(st: state.State, refused: str | None) -> None:
    """Record on `st` whether the portal is refusing credentials for quota.

    `refused` is the `ApiError.kind` of a refused mint, or None when the mint
    succeeded. Only quota is tracked: a quota refusal is the one that clears on
    its own (a counter corrected, a snapshot deleted in the portal), and the
    bridge re-arms a schedule that was switched off during one as soon as this
    goes back to 0. The first refusal's time is kept across repeats. Any other
    refusal — network, server, tier — says nothing about quota either way, so
    it leaves the record alone. Callers persist `st` themselves.
    """
    if refused is None:
        st.quota_full_since_ms = 0
    elif refused == "quota_full" and not st.quota_full_since_ms:
        st.quota_full_since_ms = api.now_ms()


def _recompute_usage(st: state.State, creds: api.Credentials) -> s3.CloudStats | None:
    """Re-derive cloud usage from the objects in R2 and record it on `st`.

    The portal's `cloudBytes` is an accumulator, not a measurement: it is
    whatever the last heartbeat told it, so it is wrong from the moment
    anything removes an object the daemon didn't remove itself (a support
    cleanup, a lifecycle rule, a second box on the same account). A box that
    believed that number sat at "full" over an empty prefix — and because the
    portal answers 402 to `POST /credentials` while the counter is over quota,
    a counter that was too high blocked the very run that would have corrected
    it. So every heartbeat that *can* count the objects, counts them.

    Best-effort by design: a failed LIST leaves `st` and the caller's payload
    untouched, so a transient network error can't clobber the portal's
    last-known usage with a zero. One that has not ended within
    USAGE_RECOUNT_DEADLINE has failed. Callers persist `st` themselves.
    """
    try:
        cloud = s3.stats(creds, timeout=USAGE_RECOUNT_DEADLINE)
    except s3.S3Error as e:
        log.warning("cloud usage recompute failed (continuing): %s", e)
        return None
    st.last_cloud_bytes = cloud.cloud_bytes
    st.last_snapshot_count = cloud.snapshot_count
    return cloud


def _human_bytes(n: int) -> str:
    """`n` bytes the way the app prints them (`formatBytes` in
    src/lib/format-bytes.ts): binary steps, one decimal below 100. For the
    sentences an owner or the portal may read; exact counts go to the log."""
    value = float(max(0, n))
    units = ("B", "KB", "MB", "GB", "TB")
    unit = 0
    while value >= 1024 and unit < len(units) - 1:
        value /= 1024
        unit += 1
    if unit == 0 or value >= 100:
        return f"{value:.0f} {units[unit]}"
    return f"{value:.1f} {units[unit]}"


def _human_bytes_apart(a: int, b: int) -> tuple[str, str]:
    """Two sizes one sentence sets against each other — "needs X but only Y is
    free" — as figures that differ whenever the sizes do (`formatBytesApart` in
    src/lib/format-bytes.ts, which the app's own sentences use).

    Each is what `_human_bytes` prints, unless both round to the same figure
    while being different amounts: 1.24 GB against 1.21 GB read "needs 1.2 GB,
    but only 1.2 GB is free". Both then gain decimals, up to three, until they
    part. Amounts closer than that keep the shared figure rather than fall
    back to a byte count."""
    first, second = _human_bytes(a), _human_bytes(b)
    if first != second or max(a, 0) == max(b, 0):
        return first, second
    units = ("B", "KB", "MB", "GB", "TB")
    unit, scale = 0, 1
    while a / scale >= 1024 and unit < len(units) - 1:
        scale *= 1024
        unit += 1
    for digits in (1, 2, 3):
        x, y = (f"{n / scale:.{digits}f} {units[unit]}" for n in (a, b))
        if x != y:
            return x, y
    return first, second


def _admission_usage(st: state.State, creds: api.Credentials) -> s3.CloudStats | None:
    """What the prefix holds right now, for the admission check — or None when
    that cannot be established.

    Unlike the opening and closing recounts this one decides something: None
    refuses the upload. So it is retried (ADMISSION_LIST_ATTEMPTS), and it
    takes `s3.stats`' word for "complete": a listing that failed part-way or
    stopped early is an error there, never a smaller total. All of it, waits
    included, ends by ADMISSION_LIST_DEADLINE: each attempt gets what is left
    of it, and a wait that would use the rest up is not started. A count that
    succeeds is recorded on `st` like any other; a failed one leaves `st`
    alone. Callers persist `st` themselves.
    """
    deadline = time.monotonic() + ADMISSION_LIST_DEADLINE
    for attempt in range(ADMISSION_LIST_ATTEMPTS):
        try:
            cloud = s3.stats(creds, timeout=deadline - time.monotonic())
        except s3.S3Error as e:
            delay: float | None = None
            if attempt + 1 < ADMISSION_LIST_ATTEMPTS:
                delay = ADMISSION_LIST_DELAYS[attempt]
                if delay >= deadline - time.monotonic():
                    delay = None
            log.warning(
                "could not list cloud usage before the upload (attempt %d/%d)%s: %s",
                attempt + 1,
                ADMISSION_LIST_ATTEMPTS,
                "" if delay is None else f"; trying again in {delay:.0f}s",
                e,
            )
            if delay is None:
                return None
            time.sleep(delay)
            continue
        st.last_cloud_bytes = cloud.cloud_bytes
        st.last_snapshot_count = cloud.snapshot_count
        return cloud
    return None


def _clear_refusal(st: state.State) -> None:
    """Forget the last run's refusal; this run has its own outcome to write."""
    st.last_refusal = ""
    st.last_refusal_at_ms = 0
    st.last_refusal_needed_bytes = 0
    st.last_refusal_used_bytes = 0
    st.last_refusal_quota_bytes = 0


def _note_refusal(st: state.State, kind: str, *, needed: int, used: int, quota: int) -> None:
    """Record why this run would not upload, with the sizes it decided on, for
    the app to put into words (`state.State.last_refusal`). Callers persist
    `st` themselves."""
    st.last_refusal = kind
    st.last_refusal_at_ms = api.now_ms()
    st.last_refusal_needed_bytes = max(0, int(needed))
    st.last_refusal_used_bytes = max(0, int(used))
    st.last_refusal_quota_bytes = max(0, int(quota))


def _pruned_note(removed: int) -> str:
    """What `_make_room` removed, in words: a count, or — after a prune that
    failed part-way (-1) — that some may have gone. "" for none."""
    if removed > 0:
        return (
            f"{removed} old snapshot{'s' if removed != 1 else ''} beyond the keep-last "
            "setting removed to make room"
        )
    if removed < 0:
        return "some old snapshots beyond the keep-last setting may have been removed to make room"
    return ""


def _quota_refusal_message(needed: int, used: int, quota: int, *, removed: int = 0) -> str:
    """The sentence for a backup that does not fit, in the three shapes the
    remedy differs for. Sizes in readable units: the portal shows this text.
    `removed` is how many old snapshots were pruned to make room first (-1:
    unknown, the prune failed part-way)."""
    kept = "Nothing was uploaded or removed"
    if removed:
        kept = f"Nothing was uploaded; {_pruned_note(removed)}"
    if quota <= 0:
        return (
            f"quota full: the account has no cloud storage to back up into, so this "
            f"backup ({_human_bytes(needed)} encrypted) was not uploaded. Check the plan "
            f"in the portal, then retry. {kept}."
        )
    if needed > quota:
        backup, plan = _human_bytes_apart(needed, quota)
        return (
            f"quota full: this backup is {backup} encrypted, larger than the "
            f"account's whole storage ({plan}). Removing snapshots cannot "
            f"make room for it; increase storage, then retry. {kept}."
        )
    backup, free = _human_bytes_apart(needed, max(0, quota - used))
    return (
        f"quota full: this backup needs {backup} encrypted, but only "
        f"{free} of {_human_bytes(quota)} is free "
        f"({_human_bytes(used)} used). Increase storage or review and remove unneeded "
        f"snapshots, then retry. {kept}; the newest ones the keep-last setting keeps "
        "are not removed, and locked snapshots are skipped."
    )


def _make_room(
    st: state.State, creds: api.Credentials, usage: s3.CloudStats,
) -> tuple[s3.CloudStats | None, int]:
    """Prune what retention would prune after this upload anyway — unlocked
    snapshots beyond the owner's keep-last — and count the prefix again, for a
    backup that does not fit. Without it a full account never recovered: the
    quota refused the upload, and retention ran only after a successful one.

    The newest keep-last are not touched, so the last good backup stays, and
    locked snapshots are skipped; keep-last off (<= 0) prunes nothing. Returns
    the fresh usage (None when it could not be counted) and how many snapshots
    went (-1: a prune failed part-way, so this run's count is unknown — another
    device may upload meanwhile, so a change in the count says nothing)."""
    keep_last = _retention_keep_last()
    if keep_last <= 0:
        return usage, 0
    try:
        removed = len(apply_retention(creds, keep_last))
    except s3.S3Error as e:
        log.warning("could not prune old snapshots to make room (continuing): %s", e)
        removed = -1  # some may have gone before the failure
    if removed == 0:
        return usage, 0
    fresh = _admission_usage(st, creds)
    if removed > 0:
        log.info("pruned %d old snapshot(s) beyond keep-last %d to make room", removed, keep_last)
    return fresh, removed


#: When one failure incident — from the first failed run to the next one that
#: succeeds — is told to the portal, which emails the owner "ClawKeep backup
#: needs attention" for an `error` heartbeat: at once, then these long after the
#: report before (1 day, 3 days, 7 days, then every 7 days). A box that fails
#: the same way every night costs its owner one email, then a reminder or three,
#: not one a night. Between those points the failure is logged and kept in
#: state.json, the app shows it as always, and the portal keeps showing the
#: failure it was told; the run that succeeds closes the incident.
ALERT_BACKOFF_MS = (1 * 86_400_000, 3 * 86_400_000, 7 * 86_400_000)


def _incident_quiet(st: state.State, now: int) -> bool:
    """Is a failure incident open whose next report to the portal is not due?"""
    return bool(st.alert_incident_since_ms) and now < st.alert_next_report_at_ms


def _report_error(server: str, token: str, st: state.State, **kwargs: object) -> bool:
    """The `error` heartbeat of a failed run, when its incident is due one.

    Returns what `_stamp_heartbeat` takes: False only when a heartbeat was
    posted and failed. A failure inside the quiet period posts nothing and
    returns True — the portal already holds this incident's error — and a
    heartbeat that did not land is not counted, so the next run reports it."""
    now = api.now_ms()
    if not st.alert_incident_since_ms:
        st.alert_incident_since_ms = now
        st.alert_reports = 0
        st.alert_next_report_at_ms = 0
    if _incident_quiet(st, now):
        log.warning(
            "backup failed again (%s); not reporting it to the portal yet: this failure incident "
            "began %d s ago and was reported %d time(s), the next report is due in %d s",
            kwargs.get("error", "error"), (now - st.alert_incident_since_ms) // 1000,
            st.alert_reports, (st.alert_next_report_at_ms - now) // 1000,
        )
        return True
    ok = _heartbeat_safe(server, token, status="error", **kwargs)
    if ok:
        st.alert_reports += 1
        step = ALERT_BACKOFF_MS[min(st.alert_reports, len(ALERT_BACKOFF_MS)) - 1]
        st.alert_next_report_at_ms = now + step
    return ok


def _close_incident(st: state.State) -> None:
    """A run succeeded: the next failure is a new incident, reported at once."""
    st.alert_incident_since_ms = 0
    st.alert_reports = 0
    st.alert_next_report_at_ms = 0


#: What the staging disk keeps free while the archive is encrypted beside itself.
ENCRYPT_DISK_RESERVE_BYTES = 256 * 1024 * 1024
#: openssl's salted header and padding, generously.
_ENCRYPT_OVERHEAD_BYTES = 64 * 1024


def _encryption_room(archive_path: Path, size_bytes: int) -> tuple[int, int] | None:
    """None when the staging disk can take the ciphertext of an archive this
    big and keep its reserve; else (bytes needed, bytes free). A disk that
    cannot be measured is not refused for it."""
    try:
        free = shutil.disk_usage(archive_path.parent).free
    except OSError as e:
        log.warning("could not measure the free disk beside %s: %s", archive_path, e)
        return None
    needed = size_bytes + _ENCRYPT_OVERHEAD_BYTES + ENCRYPT_DISK_RESERVE_BYTES
    return None if free >= needed else (needed, free)


def _run_lock_path() -> Path:
    # A function of its own because `run_once` takes a `token` argument that
    # hides the `token` module there.
    return token.data_dir() / RUN_LOCK_NAME


def _stamp_heartbeat(
    st: state.State, ok: bool, status: str, *, now_override: int | None = None,
) -> None:
    """Centralise the last_heartbeat_* bookkeeping so every error branch
    persists the same shape — a missing save here would let the idle timer
    re-fire on top of an in-flight backup."""
    st.last_heartbeat_at_ms = now_override if now_override is not None else api.now_ms()
    final_status = status if ok else "error"
    st.last_heartbeat_status = final_status
    # Clear the in-flight step on any terminal status so a reopened window
    # doesn't keep showing "Uploading…" after the run failed/finished.
    if final_status != "running":
        st.last_step = ""
        st.last_step_at_ms = 0
        # Also drop the live upload-progress fields — they're only meaningful
        # while last_step == "uploading"; leaving them set would render
        # "480/480 MB · 0 MB/s" in the panel after a successful finish.
        st.upload_bytes_total = 0
        st.upload_bytes_done = 0
        st.upload_started_at_ms = 0


def _stamp_step(st: state.State, step: str) -> None:
    """Persist the current backup phase so the UI can show "Uploading…"
    vs "Building archive…" — and so reopening the window mid-run shows
    the right step instead of restarting at zero. Empty string clears it."""
    st.last_step = step
    st.last_step_at_ms = api.now_ms() if step else 0
    state.save(st)


def _resolve_staging(cfg: Config) -> tuple[Path, bool]:
    """Pick the directory the openclaw archive lands in.

    Returns (path, ephemeral). When ephemeral is True the runner removes
    the directory after upload; when False the user-configured directory
    is preserved (only the archive itself is deleted).
    """
    if cfg.openclaw.output_dir:
        return Path(cfg.openclaw.output_dir), False
    return Path(tempfile.mkdtemp(prefix="clawkeep-")), True


#: Where a run records its ephemeral staging dir, in the data dir. Written
#: right after mkdtemp and removed with the dir, so one that is still there at
#: the next run's start names the staging dir of a run that died before its
#: `finally` (SIGKILL, a power cut).
STAGING_RECORD_NAME = "staging-dir"

#: The name `_resolve_staging` gives an ephemeral staging dir: mkdtemp's eight
#: characters after the prefix. Checked on a recorded path before it is removed.
_STAGING_NAME = re.compile(r"clawkeep-[a-z0-9_]{8}")


def _staging_record() -> Path:
    return token.data_dir() / STAGING_RECORD_NAME


def _recorded_staging() -> list[str]:
    try:
        text = _staging_record().read_text(encoding="utf-8")
    except FileNotFoundError:
        return []
    return [line.strip() for line in text.splitlines() if line.strip()]


def _record_staging(paths: list[str]) -> None:
    record = _staging_record()
    if paths:
        # Whole or not at all: a write cut short must not lose the dirs recorded.
        tmp = record.with_name(record.name + ".tmp")
        tmp.write_text("".join(f"{p}\n" for p in paths), encoding="utf-8")
        os.replace(tmp, record)
    else:
        record.unlink(missing_ok=True)


def _sweep_stale_staging() -> None:
    """Remove the staging dirs earlier runs of this data dir recorded and never
    removed — an archive can be as big as the box's whole state.

    Called with the run lock held, so the runs that recorded them are not alive.
    Only a recorded dir is ever touched, and only while it is a directory of
    this user's with the staging name: never a configured output_dir, a restore
    or encryption temp dir, another data dir's staging, or a link. One that
    could not be removed stays recorded for the next run.
    """
    try:
        kept: list[str] = []
        for name in _recorded_staging():
            path = Path(name)
            try:
                st = path.lstat()
                if (
                    stat.S_ISDIR(st.st_mode)
                    and st.st_uid == os.getuid()
                    and path.is_absolute()
                    and _STAGING_NAME.fullmatch(path.name)
                ):
                    shutil.rmtree(path)
                    log.warning("removed the staging dir an earlier backup left behind: %s", path)
            except FileNotFoundError:
                pass  # its dir is already gone
            except OSError as e:
                kept.append(name)
                log.warning("could not remove the staging dir an earlier backup left behind: %s", e)
        _record_staging(kept)
    except OSError as e:
        log.warning("could not read or update the staging record: %s", e)


def _retention_keep_last() -> int:
    """Read `retentionKeepLast` from schedule.json in the data dir.

    The TS bridge owns schedule.json; the daemon only reads this one scalar.
    A missing file/field, or a malformed value, falls back to the default so
    a botched write can't accidentally disable retention or wipe snapshots."""
    path = token.data_dir() / "schedule.json"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return DEFAULT_RETENTION_KEEP_LAST
    if not isinstance(raw, dict) or "retentionKeepLast" not in raw:
        return DEFAULT_RETENTION_KEEP_LAST
    try:
        return int(raw["retentionKeepLast"])
    except (TypeError, ValueError):
        return DEFAULT_RETENTION_KEEP_LAST


def apply_retention(creds: api.Credentials, keep_last: int) -> list[str]:
    """Prune old snapshots, keeping the newest `keep_last` UNLOCKED ones.

    Locked snapshots are always kept and never count against `keep_last`.
    `keep_last <= 0` disables retention (no-op). Returns the list of deleted
    object names (useful for logging/tests). Also lazily GCs manifest entries
    whose backing object no longer exists.
    """
    if keep_last <= 0:
        return []

    snapshots = s3.list_snapshots(creds)  # newest-first, locked flag merged in
    existing = {s.name for s in snapshots}
    unlocked = [s for s in snapshots if not s.locked]
    to_delete = unlocked[keep_last:]

    deleted: list[str] = []
    for snap in to_delete:
        # Defence-in-depth: list_snapshots already filtered locked out, but
        # never delete a locked object even if the partition logic regressed.
        if snap.locked:
            continue
        # `clawkeep lock` is not serialised with this run: the owner may have
        # locked it since the listing. The lock as the manifest holds it NOW
        # decides — this narrows that window, it does not close it.
        current = s3.read_manifest(creds).get("snapshots")
        entry = current.get(snap.name) if isinstance(current, dict) else None
        if isinstance(entry, dict) and bool(entry.get("locked", False)):
            log.info("retention: kept %s, locked since it was listed", snap.name)
            continue
        s3.delete_snapshot(creds, snap.name)
        log.info("retention: deleted old snapshot %s", snap.name)
        deleted.append(snap.name)
        existing.discard(snap.name)

    # Rewrite the manifest: drop entries for everything we deleted plus any
    # entry whose object is already gone (lazy GC).
    manifest = s3.read_manifest(creds)
    snaps = manifest.get("snapshots", {})
    if isinstance(snaps, dict):
        changed = False
        for name in list(snaps.keys()):
            if name not in existing:
                snaps.pop(name, None)
                changed = True
        if changed:
            s3.write_manifest(creds, manifest)

    return deleted


def run_once(cfg: Config, token: str, *, label: str | None = None) -> int:
    """One backup run — or none, when another already has this data dir.

    The whole run is one critical section: state.json, the heartbeats, the
    admission check, the upload, retention. The scheduled run and a "Back up
    now" share the data dir, so the second to start finds the lock held and
    leaves with EXIT_ALREADY_RUNNING before it has read or written anything —
    the active run's state and heartbeat stay its own.

    The lock is a `flock` on RUN_LOCK_NAME, so it belongs to the process and
    not to the file: a run that crashes or is killed lets go of it as it dies,
    and the file it leaves behind holds nothing. The descriptor is not passed
    to the archiver or to openssl, so a child that outlives a killed run does
    not keep the lock either. Never waited for — a run that queued behind a
    four-hour upload would only back the same box up twice.

    A lock that cannot be taken AT ALL (the data dir is read-only, or the lock
    file belongs to another user) starts nothing either: a run nothing keeps
    from overlapping another is the very thing this exists to prevent.

    This is one device's lock. Other devices on the account, and clients that
    predate it, still need a server-side reservation.
    """
    lock_path = _run_lock_path()
    with contextlib.ExitStack() as held:
        try:
            acquired = held.enter_context(backup_guard.exclusive(lock_path, wait=False))
        except OSError as e:
            log.error(
                "could not take the backup lock %s (%s); no backup was started. Check that "
                "the ClawKeep data directory is writable by this user.",
                lock_path, e,
            )
            return EXIT_BACKUP_FAILED
        if not acquired:
            log.error(
                "another backup is already running on this device; this one did not "
                "start and changed nothing. Wait for it to finish, then retry.",
            )
            return EXIT_ALREADY_RUNNING
        return _run_once_locked(cfg, token, label=label)


def _run_once_locked(cfg: Config, token: str, *, label: str | None = None) -> int:
    """One full backup cycle. Returns a process exit code.

    `label` optionally names the resulting snapshot — it's recorded in the
    sidecar manifest after a successful upload. The TS bridge passes it
    through from the UI's "Name this backup" field.
    """
    _sweep_stale_staging()
    st = state.load()
    # Whatever the last run was refused for, this run answers for itself: every
    # branch below that saves `st` saves it without the old refusal, and the
    # one branch that saves nothing else (a revoked pairing) saves that.
    had_refusal = bool(st.last_refusal)
    _clear_refusal(st)

    # Encryption gate — refuse to run if no passphrase is set. The user-
    # supplied passphrase is what makes backups opaque to the portal
    # operator, so a missing one is a hard stop, not a warning. The UI
    # detects this state from `lastHeartbeatStatus == "needs-passphrase"`
    # and prompts for a passphrase before retrying.
    if not passphrase.is_set():
        log.error("encryption passphrase not set — refusing to back up")
        ok = _report_error(
            cfg.server, token, st,
            error="encryption passphrase not set on device",
        )
        # Use a distinct heartbeat status so the UI can distinguish
        # "needs the user to set a password" from generic errors. The
        # _stamp_heartbeat helper coerces non-"running" statuses to "error"
        # by default; we override here to keep the original signal.
        st.last_heartbeat_at_ms = api.now_ms()
        st.last_heartbeat_status = "needs-passphrase" if ok else "error"
        st.last_step = ""
        st.last_step_at_ms = 0
        st.upload_bytes_total = 0
        st.upload_bytes_done = 0
        st.upload_started_at_ms = 0
        state.save(st)
        return EXIT_NEED_PASSPHRASE

    try:
        creds = _retry_credentials(cfg.server, token)
    except ApiError as e:
        if e.kind == "auth":
            log.error("auth failed: %s — token may be revoked, run 'clawkeep pair' again", e)
            # No portal exchange happened — don't heartbeat or stamp state. The
            # last run's refusal is not this run's, though: left on disk, the
            # app went on quoting the sizes of a backup that was not even
            # attempted this time. Only that is written, and only if it was there.
            if had_refusal:
                state.save(st)
            return EXIT_AUTH_REVOKED
        msg_prefix = {"quota_full": "quota full", "tier": "tier", "server": "server"}.get(e.kind)
        prefixed = f"{msg_prefix}: {e}" if msg_prefix else str(e)
        log.error("%s: %s", e.kind, e)
        ok = _report_error(cfg.server, token, st, error=prefixed)
        _stamp_heartbeat(st, ok, "error")
        _note_credentials(st, e.kind)
        state.save(st)
        if e.kind == "quota_full":
            return EXIT_QUOTA_FULL
        if e.kind == "tier":
            return EXIT_TIER
        if e.kind == "server":
            return EXIT_SERVER
        return EXIT_NETWORK if e.kind == "network" else EXIT_UNKNOWN

    # Credentials minted: whatever quota refusal there was is over. Persisted
    # with the first `_stamp_step` below.
    _note_credentials(st, None)

    # Count what is in the prefix *before* this run adds to it, and send that
    # with the run's first heartbeat. Doing it here rather than only at the end
    # means every run corrects the portal — including the ones that go on to
    # fail in openclaw, in openssl or in the upload, which is exactly the shape
    # of run a nearly-full account produces.
    opening = _recompute_usage(st, creds)
    if _incident_quiet(st, api.now_ms()):
        # Not "running" either: were this run to fail too, its error would not
        # be posted, and the portal would be left saying "running" for days.
        # It hears from this run when the run succeeds, or when a report is due.
        running_ok = True
    else:
        running_ok = _heartbeat_safe(
            cfg.server,
            token,
            status="running",
            cloud_bytes=opening.cloud_bytes if opening is not None else None,
            snapshot_count=opening.snapshot_count if opening is not None else None,
        )
    _stamp_heartbeat(st, running_ok, "running")
    _stamp_step(st, STEP_STARTING)

    staging, ephemeral = _resolve_staging(cfg)
    archive: openclaw.Archive | None = None
    try:
        if ephemeral:
            try:
                _record_staging([*_recorded_staging(), str(staging)])
            except OSError as e:
                log.warning("could not record the staging dir %s: %s", staging, e)
        _stamp_step(st, STEP_ARCHIVING)
        try:
            # WHICH backend builds the archive is the device's edition's
            # business, not this function's: OpenClaw shells out to
            # `openclaw backup create`, Hermes packs `~/.hermes` itself. Both
            # return the same `Archive`, so everything below is identical.
            archive = _create_archive_with_race_retry(cfg, staging)
        except agent.ARCHIVE_ERRORS as e:
            which = agent.device_agent()
            log.error("%s backup create failed: %s", which, e)
            ok = _report_error(
                cfg.server, token, st, error=f"{which}: {e}"[:500],
            )
            _stamp_heartbeat(st, ok, "error")
            state.save(st)
            return _archive_exit_code(e)

        # What this archive left out — the box's own backup archives — and
        # the snapshot-sized archive files it carries, recorded BEFORE the
        # upload so the app and `backup_status` can say it while the upload
        # runs. The step stamp below saves them.
        st.last_left_out_count = archive.left_out_count
        st.last_left_out_bytes = archive.left_out_bytes
        st.last_large_archives = [
            {"path": path, "bytes": size} for path, size in archive.large_archives
        ]
        st.last_large_archive_count = archive.large_archive_count
        st.last_large_archive_bytes = archive.large_archive_bytes
        # The links this archive skipped: the archiver refuses them, so the
        # snapshot does not carry them — the backup goes on, and says which.
        st.last_skipped_links = [
            {"path": path, "target": target} for path, target in archive.skipped_links
        ]
        st.last_skipped_link_count = archive.skipped_link_count

        # Encrypt the freshly-built tarball before it leaves the device.
        # The encrypted file replaces the plaintext for the upload step;
        # we wipe the plaintext immediately on success so a transient peek
        # at the staging dir can't recover the unprotected archive.
        _stamp_step(st, STEP_ENCRYPTING)
        encrypted_path = archive.path.with_suffix(
            archive.path.suffix + crypto.ENCRYPTED_SUFFIX,
        )
        # The ciphertext is written BESIDE the plaintext, so for a moment the
        # staging disk holds the archive twice. That disk is the box's own —
        # its databases and logs are on it — and an encryption that runs it to
        # the last byte costs the gateway its writes before it fails. Measured
        # first, with a reserve left over; a refusal says how much is missing.
        room = _encryption_room(archive.path, archive.size_bytes)
        if room is not None:
            needed, free = room
            message = (
                f"encrypt: not enough free disk beside the archive to encrypt it: needs "
                f"{_human_bytes(needed)}, {_human_bytes(free)} free"
            )
            log.error("%s (staging %s)", message, archive.path.parent)
            ok = _report_error(cfg.server, token, st, error=message)
            _stamp_heartbeat(st, ok, "error")
            state.save(st)
            return EXIT_ENCRYPTION_FAILED
        try:
            crypto.encrypt_file(
                plaintext_path=archive.path,
                ciphertext_path=encrypted_path,
                password_file=passphrase.default_passphrase_path(),
            )
        except crypto.CryptoError as e:
            log.error("clawkeep encryption failed: %s", e)
            ok = _report_error(
                cfg.server, token, st, error=f"encrypt: {e}"[:500],
            )
            _stamp_heartbeat(st, ok, "error")
            state.save(st)
            return EXIT_ENCRYPTION_FAILED

        # The plaintext archive is no longer needed. Best-effort wipe before
        # unlink — the runner's `finally` block also unlinks, but this gets
        # the secret off disk earlier in the timeline.
        try:
            crypto.secure_unlink(archive.path)
        except OSError as e:  # pragma: no cover — best effort
            log.warning("plaintext wipe failed for %s: %s", archive.path, e)

        # Refresh size after encryption — openssl's salted format adds a
        # small header but ciphertext size is dominated by the (gzipped)
        # plaintext, so this stays close to the original on disk.
        try:
            encrypted_size = encrypted_path.stat().st_size
        except OSError as e:
            # openssl said it wrote the file and it cannot be measured: there
            # is nothing to admit or upload. Ended like any failed encryption
            # rather than raised, so the run still says so — an exception from
            # here left state.json reading "encrypting" with no heartbeat.
            log.error("could not stat the encrypted archive: %s", e)
            ok = _report_error(
                cfg.server, token, st,
                error="encrypt: the encrypted archive could not be read back",
            )
            _stamp_heartbeat(st, ok, "error")
            state.save(st)
            return EXIT_ENCRYPTION_FAILED

        # Admission uses the actual ciphertext size and a fresh remote listing,
        # not the portal's possibly stale heartbeat counter. Never assume that
        # post-upload retention will free space: doing so would exceed quota
        # temporarily. A backup that does not fit (but would fit the plan)
        # first prunes what that retention would — locked snapshots skipped,
        # never below keep-last, so the last good backup stays — and is
        # admitted against a fresh listing (`_make_room`).
        # This is not a cross-device reservation; simultaneous writers still
        # require an atomic server-side admission protocol.
        #
        # Both refusals below record themselves in `last_refusal` and leave
        # `quota_full_since_ms` alone. That field says the PORTAL is refusing
        # credentials, and the bridge ends a quota pause the first time they
        # mint again — which, for a refusal made here, is immediately: a pause
        # recorded from this branch was undone within the hour while the
        # backup still did not fit.
        admission = _admission_usage(st, creds)
        removed = 0
        if (admission is not None
                and admission.cloud_bytes + encrypted_size > creds.quotaBytes
                and encrypted_size <= creds.quotaBytes):
            admission, removed = _make_room(st, creds, admission)
        if admission is None:
            gone = f"; {_pruned_note(removed)}" if removed else " or removed"
            message = (
                "quota check unavailable: could not verify cloud usage within "
                f"{ADMISSION_LIST_ATTEMPTS} attempts and {ADMISSION_LIST_DEADLINE:.0f}s, so "
                f"this backup ({_human_bytes(encrypted_size)} encrypted) was not uploaded. "
                f"Nothing was uploaded{gone}. Check connectivity and retry."
            )
            log.error(message)
            ok = _report_error(cfg.server, token, st, error=message)
            _stamp_heartbeat(st, ok, "error")
            _note_refusal(
                st, state.REFUSAL_USAGE_UNVERIFIED,
                needed=encrypted_size, used=0, quota=creds.quotaBytes,
            )
            state.save(st)
            return EXIT_NETWORK
        if admission.cloud_bytes + encrypted_size > creds.quotaBytes:
            message = _quota_refusal_message(
                encrypted_size, admission.cloud_bytes, creds.quotaBytes, removed=removed,
            )
            log.error(
                "%s (needs %d bytes; %d of %d bytes used)",
                message, encrypted_size, admission.cloud_bytes, creds.quotaBytes,
            )
            ok = _report_error(
                cfg.server, token, st, error=message,
                cloud_bytes=admission.cloud_bytes,
                snapshot_count=admission.snapshot_count,
            )
            _stamp_heartbeat(st, ok, "error")
            _note_refusal(
                st, state.REFUSAL_QUOTA_FULL,
                needed=encrypted_size, used=admission.cloud_bytes, quota=creds.quotaBytes,
            )
            state.save(st)
            return EXIT_QUOTA_FULL

        _stamp_step(st, STEP_UPLOADING)
        # Seed live upload-progress fields so the UI immediately switches from
        # the indeterminate "Uploading…" bar to a determinate one anchored at
        # 0/total. The progress callback below increments upload_bytes_done
        # and re-saves state, throttled so we don't write state.json hundreds
        # of times per second on multipart parts.
        st.upload_bytes_total = int(encrypted_size)
        st.upload_bytes_done = 0
        st.upload_started_at_ms = api.now_ms()
        state.save(st)

        # boto3 calls Callback per chunk with the *delta* bytes since the last
        # call — we accumulate and persist at most every 250 ms. The final
        # write happens unconditionally after upload_file returns so the UI
        # always sees done == total at the moment we move to checking-stats.
        #
        # Thread safety: boto3's multipart upload invokes the progress callback
        # from each part-uploader worker, so concurrent calls into
        # _on_upload_progress are expected. The lock guards the read-modify-
        # write of upload_bytes_done / last_save_ms and serialises state.save
        # so two threads can't race on the JSON file.
        last_save_ms = 0
        SAVE_THROTTLE_MS = 250
        progress_lock = threading.Lock()

        def _on_upload_progress(delta: int) -> None:
            nonlocal last_save_ms
            # Hold the lock across the state.save too — `state.save` uses
            # atomic-rename so the on-disk file is never torn, but two
            # concurrent saves could still both stat the staging tmpfile
            # under the same suffix and one's write be replaced by the
            # other before the rename completes (per-pid + random suffix
            # in state.py keeps that safe today, but we don't want the
            # safety to depend on state.py's internal naming choice).
            with progress_lock:
                st.upload_bytes_done += int(delta)
                now = api.now_ms()
                if now - last_save_ms < SAVE_THROTTLE_MS:
                    return
                last_save_ms = now
                try:
                    state.save(st)
                except OSError as save_err:
                    # Disk hiccup mid-upload shouldn't kill the upload itself.
                    log.warning("upload progress save failed: %s", save_err)

        try:
            s3.upload(
                creds,
                archive_path=encrypted_path,
                object_name=encrypted_path.name,
                progress_cb=_on_upload_progress,
            )
        except s3.S3Error as e:
            log.error("s3 upload failed: %s", e)
            # Clear the live progress fields so a reopened window doesn't
            # render a half-finished MB/s readout against a failed run.
            st.upload_bytes_total = 0
            st.upload_bytes_done = 0
            st.upload_started_at_ms = 0
            # A prune to make room is not undone by a failed upload: say so.
            pruned = f". Before it, {_pruned_note(removed)}" if removed else ""
            ok = _report_error(
                cfg.server, token, st, error=f"upload: {e}"[:500 - len(pruned)] + pruned,
            )
            _stamp_heartbeat(st, ok, "error")
            state.save(st)
            return EXIT_UPLOAD

        # Upload finished — pin the readout at 100% before moving on.
        st.upload_bytes_done = st.upload_bytes_total
        state.save(st)

        # Annotate the freshly-uploaded snapshot in the sidecar manifest
        # (label from the caller; locked defaults to false). Best-effort: a
        # manifest write failure must not fail an otherwise-good backup — the
        # snapshot still exists and reads back as unnamed/unlocked.
        try:
            manifest = s3.read_manifest(creds)
            snaps = manifest.setdefault("snapshots", {})
            snaps[encrypted_path.name] = {
                "label": label,
                "locked": False,
                "createdAt": api.now_ms(),
                **_skipped_record(archive),
            }
            s3.write_manifest(creds, manifest)
        except s3.S3Error as e:
            log.warning("manifest annotate failed (continuing): %s", e)

        # Auto-cleanup: prune old unlocked snapshots past the retention window.
        # Locked snapshots are exempt. Best-effort — a retention failure must
        # not fail the backup that just succeeded.
        keep_last = _retention_keep_last()
        try:
            apply_retention(creds, keep_last)
        except s3.S3Error as e:
            log.warning("retention prune failed (continuing): %s", e)

        # The closing recount: same call as the opening one, now including the
        # snapshot this run just uploaded and minus whatever retention pruned.
        # Best-effort — see _recompute_usage: a failed LIST leaves the per-run
        # fields unsent rather than clobbering the portal with a zero.
        _stamp_step(st, STEP_CHECKING_STATS)
        cloud = _recompute_usage(st, creds)

        now = api.now_ms()

        heartbeat_ok = _heartbeat_safe(
            cfg.server,
            token,
            status="ok",
            cloud_bytes=cloud.cloud_bytes if cloud is not None else None,
            snapshot_count=cloud.snapshot_count if cloud is not None else None,
            last_backup_at=now,
        )

        # Backup succeeded regardless of heartbeat outcome → always record
        # last_backup_at_ms. cloudBytes/snapshotCount are already on `st` when
        # the recount succeeded, and untouched when it didn't — so a failed
        # list-objects can't show "0 B" in the UI.
        _stamp_heartbeat(st, heartbeat_ok, "ok", now_override=now)
        st.last_backup_at_ms = now
        _close_incident(st)
        state.save(st)

        log.info(
            "backup ok: archive=%s (encrypted %d bytes); cloud=%s/%d, snapshots=%s; "
            "%d symbolic link(s) skipped",
            encrypted_path.name,
            encrypted_size,
            cloud.cloud_bytes if cloud is not None else "?",
            creds.quotaBytes,
            cloud.snapshot_count if cloud is not None else "?",
            archive.skipped_link_count,
        )
        return EXIT_OK

    finally:
        # Always clean up the local archive — devices have ~32GB of disk
        # and we don't want every run to leave a 300MB tarball behind.
        # If staging is ephemeral (default), nuke the whole tmpdir.
        # Both the plaintext (already wiped above on the happy path, but
        # may still exist on a failure between archive create and encrypt)
        # and the ciphertext get cleaned up here.
        if archive is not None:
            try:
                archive.path.unlink(missing_ok=True)
            except OSError as e:
                log.warning("failed to remove staging archive %s: %s", archive.path, e)
            enc_candidate = archive.path.with_suffix(
                archive.path.suffix + crypto.ENCRYPTED_SUFFIX,
            )
            try:
                enc_candidate.unlink(missing_ok=True)
            except OSError as e:
                log.warning("failed to remove encrypted archive %s: %s", enc_candidate, e)
        if ephemeral:
            # With everything in it: an archive that failed its verification
            # (`archive` is None then) or a partial one is still on disk.
            try:
                shutil.rmtree(staging)
                _record_staging([p for p in _recorded_staging() if p != str(staging)])
            except OSError as e:
                log.warning("failed to remove staging dir %s: %s", staging, e)


def run_idle(cfg: Config, token: str) -> int:
    """Send an `idle` heartbeat if the last heartbeat is older than
    cfg.heartbeat.idle_interval_hours. Used by clawkeep-idle.timer.

    The idle tick is the only thing that runs on a box which isn't backing up,
    so it is also where a usage number that has drifted gets put right: it
    recounts the prefix and carries the answer, and the box's own panel — which
    reads `last_cloud_bytes` out of state.json — stops showing the size of a
    snapshot set the account no longer has.
    """
    # A build killed mid-way (the bridge's cap, a power cut) leaves package
    # links and the box's own backup archives set aside until something puts
    # them back. The next backup does, first thing; on a box whose next backup
    # is days away, or switched off, that is this tick. Never at the cost of
    # the heartbeat.
    try:
        backup_guard.put_back_interrupted()
    except Exception as e:  # noqa: BLE001 — best effort, logged
        log.warning("could not put back what an interrupted backup set aside: %s", e)

    # Under the run's own lock, never beside a run: the tick reads state.json,
    # spends up to minutes minting credentials and recounting, then writes it
    # back — a run that ended in between had its error, its refusal and its
    # incident record overwritten by the tick's stale copy. A run in progress
    # heartbeats for itself, so the tick has nothing to add and leaves.
    with contextlib.ExitStack() as held:
        try:
            acquired = held.enter_context(backup_guard.exclusive(_run_lock_path(), wait=False))
        except OSError as e:
            # A lock that cannot be taken at all starts no backup either; the
            # heartbeat is still owed, as it always was.
            log.warning("idle tick without the backup lock (%s): %s", _run_lock_path(), e)
            acquired = True
        if not acquired:
            log.info("a backup is running; it reports for itself, skipping idle")
            return EXIT_OK
        return _run_idle_locked(cfg, token)


def _run_idle_locked(cfg: Config, token: str) -> int:
    st = state.load()
    interval_ms = cfg.heartbeat.idle_interval_hours * 3600 * 1000
    now = api.now_ms()
    if st.last_heartbeat_at_ms and (now - st.last_heartbeat_at_ms) < interval_ms:
        log.info("recent heartbeat (%d ms ago), skipping idle", now - st.last_heartbeat_at_ms)
        return EXIT_OK

    # Both halves are best-effort: if the portal won't mint credentials (over
    # quota, offline, revoked) we still owe it a "last seen", so an unanswerable
    # recount degrades to the bare heartbeat this function has always sent
    # rather than costing the device its heartbeat too.
    cloud: s3.CloudStats | None = None
    quota_before = st.quota_full_since_ms
    try:
        creds = api.mint_credentials(cfg.server, token)
    except ApiError as e:
        log.warning("idle usage recount skipped — no credentials (%s): %s", e.kind, e)
        _note_credentials(st, e.kind)
    else:
        _note_credentials(st, None)
        cloud = _recompute_usage(st, creds)

    try:
        api.heartbeat(
            cfg.server,
            token,
            status="idle",
            cloud_bytes=cloud.cloud_bytes if cloud is not None else None,
            snapshot_count=cloud.snapshot_count if cloud is not None else None,
        )
    except ApiError as e:
        log.warning("idle heartbeat failed (%s): %s", e.kind, e)
        # A recount that the portal never heard is still true for this box —
        # persist it so the panel is right even while the portal isn't. The
        # same for what the mint said about quota: it is the portal's answer
        # whether or not the heartbeat after it landed.
        if cloud is not None or st.quota_full_since_ms != quota_before:
            state.save(st)
        return EXIT_NETWORK if e.kind == "network" else EXIT_UNKNOWN

    st.last_heartbeat_at_ms = now
    st.last_heartbeat_status = "idle"
    state.save(st)
    return EXIT_OK
