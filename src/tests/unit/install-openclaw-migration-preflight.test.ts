import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// A real bash and python per case: vitest's 5 s default is not enough on a
// loaded runner (src/tests/unit/test-timeout-hygiene.test.ts).
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * The 9.x -> 10.x schema migration of a customer box with ~10 GB agent
 * databases needed 30-56 GB free disk for the copies `doctor --fix` keeps. A
 * migration started on a disk that cannot hold them ran out after the new core
 * was already live, and the gateway came up reporting ready with every agent
 * degraded. `step_openclaw_install` now asks first — of the STAGED core's own
 * `openclaw.schemaVersions`, before the promotion — and refuses with a sentence
 * the updater shows (its `Error:` line), leaving the box on the core it had.
 *
 * Driven under bash with the shipped functions and the shipped helper, over
 * real SQLite files; only npm, systemctl and the free space are stood in for.
 */
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const INSTALL_SH = readFileSync(path.join(REPO, "install.sh"), "utf-8");
const HELPER = path.join(REPO, "scripts", "openclaw-db-maintenance.py");
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

function shellFunction(name: string): string {
  const start = INSTALL_SH.indexOf(`\n${name}() {`);
  if (start < 0) throw new Error(`${name} not found in install.sh`);
  const end = INSTALL_SH.indexOf("\n}", start + 1);
  return `${INSTALL_SH.slice(start + 1, end)}\n}`;
}

function assignment(name: string): string {
  const m = new RegExp(`^${name}=.*$`, "m").exec(INSTALL_SH);
  return m ? m[0] : `${name}=""`;
}

let dir: string;
let prefix: string;
let home: string;
let project: string;
let src: string;
const calls = () => readFileSync(path.join(dir, "calls"), "utf-8").split("\n").filter(Boolean);
const statusFile = () => JSON.parse(readFileSync(path.join(project, "data", "openclaw-migration-status.json"), "utf-8"));
const liveVersion = () => spawnSync("bash", [path.join(prefix, "bin", "openclaw"), "--version"], { encoding: "utf-8" }).stdout;

function makeDb(file: string, userVersion: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const r = spawnSync("python3", ["-c", [
    "import sqlite3, sys",
    "c = sqlite3.connect(sys.argv[1])",
    "c.execute('CREATE TABLE t(b BLOB)')",
    "c.executemany('INSERT INTO t VALUES (?)', [(b'x' * 3000,) for _ in range(200)])",
    "c.execute('PRAGMA user_version=%d' % int(sys.argv[2]))",
    "c.commit(); c.close()",
  ].join("\n"), file, String(userVersion)], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(r.stderr);
}

/** A core tree: a launcher that answers --version (and doctor), and its package.json. */
function writeCore(root: string, version: string, agent: number, state: number, doctor: "ok" | "incomplete" = "ok"): void {
  const pkg = path.join(root, "lib", "node_modules", "openclaw");
  mkdirSync(pkg, { recursive: true });
  mkdirSync(path.join(root, "bin"), { recursive: true });
  writeFileSync(path.join(pkg, "openclaw.mjs"), `#!/usr/bin/env bash
if [ "\${1:-}" = doctor ]; then
  printf 'doctor %s\\n' "$*" >> ${JSON.stringify(path.join(dir, "calls"))}
  ${doctor === "ok" ? "echo 'Doctor complete'; exit 0" : "echo 'startup migrations did not complete'; exit 1"}
fi
echo "OpenClaw ${version} (test)"
`);
  chmodSync(path.join(pkg, "openclaw.mjs"), 0o755);
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "openclaw", version, openclaw: { schemaVersions: { agent, state } } }));
  try { rmSync(path.join(root, "bin", "openclaw")); } catch { /* none yet */ }
  symlinkSync("../lib/node_modules/openclaw/openclaw.mjs", path.join(root, "bin", "openclaw"));
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "clawbox-migration-preflight-"));
  prefix = path.join(dir, "npm-global");
  home = path.join(dir, "home");
  project = path.join(dir, "project");
  src = path.join(dir, "src");
  mkdirSync(path.join(project, "data"), { recursive: true });
  mkdirSync(path.join(src, "config"), { recursive: true });
  mkdirSync(path.join(src, "scripts"), { recursive: true });
  writeFileSync(path.join(dir, "calls"), "");
  writeFileSync(path.join(src, "config", "openclaw-target.txt"), "2026.10.3\n");
  // The 9.x box: its core and the databases it migrated to that core's schemas.
  writeCore(prefix, "2026.9.4", 21, 17);
  makeDb(path.join(home, ".openclaw", "agents", "main", "agent", "openclaw-agent.sqlite"), 21);
  makeDb(path.join(home, ".openclaw", "state", "openclaw.sqlite"), 17);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * The helper the step hands to python, as shipped — or wrapped so every
 * statvfs it asks answers `freeBytes`, which is how a full disk is stood in for.
 */
function installHelper(freeBytes: number | null): void {
  const target = path.join(src, "scripts", "openclaw-db-maintenance.py");
  if (freeBytes === null) {
    writeFileSync(target, readFileSync(HELPER, "utf-8"));
    return;
  }
  writeFileSync(target, [
    "import runpy, sys",
    `sys.argv = [${JSON.stringify(HELPER)}] + sys.argv[1:] + ["--free-bytes-override", "${freeBytes}"]`,
    `runpy.run_path(${JSON.stringify(HELPER)}, run_name="__main__")`,
  ].join("\n"));
}

/**
 * A doctor that answers each call from its own script: call n prints
 * doctor-<n>.out and exits doctor-<n>.rc, and logs its argv with the service
 * repair policy it was handed. A call nobody scripted fails loudly.
 */
function scriptDoctor(passes: Array<{ out: string; rc: number }>): void {
  passes.forEach((p, i) => {
    writeFileSync(path.join(dir, `doctor-${i + 1}.out`), p.out);
    writeFileSync(path.join(dir, `doctor-${i + 1}.rc`), String(p.rc));
  });
  const q = (name: string) => JSON.stringify(path.join(dir, name));
  writeFileSync(path.join(dir, "doctor.sh"), `n=$(( $(cat ${q("doctor-count")} 2>/dev/null || echo 0) + 1 ))
echo "$n" > ${q("doctor-count")}
printf 'doctor %s policy=%s\\n' "$*" "\${OPENCLAW_SERVICE_REPAIR_POLICY:-unset}" >> ${q("calls")}
[ -f ${q("doctor-")}"$n.rc" ] || { echo "UNSCRIPTED doctor call $n"; exit 99; }
cat ${q("doctor-")}"$n.out"
exit "$(cat ${q("doctor-")}"$n.rc")"
`);
}

function doctorBody(doctor: "ok" | "incomplete" | "scripted" | undefined): string {
  if (doctor === "scripted") return `exec bash ${JSON.stringify(path.join(dir, "doctor.sh"))} "$@"`;
  return `printf 'doctor %s\\n' "$*" >> ${JSON.stringify(path.join(dir, "calls"))}
  ${doctor === "incomplete" ? "echo 'startup migrations did not complete'; exit 1" : "echo 'Doctor complete'; exit 0"}`;
}

