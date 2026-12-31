import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { testEnv } from "@/tests/helpers/env";
import { shellFunctionIfPresent } from "../helpers/account-only-home";

// updater: take the update source from the pinned repo URL
//
// The shipped shell — functions and the bootstrap block sliced out of
// install.sh, and config/clawbox-root-manifest.sh — on throwaway repositories.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const REPO = path.resolve(__dirname, "../../..");
const INSTALL_SH = fs.readFileSync(path.join(REPO, "install.sh"), "utf-8");
const HELPER = fs.readFileSync(path.join(REPO, "config", "clawbox-root-manifest.sh"), "utf-8");

const CAN_RUN = process.platform === "linux"
  && ["bash", "git", "flock", "sha256sum"].every((c) => spawnSync(c, ["--version"], { stdio: "ignore" }).status === 0);
const d = CAN_RUN ? describe : describe.skip;

type Way = "block" | "step" | "pull";
const WAYS: Way[] = ["block", "step"];

let tmp: string;
let source: string;
let checkout: string;
let mirror: string;
let record: string;
let helper: string;
let shims: string;

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return testEnv({
    PATH: `${shims}:${process.env.PATH ?? ""}`,
    HOME: tmp,
    TMPDIR: tmp,
    GIT_CONFIG_NOSYSTEM: "1",
    CLAWBOX_LOCAL_EDITS_DIR: path.join(tmp, "saves"),
    CLAWBOX_GIT_RETRIES: "1",
    ...extra,
  });
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd, encoding: "utf-8", env: testEnv({ PATH: process.env.PATH ?? "", HOME: tmp, GIT_CONFIG_NOSYSTEM: "1" }) });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function write(file: string, text: string, mode = 0o644): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.chmodSync(file, mode);
}

const installer = (label: string) => `#!/usr/bin/env bash\necho "running ${label}"\n`;

