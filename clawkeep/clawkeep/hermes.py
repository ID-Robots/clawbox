"""Build a ClawKeep archive of the HERMES agent's state.

The OpenClaw edition delegates "what to back up" to `openclaw backup create`
(:mod:`clawkeep.openclaw`). The Hermes edition has no such CLI — `hermes` ships
no `backup` subcommand — so this module *is* the archiver, and it writes the
same on-disk layout the OpenClaw CLI does:

    <root>/manifest.json
    <root>/payload/posix/<absolute-source-path-without-leading-slash>/...

Emitting that layout rather than inventing one is the whole point:
:mod:`clawkeep.restore` is manifest-driven, so extraction, the atomic swap and
the cross-asset rollback all work on a Hermes archive without knowing Hermes
exists. The two editions differ only in who fills the tarball.

WHAT IS IN A HERMES BACKUP
--------------------------
An explicit ALLOWLIST (:data:`ASSETS`), never a denylist. Hermes is a checkout
of an upstream project that moves daily and drops new directories into
`~/.hermes` without asking us; a denylist would sweep each new one into the
archive — and the first 2 GB model cache upstream adds would silently turn a
90-second backup into an hour and blow the customer's storage quota. An
allowlist fails the safe way: something new is missed until we add it, which
costs a line here and never costs the customer an upload.

Included, and why each is worth the bytes:

  config       `config.yaml`     the agent's whole configuration
  credentials  `.env`            provider API keys + platform tokens — SENSITIVE,
                                 see the note below
  sessions     `state.db`        conversation history (copied through sqlite's
                                 own backup API, never as a raw file read)
  memories     `memories/`       MEMORY.md / USER.md — what the agent knows
  skills       `skills/`         installed skills
  hooks        `hooks/`          user automation
  cron         `cron/`           scheduled jobs
  session-log  `sessions/`       per-session scratch state
  plugins      `plugins/`        user-installed plugins (e.g. the ClawBox AI
                                 image backend) — these OVERRIDE bundled ones,
                                 so losing them changes behaviour
  pets         `pets/`           display pets
  pairing      `pairing/`        device pairing records — SENSITIVE
  identity     `~/.clawbox/agent-identity/`
                                 the shared identity bridge. `~/.hermes/SOUL.md`
                                 is a SYMLINK into it, so backing up the link
                                 target is the only way the restored box is the
                                 same agent rather than a factory one.
  sessions, memories, session-log of each person who is not the owner, from
                                 their own profile, `profiles/clawbox-person-*`
                                 (:data:`PERSON_ASSETS`). The rest of such a
                                 profile ClawBox writes anew from the owner's.

Deliberately EXCLUDED, and why — every one of these is regenerable, and
together they are ~99% of the bytes under `~/.hermes`:

  hermes-agent/        ~1.5 GB git checkout of the upstream agent. Reinstalled
                       by the updater; archiving it would make every snapshot
                       enormous and restore a stale copy over a newer one.
  bin/                 ~43 MB virtualenv. Rebuilt by the installer.
  cache/, image_cache/, audio_cache/, logs/
                       Caches and logs. `models_dev_cache.json` alone is 4 MB
                       of a manifest re-fetched on demand.
  *_cache.json, *.etag, *.lock, *.bak, .update_check
                       Transient. A `.lock` restored over a live box would be a
                       stale lock nothing holds.
  SOUL.md              A symlink; its TARGET travels as the `identity` asset.

ON CREDENTIALS
--------------
`.env` and `pairing/` ARE in the archive, and that is a deliberate choice, not
an oversight. A backup that restored the agent's config and memories but not
its provider keys would come back mute — the customer would "restore" and land
on a dead box, which is the false-success failure this feature exists to avoid.
OpenClaw's own archive includes its credentials for the same reason.

What makes that safe is that ClawKeep encryption is MANDATORY: `runner.run_once`
refuses to back up at all when no device passphrase is set
(`EXIT_NEED_PASSPHRASE`), and the tarball is AES-encrypted with that
user-held passphrase before a single byte leaves the device. The plaintext
tarball exists only inside a 0700 staging directory and is wiped after
encryption. The portal never holds the passphrase and cannot read a snapshot.

The corollary, which the UI and docs must keep saying out loud: a ClawKeep
archive is a CREDENTIAL. It must never be moved off the device in its decrypted
form, and anyone who has both the file and the passphrase has the box's
provider keys.
"""