function runStep(opts: {
  freeBytes?: number | null;
  doctor?: "ok" | "incomplete" | "scripted";
  helper?: boolean;
  /** `set -e` as install.sh dispatches the step, and stderr folded into stdout in order. */
  asDispatched?: boolean;
} = {}) {
  if (opts.helper !== false) installHelper(opts.freeBytes ?? null);
  const bin = path.join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const npm = path.join(bin, "npm");
  writeFileSync(npm, `#!/usr/bin/env bash
printf 'npm %s\\n' "$*" >> ${JSON.stringify(path.join(dir, "calls"))}
prev=""
for a in "$@"; do case "$prev" in --prefix) stage="$a" ;; esac; prev="$a"; done
# A plugin's native package, installed by name into its project (TASK-3083).
case " $* " in *" --no-save "*)
  [ ! -f ${JSON.stringify(path.join(dir, "npm-native.rc"))} ] || exit "$(cat ${JSON.stringify(path.join(dir, "npm-native.rc"))})"
  spec="\${*: -1}"
  mkdir -p "$stage/node_modules/\${spec%@*}" && echo '{}' > "$stage/node_modules/\${spec%@*}/package.json"
  exit 0 ;;
esac
mkdir -p "$stage/bin" "$stage/lib/node_modules/openclaw"
cat > "$stage/lib/node_modules/openclaw/openclaw.mjs" <<'EOF'
#!/usr/bin/env bash
if [ "\${1:-}" = plugins ]; then
  printf 'openclaw %s\\n' "$*" >> ${JSON.stringify(path.join(dir, "calls"))}
  [ ! -f ${JSON.stringify(path.join(dir, "plugins.rc"))} ] || exit "$(cat ${JSON.stringify(path.join(dir, "plugins.rc"))})"
  # An id the core does not know fails the whole call, as on a board.
  for a in "$@"; do ! grep -qxF -- "$a" ${JSON.stringify(path.join(dir, "plugins-unknown"))} 2>/dev/null || { echo "Plugin not installed: $a"; exit 1; }; done
  : > ${JSON.stringify(path.join(dir, "plugins-disabled"))}
  exit 0
fi
if [ "\${1:-}" = doctor ]; then
  ${doctorBody(opts.doctor)}
fi
if [ "\${1:-}" = update ]; then
  printf 'update %s policy=%s\\n' "$*" "\${OPENCLAW_SERVICE_REPAIR_POLICY:-unset}" >> ${JSON.stringify(path.join(dir, "calls"))}
  exit 0
fi
echo "OpenClaw 2026.10.3 (new)"
EOF
chmod 755 "$stage/lib/node_modules/openclaw/openclaw.mjs"
printf '{"name":"openclaw","version":"2026.10.3","openclaw":{"schemaVersions":{"agent":24,"state":20}}}' > "$stage/lib/node_modules/openclaw/package.json"
ln -s ../lib/node_modules/openclaw/openclaw.mjs "$stage/bin/openclaw"
`);
  chmodSync(npm, 0o755);
  const log = JSON.stringify(path.join(dir, "calls"));
  const program = [
    opts.asDispatched ? "set -euo pipefail\nexec 2>&1" : "set -uo pipefail",
    `NPM_PREFIX=${JSON.stringify(prefix)}`,
    `OPENCLAW_BIN=${JSON.stringify(path.join(prefix, "bin", "openclaw"))}`,
    `SRC_DIR=${JSON.stringify(src)}`,
    `CLAWBOX_HOME=${JSON.stringify(home)}`,
    `PROJECT_DIR=${JSON.stringify(project)}`,
    `CLAWBOX_USER=${JSON.stringify(process.env.USER ?? "clawbox")}`,
    assignment("OPENCLAW_VERSION"),
    assignment("OPENCLAW_NODE_ENGINE"),
    assignment("OPENCLAW_SERVICE_REPAIR_POLICY"),
    "is_hermes_edition() { return 1; }",
    "has_openclaw_harness() { return 0; }",
    "ensure_clawbox_bashrc_path() { :; }",
    "ensure_openclaw_node_engine() { :; }",
    "node_engine_remedy() { :; }",
    "chown() { :; }",
    shellFunction("hand_over_home_path"),
    "flush_core_to_disk() { :; }",
    `stop_openclaw_gateways_for_migration() { printf 'stop-gateways\\n' >> ${log}; }`,
    `systemctl() { printf 'systemctl %s\\n' "$*" >> ${log}; }`,
    "openclaw_version_is_v2() { return 0; }",
    'as_clawbox() { while [ "${1:-}" = "-H" ]; do shift; done; "$@"; }',
    // The probes install.sh asks as the service account (runuser -u … -- cmd…).
    'runuser() { shift 2; [ "${1:-}" = "--" ] && shift; "$@"; }',
    "remove_shadowing_system_openclaw() { :; }",
    // Its own suite: install-rebuild-checkout-rollback.test.ts.
    "keep_checkout_with_installed_core() { :; }",
    shellFunction("recover_parked_openclaw_core"),
    shellFunction("promote_staged_openclaw_core"),
    shellFunction("openclaw_migration_complete"),
    shellFunction("openclaw_db_maintenance"),
    shellFunction("openclaw_migration_disk_preflight"),
    // The shipped record, logged on the way in so a case can count the verdicts.
    shellFunction("openclaw_record_migration_verdict")
      .replace("openclaw_record_migration_verdict() {", "shipped_record_migration_verdict() {"),
    `openclaw_record_migration_verdict() { printf 'verdict %s\\n' "$1" >> ${log}; shipped_record_migration_verdict "$@"; }`,
    // The fast path and its marker have a suite of their own
    // (install-openclaw-fast-path.test.ts); every case here is a full path.
    'openclaw_refresh_fast_path_check() { OPENCLAW_REFRESH_WHY="fixture: full path"; return 1; }',
    "openclaw_refresh_marker_clear() { :; }",
    // The plugin refresh after the migration is not this suite's: cut there.
    shellFunction("step_openclaw_install").replace(/\n  # The plugin refresh after doctor[\s\S]*$/, "\n}"),
    "step_openclaw_install",
  ].join("\n");
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
  // Not inherited: doctor must get the service-repair policy from the step itself.
  delete env.OPENCLAW_SERVICE_REPAIR_POLICY;
  return spawnSync("bash", ["-c", program], { encoding: "utf-8", timeout: 25_000, maxBuffer: 64 * 1024 * 1024, env });
}

describe.skipIf(!hasPython3)("step_openclaw_install: free disk before the schema migration", () => {
  it("refuses a core whose migration the disk cannot hold, before anything is swapped, and brings the gateway back", () => {
    const r = runStep({ freeBytes: 2_000_000 });
    expect(r.status).not.toBe(0);
    const errorLines = r.stderr.split("\n").filter((l) => l.startsWith("Error:"));
    expect(errorLines.pop()).toMatch(
      /^Error: OpenClaw 2026\.10\.3 has to migrate .* of agent data and needs about .* free on the disk, but only 2\.0 MB is free\. Free up .* and run the update again; nothing was changed\.$/,
    );
    // The 9.x core is still the live one, the stage is gone, doctor never ran.
    expect(liveVersion()).toContain("2026.9.4");
    expect(existsSync(path.join(prefix, ".openclaw-stage"))).toBe(false);
    expect(calls().some((c) => c.startsWith("doctor"))).toBe(false);
    expect(calls()).toContain("systemctl start clawbox-gateway.service");
    expect(statusFile()).toMatchObject({ state: "blocked", reason: "insufficient-disk", freeBytes: 2_000_000, preflight: { target: "2026.10.3" } });
  });

  it("promotes and migrates when the disk has room, and records the migration complete", () => {
    const r = runStep({ freeBytes: 1024 ** 4 });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(liveVersion()).toContain("2026.10.3");
    expect(calls()).toContain("doctor doctor --fix --non-interactive");
    expect(statusFile()).toMatchObject({ source: "install", doctor: { core: "2026.10.3", verdict: "complete" }, preflight: null });
  });

  it("records an incomplete migration, which the gateway's status then reports as degraded", () => {
    const r = runStep({ freeBytes: 1024 ** 4, doctor: "incomplete" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/OpenClaw migration did not complete; leaving the gateway stopped/);
    expect(statusFile()).toMatchObject({ state: "degraded", doctor: { core: "2026.10.3", verdict: "incomplete" } });
  });

  it("asks again before doctor when the core is already at the pin, and leaves the gateway stopped on a refusal", () => {
    writeCore(prefix, "2026.10.3", 24, 20);
    const r = runStep({ freeBytes: 2_000_000 });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/^Error: OpenClaw 2026\.10\.3 has to migrate .*; leaving the gateway stopped$/m);
    expect(calls().some((c) => c.startsWith("doctor"))).toBe(false);
    expect(calls()).not.toContain("systemctl start clawbox-gateway.service");
    expect(calls().some((c) => c.startsWith("npm "))).toBe(false);
  });

  it("does not ask twice when it already asked of the staged core", () => {
    const r = runStep({ freeBytes: 1024 ** 4 });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect((r.stdout.match(/migrates 2 database\(s\)/g) ?? []).length).toBe(1);
  });

  it("stands down, and migrates as before, when the helper is not there", () => {
    const r = runStep({ helper: false });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stderr).toMatch(/openclaw-db-maintenance\.py is missing; the OpenClaw database checks are skipped/);
    expect(liveVersion()).toContain("2026.10.3");
  });
});

