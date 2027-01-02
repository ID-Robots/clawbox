"""The Hermes backup backend.

Three things are being defended here, and they are the three ways this feature
could quietly hurt someone:

  1. the archive contains what we say it contains (and NOT the 1.5 GB agent
     checkout);
  2. a backup made on a Hermes box restores, byte for byte, onto one;
  3. an archive that is missing payload for an asset it declares FAILS the
     verify instead of restoring 4 of 5 assets and reporting success.
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import socket
import sqlite3
import tarfile
from datetime import datetime, timezone
from pathlib import Path

import pytest

from clawkeep import hermes


def _populate(home: Path, clawbox: Path) -> None:
    """Build a miniature but faithful `~/.hermes`, including the bulky things
    that must NOT end up in the archive."""
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.yaml").write_text("model: hermes-4\n", encoding="utf-8")
    (home / ".env").write_text("ANTHROPIC_API_KEY=sk-secret\n", encoding="utf-8")

    conn = sqlite3.connect(home / "state.db")
    conn.execute("CREATE TABLE turns (id INTEGER PRIMARY KEY, body TEXT)")
    conn.execute("INSERT INTO turns (body) VALUES ('hello')")
    conn.commit()
    conn.close()

    (home / "memories").mkdir()
    (home / "memories" / "MEMORY.md").write_text("# memory\n", encoding="utf-8")
    (home / "skills" / "email").mkdir(parents=True)
    (home / "skills" / "email" / "SKILL.md").write_text("skill\n", encoding="utf-8")
    (home / "hooks").mkdir()
    (home / "cron").mkdir()
    (home / "sessions").mkdir()
    (home / "plugins" / "image_gen" / "clawai").mkdir(parents=True)
    (home / "plugins" / "image_gen" / "clawai" / "backend.py").write_text("x\n", encoding="utf-8")
    (home / "pairing").mkdir()
    (home / "pairing" / "device.json").write_text('{"token":"secret"}', encoding="utf-8")

    # The shared identity bridge lives outside HERMES_HOME.
    (clawbox / "agent-identity").mkdir(parents=True)
    (clawbox / "agent-identity" / "SOUL.md").write_text("I am.\n", encoding="utf-8")

    # ── everything below is what must NOT travel ──────────────────────────
    (home / "hermes-agent" / ".git").mkdir(parents=True)
    (home / "hermes-agent" / "huge.bin").write_bytes(b"\0" * 4096)
    (home / "bin").mkdir()
    (home / "bin" / "python3.11").write_bytes(b"\0" * 2048)
    (home / "cache").mkdir()
    (home / "cache" / "model_catalog.json").write_text("{}", encoding="utf-8")
    (home / "image_cache").mkdir()
    (home / "image_cache" / "a.png").write_bytes(b"\0" * 1024)
    (home / "audio_cache").mkdir()
    (home / "logs").mkdir()
    (home / "logs" / "mcp-stderr.log").write_text("noise\n", encoding="utf-8")
    (home / "models_dev_cache.json").write_text("{}", encoding="utf-8")
    (home / "config.yaml.bak").write_text("old\n", encoding="utf-8")
    (home / "config.yaml.lock").write_text("", encoding="utf-8")


@pytest.fixture()
def box(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("HERMES_HOME", str(home / ".hermes"))
    monkeypatch.setenv("CLAWBOX_HOME", str(home / ".clawbox"))
    _populate(home / ".hermes", home / ".clawbox")
    return home


def _names(archive: Path) -> list[str]:
    with tarfile.open(archive, "r:gz") as tf:
        return tf.getnames()


def _manifest(archive: Path) -> dict:
    return hermes.read_manifest(archive)


# ── what is in the archive ───────────────────────────────────────────────────

def test_archive_root_matches_the_filename_stem(box: Path, tmp_path: Path) -> None:
    """Restore locates the manifest from the snapshot NAME. If the stem and the
    tarball's top-level directory ever disagree, every Hermes archive becomes
    unreadable by the only code that has to read it."""
    out = hermes.create_archive(output_dir=tmp_path / "out")
    assert out.path.name == f"{out.archive_root}.tar.gz"
    assert f"{out.archive_root}/manifest.json" in _names(out.path)


def test_archive_carries_the_state_that_matters(box: Path, tmp_path: Path) -> None:
    out = hermes.create_archive(output_dir=tmp_path / "out")
    kinds = {a["kind"] for a in _manifest(out.path)["assets"]}
    assert kinds == {
        "config", "credentials", "sessions", "memories", "skills",
        "hooks", "cron", "session-log", "plugins", "pairing", "identity",
    }
    # `pets/` does not exist on this box: recorded as skipped, not silently
    # dropped and not an error. So is the record of other people's sessions,
    # which a box with one person has none of.
    skipped = {s["kind"] for s in _manifest(out.path)["skipped"]}
    assert skipped == {"pets", "session-owners"}


@pytest.mark.parametrize(
    "forbidden",
    ["hermes-agent", "bin", "cache", "image_cache", "audio_cache", "logs",
     "models_dev_cache.json", "config.yaml.bak", "config.yaml.lock"],
)
def test_bulk_and_transient_paths_never_travel(
    box: Path, tmp_path: Path, forbidden: str,
) -> None:
    """The allowlist's whole job. `hermes-agent/` alone is ~1.5 GB on a real
    box; sweeping it in would turn every nightly backup into an upload the
    customer's quota cannot hold."""
    out = hermes.create_archive(output_dir=tmp_path / "out")
    assert not any(f"/.hermes/{forbidden}" in n for n in _names(out.path))