from __future__ import annotations

import io
import json
import logging
import os
import re
import shutil
import sqlite3
import stat
import tarfile
import tempfile
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from pathlib import Path

from .openclaw import FAILURE_DUPLICATE, Archive, Failure

log = logging.getLogger(__name__)

#: The `skipped[].reason` for a file or asset that was listed and then gone by
#: the time it was read — the agent deleted or rotated it mid-backup. Recorded
#: so the manifest says it, never a whole failed backup.
VANISHED = "vanished during backup"

#: A file larger than this is spooled to the 0700 staging directory rather
#: than held in memory while it is snapshotted.
_SNAPSHOT_SPOOL_BYTES = 8 * 1024 * 1024

#: Identifies which agent wrote an archive. Lands in the manifest as `agent`
#: and is what lets a restore refuse a snapshot that belongs to the other
#: edition — see `clawkeep.agent.assert_archive_matches_device`.
AGENT_ID = "hermes"

#: Manifest schema version. Matches OpenClaw's `schemaVersion: 1` because the
#: layout IS OpenClaw's layout; the only addition is the optional `entry` key,
#: which older readers do not need (they only ever wrote directories).
SCHEMA_VERSION = 1


class HermesError(Exception):
    """Anything that stops a Hermes archive being built or verified.

    Mirrors `openclaw.OpenclawError` so `runner` can catch one union type —
    `failure` included, which `runner` reads for the exit code.
    """

    def __init__(self, message: str, *, failure: Failure | None = None) -> None:
        super().__init__(message)
        self.failure = failure


@dataclass(frozen=True)
class HermesAsset:
    """One allowlisted thing to archive.

    `entry` distinguishes a directory (swapped wholesale on restore) from a
    single file. OpenClaw only ever ships directories, so `"dir"` is the
    default everywhere the key is absent.
    """

    kind: str
    #: Path relative to the agent root, or — when `root` is set — relative to
    #: that other root instead.
    relative: str
    entry: str = "dir"
    #: True when this asset carries provider keys or platform tokens. Recorded
    #: in the manifest so restore and the UI can say so rather than guess.
    credential_bearing: bool = False
    #: `"hermes"` (default) resolves under `~/.hermes`; `"clawbox"` resolves
    #: under `~/.clawbox`, which is where the shared identity bridge lives;
    #: `"data"` under ClawBox's own data folder.
    root: str = "hermes"
    #: Copy through sqlite's online-backup API instead of reading the bytes.
    #: A live agent holds `state.db` open in WAL mode, and a plain file copy of
    #: a WAL database is a torn database — it restores as an empty or corrupt
    #: history, which the customer only discovers when they need it.
    sqlite: bool = False


#: The record of whose each Hermes session is.
SESSION_OWNERS_KIND = "session-owners"

ASSETS: tuple[HermesAsset, ...] = (
    HermesAsset("config", "config.yaml", entry="file"),
    HermesAsset("credentials", ".env", entry="file", credential_bearing=True),
    HermesAsset("sessions", "state.db", entry="file", sqlite=True),
    HermesAsset("memories", "memories"),
    HermesAsset("skills", "skills"),
    HermesAsset("hooks", "hooks"),
    HermesAsset("cron", "cron"),
    HermesAsset("session-log", "sessions"),
    HermesAsset("plugins", "plugins"),
    HermesAsset("pets", "pets"),
    HermesAsset("pairing", "pairing", credential_bearing=True),
    HermesAsset("identity", "agent-identity", root="clawbox"),
    # Whose each Hermes session is, on a box with more people (src/lib/chat-scope-server.ts). Without it the
    # owner's restored store would hold other people's old chats as the owner's, and nobody could go on with theirs.
    HermesAsset(SESSION_OWNERS_KIND, "hermes-chat-sessions.json", entry="file", root="data"),
)

