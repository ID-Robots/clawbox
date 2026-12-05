#!/usr/bin/env python3
"""Put back the native platform packages npm left out of OpenClaw plugin projects.

The pinned core installs an npm plugin into a project of its own under
``~/.openclaw/npm/projects/<encoded-package>`` (its
docs/plugins/dependency-resolution.md). A plugin with a native binding (LanceDB
memory, for one) lists one platform package per os/cpu/libc as optional, and
npm can leave the one for this box out of ``node_modules`` while the lockfile
still lists it (npm/cli#4828); ``npm install`` in the project then reports the
tree complete and fetches nothing. ``openclaw doctor --fix`` then fails that
plugin's state-migration detection with "Cannot find native binding", the
migrations after it are refused, and an update that ran it was left with no
gateway (TASK-3083).

For every project, each top-level package its ``package-lock.json`` lists for
THIS os, cpu and libc (npm's own matching, ``!`` negations included) that is
not in ``node_modules`` is installed by name at the locked version, with the
flags the core installs with and ``--no-save``, so ``package.json`` and the
lockfile stay as the core wrote them. A lockfile written by an npm that records
no ``libc`` is read by the package name (``-gnu`` / ``-musl``).

Run as the account that owns the projects, with that account's npm on PATH:

    python3 -I - <projects-dir> < openclaw-plugin-native-packages.py
    python3 -I openclaw-plugin-native-packages.py <projects-dir>

stderr: one line per package it installs, and how that ended.
stdout: the id of every plugin still missing one, one per line.
Always exits 0: a check that cannot run leaves the projects as they are.
"""
import glob
import json
import os
import platform
import re
import stat
import subprocess
import sys

NAME = re.compile(r"(@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*")
VERSION = re.compile(r"[0-9A-Za-z][0-9A-Za-z.+-]*")
PLUGIN_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
CPU = {"aarch64": "arm64", "arm64": "arm64", "x86_64": "x64", "amd64": "x64", "armv7l": "arm"}
NPM_FLAGS = ["--no-save", "--omit=dev", "--omit=peer", "--legacy-peer-deps",
             "--ignore-scripts", "--no-audit", "--no-fund"]


def say(line):
    print(line, file=sys.stderr, flush=True)


# Without blocking, and only a regular file: a FIFO in a project would
# otherwise hold the update step.
def read_json(path):
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK), encoding="utf-8") as fh:
            if not stat.S_ISREG(os.fstat(fh.fileno()).st_mode):
                return None
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


# npm-install-checks' checkList: a plain entry must match, a `!` entry must not.
def allowed(value, wanted):
    if wanted is None:
        return True
    if isinstance(wanted, str):
        wanted = [wanted]
    if not isinstance(wanted, list):
        return False
    if wanted == ["any"]:
        return True
    negated, match = 0, False
    for entry in wanted:
        entry = str(entry)
        if entry.startswith("!"):
            negated += 1
            if entry[1:] == value:
                return False
        elif entry == value:
            match = True
    return match or negated == len(wanted)


def libc_of(name, entry):
    if "libc" in entry:
        return entry["libc"]
    if "musl" in name:
        return ["musl"]
    if "gnu" in name:
        return ["glibc"]
    return None


def plugin_id(project, pkg):
    deps = pkg.get("dependencies") if pkg else None
    for dep in deps if isinstance(deps, dict) else {}:
        manifest = read_json(os.path.join(project, "node_modules", dep, "openclaw.plugin.json"))
        pid = manifest.get("id") if manifest else None
        if isinstance(pid, str) and PLUGIN_ID.fullmatch(pid):
            return pid
    # One safe word: it reaches `openclaw plugins disable` and the owner's card.
    return re.sub(r"[^A-Za-z0-9._-]", "_", os.path.basename(project)).lstrip("._-") or "plugin"


def missing(project, host):
    lock = read_json(os.path.join(project, "package-lock.json"))
    packages = lock.get("packages") if lock else None
    for key, entry in sorted(packages.items()) if isinstance(packages, dict) else []:
        name = key[len("node_modules/"):] if key.startswith("node_modules/") else ""
        # Top level only: a nested one installed by name would land at the top.
        if not NAME.fullmatch(name) or not isinstance(entry, dict):
            continue
        if entry.get("dev") or entry.get("peer") or entry.get("link") or entry.get("inBundle"):
            continue
        if "os" not in entry and "cpu" not in entry:
            continue
        if entry.get("name") not in (None, name):
            continue
        version = entry.get("version")
        if not isinstance(version, str) or not VERSION.fullmatch(version):
            continue
        if not (allowed(host["os"], entry.get("os")) and allowed(host["cpu"], entry.get("cpu"))
                and (host["os"] != "linux" or allowed(host["libc"], libc_of(name, entry)))):
            continue
        if not os.path.isfile(os.path.join(project, key, "package.json")):
            yield name, version


def main():
    root = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        projects = sorted(os.listdir(root))
    except OSError:
        return
    host = {
        "os": platform.system().lower(),
        "cpu": CPU.get(platform.machine().lower(), platform.machine().lower()),
        # Unknown matches no libc a package names, as in npm.
        "libc": "glibc" if platform.libc_ver()[0] == "glibc" else ("musl" if glob.glob("/lib/ld-musl-*") else ""),
    }
    still = set()
    for entry in projects:
        project = os.path.join(root, entry)
        if os.path.islink(project) or not os.path.isdir(project):
            continue
        pid = None
        for name, version in missing(project, host):
            pid = pid or plugin_id(project, read_json(os.path.join(project, "package.json")))
            spec = "%s@%s" % (name, version)
            say("  OpenClaw plugin %s: its lockfile lists %s for %s/%s/%s, and npm left it out; installing it"
                % (pid, spec, host["os"], host["cpu"], host["libc"]))
            try:
                ran = subprocess.run(["npm", "install", "--prefix", project] + NPM_FLAGS + [spec],
                                     stdin=subprocess.DEVNULL, capture_output=True, text=True)
                said = (ran.stderr or ran.stdout or "").strip().splitlines()
                rc = ran.returncode
            except OSError as err:
                said, rc = [str(err)], -1
            if rc == 0 and os.path.isfile(os.path.join(project, "node_modules", name, "package.json")):
                say("    installed")
                continue
            say("    WARN: not installed (npm exit %s%s)" % (rc, ": " + said[-1][:200] if said else ""))
            if pid not in still:
                still.add(pid)
                print(pid, flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as err:  # never the reason an update stops
        say("  WARN: the OpenClaw plugin native-package check could not finish: %s" % err)