def test_credential_bearing_assets_are_declared_as_such(box: Path, tmp_path: Path) -> None:
    """The archive says out loud that it holds secrets, so nothing downstream
    has to infer it from a filename."""
    manifest = _manifest(hermes.create_archive(output_dir=tmp_path / "out").path)
    flagged = {a["kind"] for a in manifest["assets"] if a["credentialBearing"]}
    assert flagged == {"credentials", "pairing"}
    assert manifest["containsCredentials"] is True


def test_only_config_is_not_a_key_dump(box: Path, tmp_path: Path) -> None:
    """A config-only snapshot is the one a customer is most likely to hand to
    support, so `.env` must not be in it."""
    out = hermes.create_archive(output_dir=tmp_path / "out", only_config=True)
    manifest = _manifest(out.path)
    assert [a["kind"] for a in manifest["assets"]] == ["config"]
    assert manifest["containsCredentials"] is False
    assert not any(n.endswith("/.env") for n in _names(out.path))


def test_session_db_is_copied_through_sqlite_not_read_raw(
    box: Path, tmp_path: Path,
) -> None:
    """A live agent holds `state.db` open in WAL mode; a raw byte copy of one
    restores as a torn database. The archived copy must open and answer."""
    out = hermes.create_archive(output_dir=tmp_path / "out")
    manifest = _manifest(out.path)
    sub = next(a["archivePath"] for a in manifest["assets"] if a["kind"] == "sessions")
    extracted = tmp_path / "state.db"
    with tarfile.open(out.path, "r:gz") as tf:
        member = tf.extractfile(sub)
        assert member is not None
        extracted.write_bytes(member.read())
    conn = sqlite3.connect(extracted)
    try:
        assert conn.execute("SELECT body FROM turns").fetchall() == [("hello",)]
    finally:
        conn.close()


@pytest.mark.skipif(os.name != "posix", reason="POSIX file modes; the device is Linux")
def test_archive_is_owner_only_on_disk(box: Path, tmp_path: Path) -> None:
    """It holds provider keys before it is encrypted. 0600 for the window in
    which the plaintext exists."""
    out = hermes.create_archive(output_dir=tmp_path / "out")
    assert (out.path.stat().st_mode & 0o777) == 0o600