#: The same allowlist keyed by kind — a TEST-ONLY mirror of :data:`ASSETS`,
#: nothing production reads. Restore never looks here: `agent.restore_roots`
#: builds the Hermes roots straight from `ASSETS`, and
#: `agent.assert_destination_allowed` matches a manifest asset's `kind` and
#: path against THOSE roots, so the manifest never gets to say where a kind
#: lands. What this mapping pins is the property that lookup relies on: one
#: root per kind. `test_every_asset_kind_is_unique…` checks it stays in step
#: with `ASSETS`, because a duplicated kind would make the by-kind match
#: ambiguous and hand the choice back to the manifest.
ASSETS_BY_KIND: dict[str, HermesAsset] = {a.kind: a for a in ASSETS}

#: What of a person's own profile travels: the same stores, each as the owner's.
PERSON_ASSETS: tuple[HermesAsset, ...] = tuple(
    a for a in ASSETS if a.kind in ("sessions", "memories", "session-log")
)
#: Such a profile's folder: `person.profilePrefix` of config/org-staff-policy.json
#: and a name ClawBox gives (`personProfileId`, src/lib/org-staff-policy.ts).
_PERSON_PROFILE_RE = re.compile(r"clawbox-person-[a-z_][a-z0-9_-]{0,31}")


def person_asset(kind: str) -> HermesAsset | None:
    """The asset a kind such as `sessions-clawbox-person-maria` names, or None.

    Every profile's stores have kinds of their own, so one kind is still one
    place. Restore asks here as well, because the box it runs on may not have
    that person's profile yet: the kind names the person, never the place."""
    for asset in PERSON_ASSETS:
        profile = kind.removeprefix(f"{asset.kind}-")
        if profile != kind and _PERSON_PROFILE_RE.fullmatch(profile):
            return replace(asset, kind=kind, relative=f"profiles/{profile}/{asset.relative}")
    return None


def person_assets() -> list[HermesAsset]:
    """The assets of every person's profile on this box; none where there is none."""
    try:
        with os.scandir(hermes_home() / "profiles") as entries:
            profiles = sorted(e.name for e in entries if e.is_dir(follow_symlinks=False))
    except (FileNotFoundError, NotADirectoryError):
        return []
    except OSError as e:
        raise HermesError(f"could not list the people's profiles: {e}") from e
    found = (person_asset(f"{asset.kind}-{name}") for name in profiles for asset in PERSON_ASSETS)
    return [asset for asset in found if asset is not None]


#: Only these assets survive `only_config=True` — the "just the settings"
#: backup the config flag promises. Credentials are NOT among them: a
#: config-only snapshot is the one a customer is most likely to hand to
#: support, so it must not be a key dump.
ONLY_CONFIG_KINDS = frozenset({"config"})


def hermes_home() -> Path:
    """Hermes' data root. Mirrors `hermesHome()` in `src/lib/hermes-env.ts`
    and `HERMES_HOME` resolution in the Hermes CLI, so all three agree on a
    box where the env var is set."""
    override = os.environ.get("HERMES_HOME", "").strip()
    if override:
        return Path(override)
    return Path(os.environ.get("HOME", "/home/clawbox")) / ".hermes"


def clawbox_home() -> Path:
    """Where the shared identity bridge lives (`~/.clawbox`)."""
    override = os.environ.get("CLAWBOX_HOME", "").strip()
    if override:
        return Path(override)
    return Path(os.environ.get("HOME", "/home/clawbox")) / ".clawbox"


def clawbox_data() -> Path:
    """ClawBox's own data folder, which the web server names (`buildSpawnEnv`, src/lib/clawkeep.ts)."""
    override = os.environ.get("CLAWBOX_DATA_DIR", "").strip()
    if override:
        return Path(override)
    return Path(os.environ.get("HOME", "/home/clawbox")) / "clawbox" / "data"


def _root_for(asset: HermesAsset) -> Path:
    if asset.root == "data":
        return clawbox_data()
    return clawbox_home() if asset.root == "clawbox" else hermes_home()


def source_path(asset: HermesAsset) -> Path:
    return _root_for(asset) / asset.relative