/**
 * The other direction: a box that ran OpenClaw 2026.10.6 (agent schema 25)
 * asked to install 2026.10.3 (agent schema 24) — a switch back to a branch that
 * still pins it, or any rollback. 2026.10.3's repair step refuses a newer
 * database outright, and the step used to promote it anyway and stop there with
 * the gateway left stopped. The staged core (the npm stub) is 2026.10.3.
 */
describe.skipIf(!hasPython3)("step_openclaw_install: a core older than the databases on disk", () => {
  const agentDb = () => path.join(home, ".openclaw", "agents", "main", "agent", "openclaw-agent.sqlite");
  const backupDir = () => path.join(dir, "backup");

  function newerBox(): void {
    writeCore(prefix, "2026.10.6", 25, 20);
    makeDb(agentDb(), 25);
    rmSync(path.join(home, ".openclaw", "state", "openclaw.sqlite"));
    makeDb(path.join(home, ".openclaw", "state", "openclaw.sqlite"), 20);
  }

  function authorize(over: Record<string, unknown> = {}): void {
    mkdirSync(backupDir(), { recursive: true });
    writeFileSync(path.join(project, "data", "harness-downgrade.json"), JSON.stringify({
      version: 1,
      openclaw: "2026.10.3",
      hermes: null,
      hermesCommit: null,
      backupDir: backupDir(),
      authorizedAt: new Date().toISOString(),
      authorizedAtEpoch: Math.floor(Date.now() / 1000),
      ...over,
    }));
  }

  it("refuses it before the promotion, keeps the newer core, and brings the gateway back", () => {
    rmSync(agentDb());
    newerBox();
    const r = runStep({ freeBytes: 1024 ** 4 });
    expect(r.status).not.toBe(0);
    const errorLines = r.stderr.split("\n").filter((l) => l.startsWith("Error:"));
    expect(errorLines.pop()).toBe(
      `Error: This box's OpenClaw data is newer than OpenClaw 2026.10.3: ${agentDb()} is on agent schema 25, `
      + "and OpenClaw 2026.10.3 supports schema 24. An older OpenClaw cannot open data a newer one has written, "
      + "so it was not installed and nothing was changed. Stay on an update branch whose OpenClaw supports agent "
      + "schema 25 or newer, or choose \"Back up and update anyway\" in Settings > System Update, which backs the data up first.",
    );
    expect(liveVersion()).toContain("2026.10.6");
    expect(existsSync(path.join(prefix, ".openclaw-stage"))).toBe(false);
    expect(calls().some((c) => c.startsWith("doctor"))).toBe(false);
    // NOT left stopped: the box keeps its assistant.
    expect(calls()).toContain("systemctl start clawbox-gateway.service");
    expect(existsSync(agentDb())).toBe(true);
  });

  it("with the owner's override for this core, sets the newer databases aside beside the backup and installs it", () => {
    rmSync(agentDb());
    newerBox();
    authorize();
    const r = runStep({ freeBytes: 1024 ** 4 });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(liveVersion()).toContain("2026.10.3");
    const moved = path.join(backupDir(), "openclaw-newer-schema", "agents", "main", "agent", "openclaw-agent.sqlite");
    expect(existsSync(moved)).toBe(true);
    expect(existsSync(agentDb())).toBe(false);
    // Only the database the older core cannot open: the state database (20) stays.
    expect(existsSync(path.join(home, ".openclaw", "state", "openclaw.sqlite"))).toBe(true);
    expect(r.stdout).toMatch(/^CLAWBOX-WARN\[harness-downgrade-set-aside\]: OpenClaw 2026\.10\.3 cannot open 1 database/m);
    expect(calls()).toContain("doctor doctor --fix --non-interactive");
  });

  /**
   * TASK-3349, both seen on a board going 2026.12.6 -> 2026.12.2: the client
   * credentials store, bound to the state database it was copied from, left
   * beside a fresh one ("Existing client credentials belong to a previous
   * shared database"), and the config stamp every older gateway refuses
   * ("this OpenClaw binary (2026.12.2) is older than the config last written
   * by OpenClaw 2026.12.6").
   */
  describe("the client credentials and the config stamp", () => {
    const stateDb = () => path.join(home, ".openclaw", "state", "openclaw.sqlite");
    const creds = () => path.join(home, ".openclaw", "client", "credentials.sqlite");
    const config = () => path.join(home, ".openclaw", "openclaw.json");
    const aside = (...p: string[]) => path.join(backupDir(), "openclaw-newer-schema", ...p);
    const ORIGINAL = '{\n  "meta": { "lastTouchedVersion": "2026.10.6" },\n  "gateway": {"port": 18789}\n}\n';

    beforeEach(() => {
      rmSync(agentDb());
      newerBox();
      makeDb(creds(), 1);
      writeFileSync(`${creds()}-wal`, "committed-only-here");
      writeFileSync(config(), ORIGINAL);
    });

    it("with the override, go with the state database and back to the core installed", () => {
      rmSync(stateDb());
      makeDb(stateDb(), 21);
      authorize();
      const r = runStep({ freeBytes: 1024 ** 4 });
      expect(r.status, r.stderr + r.stdout).toBe(0);
      expect(existsSync(aside("state", "openclaw.sqlite"))).toBe(true);
      expect(existsSync(aside("client", "credentials.sqlite"))).toBe(true);
      expect(readFileSync(aside("client", "credentials.sqlite-wal"), "utf-8")).toBe("committed-only-here");
      expect(existsSync(creds())).toBe(false);
      expect(existsSync(`${creds()}-wal`)).toBe(false);
      expect(r.stdout).toMatch(/^CLAWBOX-WARN\[harness-downgrade-set-aside\]: OpenClaw 2026\.10\.3 cannot open 2 database/m);
      // That one value, byte for byte the rest; the file as it was kept beside the databases.
      expect(readFileSync(config(), "utf-8")).toBe(ORIGINAL.replace('"2026.10.6"', '"2026.10.3"'));
      expect(readFileSync(aside("openclaw.json"), "utf-8")).toBe(ORIGINAL);
      expect(calls()).toContain("doctor doctor --fix --non-interactive");
    });

    it("with the override, stay beside a state database the older core can open; the stamp still goes back", () => {
      authorize();
      const r = runStep({ freeBytes: 1024 ** 4 });
      expect(r.status, r.stderr + r.stdout).toBe(0);
      expect(existsSync(stateDb())).toBe(true);
      expect(readFileSync(`${creds()}-wal`, "utf-8")).toBe("committed-only-here");
      expect(existsSync(aside("client"))).toBe(false);
      expect(readFileSync(config(), "utf-8")).toBe(ORIGINAL.replace('"2026.10.6"', '"2026.10.3"'));
    });

    it("come back beside the state database when it cannot follow them", () => {
      rmSync(stateDb());
      makeDb(stateDb(), 21);
      authorize();
      // Something already at the state database's place in the backup: its move fails.
      mkdirSync(path.join(aside("state", "openclaw.sqlite"), "openclaw.sqlite"), { recursive: true });
      const r = runStep({ freeBytes: 1024 ** 4 });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/could not all be set aside/);
      expect(existsSync(stateDb())).toBe(true);
      expect(existsSync(creds())).toBe(true);
      expect(readFileSync(`${creds()}-wal`, "utf-8")).toBe("committed-only-here");
      expect(existsSync(aside("client", "credentials.sqlite"))).toBe(false);
      expect(readFileSync(config(), "utf-8")).toBe(ORIGINAL);
    });

    it("leave the stamp alone when the disk check then refuses the core", () => {
      authorize();
      // A database behind the core's schema that the disk cannot migrate.
      const behindDb = path.join(home, ".openclaw", "agents", "ops", "agent", "openclaw-agent.sqlite");
      makeDb(behindDb, 21);
      const r = runStep({ freeBytes: 1024 });
      expect(r.status).not.toBe(0);
      expect(readFileSync(config(), "utf-8")).toBe(ORIGINAL);
    });

    it("without it, are left exactly as they were by the refusal", () => {
      rmSync(stateDb());
      makeDb(stateDb(), 21);
      const r = runStep({ freeBytes: 1024 ** 4 });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/This box's OpenClaw data is newer than OpenClaw 2026\.10\.3/);
      expect(readFileSync(`${creds()}-wal`, "utf-8")).toBe("committed-only-here");
      expect(readFileSync(config(), "utf-8")).toBe(ORIGINAL);
      expect(existsSync(path.join(backupDir(), "openclaw-newer-schema"))).toBe(false);
    });
  });

  it("is no override when it names another core, has expired, or its backup is gone", () => {
    for (const over of [
      { openclaw: "2026.9.4" },
      { authorizedAtEpoch: Math.floor(Date.now() / 1000) - 13 * 3600 },
      { backupDir: path.join(dir, "no-such-backup") },
    ]) {
      rmSync(agentDb(), { force: true });
      newerBox();
      authorize(over);
      const r = runStep({ freeBytes: 1024 ** 4 });
      expect(r.status, JSON.stringify(over)).not.toBe(0);
      expect(r.stderr).toMatch(/This box's OpenClaw data is newer than OpenClaw 2026\.10\.3/);
      expect(liveVersion()).toContain("2026.10.6");
      expect(existsSync(agentDb())).toBe(true);
    }
  });

  it("puts a database's sidecars back when the database itself cannot follow them", () => {
    // The WAL moves first; if the database then cannot be moved, a database
    // left behind without its WAL would lose what was committed only there.
    rmSync(agentDb());
    newerBox();
    authorize();
    writeFileSync(`${agentDb()}-wal`, "committed-only-here");
    // Something already at the database's place in the backup: the move fails.
    const blocked = path.join(backupDir(), "openclaw-newer-schema", "agents", "main", "agent", "openclaw-agent.sqlite");
    mkdirSync(path.join(blocked, "openclaw-agent.sqlite"), { recursive: true });
    const r = runStep({ freeBytes: 1024 ** 4 });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/could not all be set aside .*so it was not installed; 0 of 1 were moved/);
    expect(readFileSync(`${agentDb()}-wal`, "utf-8")).toBe("committed-only-here");
    expect(existsSync(`${blocked}-wal`)).toBe(false);
    expect(liveVersion()).toContain("2026.10.6");
    expect(calls().some((c) => c.startsWith("doctor"))).toBe(false);
  });

  it("refuses before doctor when an older core is already the live one", () => {
    rmSync(agentDb());
    newerBox();
    writeCore(prefix, "2026.10.3", 24, 20);
    const r = runStep({ freeBytes: 1024 ** 4 });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/^Error: This box's OpenClaw data is newer than OpenClaw 2026\.10\.3: .*; leaving the gateway stopped$/m);
    expect(calls().some((c) => c.startsWith("doctor"))).toBe(false);
    expect(calls().some((c) => c.startsWith("npm "))).toBe(false);
  });

  it("installs as before over databases on the core's own schema", () => {
    writeCore(prefix, "2026.10.3", 24, 20);
    rmSync(agentDb());
    makeDb(agentDb(), 24);
    rmSync(path.join(home, ".openclaw", "state", "openclaw.sqlite"));
    makeDb(path.join(home, ".openclaw", "state", "openclaw.sqlite"), 20);
    const r = runStep({ freeBytes: 1024 ** 4 });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(calls()).toContain("doctor doctor --fix --non-interactive");
    expect(existsSync(agentDb())).toBe(true);
  });
});