def test_empty_box_refuses_rather_than_shipping_an_empty_archive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An archive with no assets would upload, list, and then fail every
    restore. Refuse at creation, where the message can still say why."""
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "nothing"))
    monkeypatch.setenv("CLAWBOX_HOME", str(tmp_path / "nothing-either"))
    (tmp_path / "nothing").mkdir()
    with pytest.raises(hermes.HermesError, match="nothing to back up"):
        hermes.create_archive(output_dir=tmp_path / "out")


def test_failed_create_leaves_no_half_written_tarball(
    box: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A truncated tarball that survived to be uploaded would fail a restore
    months later, when the customer needs it and has nothing else."""
    monkeypatch.setattr(
        hermes, "_sqlite_snapshot",
        lambda src, dest: (_ for _ in ()).throw(hermes.HermesError("boom")),
    )
    out_dir = tmp_path / "out"
    with pytest.raises(hermes.HermesError):
        hermes.create_archive(output_dir=out_dir)
    assert list(out_dir.glob("*.tar.gz")) == []


# ── verify ───────────────────────────────────────────────────────────────────

def test_verify_accepts_what_create_wrote(box: Path, tmp_path: Path) -> None:
    hermes.verify_archive(hermes.create_archive(output_dir=tmp_path / "out").path)


def test_verify_rejects_a_manifest_declaring_payload_that_is_absent(
    box: Path, tmp_path: Path,
) -> None:
    """THE false-success guard. An archive whose manifest lists an asset the
    payload does not contain restores everything else and calls it a success —
    the customer learns their sessions are gone weeks later."""
    good = hermes.create_archive(output_dir=tmp_path / "out", verify=False)
    manifest = _manifest(good.path)
    root = manifest["archiveRoot"]
    tampered = tmp_path / f"{root}.tar.gz"

    manifest["assets"].append({
        "kind": "invented",
        "sourcePath": "/home/clawbox/.hermes/invented",
        "archivePath": f"{root}/payload/posix/home/clawbox/.hermes/invented",
        "entry": "dir",
        "credentialBearing": False,
    })
    blob = json.dumps(manifest).encode("utf-8")
    with tarfile.open(good.path, "r:gz") as src, tarfile.open(tampered, "w:gz") as dst:
        for member in src:
            if member.name.endswith("manifest.json"):
                continue
            # Only regular files carry a payload stream. Asking a symlink or a
            # directory for one makes tarfile chase the link inside the
            # archive and raise KeyError.
            handle = src.extractfile(member) if member.isfile() else None
            dst.addfile(member, handle)
        info = tarfile.TarInfo(f"{root}/manifest.json")
        info.size = len(blob)
        import io
        dst.addfile(info, io.BytesIO(blob))

    with pytest.raises(hermes.HermesError, match="missing payload.*invented"):
        hermes.verify_archive(tampered)


def test_verify_refuses_an_openclaw_archive(tmp_path: Path) -> None:
    """The Hermes verifier must not pretend to have checked someone else's
    format."""
    archive = tmp_path / "snap.tar.gz"
    blob = json.dumps({"archiveRoot": "snap", "assets": [{"kind": "state"}]}).encode()
    with tarfile.open(archive, "w:gz") as tf:
        info = tarfile.TarInfo("snap/manifest.json")
        info.size = len(blob)
        import io
        tf.addfile(info, io.BytesIO(blob))
    with pytest.raises(hermes.HermesError, match="written by 'openclaw'"):
        hermes.verify_archive(archive)


def test_created_at_is_real_iso_and_the_stem_is_path_safe(
    box: Path, tmp_path: Path,
) -> None:
    moment = datetime(2026, 8, 26, 9, 30, 0, tzinfo=timezone.utc)
    out = hermes.create_archive(output_dir=tmp_path / "out", now=moment)
    # The stem carries the instant in a form that is legal as a path AND as an
    # S3 object key, and the UI parses the leading timestamp off it.
    assert out.path.name.startswith("2026-08-26T09-30-00.000Z-")
    assert out.path.name.endswith("-hermes-backup.tar.gz")
    assert ":" not in out.path.name
    # The invariant restore depends on: stem == tarball top-level directory.
    assert out.path.name == f"{out.archive_root}.tar.gz"
    # `createdAt` is real ISO-8601; only the filename has to avoid ":".
    assert _manifest(out.path)["createdAt"] == "2026-08-26T09:30:00.000Z"