def keep_session_owners(restored: Path, current: Path) -> None:
    """Add what this box's record says to the restored one, before it takes its place.

    A person the snapshot does not have keeps their profile, so their sessions
    must stay theirs; and one who was removed since stays removed. A record
    that cannot be read adds nothing."""
    try:
        now = json.loads(current.read_text(encoding="utf-8"))
        then = json.loads(restored.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    if isinstance(now, dict) and isinstance(then, dict):
        restored.write_text(json.dumps({**then, **now}), encoding="utf-8")


def _tar_name(target: Path) -> str:
    """A source path spelled the way `tarfile` will store it.

    `TarFile.gettarinfo` rewrites every arcname before it lands in the
    archive: it splits off a drive letter, swaps `os.sep` for "/", and strips
    leading slashes. The manifest has to name members by the name they end up
    with, so it must apply exactly the same three steps — otherwise the
    manifest says `.../home/x/.hermes/config.yaml` while the member is called
    something else, `verify_archive` reports every asset as missing payload,
    and a restore that would have worked refuses. (Only the drive-letter step
    changes anything on the Linux boxes this ships to; it is the dev machines
    that would otherwise disagree with production.)
    """
    _, without_drive = os.path.splitdrive(str(target))
    return without_drive.replace(os.sep, "/").lstrip("/")


def _archive_subpath(archive_root: str, target: Path) -> str:
    """`<root>/payload/posix/<abs-path-without-leading-slash>` — the layout
    `restore._extract_asset_from_open` strips back off."""
    return f"{archive_root}/payload/posix/{_tar_name(target)}"


def _sqlite_snapshot(src: Path, dest: Path) -> None:
    """Copy a live sqlite database consistently.

    `Connection.backup()` takes a read lock per page-batch rather than
    freezing the whole file, so it works against the running agent and yields
    a database with no partial transaction in it. A `shutil.copy` of the same
    file mid-WAL-checkpoint does not.
    """
    try:
        # `mode=ro` so an archiver can never write to the customer's live
        # history, even by accident. immutable=0 because the file IS being
        # written by the agent while we read.
        uri = f"file:{src}?mode=ro"
        source = sqlite3.connect(uri, uri=True)
        try:
            target = sqlite3.connect(dest)
            try:
                source.backup(target)
            finally:
                target.close()
        finally:
            source.close()
    except sqlite3.Error as e:
        raise HermesError(f"could not snapshot sqlite database {src}: {e}") from e


#: Transient files that must not travel even when they sit inside an
#: allowlisted directory. The allowlist picks whole trees, so without this a
#: stale `USER.md.lock` and `skills/.usage.json.lock` rode along and were
#: restored as locks nothing holds -- seen in the first live round trip.
TRANSIENT_SUFFIXES = (".lock", ".pyc", ".pyo")
TRANSIENT_NAMES = ("__pycache__", ".DS_Store")


def _is_transient(rel: Path) -> bool:
    if any(part in TRANSIENT_NAMES for part in rel.parts):
        return True
    return rel.name.endswith(TRANSIENT_SUFFIXES)


def _walk(src: Path, *, kind: str, skipped: list[dict[str, str]]) -> list[Path]:
    """Everything under `src`, sorted, never following a link.

    `os.scandir`, not `Path.rglob`: on the Python 3.10 the device ships, a
    directory that disappears while rglob is inside it — a session folder
    pruned mid-backup — raises FileNotFoundError out of the generator, and
    that one folder took the whole backup down with it. Here a directory that
    is gone is recorded as VANISHED and one that cannot be listed as
    unreadable, and the walk goes on."""
    found: list[Path] = []
    stack = [src]
    while stack:
        directory = stack.pop()
        try:
            with os.scandir(directory) as it:
                entries = list(it)
        except (FileNotFoundError, NotADirectoryError):
            if directory != src:
                skipped.append({
                    "kind": kind, "path": directory.relative_to(src).as_posix(), "reason": VANISHED,
                })
            continue
        except OSError as e:
            log.warning("skipping unreadable %s: %s", directory, e)
            skipped.append({
                "kind": kind,
                "path": directory.relative_to(src).as_posix() if directory != src else ".",
                "reason": f"unreadable: {e}",
            })
            continue
        for entry in entries:
            path = Path(entry.path)
            found.append(path)
            try:
                if entry.is_dir(follow_symlinks=False):
                    stack.append(path)
            except OSError:
                continue
    return sorted(found)


def _add_file_snapshot(
    tf: tarfile.TarFile, path: Path, *, arcname: str, spool_dir: Path,
) -> int:
    """Add one regular file as ONE consistent read of it.

    `TarFile.add` stats the file, writes a header promising that many bytes,
    then copies — and a file the agent truncates or rewrites in between ends
    the copy early with the header already written, leaving every later
    member misaligned: a corrupt tarball, not a skipped file. Here the file is
    opened once (without following a link that replaced it), read to its end
    into a spool, and the header is written for exactly the bytes that were
    read. A file gone before the open raises FileNotFoundError for the caller
    to record as VANISHED.

    `O_NONBLOCK` is there so the open itself can never hang: a FIFO that took
    the file's place between the classification and this open would otherwise
    park the whole backup until someone writes to it. With it the open returns
    at once and the `fstat` below refuses it as no longer a regular file."""
    fd = os.open(
        path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0),
    )
    with os.fdopen(fd, "rb") as fh:
        if not stat.S_ISREG(os.fstat(fh.fileno()).st_mode):
            raise OSError(f"{path} is no longer a regular file")
        info = tf.gettarinfo(arcname=arcname, fileobj=fh)
        # Every name of a hard-linked file travels as its own regular member,
        # as OpenClaw's archiver does: `gettarinfo` answers a second name with
        # a data-less LNKTYPE header, and the bytes written after it here
        # would misalign the rest of the archive.
        info.type = tarfile.REGTYPE
        info.linkname = ""
        with tempfile.SpooledTemporaryFile(
            max_size=_SNAPSHOT_SPOOL_BYTES, dir=str(spool_dir),
        ) as spool:
            shutil.copyfileobj(fh, spool)
            info.size = spool.tell()
            spool.seek(0)
            tf.addfile(info, spool)
    return info.size