/**
 * The second doctor pass. On a core bump, doctor converged a stale configured
 * plugin in the same run (ClawBox refreshes the plugins only after doctor), the
 * plugin's migration obligation changed under it, and doctor exited 1 with
 * "Plugin migration obligations changed during migration input publication":
 * the pinned core leaves that conflict "for a later repair"
 * (docs/gateway/doctor/state-and-sessions.md), and on a box the next pass
 * finished it. The step used to give up after one pass with the gateway stopped.
 *
 * The sentence is a template, "Plugin migration obligations changed during
 * <phase>.", built by one error class for each phase the core can meet it in.
 *
 * One more pass, under exactly that gate: exit 1, the conflict line (any phase),
 * no blocker phrase. The verdict is the last pass's, recorded once. Run as install.sh
 * dispatches the step (`set -euo pipefail`), with stderr folded into stdout so
 * "the `Error:` line comes last" is about the whole output.
 */
describe.skipIf(!hasPython3)("step_openclaw_install: a second doctor pass for a plugin obligation that changed under the first", () => {
  const CONFLICT = "Plugin migration obligations changed during migration input publication";
  // Every phase the pinned core builds that sentence for (one error class, the same advice).
  const PHASES = [
    "migration input publication",
    "migration settlement",
    "session archive publication",
    "session source retirement",
    "config include publication",
  ];
  // Doctor's own lines, cut down, from a pass that converged a plugin under its own obligation.
  const conflictPass = (phase = "migration input publication") => [
    "◇  Doctor changes",
    '  - Refreshed stale configured plugin "codex" from @openclaw/codex@2026.11.5.',
    '[state-migrations] Plugin "codex" data/settings upgrade is unfinished: The installed plugin has not confirmed that its saved data and settings are ready for this version. Run "openclaw doctor --fix" to retry the upgrade.',
    "Doctor could not complete maintenance. Check the reported service state and resolve the failure.",
    "Doctor: maintenance release",
    `Plugin migration obligations changed during ${phase}. expected=[codex], current=[codex], changed=[codex:command, codex:reason]. Retained inputs remain protected; run "openclaw doctor --fix" after the other repair finishes.`,
    "",
  ].join("\n");
  const CONFLICT_PASS = conflictPass();
  const COMPLETE_PASS = [
    '[state-migrations] Deferred state migration completed for plugin "codex".',
    "Doctor: maintenance release",
    "└  Doctor complete.",
    "",
  ].join("\n");
  const PREFIX = "Error: OpenClaw migration did not complete; leaving the gateway stopped.";
  // Past any pipe buffer: a `printf | grep -q` check misses a phrase before it under pipefail (SIGPIPE).
  const FILLER = Array.from({ length: 6000 }, (_, i) => `Doctor: check ${i} of the agent state ${"·".repeat(40)}`).join("\n");

  const doctorCalls = () => calls().filter((c) => c.startsWith("doctor "));
  const verdicts = () => calls().filter((c) => c.startsWith("verdict "));
  const lastLine = (out: string) => out.trimEnd().split("\n").pop() ?? "";
  const run = (passes: Array<{ out: string; rc: number }>) => {
    scriptDoctor(passes);
    return runStep({ freeBytes: 1024 ** 4, doctor: "scripted", asDispatched: true });
  };

  it("runs under errexit as dispatched, with one pass when the first completes", () => {
    const r = run([{ out: COMPLETE_PASS, rc: 0 }]);
    expect(r.status, r.stdout).toBe(0);
    expect(doctorCalls()).toEqual(["doctor doctor --fix --non-interactive policy=external"]);
    expect(verdicts()).toEqual(["verdict complete"]);
    expect(r.stdout).not.toMatch(/pass 2 of 2/);
  });

  it("runs doctor once more when the first pass ends on the obligation conflict, and records the second pass complete", () => {
    const r = run([{ out: CONFLICT_PASS, rc: 1 }, { out: COMPLETE_PASS, rc: 0 }]);
    expect(r.status, r.stdout).toBe(0);
    expect(doctorCalls()).toEqual([
      "doctor doctor --fix --non-interactive policy=external",
      "doctor doctor --fix --non-interactive policy=external",
    ]);
    expect(verdicts()).toEqual(["verdict complete"]);
    expect(statusFile()).toMatchObject({ doctor: { core: "2026.10.3", verdict: "complete" } });
    const header = r.stdout.split("\n").find((l) => l.includes("pass 2 of 2")) ?? "";
    expect(header).toMatch(new RegExp(`^  Running openclaw doctor --fix again \\(pass 2 of 2\\) after: ${CONFLICT}; \\d+s into the step$`));
    expect(r.stdout).not.toMatch(/^(Error|Fatal)\b|CLAWBOX-WARN/m);
    expect(calls().some((c) => c.startsWith("npm "))).toBe(true);
  });

  for (const phase of PHASES) {
    it(`runs doctor once more after the conflict in ${phase}, and records the second pass complete`, () => {
      const r = run([{ out: conflictPass(phase), rc: 1 }, { out: COMPLETE_PASS, rc: 0 }]);
      expect(r.status, r.stdout).toBe(0);
      expect(doctorCalls()).toHaveLength(2);
      expect(verdicts()).toEqual(["verdict complete"]);
      expect(r.stdout).toContain(`  Running openclaw doctor --fix again (pass 2 of 2) after: Plugin migration obligations changed during ${phase}; `);
    });
  }

  it("names the phase doctor printed on the Error line after two conflicts", () => {
    const pass = { out: conflictPass("session archive publication"), rc: 1 };
    const r = run([pass, pass]);
    expect(doctorCalls()).toHaveLength(2);
    expect(lastLine(r.stdout)).toBe(`${PREFIX} Doctor: Plugin migration obligations changed during session archive publication`);
  });

  it("does not run doctor again on a line that only resembles the conflict", () => {
    const out = [
      "Plugin migration obligations unchanged during migration settlement.",
      "Plugin migration obligations changed.",
      "Doctor could not complete maintenance. Check the reported service state and resolve the failure.",
      "",
    ].join("\n");
    const r = run([{ out, rc: 1 }, { out: COMPLETE_PASS, rc: 0 }]);
    expect(r.status).toBe(1);
    expect(doctorCalls()).toHaveLength(1);
    expect(verdicts()).toEqual(["verdict incomplete"]);
    expect(lastLine(r.stdout)).toBe(`${PREFIX} Doctor: Doctor could not complete maintenance`);
  });

  it("stops after two passes that both end on the conflict, records incomplete once and leaves the gateway stopped", () => {
    const r = run([{ out: CONFLICT_PASS, rc: 1 }, { out: CONFLICT_PASS, rc: 1 }]);
    expect(r.status).toBe(1);
    expect(doctorCalls()).toHaveLength(2);
    expect(verdicts()).toEqual(["verdict incomplete"]);
    expect(statusFile()).toMatchObject({ doctor: { verdict: "incomplete" } });
    expect(lastLine(r.stdout)).toBe(`${PREFIX} Doctor: ${CONFLICT}`);
    expect(calls()).not.toContain("systemctl start clawbox-gateway.service");
  });

  // TASK-3084: a renamed config key beside the configured codex plugin in 2026.11.12. The
  // pass left codex's upgrade unfinished, told the caller to run `openclaw update repair`
  // first, and died loading codex's Doctor source; doctor alone fails the same way again.
  // The owner's timers broke doctor's own pre-repair copy, a warning it went on past.
  const updateCalls = () => calls().filter((c) => c.startsWith("update "));
  const PENDING_PASS = [
    "Pre-repair recovery copy was unavailable: Original update capture failed; incomplete copy removed | Original update file changed before capture: /state/workspace/state/watch.json.",
    '  - Refreshed stale configured plugin "codex" from @openclaw/codex@2026.11.12.',
    '[state-migrations] Plugin "codex" data/settings upgrade is unfinished: The configured plugin package is missing or has not converged. Your existing data and settings have been kept. Run "openclaw update repair", then "openclaw doctor --fix" to retry the upgrade.',
    "Doctor could not complete maintenance. Check the reported service state and resolve the failure.",
    "Plugin codex Doctor source must be prepared before loading",
    "",
  ].join("\n");

  it("runs openclaw update repair, then doctor once more, when the first pass asks for both", () => {
    const r = run([{ out: PENDING_PASS, rc: 1 }, { out: COMPLETE_PASS, rc: 0 }]);
    expect(r.status, r.stdout).toBe(0);
    expect(calls().filter((c) => c.startsWith("doctor ") || c.startsWith("update "))).toEqual([
      "doctor doctor --fix --non-interactive policy=external",
      "update update repair --yes --json policy=external",
      "doctor doctor --fix --non-interactive policy=external",
    ]);
    expect(verdicts()).toEqual(["verdict complete"]);
    expect(r.stdout).toMatch(/^  Running openclaw update repair before doctor --fix again; \d+s into the step$/m);
    expect(r.stdout).toMatch(/^  Running openclaw doctor --fix again \(pass 2 of 2\) after: a plugin data\/settings upgrade doctor left unfinished, after openclaw update repair; \d+s into the step$/m);
  });

  it("stops after a repair and a second pass that still fail, and leaves the gateway stopped", () => {
    const r = run([{ out: PENDING_PASS, rc: 1 }, { out: PENDING_PASS, rc: 1 }]);
    expect(r.status).toBe(1);
    expect(doctorCalls()).toHaveLength(2);
    expect(updateCalls()).toHaveLength(1);
    expect(verdicts()).toEqual(["verdict incomplete"]);
    expect(lastLine(r.stdout)).toBe(`${PREFIX} Doctor: Doctor could not complete maintenance`);
    expect(calls()).not.toContain("systemctl start clawbox-gateway.service");
  });

  it("runs the repair when the pass prints the conflict line and the repair advice both", () => {
    const r = run([{ out: `${PENDING_PASS}${CONFLICT_PASS}`, rc: 1 }, { out: COMPLETE_PASS, rc: 0 }]);
    expect(r.status, r.stdout).toBe(0);
    expect(updateCalls()).toHaveLength(1);
    expect(doctorCalls()).toHaveLength(2);
    expect(r.stdout).toContain(`  Running openclaw doctor --fix again (pass 2 of 2) after: ${CONFLICT}; `);
  });

  it("runs no repair for the obligation conflict", () => {
    const r = run([{ out: CONFLICT_PASS, rc: 1 }, { out: COMPLETE_PASS, rc: 0 }]);
    expect(r.status, r.stdout).toBe(0);
    expect(doctorCalls()).toHaveLength(2);
    expect(updateCalls()).toEqual([]);
  });

  it("runs neither a repair nor another pass over a blocker phrase", () => {
    const r = run([{ out: `startup migrations did not complete\n${PENDING_PASS}`, rc: 1 }, { out: COMPLETE_PASS, rc: 0 }]);
    expect(r.status).toBe(1);
    expect(doctorCalls()).toHaveLength(1);
    expect(updateCalls()).toEqual([]);
  });

  // A rerun cannot cure these (docs/cli/doctor/running.md), so they get one pass, as before.
  const ONE_PASS: Array<[string, { out: string; rc: number }, string]> = [
    ["exit 2", { out: "Doctor could not resolve the database target.\n", rc: 2 }, "doctor exited 2"],
    [
      "exit 1 without the conflict line",
      { out: "Doctor could not complete maintenance. Check the reported service state and resolve the failure.\nUnsupported workspace version: use an OpenClaw build that supports that version.\n", rc: 1 },
      "Doctor could not complete maintenance",
    ],
    ["exit 124", { out: "", rc: 124 }, "doctor exited 124"],
    [
      "the conflict line beside a blocker phrase",
      { out: `Agent identity migration requires stopped-writer maintenance\n${FILLER}\n${CONFLICT_PASS}`, rc: 1 },
      "requires stopped-writer maintenance",
    ],
  ];

  for (const [name, pass] of ONE_PASS) {
    it(`does not run doctor again on ${name}`, () => {
      const r = run([pass, { out: COMPLETE_PASS, rc: 0 }]);
      expect(r.status).toBe(1);
      expect(doctorCalls()).toHaveLength(1);
      expect(verdicts()).toEqual(["verdict incomplete"]);
      expect(lastLine(r.stdout).startsWith(PREFIX), lastLine(r.stdout)).toBe(true);
      expect(calls()).not.toContain("systemctl start clawbox-gateway.service");
    });
  }

  // A recognised doctor line, or the exit code; never doctor's free last line: the sentence reaches the UI.
  for (const [name, pass, reason] of ONE_PASS) {
    it(`names doctor's recognised reason on the Error line after ${name}`, () => {
      const r = run([pass]);
      expect(lastLine(r.stdout)).toBe(`${PREFIX} Doctor: ${reason}`);
    });
  }

  // Pins that this change does not alter the exit-0 verdict: it stays openclaw_migration_complete's.
  // KNOWN DEFECT of that verdict check, deliberately left as it is here: under pipefail its
  // `printf | grep -q` loses a blocker phrase early in long output to SIGPIPE, so this run is
  // recorded complete. Repairing it changes the outcome of updates that pass today, so it is a
  // separate change with its own tests. That change flips the two lines marked below (to
  // "verdict incomplete" and status 1); it does not delete this case.
  it("does not alter the exit-0 verdict (known defect: the verdict check loses an early blocker phrase in long output)", () => {
    const r = run([{ out: `Agent identity migration requires stopped-writer maintenance\n${FILLER}\n${COMPLETE_PASS}`, rc: 0 }]);
    expect(doctorCalls()).toHaveLength(1);
    expect(verdicts()).toEqual(["verdict complete"]); // known defect: flips to "verdict incomplete"
    expect(r.status).toBe(0); // known defect: flips to 1
  });

  it("reads the same blocker phrases as openclaw_migration_complete", () => {
    const verdictPhrases = /grep -qiE '([^']+)'/.exec(shellFunction("openclaw_migration_complete"))?.[1];
    const gatePhrases = /_oc_doctor_blockers='([^']+)'/.exec(shellFunction("step_openclaw_install"))?.[1];
    expect(verdictPhrases).toBeTruthy();
    expect(gatePhrases).toBe(verdictPhrases);
  });
});