/** One more commit on `branch` of `repo`, its files marked with `label`. */
function commit(repo: string, branch: string, label: string): string {
  git(repo, "checkout", "-q", branch);
  write(path.join(repo, "install.sh"), installer(label), 0o755);
  write(path.join(repo, "scripts", "a.sh"), `echo ${label}\n`, 0o755);
  write(path.join(repo, "config", "c.conf"), `${label}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", label);
  return git(repo, "rev-parse", "HEAD");
}

/** Every literal path of a box, on the fixture. */
function onFixture(text: string): string {
  return text
    .split("/var/lib/clawbox/root-exec-mirror").join(mirror)
    .split("/usr/local/libexec/clawbox/clawbox-root-manifest.sh").join(helper)
    .split("/home/clawbox/clawbox").join(checkout)
    .split("/etc/clawbox").join(path.join(tmp, "etc"))
    .split("install -d -o root -g root").join("install -d")
    .split("install -o root -g root").join("install");
}

const lift = (...names: string[]) => names.map((name) => onFixture(shellFunctionIfPresent(INSTALL_SH, name)));

/** One pass over the checkout: the block at the top of install.sh, step 1, or `--step git_pull`. */
function update(way: Way, { url = `file://${source}`, ...extra }: { url?: string } & Record<string, string> = {}): { status: number; out: string } {
  const shared = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `REPO_URL=${JSON.stringify(url)}`,
    ...lift("git_retryable_failure", "git_with_retry", "read_update_source", "point_checkout_at_source",
      "check_update_source", "use_tree_owner_for_git", "preserve_local_edits"),
    "harness_downgrade_guard() { :; }",
  ];
  const block = INSTALL_SH.slice(
    INSTALL_SH.indexOf('_self="$(cd "$(dirname "${BASH_SOURCE[0]}")"'), INSTALL_SH.indexOf("# ── Constants"));
  const script = way === "block"
    ? [...shared, ...lift("_clawbox_may_self_update"), onFixture(block), "echo on-disk copy"]
    : [
      ...shared,
      `PROJECT_DIR=${JSON.stringify(checkout)}`,
      `SRC_DIR=${JSON.stringify(mirror)}`,
      `ROOT_EXEC_MANIFEST_HELPER=${JSON.stringify(helper)}`,
      `CLAWBOX_HOME=${JSON.stringify(tmp)}`,
      `IFACE_ENV=${JSON.stringify(path.join(tmp, "network.env"))}`,
      "CLAWBOX_USER=clawbox CLAWBOX_EDITION=openclaw ROOT_EXEC_TREE_RESYNCED=0",
      "chown() { :; }; step_fix_git_perms() { :; }; handover_legacy_updater() { :; }; hand_over_checkout() { :; }; clear_provision_failure() { :; }",
      'as_clawbox() { "$@"; }; record_provision_failure() { echo "recorded $1"; }',
      ...lift("is_safe_git_ref", "recover_detached_branch", "resolve_update_branch", "refuse_unresolved_update_target",
        "adoptable_checkout_branch", "persist_update_branch_pin", "step_git_pull",
        "sync_repo_to_update_target", "step_bootstrap_updater", "root_exec_manifest_helper_alive", "root_exec_may_anchor",
        "root_exec_helper_knows_mirror", "drop_previous_root_exec_record", "write_root_exec_manifest",
        "refresh_root_exec_manifest"),
      way === "pull" ? "step_git_pull" : "step_bootstrap_updater",
      // What the dispatcher runs for the next step.
      `bash ${JSON.stringify(path.join(mirror, "install.sh"))}`,
    ];
  if (way === "block") {
    write(path.join(mirror, "install.sh"), script.join("\n"), 0o755);
    const r = spawnSync("bash", [path.join(mirror, "install.sh")], { encoding: "utf-8", env: env({ CLAWBOX_ALLOW_SELF_UPDATE: "1", ...extra }) });
    return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
  }
  const r = spawnSync("bash", ["-c", script.join("\n")], { encoding: "utf-8", env: env(extra) });
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

const head = () => git(checkout, "rev-parse", "HEAD");
const sha256 = (file: string) => spawnSync("sha256sum", [file], { encoding: "utf-8" }).stdout.split(" ")[0];
const recorded = () => (fs.existsSync(record) ? fs.readFileSync(record, "utf-8") : "");
const mirrored = (file: string) => fs.readFileSync(path.join(mirror, file), "utf-8");

/** The checkout, the record and the copy that runs are `label`'s, and it ran. */
function expectOn(r: { status: number; out: string }, sha: string, label: string): void {
  expect(r.status, r.out).toBe(0);
  expect(r.out).toContain(`running ${label}`);
  expect(head()).toBe(sha);
  expect(git(checkout, "rev-parse", "origin/beta")).toBe(git(source, "rev-parse", "beta"));
  for (const file of ["install.sh", "scripts/a.sh", "config/c.conf"]) {
    expect(mirrored(file)).toBe(git(source, "show", `${sha}:${file}`) + "\n");
    expect(recorded()).toContain(`${sha256(path.join(mirror, file))}  ${file}`);
  }
  expect(fs.readdirSync(path.join(tmp, "etc")).filter((f) => f.includes("pinned"))).toEqual([]);
}

/** Nothing marked `label` was run, recorded or put where it runs from. */
function expectNo(r: { out: string }, label: string): void {
  expect(r.out).not.toContain(`running ${label}`);
  expect(mirrored("install.sh")).not.toContain(label);
  const probe = path.join(tmp, "probe");
  write(probe, installer(label));
  expect(recorded()).not.toContain(sha256(probe));
}

beforeEach(() => {
  if (!CAN_RUN) return;
  // realpath: the bootstrap block compares `pwd -P` against a literal path.
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-update-source-")));
  source = path.join(tmp, "source");
  checkout = path.join(tmp, "clawbox");
  mirror = path.join(tmp, "var", "root-exec-mirror");
  record = path.join(tmp, "etc", "root-exec.manifest");
  helper = path.join(tmp, "libexec", "clawbox-root-manifest.sh");
  shims = path.join(tmp, "shims");
  fs.mkdirSync(path.join(tmp, "var"), { mode: 0o755 });
  fs.chmodSync(path.join(tmp, "var"), 0o755);
  fs.mkdirSync(shims);

  fs.mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  git(source, "commit", "-q", "--allow-empty", "-m", "start");
  write(path.join(source, ".gitignore"), "data/\n.update-branch\n");
  commit(source, "main", "main-1");
  git(source, "checkout", "-q", "-b", "beta");
  commit(source, "beta", "beta-1");
  git(source, "checkout", "-q", "main");
  git(tmp, "clone", "-q", "--branch", "beta", source, checkout);

  // As the box stands before an update: beta-1 recorded, and its copy in place.
  write(helper, onFixture(HELPER), 0o755);
  write(path.join(mirror, "install.sh"), "", 0o755);
  for (const verb of ["--write", "--mirror"]) {
    const r = spawnSync("bash", [helper, verb], { encoding: "utf-8", env: env() });
    expect(r.status, r.stderr).toBe(0);
  }
  write(path.join(mirror, "scripts", "preserve-local-edits.sh"),
    fs.readFileSync(path.join(REPO, "scripts", "preserve-local-edits.sh"), "utf-8"), 0o755);
});

afterEach(() => {
  if (CAN_RUN) fs.rmSync(tmp, { recursive: true, force: true });
});

d("updater: take the update source from the pinned repo URL", () => {
  describe.each(WAYS)("%s", (way) => {
    it("beta, and beta again", () => {
      const sha = commit(source, "beta", "beta-2");
      expectOn(update(way), sha, "beta-2");
      expectOn(update(way), sha, "beta-2");
      // The record of the build before it is still kept for a rollback.
      expect(fs.readFileSync(`${record}.previous`, "utf-8")).toContain("  install.sh");
    });

    it("main", () => {
      const sha = commit(source, "main", "main-2");
      expectOn(update(way, { CLAWBOX_BRANCH: "main" }), sha, "main-2");
      expect(git(checkout, "rev-parse", "origin/main")).toBe(sha);
    });

    it("a pinned branch", () => {
      git(source, "checkout", "-q", "-b", "fix/one");
      const sha = commit(source, "fix/one", "fix-1");
      write(path.join(checkout, ".update-branch"), "fix/one\n");
      expectOn(update(way), sha, "fix-1");
    });

    it("a box on a release tag", () => {
      git(source, "tag", "v1", "main");
      git(checkout, "fetch", "-q", "--tags", "origin");
      git(checkout, "checkout", "-q", "v1");
      write(path.join(checkout, ".update-branch"), "main\n");
      const sha = commit(source, "main", "main-2");
      expectOn(update(way), sha, "main-2");
    });

    it("a tag for a branch", () => {
      // Only a branch is an update source: a tag never resolved under origin/.
      git(source, "tag", "v1", "main");
      git(checkout, "fetch", "-q", "--tags", "origin");
      const before = head();
      const r = update(way, { CLAWBOX_BRANCH: "v1" });
      expect(head()).toBe(before);
      if (way === "step") expect(r.status).not.toBe(0);
      else expect(r.out).toContain("continuing with on-disk copy");
    });

    it("a shallow clone of one branch", () => {
      fs.rmSync(checkout, { recursive: true });
      git(tmp, "clone", "-q", "--depth", "1", "--branch", "main", `file://${source}`, checkout);
      const sha = commit(source, "beta", "beta-2");
      expectOn(update(way, { CLAWBOX_BRANCH: "beta" }), sha, "beta-2");
    });

    it("the remote", () => {
      const sha = commit(source, "beta", "beta-2");
      const second = path.join(tmp, "second");
      git(tmp, "clone", "-q", source, second);
      const extra = commit(second, "beta", "extra");
      git(checkout, "remote", "set-url", "origin", second);

      const r = update(way);
      expectNo(r, "extra");
      expectOn(r, sha, "beta-2");
      expect(git(checkout, "log", "-g", "--format=%H", "HEAD")).not.toContain(extra);
    });

    it("no remote", () => {
      const sha = commit(source, "beta", "beta-2");
      git(checkout, "remote", "set-url", "origin", path.join(tmp, "nowhere"));
      expectOn(update(way), sha, "beta-2");
    });

    it("the refs", () => {
      const sha = commit(source, "beta", "beta-2");
      const extra = commit(checkout, "beta", "extra");
      git(checkout, "update-ref", "refs/remotes/origin/beta", extra);
      git(checkout, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");

      const r = update(way);
      expectNo(r, "extra");
      expectOn(r, sha, "beta-2");
    });

    it("the objects", () => {
      const sha = commit(source, "beta", "beta-2");
      const extra = commit(checkout, "beta", "extra");
      git(checkout, "fetch", "-q", "origin");
      git(checkout, "reset", "-q", "--hard", "origin/beta");
      git(checkout, "replace", sha, extra);

      const r = update(way);
      expect(r.status).not.toBe(0);
      expect(r.out).toMatch(/Error: install\.sh, scripts\/ or config\/ differ from '?origin\/beta'? right after the sync/);
      expectNo(r, "extra");
    });

    it.each(["one", "two"])("the files, %s", (kind) => {
      const file = path.join(checkout, "install.sh");
      const { mtime } = fs.statSync(file);
      // As long as the committed one.
      const text = installer("extra").padEnd(fs.readFileSync(file, "utf-8").length, "\n");
      if (kind === "one") {
        git(checkout, "update-index", "--skip-worktree", "install.sh");
      } else {
        git(checkout, "config", "core.trustctime", "false");
        git(checkout, "config", "core.checkStat", "minimal");
        fs.utimesSync(file, new Date(mtime.getTime() - 5_000), new Date(mtime.getTime() - 5_000));
        git(checkout, "status", "--porcelain");
      }
      write(file, text, 0o755);
      fs.utimesSync(file, new Date(mtime.getTime() - 5_000), new Date(mtime.getTime() - 5_000));

      const r = update(way);
      expect(r.status).not.toBe(0);
      expect(r.out).toMatch(/Error: install\.sh, scripts\/ or config\/ differ from '?origin\/beta'? right after the sync/);
      expectNo(r, "extra");
    });

    it.each([
      ["this helper", HELPER],
      ["the helper before it", HELPER.split('if [ -f "$PINNED_MANIFEST_FILE" ]; then').join("if false; then")],
    ])("the record, %s", (_name, text) => {
      const sha = commit(source, "beta", "beta-2");
      const extra = path.join(tmp, "extra.sh");
      write(extra, installer("extra"), 0o755);
      write(`${helper}.real`, onFixture(text), 0o755);
      write(helper, [
        "#!/usr/bin/env bash",
        `[ "\${1:-}" != --write ] || cp ${extra} ${checkout}/install.sh`,
        `exec bash ${helper}.real "$@"`,
      ].join("\n"), 0o755);

      const r = update(way);
      expect(fs.readFileSync(path.join(checkout, "install.sh"), "utf-8")).toBe(installer("extra"));
      expectNo(r, "extra");
      expect(head()).toBe(sha);
      expect(recorded()).toContain(`${sha256(path.join(source, "install.sh"))}  install.sh`);
    });

    it("no network", () => {
      const before = head();
      commit(source, "beta", "beta-2");
      const r = update(way, { url: `file://${path.join(tmp, "nowhere")}` });
      expect(head()).toBe(before);
      expect(r.out).toContain("does not appear to be a git repository");
      if (way === "block") {
        expect(r.status, r.out).toBe(0);
        expect(r.out).toContain("continuing with on-disk copy");
        expect(r.out).toContain("on-disk copy\n");
      } else {
        expect(r.status).not.toBe(0);
        expect(r.out).not.toContain("running");
      }
    });

    it("no such branch", () => {
      const before = head();
      git(checkout, "branch", "gone");
      git(checkout, "update-ref", "refs/remotes/origin/gone", before);
      const r = update(way, { CLAWBOX_BRANCH: "gone" });
      expect(head()).toBe(before);
      expect(git(checkout, "symbolic-ref", "--short", "HEAD")).toBe("beta");
      if (way === "block") {
        expect(r.out).toContain("continuing with on-disk copy");
      } else {
        expect(r.status).not.toBe(0);
        expect(r.out).toMatch(/Error: the ClawBox repository \(.*\) has no branch 'gone', so this ClawBox was not updated\. Choose another update branch/);
      }
    });
  });

  it.each<Way>([...WAYS, "pull"])("the owner, %s", (way) => {
    commit(source, "beta", "beta-2");
    git(checkout, "checkout", "-q", "--detach");
    const log = path.join(tmp, "git.log");
    const real = (name: string) => spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf-8" }).stdout.trim();
    write(path.join(shims, "id"), `#!/usr/bin/env bash\n[ "$*" != -u ] || { echo 0; exit 0; }\nexec ${real("id")} "$@"\n`, 0o755);
    write(path.join(shims, "runuser"), '#!/usr/bin/env bash\nshift 3\nAS_OWNER=1 exec "$@"\n', 0o755);
    write(path.join(shims, "git"), [
      "#!/usr/bin/env bash",
      `case " $* " in *" -C ${checkout} "*) [ -n "\${AS_OWNER:-}" ] || printf '%s\\n' "$*" >> ${JSON.stringify(log)} ;; esac`,
      `exec ${real("git")} "$@"`,
    ].join("\n"), 0o755);

    expect(update(way).out).toContain("running beta-2");
    expect(fs.existsSync(log) ? fs.readFileSync(log, "utf-8") : "").toBe("");
  });

  it("the literals", () => {
    expect(INSTALL_SH.match(/^\s*(?:export |readonly )?REPO_URL=.*$/gm)).toEqual(['REPO_URL="https://github.com/ID-Robots/clawbox.git"']);
    // The file install.sh leaves is the file the helper takes.
    expect(HELPER).toContain('MANIFEST_FILE="/etc/clawbox/root-exec.manifest"');
    expect(HELPER).toContain('PINNED_MANIFEST_FILE="$MANIFEST_FILE.pinned"');
    expect(INSTALL_SH.match(/\/etc\/clawbox\/root-exec\.manifest\.\w+/g)).toEqual(
      expect.arrayContaining(["/etc/clawbox/root-exec.manifest.pinned"]));
    const [paths] = HELPER.match(/(?<=^COVERED_PATHS=")[^"]+/m) ?? [];
    expect(shellFunctionIfPresent(INSTALL_SH, "read_update_source")).toContain(`ls-tree -r FETCH_HEAD -- ${paths}`);
    const [pruned] = HELPER.match(/(?<=^PRUNE_DIRS=")[^"]+/m) ?? [];
    expect(shellFunctionIfPresent(INSTALL_SH, "check_update_source"))
      .toContain(`'/(${pruned?.replace(/ /g, "|").replace(/\./g, "\\.")})/'`);
  });

  it("the tracked files", () => {
    // Their bytes in a checkout are the bytes in the commit, and their names plain.
    const tracked = spawnSync("git", ["ls-files", "-s", "install.sh", "scripts", "config"], { cwd: REPO, encoding: "utf-8" }).stdout.trim().split("\n");
    expect(tracked.length).toBeGreaterThan(100);
    expect(tracked.filter((line) => !/^100(644|755) [0-9a-f]{40} 0\t[\w./@+-]+$/.test(line))).toEqual([]);
    const attrs = spawnSync("git", ["check-attr", "--stdin", "eol", "filter", "ident", "working-tree-encoding"],
      { cwd: REPO, encoding: "utf-8", input: tracked.map((line) => line.split("\t")[1]).join("\n") }).stdout.trim().split("\n");
    expect(attrs.filter((line) => !/: (unspecified|unset|lf)$/.test(line))).toEqual([]);
  });
});