def _add_member(
    tf: tarfile.TarFile, path: Path, *, arcname: str, spool_dir: Path,
) -> int:
    """A directory or link as its header; a regular file as a snapshot.

    The entry is classified ONCE, by `gettarinfo` — which lstats it and never
    follows a link. Looking the name up a second time (what `TarFile.add`
    does) would let a directory or link that has become a regular file in
    between be copied by name, header first: exactly the misaligned archive
    `_add_file_snapshot` exists to prevent. A regular file — including the
    second name of a hard-linked one, which travels whole here — goes to the
    snapshot, which re-checks the type against its own descriptor. Everything
    else is written as a header and nothing more, from the entry that was
    classified; those headers carry no data, so no later member can shift.
    A type tar has no member for (a socket) is skipped, as `add` skips it."""
    info = tf.gettarinfo(str(path), arcname=arcname)
    if info is None:
        return 0
    if info.isreg() or info.islnk():
        return _add_file_snapshot(tf, path, arcname=arcname, spool_dir=spool_dir)
    tf.addfile(info)
    return 0


def _add_tree(
    tf: tarfile.TarFile,
    *,
    src: Path,
    arcname: str,
    kind: str,
    skipped: list[dict[str, str]],
    seen: set[str],
    spool_dir: Path,
) -> int:
    """Add `src` (a directory) under `arcname`, returning bytes of regular
    files added. Symlinks are stored as links, not followed — following them
    would let a link inside `skills/` pull an arbitrary tree into the archive.

    A member we cannot read is appended to `skipped`, which lands in the
    manifest. One unreadable file must not lose the customer the other
    thousand, but it must not vanish either: a backup quietly missing a file
    is only discovered at restore, when it is far too late to do anything.
    A member that is GONE by the time it is read is recorded as VANISHED —
    the agent deleted it mid-backup, which is not a fault of the box.

    `seen` holds every member name already in the archive: a name is written
    once, first come first kept, and a second claim on it is recorded rather
    than written as a duplicate member."""
    total = 0
    tf.add(src, arcname=arcname, recursive=False)
    seen.add(arcname)
    for entry in _walk(src, kind=kind, skipped=skipped):
        rel = entry.relative_to(src)
        if _is_transient(rel):
            continue
        name = f"{arcname}/{rel.as_posix()}"
        if name in seen:
            skipped.append({
                "kind": kind, "path": rel.as_posix(), "reason": "duplicate archive path",
            })
            continue
        try:
            total += _add_member(tf, entry, arcname=name, spool_dir=spool_dir)
        except FileNotFoundError:
            skipped.append({"kind": kind, "path": rel.as_posix(), "reason": VANISHED})
            continue
        except OSError as e:
            log.warning("skipping unreadable %s: %s", entry, e)
            skipped.append({
                "kind": kind,
                "path": rel.as_posix(),
                "reason": f"unreadable: {e}",
            })
            continue
        seen.add(name)
    return total