/**
 * TASK-3083. An npm plugin project (~/.openclaw/npm/projects/<encoded-package>)
 * whose lockfile lists this box's native platform package as optional while npm
 * left it out of node_modules (npm/cli#4828) made doctor's state-migration
 * detection fail with "Cannot find native binding"; every migration after it was
 * refused, and the step ended with the gateway stopped. Before doctor the step
 * now installs each such package by name at its locked version; when that cannot
 * be done and doctor fails on the binding, the plugin is turned off the pinned
 * core's way and doctor runs again; and a sentence that reaches the owner names
 * the plugin.
 */
describe.skipIf(!hasPython3)("step_openclaw_install: a plugin project missing its native platform package", () => {
  const NATIVES = path.join(REPO, "scripts", "openclaw-plugin-native-packages.py");
  const ARCH = process.arch === "arm64" ? "arm64" : "x64";
  const NATIVE = `@lancedb/lancedb-linux-${ARCH}-gnu`;
  const PREFIX = "Error: OpenClaw migration did not complete; leaving the gateway stopped.";
  const DETECT = "Failed detecting Memory LanceDB per-agent isolation: Error: Cannot find native binding. npm has a bug related to optional dependencies (https://github.com/npm/cli/issues/4828). Please try `npm i` again after removing both package-lock.json and node_modules directory.";
  // Doctor's own lines on a board where the package was missing, cut down.
  const NATIVE_FAIL = [
    `\u001b[33m- ${DETECT}\u001b[39m`,
    "Doctor: maintenance release",
    "Doctor stopped because a state migration refused to continue. Resolve the reported migration failure before retrying. Later repairs were not run.",
    `Failing check migration-detection (step-refused): ${DETECT}`,
    'Failing check device-auth (blocked-by-prior-refusal): Migration step "device-auth" was not run because prior step "migration-detection" refused execution.',
    "",
  ].join("\n");
  const COMPLETE = "Doctor: maintenance release\n└  Doctor complete.\n";
  const NPM_FLAGS = "--no-save --omit=dev --omit=peer --legacy-peer-deps --ignore-scripts --no-audit --no-fund";

  let projectDir: string;
  beforeEach(() => {
    projectDir = path.join(home, ".openclaw", "npm", "projects", "openclaw-memory-lancedb-6a4d78c41e");
    const plugin = path.join(projectDir, "node_modules", "@openclaw", "memory-lancedb");
    mkdirSync(plugin, { recursive: true });
    writeFileSync(path.join(plugin, "openclaw.plugin.json"), JSON.stringify({ id: "memory-lancedb" }));
    writeFileSync(path.join(projectDir, "package.json"), JSON.stringify({ dependencies: { "@openclaw/memory-lancedb": "2026.11.12" } }));
    const platform = (extra: Record<string, unknown>) => ({ version: "0.41.0", optional: true, ...extra });
    writeFileSync(path.join(projectDir, "package-lock.json"), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { "@openclaw/memory-lancedb": "2026.11.12" } },
        "node_modules/@openclaw/memory-lancedb": { version: "2026.11.12" },
        [`node_modules/${NATIVE}`]: platform({ os: ["linux"], cpu: [ARCH], libc: ["glibc"] }),
        [`node_modules/@lancedb/lancedb-linux-${ARCH}-musl`]: platform({ os: ["linux"], cpu: [ARCH], libc: ["musl"] }),
        // An npm that records no libc: read by the name.
        [`node_modules/@other/native-linux-${ARCH}-musl`]: platform({ os: ["linux"], cpu: [ARCH] }),
        "node_modules/@lancedb/lancedb-darwin-arm64": platform({ os: ["darwin"], cpu: ["arm64"] }),
        [`node_modules/@lancedb/lancedb-win32-${ARCH}-msvc`]: platform({ os: ["win32"], cpu: [ARCH] }),
        [`node_modules/@lancedb/lancedb-linux-${ARCH === "x64" ? "arm64" : "x64"}-gnu`]: platform({ os: ["linux"], cpu: [ARCH === "x64" ? "arm64" : "x64"] }),
        // Never installed in a managed project (--omit=dev), and not at the top.
        [`node_modules/@esbuild/linux-${ARCH}`]: platform({ dev: true, os: ["linux"], cpu: [ARCH] }),
        [`node_modules/@openclaw/memory-lancedb/node_modules/@nested/native-linux-${ARCH}-gnu`]: platform({ os: ["linux"], cpu: [ARCH] }),
      },
    }));
  });

  const doctorCalls = () => calls().filter((c) => c.startsWith("doctor "));
  const nativeInstalls = () => calls().filter((c) => c.startsWith("npm ") && c.includes(" --no-save "));
  const lastLine = (out: string) => out.trimEnd().split("\n").pop() ?? "";
  // Doctor fails on the binding until the package is in node_modules or the plugin is turned off;
  // afterOff is the one pass after the turn-off.
  const run = (opts: { npm?: number; disable?: number; afterOff?: string } = {}) => {
    if (existsSync(NATIVES)) writeFileSync(path.join(src, "scripts", "openclaw-plugin-native-packages.py"), readFileSync(NATIVES, "utf-8"));
    if (opts.npm !== undefined) writeFileSync(path.join(dir, "npm-native.rc"), String(opts.npm));
    if (opts.disable !== undefined) writeFileSync(path.join(dir, "plugins.rc"), String(opts.disable));
    writeFileSync(path.join(dir, "doctor-native.out"), NATIVE_FAIL);
    writeFileSync(path.join(dir, "doctor-ok.out"), COMPLETE);
    if (opts.afterOff !== undefined) writeFileSync(path.join(dir, "doctor-after-off.out"), opts.afterOff);
    const q = (name: string) => JSON.stringify(path.join(dir, name));
    writeFileSync(path.join(dir, "doctor.sh"), `printf 'doctor %s policy=%s\\n' "$*" "\${OPENCLAW_SERVICE_REPAIR_POLICY:-unset}" >> ${q("calls")}
if [ -f ${q("plugins-disabled")} ] && [ -f ${q("doctor-after-off.out")} ]; then cat ${q("doctor-after-off.out")}; mv ${q("doctor-after-off.out")} ${q("doctor-after-off.used")}; exit 1; fi
if [ -f ${JSON.stringify(path.join(projectDir, "node_modules", NATIVE, "package.json"))} ] || [ -f ${q("plugins-disabled")} ]; then cat ${q("doctor-ok.out")}; exit 0; fi
cat ${q("doctor-native.out")}; exit 1
`);
    return runStep({ freeBytes: 1024 ** 4, doctor: "scripted", asDispatched: true });
  };

  it("installs the package its lockfile lists for this box at the locked version before doctor, and the migration completes", () => {
    const r = run();
    expect(r.status, r.stdout).toBe(0);
    expect(nativeInstalls()).toEqual([`npm install --prefix ${projectDir} ${NPM_FLAGS} ${NATIVE}@0.41.0`]);
    expect(existsSync(path.join(projectDir, "node_modules", NATIVE, "package.json"))).toBe(true);
    expect(r.stdout).toContain(`  OpenClaw plugin memory-lancedb: its lockfile lists ${NATIVE}@0.41.0 for linux/${ARCH}/glibc, and npm left it out; installing it\n    installed\n`);
    expect(doctorCalls()).toHaveLength(1);
    expect(calls()).toContain("verdict complete");
    expect(r.stdout).not.toMatch(/CLAWBOX-WARN|^Error:/m);
  });

  it("installs nothing and runs doctor once when the package is there", () => {
    mkdirSync(path.join(projectDir, "node_modules", NATIVE), { recursive: true });
    writeFileSync(path.join(projectDir, "node_modules", NATIVE, "package.json"), "{}");
    const r = run();
    expect(r.status, r.stdout).toBe(0);
    expect(nativeInstalls()).toEqual([]);
    expect(doctorCalls()).toHaveLength(1);
    expect(r.stdout).not.toMatch(/native package|CLAWBOX-WARN/);
  });

  it("turns the plugin off the core's way when npm cannot install it, runs doctor again, and names it on a card", () => {
    const r = run({ npm: 1 });
    expect(r.status, r.stdout).toBe(0);
    expect(calls()).toContain("openclaw plugins disable memory-lancedb");
    expect(doctorCalls()).toHaveLength(2);
    expect(calls().filter((c) => c.startsWith("verdict "))).toEqual(["verdict complete"]);
    expect(r.stdout).toMatch(/^CLAWBOX-WARN\[openclaw-plugin-native-missing\]: OpenClaw plugin\(s\) memory-lancedb were turned off so OpenClaw could finish updating/m);
  });

  it("names the plugin on the Error line when doctor still fails on its native binding", () => {
    const r = run({ npm: 1, disable: 1 });
    expect(r.status).toBe(1);
    expect(doctorCalls()).toHaveLength(1);
    expect(lastLine(r.stdout)).toBe(`${PREFIX} Doctor: OpenClaw plugin(s) without their native package: memory-lancedb (Failed detecting Memory LanceDB per-agent isolation: Error: Cannot find native binding)`);
    expect(calls()).not.toContain("systemctl start clawbox-gateway.service");
  });

  it("says the plugin was turned off when doctor still fails after it", () => {
    const r = run({ npm: 1, afterOff: "Doctor could not complete maintenance. Check the reported service state and resolve the failure.\n" });
    expect(r.status).toBe(1);
    expect(doctorCalls()).toHaveLength(2);
    expect(r.stdout).not.toContain("CLAWBOX-WARN");
    expect(lastLine(r.stdout)).toBe(`${PREFIX} Doctor: Doctor could not complete maintenance; turned off for it: OpenClaw plugin(s) memory-lancedb`);
  });

  it("runs doctor once more when the pass after the turn-off ends on the obligation conflict", () => {
    const conflict = "Plugin migration obligations changed during migration input publication";
    const r = run({ npm: 1, afterOff: `Doctor: maintenance release\n${conflict}. expected=[codex], current=[codex], changed=[codex:command]. Retained inputs remain protected; run "openclaw doctor --fix" after the other repair finishes.\n` });
    expect(r.status, r.stdout).toBe(0);
    expect(doctorCalls()).toHaveLength(3);
    expect(calls().filter((c) => c.startsWith("verdict "))).toEqual(["verdict complete"]);
    expect(r.stdout).toMatch(new RegExp(`^  Running openclaw doctor --fix again \\(pass 3 of 3\\) after: ${conflict}; \\d+s into the step$`, "m"));
    expect(r.stdout).toMatch(/^CLAWBOX-WARN\[openclaw-plugin-native-missing\]: OpenClaw plugin\(s\) memory-lancedb were turned off/m);
  });

  it("turns off the plugins the core knows when another id is unknown to it, and runs doctor again", () => {
    // A project with no plugin manifest: the helper names it by its directory.
    const ghost = path.join(home, ".openclaw", "npm", "projects", "openclaw-a-ghost-0001");
    mkdirSync(path.join(ghost, "node_modules"), { recursive: true });
    writeFileSync(path.join(ghost, "package.json"), JSON.stringify({ dependencies: { "a-ghost": "1.0.0" } }));
    writeFileSync(path.join(ghost, "package-lock.json"), JSON.stringify({
      lockfileVersion: 3,
      packages: { [`node_modules/${NATIVE}`]: { version: "0.41.0", optional: true, os: ["linux"], cpu: [ARCH], libc: ["glibc"] } },
    }));
    writeFileSync(path.join(dir, "plugins-unknown"), "openclaw-a-ghost-0001\n");
    const r = run({ npm: 1 });
    expect(r.status, r.stdout).toBe(0);
    expect(calls().filter((c) => c.startsWith("openclaw plugins "))).toEqual([
      "openclaw plugins disable openclaw-a-ghost-0001",
      "openclaw plugins disable memory-lancedb",
    ]);
    expect(r.stdout).toContain("  OpenClaw would not turn off plugin openclaw-a-ghost-0001\n");
    expect(doctorCalls()).toHaveLength(2);
    expect(calls().filter((c) => c.startsWith("verdict "))).toEqual(["verdict complete"]);
    expect(r.stdout).toMatch(/^CLAWBOX-WARN\[openclaw-plugin-native-missing\]: OpenClaw plugin\(s\) memory-lancedb were turned off/m);
  });
});