def test_two_backups_in_the_same_second_do_not_collide(
    box: Path, tmp_path: Path,
) -> None:
    """The nightly timer firing while somebody presses "Back up now".

    `runner` uploads under the archive's own filename, so two runs that agreed
    on a name would have the second overwrite the first's object in R2 — the
    customer left with one recovery point where they should have had two.
    """
    moment = datetime(2026, 8, 26, 9, 30, 0, tzinfo=timezone.utc)
    first = hermes.create_archive(output_dir=tmp_path / "out", now=moment)
    second = hermes.create_archive(output_dir=tmp_path / "out", now=moment)
    assert first.path.name != second.path.name
    assert first.archive_root != second.archive_root
    assert first.path.exists() and second.path.exists()
    # Each still names its own manifest correctly.
    for made in (first, second):
        assert _manifest(made.path)["archiveRoot"] == made.archive_root
        hermes.verify_archive(made.path)


def test_each_persons_own_chats_and_memory_travel_and_nothing_else_of_their_profile(
    box: Path, tmp_path: Path,
) -> None:
    """A person who is not the owner has a profile of their own (TASK-4301).
    Its database goes through sqlite as the root one does: here it is open in
    WAL mode, with a write that is only in the sidecar."""
    profiles = box / ".hermes" / "profiles"
    maria = profiles / "clawbox-person-maria"
    (maria / "memories").mkdir(parents=True)
    (maria / "memories" / "MEMORY.md").write_text("maria's fact\n", encoding="utf-8")
    (maria / "config.yaml").write_text("model: x\n", encoding="utf-8")
    (maria / ".env").symlink_to(box / ".hermes" / ".env")
    (maria / "cache").mkdir()
    (maria / "cache" / "a.png").write_bytes(b"x")
    # Not one of theirs: another kind of profile, a name ClawBox never gives, a link.
    for name in ("work", "clawbox-staff-ivan", "clawbox-person-..x"):
        (profiles / name / "memories").mkdir(parents=True)
    (profiles / "clawbox-person-link").symlink_to(maria)
    live = sqlite3.connect(maria / "state.db")
    try:
        live.execute("PRAGMA journal_mode=WAL")
        live.execute("CREATE TABLE turns (body TEXT)")
        live.execute("INSERT INTO turns VALUES ('maria asks')")
        live.commit()
        assert (maria / "state.db-wal").stat().st_size > 0
        out = hermes.create_archive(output_dir=tmp_path / "out")
    finally:
        live.close()

    theirs = {a["kind"]: a for a in _manifest(out.path)["assets"] if "/profiles/" in a["sourcePath"]}
    assert set(theirs) == {"sessions-clawbox-person-maria", "memories-clawbox-person-maria"}
    assert theirs["sessions-clawbox-person-maria"]["sqlite"] is True
    assert not [n for n in _names(out.path) if "/profiles/" in n and not any(
        n == a["archivePath"] or n.startswith(a["archivePath"] + "/") for a in theirs.values())]
    extracted = tmp_path / "maria.db"
    with tarfile.open(out.path, "r:gz") as tf:
        member = tf.extractfile(theirs["sessions-clawbox-person-maria"]["archivePath"])
        assert member is not None
        extracted.write_bytes(member.read())
    conn = sqlite3.connect(extracted)
    try:
        assert conn.execute("SELECT body FROM turns").fetchall() == [("maria asks",)]
    finally:
        conn.close()
    # "Just the settings" has nobody's chats.
    config_only = hermes.create_archive(output_dir=tmp_path / "config", only_config=True)
    assert not [n for n in _names(config_only.path) if "/profiles/" in n]