def _assert_disjoint_sources(wanted: list[HermesAsset]) -> None:
    """Refuse — before the tarball is opened — two assets whose sources are
    the same place or one inside the other. Both would be written under one
    archive path (every member twice), and restore would swap the inner one
    in and then the outer one over it. Happens only when HERMES_HOME or
    CLAWBOX_HOME point somewhere unusual; the sentence names both.

    A source that is itself a symlink is left out: it is archived as one link
    member (or refused, for a directory) and never walked, so it cannot put a
    second copy of anything in the archive."""
    resolved = sorted(
        (os.path.realpath(source_path(asset)), asset.kind, str(source_path(asset)))
        for asset in wanted
        if source_path(asset).exists() and not source_path(asset).is_symlink()
    )
    for i, (real_a, kind_a, shown_a) in enumerate(resolved):
        for real_b, kind_b, shown_b in resolved[i + 1:]:
            if real_a == real_b or real_b.startswith(real_a.rstrip("/") + "/"):
                raise HermesError(
                    f"refusing to build the backup: the {kind_a} asset {shown_a!r} and the "
                    f"{kind_b} asset {shown_b!r} are the same place or one inside the other "
                    f"({real_b!r}), so both would be written under one archive path. Check "
                    "HERMES_HOME and CLAWBOX_HOME; nothing was archived",
                    failure=Failure(FAILURE_DUPLICATE, (shown_a, shown_b)),
                )