/**
 * install-x64.sh's core step (TASK-3349, a review finding on #1681): it installs
 * the pinned core into the live prefix and only then runs `doctor --fix`, whose
 * failure it reports as a warning. Under the owner's "Back up and update
 * anyway" it now hands the databases the older core cannot open (and their
 * client credentials and config stamp) to the same helper install.sh uses,
 * before doctor; with no authorisation it runs no helper at all, as before.
 */
describe.skipIf(!hasPython3)("install-x64.sh step_openclaw_install: an older core under the owner's override", () => {
  const X64 = readFileSync(path.join(REPO, "install-x64.sh"), "utf-8");
  const x64Function = (name: string) => {
    const start = X64.indexOf(`\n${name}() {`);
    if (start < 0) throw new Error(`${name} not found in install-x64.sh`);
    return `${X64.slice(start + 1, X64.indexOf("\n}", start + 1))}\n}`;
  };
  const agentDb = () => path.join(home, ".openclaw", "agents", "main", "agent", "openclaw-agent.sqlite");
  const aside = () => path.join(dir, "backup", "openclaw-newer-schema");

  /** `authorized`: the core the authorisation names, written the way the web server writes it. */
  function runX64(authorized: string | null) {
    writeCore(prefix, "2026.10.6", 25, 20);
    rmSync(agentDb());
    makeDb(agentDb(), 25);
    mkdirSync(path.join(project, "config"), { recursive: true });
    writeFileSync(path.join(project, "config", "openclaw-target.txt"), "2026.10.3\n");
    mkdirSync(path.join(project, "scripts"), { recursive: true });
    writeFileSync(path.join(project, "scripts", "openclaw-db-maintenance.py"), readFileSync(HELPER, "utf-8"));
    if (authorized) {
      mkdirSync(path.join(dir, "backup"), { recursive: true });
      writeFileSync(path.join(project, "data", "harness-downgrade.json"), `${JSON.stringify({
        version: 1, openclaw: authorized, hermes: null, hermesCommit: null, backupDir: path.join(dir, "backup"),
        authorizedAt: new Date().toISOString(), authorizedAtEpoch: Math.floor(Date.now() / 1000),
      }, null, 2)}\n`);
    }
    const npm = path.join(dir, "node", "bin", "npm");
    mkdirSync(path.dirname(npm), { recursive: true });
    // npm install -g openclaw@<pin> --prefix <prefix>: the older core, live at once.
    writeFileSync(npm, `#!/usr/bin/env bash
printf 'npm %s\\n' "$*" >> ${JSON.stringify(path.join(dir, "calls"))}
`);
    chmodSync(npm, 0o755);
    const log = JSON.stringify(path.join(dir, "calls"));
    const program = [
      "set -euo pipefail",
      `PROJECT_DIR=${JSON.stringify(project)}`,
      `CLAWBOX_HOME=${JSON.stringify(home)}`,
      `NPM_PREFIX=${JSON.stringify(prefix)}`,
      `OPENCLAW_BIN=${JSON.stringify(path.join(prefix, "bin", "openclaw"))}`,
      `NODE_DIST_ROOT=${JSON.stringify(path.join(dir, "node"))}`,
      `CLAWBOX_USER=${JSON.stringify(process.env.USER ?? "clawbox")}`,
      'GATEWAY_SERVICE="clawbox-gateway.service"',
      'OPENCLAW_VERSION="2026.10.3"',
      "ensure_openclaw_node_engine() { :; }",
      "chown() { :; }",
      `systemctl() { printf 'systemctl %s\\n' "$*" >> ${log}; }`,
      // The npm stub's install is the older core landing in the live prefix.
      `as_user_runtime() { if [ "\${1##*/}" = npm ]; then "$@"; writeCore_older; else "$@"; fi; }`,
      `writeCore_older() { cp ${JSON.stringify(path.join(dir, "older", "package.json"))} ${JSON.stringify(path.join(prefix, "lib", "node_modules", "openclaw", "package.json"))}; }`,
      x64Function("openclaw_version_is_v2"),
      x64Function("step_openclaw_install"),
      "step_openclaw_install",
    ].join("\n");
    mkdirSync(path.join(dir, "older"), { recursive: true });
    writeFileSync(path.join(dir, "older", "package.json"), JSON.stringify({ name: "openclaw", version: "2026.10.3", openclaw: { schemaVersions: { agent: 24, state: 20 } } }));
    return spawnSync("bash", ["-c", program], { encoding: "utf-8", timeout: 25_000, env: { ...process.env } });
  }

  it("sets the newer databases aside beside the backup before doctor runs", () => {
    const r = runX64("2026.10.3");
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(existsSync(agentDb())).toBe(false);
    expect(existsSync(path.join(aside(), "agents", "main", "agent", "openclaw-agent.sqlite"))).toBe(true);
    expect(r.stdout).toMatch(/^CLAWBOX-WARN\[harness-downgrade-set-aside\]: OpenClaw 2026\.10\.3 cannot open 1 database/m);
    const order = calls();
    expect(order.indexOf("systemctl stop clawbox-gateway.service")).toBeGreaterThanOrEqual(0);
    expect(order.some((c) => c.startsWith("doctor "))).toBe(true);
  });

  it("without the owner's authorisation for this core runs no helper and leaves the databases where they are", () => {
    for (const authorized of [null, "2026.9.4"]) {
      rmSync(path.join(project, "data", "harness-downgrade.json"), { force: true });
      const r = runX64(authorized);
      expect(r.status, r.stderr + r.stdout).toBe(0);
      expect(existsSync(agentDb())).toBe(true);
      expect(existsSync(aside())).toBe(false);
      expect(r.stdout).not.toMatch(/harness-downgrade-set-aside|db-maintenance/);
      expect(existsSync(path.join(project, "data", "openclaw-migration-status.json"))).toBe(false);
    }
  });
});