def test_an_empty_directory_asset_survives_the_round_trip(
    box: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`~/.hermes` ships `hooks/` and `pairing/` EMPTY on a real box.

    An empty directory has no members under its prefix, only the directory
    entry itself -- which the extractor used to skip. `extracted_any` stayed
    False, the asset failed "no members under ...", and because that happens
    part-way down the asset list the customer got a cross-asset rollback
    instead of their restore. Found by running the real thing against a real
    Hermes box, so it is pinned here.
    """
    from clawkeep import restore as restore_mod

    home = box / ".hermes"
    assert not any((home / "hooks").iterdir())  # the shape that broke it

    out = hermes.create_archive(output_dir=tmp_path / "out")
    sub = next(a["archivePath"] for a in _manifest(out.path)["assets"]
               if a["kind"] == "hooks")
    staging = tmp_path / "staged"
    extracted, swap_source = restore_mod._extract_asset(
        out.path, archive_subpath=sub, staging_root=staging,
    )
    assert extracted == 0
    # A directory asset swaps the staging directory itself...
    assert swap_source == staging
    # ...and it exists and is empty, which is the whole point.
    assert staging.is_dir() and not any(staging.iterdir())


def test_a_symlinked_directory_source_is_refused_not_archived(
    box: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A directory asset whose SOURCE is a symlink.

    `Path.exists()` follows symlinks, so the archiver would have added a single
    symlink member as the asset root. Restore finds that member, takes it as
    proof the asset is there, and swaps the empty staging directory over the
    live one — deleting exactly what it was asked to restore. Refused at
    archive time instead, and recorded so the manifest is honest about it.
    """
    home = box / ".hermes"
    real = box / "skills-elsewhere"
    real.mkdir()
    (real / "SKILL.md").write_text("moved\n", encoding="utf-8")
    shutil.rmtree(home / "skills")
    try:
        (home / "skills").symlink_to(real, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("this platform will not let the test create a symlink")

    out = hermes.create_archive(output_dir=tmp_path / "out")
    manifest = _manifest(out.path)

    assert "skills" not in {a["kind"] for a in manifest["assets"]}
    reason = next(s["reason"] for s in manifest["skipped"] if s["kind"] == "skills")
    assert "symlink" in reason
    # And nothing under that name rode along in the payload.
    assert not any(n.endswith("/.hermes/skills") for n in _names(out.path))


def test_restore_refuses_a_non_directory_asset_root(tmp_path: Path) -> None:
    """The other half of the same defect, defended independently.

    Even if some other producer wrote an archive whose directory-asset root is
    a symlink, restore must refuse rather than accept the empty staging
    directory as a successful extraction.
    """
    from clawkeep import restore as restore_mod

    root = "snap-root"
    sub = f"{root}/payload/posix/home/clawbox/.hermes/skills"
    archive = tmp_path / "snap.tar.gz"
    with tarfile.open(archive, "w:gz") as tf:
        info = tarfile.TarInfo(sub)
        info.type = tarfile.SYMTYPE
        info.linkname = "../elsewhere"
        tf.addfile(info)

    with pytest.raises(restore_mod.RestoreError, match="declared as a directory asset"):
        restore_mod._extract_asset(
            archive, archive_subpath=sub, staging_root=tmp_path / "staged",
        )


def test_every_asset_kind_is_unique_so_restore_can_pin_a_destination_by_it() -> None:
    """Restore matches a manifest asset's `kind` and path against the roots
    `agent.restore_roots` builds from `hermes.ASSETS` (it never reads
    `ASSETS_BY_KIND`, which is this suite's mirror of the same list). That
    match relies on one root per kind: two assets sharing a kind would make
    it ambiguous — and the manifest would get to pick. So the kinds must be
    unique, and the mirror must still be the list, one entry for one."""
    kinds = [a.kind for a in hermes.ASSETS]
    assert len(kinds) == len(set(kinds))
    assert set(hermes.ASSETS_BY_KIND) == set(kinds)
    for asset in hermes.ASSETS:
        assert hermes.ASSETS_BY_KIND[asset.kind] is asset


# ── TASK-1000: files that vanish, and one path claimed twice ────────────────

def _skipped(archive: Path) -> list[dict]:
    return _manifest(archive)["skipped"]


def test_a_session_folder_pruned_mid_walk_is_recorded_not_fatal(
    box: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Python 3.10's `rglob` raised FileNotFoundError out of the walk for a
    directory removed while it was inside it, and the whole backup failed."""
    home = box / ".hermes"
    pruned = home / "sessions" / "4f1c"
    pruned.mkdir()
    (pruned / "scratch.json").write_text("{}", encoding="utf-8")
    real_scandir = os.scandir

    def scandir(path=None):  # the agent prunes the folder just as the walk arrives
        if isinstance(path, (str, os.PathLike)) and Path(path) == pruned:
            shutil.rmtree(pruned)
        return real_scandir(path) if path is not None else real_scandir()

    monkeypatch.setattr(hermes.os, "scandir", scandir)
    made = hermes.create_archive(output_dir=tmp_path / "out")

    assert {"kind": "session-log", "path": "4f1c", "reason": hermes.VANISHED} in _skipped(made.path)
    assert any(n.endswith("/.hermes/memories/MEMORY.md") for n in _names(made.path))


def test_a_file_deleted_between_listing_and_reading_is_recorded_not_fatal(
    box: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    home = box / ".hermes"
    doomed = home / "skills" / "email" / "draft.md"
    doomed.write_text("draft", encoding="utf-8")
    real_walk = hermes._walk

    def walk(src, **kw):
        listed = real_walk(src, **kw)
        if src == home / "skills":
            doomed.unlink()
        return listed

    monkeypatch.setattr(hermes, "_walk", walk)
    made = hermes.create_archive(output_dir=tmp_path / "out")

    vanished = {"kind": "skills", "path": "email/draft.md", "reason": hermes.VANISHED}
    assert vanished in _skipped(made.path)
    assert not any(n.endswith("/draft.md") for n in _names(made.path))


def test_a_file_that_shrinks_while_read_cannot_corrupt_the_tarball(
    box: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`TarFile.add` writes a header for the size it stat'ed, then copies: a
    file truncated in between left every later member misaligned. The header
    now follows the bytes actually read."""
    real = tarfile.TarFile.gettarinfo

    def stale_stat(self, *args, **kwargs):  # stat'ed before the agent truncated it
        info = real(self, *args, **kwargs)
        if info.isreg():
            info.size += 4096
        return info

    monkeypatch.setattr(tarfile.TarFile, "gettarinfo", stale_stat)
    made = hermes.create_archive(output_dir=tmp_path / "out")

    with tarfile.open(made.path, "r:gz") as tf:
        member = next(m for m in tf.getmembers() if m.name.endswith("/.hermes/config.yaml"))
        assert tf.extractfile(member).read() == b"model: hermes-4\n"
        assert len(tf.getmembers()) > 5


def test_an_asset_that_vanishes_after_the_look_is_recorded_not_fatal(
    box: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_add_tree = hermes._add_tree

    def add_tree(tf, *, src, kind, **kw):
        if kind == "pairing":
            raise FileNotFoundError(src)
        return real_add_tree(tf, src=src, kind=kind, **kw)

    monkeypatch.setattr(hermes, "_add_tree", add_tree)
    made = hermes.create_archive(output_dir=tmp_path / "out")

    assert {"kind": "pairing", "reason": hermes.VANISHED} in _skipped(made.path)
    assert "pairing" not in {a["kind"] for a in _manifest(made.path)["assets"]}


def test_two_assets_claiming_one_path_are_refused_before_archiving(
    box: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    home = box / ".hermes"
    # The identity bridge pointed INSIDE an allowlisted Hermes tree.
    monkeypatch.setenv("CLAWBOX_HOME", str(home / "skills"))
    (home / "skills" / "agent-identity").mkdir()
    out = tmp_path / "out"

    with pytest.raises(hermes.HermesError) as info:
        hermes.create_archive(output_dir=out)

    assert info.value.failure is not None
    assert info.value.failure.kind == "duplicate"
    assert set(info.value.failure.paths) == {
        str(home / "skills"), str(home / "skills" / "agent-identity"),
    }
    assert not any(p.name.endswith(".tar.gz") for p in out.iterdir())


def test_create_refuses_a_duplicate_member_but_restore_still_reads_one(tmp_path: Path) -> None:
    archive = tmp_path / "dup.tar.gz"
    root = "2026-09-24T03-00-00.000Z-x-hermes-backup"
    manifest = json.dumps({
        "agent": "hermes", "archiveRoot": root,
        "assets": [{"kind": "config", "archivePath": f"{root}/payload/posix/h/config.yaml"}],
    }).encode()
    with tarfile.open(archive, "w:gz") as tf:
        for name, blob in (
            (f"{root}/manifest.json", manifest),
            (f"{root}/payload/posix/h/config.yaml", b"a"),
            (f"{root}/payload/posix/h/config.yaml", b"b"),
        ):
            info = tarfile.TarInfo(name)
            info.size = len(blob)
            tf.addfile(info, __import__("io").BytesIO(blob))

    hermes.verify_archive(archive)  # a snapshot already in the cloud stays restorable
    with pytest.raises(hermes.HermesError, match="duplicate entry path"):
        hermes.verify_archive(archive, unique_members=True)


def test_a_hard_linked_file_travels_whole_under_every_name(box: Path, tmp_path: Path) -> None:
    """A second name of one inode is written as a regular member with its own
    bytes, never as a data-less hard link followed by data."""
    first = box / ".hermes" / "skills" / "email" / "a.md"
    first.write_text("same inode\n", encoding="utf-8")
    os.link(first, first.with_name("b.md"))
    made = hermes.create_archive(output_dir=tmp_path / "out")
    with tarfile.open(made.path, "r:gz") as tf:
        members = {m.name.rsplit("/", 1)[-1]: m for m in tf.getmembers() if m.name.endswith(".md")}
        for name in ("a.md", "b.md"):
            assert members[name].isreg()
            assert tf.extractfile(members[name]).read() == b"same inode\n"
        # Everything after them still reads: the stream is aligned.
        assert any(m.name.endswith("/manifest.json") for m in tf.getmembers())


def _entries(tmp_path: Path) -> Path:
    """One of every member type tar can meet in a live tree."""
    tree = tmp_path / "tree"
    (tree / "dir").mkdir(parents=True)
    (tree / "file").write_bytes(b"kept\n")
    (tree / "link").symlink_to("file")
    (tree / "dangling").symlink_to("gone")
    os.mkfifo(tree / "pipe")
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.bind(str(tree / "sock"))
    finally:
        sock.close()
    return tree


def test_a_member_is_classified_once_and_never_looked_up_by_name_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`TarFile.add` resolves the name a SECOND time. A directory or link that
    has become a regular file in between is then copied by name, header first —
    and a file the agent truncates mid-copy misaligns every later member, which
    is the corruption `_add_file_snapshot` exists to prevent. Each entry is
    classified once, and nothing but a header is written for the types that
    carry no data."""
    tree = _entries(tmp_path)

    def refuse(self, *args, **kwargs):
        raise AssertionError("_add_member looked the entry up a second time")

    monkeypatch.setattr(tarfile.TarFile, "add", refuse)
    archive = tmp_path / "members.tar"
    with tarfile.open(archive, "w") as tf:
        for name in ("dir", "link", "dangling", "pipe", "sock", "file"):
            written = hermes._add_member(tf, tree / name, arcname=name, spool_dir=tmp_path)
            assert written == (len(b"kept\n") if name == "file" else 0)

    with tarfile.open(archive) as tf:
        members = {m.name: m for m in tf.getmembers()}
        # A socket has no tar member at all, exactly as `add` skips one.
        assert set(members) == {"dir", "link", "dangling", "pipe", "file"}
        assert members["dir"].isdir()
        assert members["link"].issym() and members["link"].linkname == "file"
        assert members["dangling"].issym() and members["dangling"].linkname == "gone"
        assert members["pipe"].isfifo()
        # The stream is aligned: the member written last still reads whole.
        assert tf.extractfile(members["file"]).read() == b"kept\n"


def test_a_fifo_in_the_place_of_a_file_is_refused_instead_of_blocking(
    tmp_path: Path,
) -> None:
    """A FIFO that takes a regular file's place between the classification and
    the open would park the whole backup on `open` until someone writes to it.
    `O_NONBLOCK` returns at once and the `fstat` check refuses it."""
    pipe = tmp_path / "pipe"
    os.mkfifo(pipe)

    def blew(signum, frame):
        raise TimeoutError("the open blocked on the FIFO")

    previous = signal.signal(signal.SIGALRM, blew)
    signal.setitimer(signal.ITIMER_REAL, 5.0)
    try:
        with tarfile.open(tmp_path / "fifo.tar", "w") as tf, pytest.raises(OSError) as info:
            hermes._add_file_snapshot(tf, pipe, arcname="pipe", spool_dir=tmp_path)
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)

    # TimeoutError is an OSError too, so say which one it was.
    assert "no longer a regular file" in str(info.value)