def create_archive(
    *,
    output_dir: Path,
    only_config: bool = False,
    verify: bool = True,
    now: datetime | None = None,
) -> Archive:
    """Write one `<timestamp>-hermes-backup.tar.gz` into `output_dir`.

    The filename stem MUST equal the tarball's top-level directory: restore
    derives the manifest's location from the snapshot NAME
    (`snapshot_name[:-len('.tar.gz')] + '/manifest.json'`), so a mismatch makes
    the archive unreadable by the very code that has to read it.

    Returns the same `Archive` dataclass `openclaw.create_archive` returns, so
    `runner` needs no idea which backend ran.
    """
    moment = now or datetime.now(timezone.utc)
    # Two spellings of the same instant, on purpose. The FILENAME stem cannot
    # carry ":" (it is a path on disk and an S3 object key), so it uses "-";
    # `createdAt` keeps real ISO-8601 because that is what readers parse.
    stamp = moment.strftime("%Y-%m-%dT%H-%M-%S.000Z")
    created_at = moment.strftime("%Y-%m-%dT%H:%M:%S.000Z")
    output_dir.mkdir(parents=True, exist_ok=True)
    # The name has to be UNIQUE, not merely timestamped. Two runs in the same
    # second — the nightly timer firing while somebody presses "Back up now" —
    # produced one name, and `runner` uploads under `encrypted_path.name`, so
    # the second run would overwrite the first's object in R2 and the customer
    # would be left with one recovery point where they should have two.
    # mkstemp both reserves the name and creates the file exclusively.
    fd, reserved = tempfile.mkstemp(
        prefix=f"{stamp}-", suffix="-hermes-backup.tar.gz", dir=str(output_dir),
    )
    os.close(fd)
    archive_path = Path(reserved)
    # The stem and the tarball's top-level directory MUST stay equal: restore
    # derives the manifest's location from the snapshot name.
    archive_root = archive_path.name[: -len(".tar.gz")]

    wanted = [a for a in ASSETS if a.kind in ONLY_CONFIG_KINDS] if only_config else [*ASSETS, *person_assets()]

    manifest_assets: list[dict[str, object]] = []
    skipped: list[dict[str, str]] = []
    manifest_name = f"{archive_root}/manifest.json"
    # Every member name written so far, the manifest's reserved from the start.
    seen: set[str] = {manifest_name}
    # Staging for sqlite snapshots — they cannot be added straight from the
    # live path — and for the file snapshots `_add_file_snapshot` spools.
    # 0700 because `state.db` is conversation history.
    staging = Path(tempfile.mkdtemp(prefix="clawkeep-hermes-", dir=str(output_dir)))
    try:
        os.chmod(staging, 0o700)
        _assert_disjoint_sources(wanted)
        with tarfile.open(archive_path, "w:gz") as tf:
            for asset in wanted:
                target = source_path(asset)
                # `exists()` follows symlinks, so a directory asset whose
                # source is ITSELF a symlink would be added to the tarball as a
                # single symlink member. Restore would then find that member,
                # take it as proof the asset is present, and swap the empty
                # staging directory over the live one — deleting the asset it
                # was asked to restore. Refuse here, and say so in the
                # manifest, rather than writing an archive that destroys data
                # on the way back in.
                if asset.entry == "dir" and target.is_symlink():
                    log.warning("refusing to archive symlinked directory %s", target)
                    skipped.append({
                        "kind": asset.kind,
                        "reason": f"source is a symlink to {os.readlink(target)!r}; "
                                  "a directory asset must be a real directory",
                    })
                    continue
                if not target.exists():
                    # Absent is normal, not an error: a box nobody has given a
                    # pet has no `pets/`. Recorded so a reader of the manifest
                    # can tell "was not there" from "we forgot".
                    skipped.append({"kind": asset.kind, "reason": "not present"})
                    continue

                arcname = _archive_subpath(archive_root, target)
                if arcname in seen:
                    # `_assert_disjoint_sources` makes this unreachable; kept
                    # so a regression there records instead of duplicating.
                    skipped.append({"kind": asset.kind, "reason": "duplicate archive path"})
                    continue
                try:
                    if asset.sqlite:
                        snap = staging / f"{asset.kind}.db"
                        try:
                            _sqlite_snapshot(target, snap)
                        except HermesError:
                            if target.exists():
                                raise
                            # Deleted between the look above and the open.
                            raise FileNotFoundError(target) from None
                        _add_file_snapshot(tf, snap, arcname=arcname, spool_dir=staging)
                    elif asset.entry == "file":
                        _add_member(tf, target, arcname=arcname, spool_dir=staging)
                    else:
                        _add_tree(
                            tf, src=target, arcname=arcname,
                            kind=asset.kind, skipped=skipped,
                            seen=seen, spool_dir=staging,
                        )
                    seen.add(arcname)
                except HermesError:
                    raise
                except FileNotFoundError:
                    # Listed a moment ago, gone now: the agent removed it
                    # while the backup ran. Said in the manifest; the rest of
                    # the box is still worth backing up.
                    log.warning("%s (%s) vanished during the backup; recorded as skipped",
                                asset.kind, target)
                    skipped.append({"kind": asset.kind, "reason": VANISHED})
                    continue
                except OSError as e:
                    raise HermesError(f"could not archive {asset.kind} ({target}): {e}") from e

                manifest_assets.append({
                    "kind": asset.kind,
                    "sourcePath": str(target),
                    "archivePath": arcname,
                    "entry": asset.entry,
                    "credentialBearing": asset.credential_bearing,
                    # Declared so RESTORE knows to clear the stale WAL
                    # sidecars. The archived copy came through
                    # `Connection.backup()` and is fully checkpointed, i.e.
                    # self-contained; a `-wal`/`-shm` pair left behind from
                    # the OLD database beside it is not just useless but
                    # actively dangerous, because sqlite will try to replay
                    # it against a database it does not belong to.
                    "sqlite": asset.sqlite,
                })

            if not manifest_assets:
                raise HermesError(
                    "nothing to back up: none of the Hermes state paths exist "
                    f"under {hermes_home()}",
                )

            manifest = {
                "schemaVersion": SCHEMA_VERSION,
                "agent": AGENT_ID,
                "createdAt": created_at,
                "archiveRoot": archive_root,
                "platform": "linux",
                "options": {"onlyConfig": only_config},
                "paths": {"stateDir": str(hermes_home())},
                # Out loud, in the archive itself, so anything that reads a
                # snapshot without reading this file still learns it is
                # handling secrets.
                "containsCredentials": any(
                    bool(a.get("credentialBearing")) for a in manifest_assets
                ),
                "assets": manifest_assets,
                "skipped": skipped,
            }
            blob = json.dumps(manifest, indent=2).encode("utf-8")
            info = tarfile.TarInfo(manifest_name)
            info.size = len(blob)
            info.mtime = int(moment.timestamp())
            info.mode = 0o600
            tf.addfile(info, io.BytesIO(blob))
    except Exception:
        # A half-written tarball must not survive to be uploaded and then
        # fail a restore months later.
        archive_path.unlink(missing_ok=True)
        raise
    finally:
        _rmtree_quiet(staging)

    try:
        os.chmod(archive_path, 0o600)
        size = archive_path.stat().st_size
    except OSError as e:
        raise HermesError(f"could not stat archive {archive_path}: {e}") from e

    if verify:
        try:
            verify_archive(archive_path, unique_members=True)
        except HermesError:
            archive_path.unlink(missing_ok=True)
            raise

    return Archive(
        path=archive_path,
        archive_root=archive_root,
        created_at=created_at,
        size_bytes=size,
        asset_count=len(manifest_assets),
    )


def _rmtree_quiet(p: Path) -> None:
    try:
        shutil.rmtree(p, ignore_errors=True)
    except Exception as e:  # noqa: BLE001 — cleanup must never fail a backup
        log.warning("could not clean staging %s: %s", p, e)


def read_manifest(archive: Path) -> dict:
    """Pull `<root>/manifest.json` out of a Hermes archive.

    Finds the root by scanning rather than deriving it from the filename, so
    this works on a file the caller renamed.
    """
    try:
        with tarfile.open(archive, "r:gz") as tf:
            for member in tf:
                if member.name.endswith("/manifest.json") and member.name.count("/") == 1:
                    handle = tf.extractfile(member)
                    if handle is None:
                        raise HermesError("manifest.json is not a regular file")
                    return json.loads(handle.read().decode("utf-8"))
    except (tarfile.TarError, OSError, ValueError, UnicodeDecodeError) as e:
        raise HermesError(f"could not read manifest from {archive}: {e}") from e
    raise HermesError(f"archive {archive} has no top-level manifest.json")


def verify_archive(archive: Path, *, unique_members: bool = False) -> None:
    """The Hermes half of `openclaw backup verify`.

    Checks, in order: the tarball opens; it carries a manifest; the manifest
    declares this agent and at least one asset; and EVERY declared asset
    actually has bytes under its `archivePath`. That last one is the check
    that matters — a manifest listing an asset the payload does not contain is
    exactly the archive that restores 4 of 5 assets and calls it a success.

    `unique_members` also refuses a member name that appears twice, the rule
    `openclaw backup verify` applies ("Archive contains duplicate entry
    path"). `create_archive` asks for it on the archive it just wrote; a
    restore does not, so a snapshot already in the cloud stays restorable.
    """
    manifest = read_manifest(archive)
    if manifest.get("agent") != AGENT_ID:
        raise HermesError(
            f"archive was written by {manifest.get('agent') or 'openclaw'!r}, "
            f"not {AGENT_ID!r}",
        )
    assets = manifest.get("assets")
    if not isinstance(assets, list) or not assets:
        raise HermesError("manifest declares no assets")

    wanted: dict[str, str] = {}
    for asset in assets:
        if not isinstance(asset, dict):
            raise HermesError(f"manifest asset is not an object: {asset!r}")
        sub = asset.get("archivePath")
        kind = str(asset.get("kind", "?"))
        if not isinstance(sub, str) or not sub:
            raise HermesError(f"manifest asset {kind!r} has no archivePath")
        wanted[sub] = kind

    seen: set[str] = set()
    names: set[str] = set()
    try:
        with tarfile.open(archive, "r:gz") as tf:
            for member in tf:
                name = member.name.rstrip("/")
                if unique_members and name in names:
                    raise HermesError(
                        f"archive contains duplicate entry path: {name}",
                        failure=Failure(FAILURE_DUPLICATE, (name,)),
                    )
                names.add(name)
                for sub in wanted:
                    if member.name == sub or member.name.startswith(sub + "/"):
                        seen.add(sub)
    except (tarfile.TarError, OSError) as e:
        raise HermesError(f"could not read {archive}: {e}") from e

    missing = sorted(wanted[sub] for sub in wanted if sub not in seen)
    if missing:
        raise HermesError(
            "archive is missing payload for declared asset(s): " + ", ".join(missing),
        )
