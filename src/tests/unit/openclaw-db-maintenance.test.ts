import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// Starts real processes (python3, bash, sqlite through python): vitest's 5 s
// test and 10 s hook defaults are not enough on a loaded CI runner. See
// src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

// scripts/openclaw-db-maintenance.py, run as the gateway pre-start and
// install.sh run it, over REAL SQLite files: page counts, free pages and
// schema versions are what SQLite says about databases built here, and the
// stub `openclaw` really VACUUMs them, so "after" sizes are measured, not
// assumed. Only the core's CLI is a stub — the commands it is asked for, and
// what it answers, are the contract under test.

const HELPER = path.resolve(process.cwd(), "scripts/openclaw-db-maintenance.py");
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

const AGENT_SCHEMA = 24;
const STATE_SCHEMA = 20;

let root: string;
let stateDir: string;
let dataDir: string;
let binDir: string;
let calls: string;
let corePkg: string;
let configPath: string;

function sh(script: string, args: string[] = []): void {
  const r = spawnSync("python3", ["-c", script, ...args], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`fixture failed: ${r.stderr}`);
}

/**
 * A database of `rows` 3 KB rows with the first `deleted` deleted: on 4 KB
 * pages and no auto_vacuum, deleted/rows of it is free pages.
 */
function makeDb(file: string, opts: { userVersion: number; rows?: number; deleted?: number }): void {
  mkdirSync(path.dirname(file), { recursive: true });
  rmSync(file, { force: true });
  sh(
    [
      "import sqlite3, sys",
      "path, uv, rows, deleted = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])",
      "c = sqlite3.connect(path)",
      "c.execute('PRAGMA page_size=4096')",
      "c.execute('PRAGMA auto_vacuum=NONE')",
      "c.execute('CREATE TABLE t(id INTEGER PRIMARY KEY, b BLOB)')",
      "c.executemany('INSERT INTO t(b) VALUES (?)', [(b'x' * 3000,) for _ in range(rows)])",
      "c.commit()",
      "c.execute('DELETE FROM t WHERE id <= ?', (deleted,))",
      "c.commit()",
      "c.execute('PRAGMA user_version=%d' % uv)",
      "c.commit()",
      "c.close()",
    ].join("\n"),
    [file, String(opts.userVersion), String(opts.rows ?? 400), String(opts.deleted ?? 0)],
  );
}

const agentDb = (id: string) => path.join(stateDir, "agents", id, "agent", "openclaw-agent.sqlite");
const stateDb = () => path.join(stateDir, "state", "openclaw.sqlite");

/** The core's CLI: logs every argv, compacts for real, answers in JSON. */
function writeStub(): void {
  const stub = path.join(binDir, "openclaw");
  writeFileSync(
    stub,
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$OC_CALLS"
vacuum() { python3 -c 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute("VACUUM"); c.close()' "$1"; }
# The core writing what it built: OC_INDEX_META is the row it leaves.
write_meta() {
  if [ -n "\${OC_INDEX_META:-}" ]; then
    python3 -c 'import os,sqlite3,sys; p=sys.argv[1]; os.makedirs(os.path.dirname(p), exist_ok=True); c=sqlite3.connect(p); c.execute("CREATE TABLE IF NOT EXISTS memory_index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"); c.execute("INSERT OR REPLACE INTO memory_index_meta VALUES (?, ?)", ("memory_index_meta_v1", sys.argv[2])); c.commit(); c.close()' "$OPENCLAW_STATE_DIR/agents/main/agent/openclaw-agent.sqlite" "$OC_INDEX_META"
  fi
}
case "$1 $2" in
  "doctor --session-sqlite")
    if [ -n "\${OC_SLEEP:-}" ]; then echo $$ > "$OC_PIDFILE"; sleep "$OC_SLEEP"; fi
    if [ "\${OC_COMPACT_EXIT:-0}" != 0 ]; then echo "compaction refused" >&2; exit "$OC_COMPACT_EXIT"; fi
    vacuum "$OPENCLAW_STATE_DIR/agents/$5/agent/openclaw-agent.sqlite"
    echo "(node) ExperimentalWarning: SQLite is an experimental feature" >&2
    if [ -n "\${OC_NO_VERDICT:-}" ]; then
      printf '{"agentId":"%s","before":{"bytes":1},"after":{"bytes":1}}\\n' "$5"
    else
      printf '{"agentId":"%s","before":{"bytes":1},"after":{"bytes":1},"quick_check":"%s","integrity_check":"ok"}\\n' "$5" "\${OC_QUICK:-ok}"
    fi
    ;;
  "doctor --state-sqlite")
    vacuum "$OPENCLAW_STATE_DIR/state/openclaw.sqlite"
    echo '{"quickCheck":"ok","integrityCheck":"ok","reclaimedBytes":0}'
    ;;
  "update cleanup") echo '{"status":"ok","totals":{"removedBytes":0}}' ;;
  "memory reset")
    if [ -n "\${OC_OFFLINE_ONLY:-}" ]; then echo "$OC_OFFLINE_ONLY" >&2; exit 1; fi
    if [ "\${OC_RESET_EXIT:-0}" != 0 ]; then exit "$OC_RESET_EXIT"; fi; echo reset ;;
  "memory index")
    if [ -n "\${OC_OFFLINE_ONLY:-}" ]; then echo "$OC_OFFLINE_ONLY" >&2; exit 1; fi
    if [ "\${OC_INDEX_EXIT:-0}" != 0 ]; then echo "\${OC_INDEX_STDERR:-}" >&2; exit "$OC_INDEX_EXIT"; fi
    write_meta
    echo indexed ;;
  "gateway call")
    # The running gateway's memory.search: it builds the index in place, then answers.
    if [ "\${OC_SEARCH_EXIT:-0}" != 0 ]; then echo "\${OC_SEARCH_STDERR:-}" >&2; exit "$OC_SEARCH_EXIT"; fi
    case "$*" in *'"agentId": "gone"'*) echo "GatewayClientRequestError: unknown agentId" >&2; exit 1 ;; esac
    case "$*" in *'"agentId": "broken"'*) echo "memory search unavailable for this agent" >&2; exit 1 ;; esac
    # Its first OC_SEARCH_DIRTY_ASKS answers come while its own indexing still runs.
    if [ "$(grep -c '^gateway call' "$OC_CALLS")" -le "\${OC_SEARCH_DIRTY_ASKS:-0}" ]; then
      echo '{"agentId":"main","results":[],"stale":true,"warning":"Memory index has pending updates. Results use the last published index."}'; exit 0
    fi
    write_meta
    reply="\${OC_SEARCH_REPLY:-}"
    [ -n "$reply" ] || reply='{"agentId":"main","results":[]}'
    echo "$reply" ;;
  *) echo "unexpected: $*" >&2; exit 64 ;;
esac
`,
  );
  chmodSync(stub, 0o755);
}

function calledWith(): string[] {
  return existsSync(calls) ? readFileSync(calls, "utf-8").trim().split("\n").filter(Boolean) : [];
}

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { NODE_ENV: "test", PATH: `${binDir}:/usr/bin:/bin`, OC_CALLS: calls, OPENCLAW_STATE_DIR: stateDir, HOME: root, ...extra };
}

/**
 * The helper run `days` from now: the clock it reads is moved on, every file's
 * mtime and ctime stays where it is — a ctime cannot be set back, so this is how
 * a copy taken now is a week old.
 */
const LATER_PY = [
  "import runpy, sys, time",
  "real, shift = time.time, float(sys.argv[1])",
  "time.time = lambda: real() + shift",
  "sys.argv = sys.argv[2:]",
  "runpy.run_path(sys.argv[0], run_name='__main__')",
].join("\n");

/**
 * LATER_PY, and every read-only integrity check the helper starts is written
 * to $OC_CHECKS; with OC_STALL=1 (or OC_STALL=<that database's path>) its
 * first wait times out, as a check on a database too big for the start's
 * budget would; with OC_OUT_OF_TIME=1 the start's time is up once a check ran.
 */
const CHECKS_PY = [
  "import os, runpy, subprocess, sys, time",
  "real, shift = time.time, float(sys.argv[1])",
  "time.time = lambda: real() + shift",
  "mono, spent = time.monotonic, []",
  "time.monotonic = lambda: mono() + 3600 * len(spent)",
  "wait = subprocess.Popen.communicate",
  "def communicate(self, input=None, timeout=None):",
  "    if self.args[2:3] == ['-e'] and 'quick_check' in self.args[3] and not hasattr(self, 'seen'):",
  "        self.seen = True",
  "        with open(os.environ['OC_CHECKS'], 'a') as fh:",
  "            fh.write(self.args[4] + '\\n')",
  "        if os.environ.get('OC_STALL') in ('1', self.args[4]):",
  "            raise subprocess.TimeoutExpired(self.args, timeout)",
  "        if os.environ.get('OC_OUT_OF_TIME') == '1':",
  "            spent.append(1)",
  "    return wait(self, input, timeout)",
  "subprocess.Popen.communicate = communicate",
  "sys.argv = sys.argv[2:]",
  "runpy.run_path(sys.argv[0], run_name='__main__')",
].join("\n");

function run(cmd: string, args: string[], extra: Record<string, string> = {}, days = 0) {
  const shim = extra.OC_CHECKS ? CHECKS_PY : LATER_PY;
  const argv = days || extra.OC_CHECKS ? ["-I", "-c", shim, String(days * 86400), HELPER, cmd, ...args] : ["-I", HELPER, cmd, ...args];
  const r = spawnSync("python3", argv, { encoding: "utf-8", env: env(extra), timeout: 50_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function prestart(extraArgs: string[] = [], extra: Record<string, string> = {}, days = 0) {
  return run(
    "prestart",
    [
      "--state-dir", stateDir, "--config", configPath, "--data-dir", dataDir,
      "--openclaw-bin", path.join(binDir, "openclaw"), "--core-pkg", corePkg,
      "--budget-seconds", "300", "--cli-overhead-seconds", "1",
      ...extraArgs,
    ],
    extra,
    days,
  );
}

const status = () => JSON.parse(readFileSync(path.join(dataDir, "openclaw-migration-status.json"), "utf-8"));
const record = () => JSON.parse(readFileSync(path.join(dataDir, "openclaw-db-maintenance.json"), "utf-8"));

/**
 * The owner's switch, as Settings saves it (src/lib/openclaw-db-maintenance.ts
 * writes `openclaw_db_maintenance` into data/config.json). The pre-start
 * compacts only while it says `enabled: true`.
 */
function setSwitch(value: unknown): void {
  writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ setup_complete: true, openclaw_db_maintenance: value }));
}
const turnOn = () => setSwitch({ enabled: true, time: "04:30" });

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "db-maint-"));
  stateDir = path.join(root, ".openclaw");
  dataDir = path.join(root, "data");
  binDir = path.join(root, "bin");
  calls = path.join(root, "calls.log");
  corePkg = path.join(root, "openclaw-package.json");
  configPath = path.join(stateDir, "openclaw.json");
  for (const d of [stateDir, dataDir, binDir]) mkdirSync(d, { recursive: true });
  writeFileSync(configPath, "{}");
  writeFileSync(corePkg, JSON.stringify({ name: "openclaw", version: "2026.10.3", openclaw: { schemaVersions: { state: STATE_SCHEMA, agent: AGENT_SCHEMA } } }));
  writeStub();
  // The integrity check runs in the box's node.
  symlinkSync(process.execPath, path.join(binDir, "node"));
  makeDb(stateDb(), { userVersion: STATE_SCHEMA, rows: 20 });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!hasPython3)("openclaw-db-maintenance.py prestart — compaction", () => {
  beforeEach(turnOn);

  it("compacts an agent database over 30 % free pages with the core's own command, and leaves one under it", async () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 400, deleted: 300 });
    makeDb(agentDb("ops"), { userVersion: AGENT_SCHEMA, rows: 400, deleted: 40 });
    const before = statSync(agentDb("main")).size;

    const r = prestart();

    expect(r.status).toBe(0);
    expect(calledWith()).toEqual(["doctor --session-sqlite compact --session-sqlite-agent main --json"]);
    expect(statSync(agentDb("main")).size).toBeLessThan(before / 2);
    expect(r.out).toMatch(/compacted agent main: .* -> .* \(integrity ok\)/);
    const entry = record().databases["agent:main"].lastCompact;
    expect(entry).toMatchObject({ ok: true, exit: 0, integrity: "ok", userVersion: AGENT_SCHEMA });
    expect(entry.afterBytes).toBeLessThan(entry.beforeBytes);
    expect(record().databases["agent:ops"]).toBeUndefined();
    expect(status()).toMatchObject({ state: "ok", reason: null, core: "2026.10.3", databases: { total: 3, behind: 0 } });
  });

  it("compacts the shared state database through --state-sqlite", () => {
    makeDb(stateDb(), { userVersion: STATE_SCHEMA, rows: 300, deleted: 200 });
    prestart();
    expect(calledWith()).toEqual(["doctor --state-sqlite compact --json"]);
    expect(record().databases.state.lastCompact).toMatchObject({ ok: true, integrity: "ok" });
  });

  it("skips a database the disk cannot hold a copy of, and says what it needs", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 400, deleted: 300 });
    const r = prestart(["--free-bytes-override", "1000"]);
    expect(r.status).toBe(0);
    expect(calledWith()).toEqual([]);
    expect(r.out).toMatch(/agent main not compacted: low disk: needs .* free, 1 KB is free/);
    expect(record().databases["agent:main"].lastSkip.reason).toMatch(/^low disk/);
  });

  it("skips what does not fit this start's time budget and leaves it for a later start", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 400, deleted: 300 });
    const r = prestart(["--budget-seconds", "60", "--live-rate-bps", "100"]);
    expect(calledWith()).toEqual([]);
    expect(r.out).toMatch(/agent main not compacted: about \d+ s of work, \d+ s of this start's budget left — next gateway start/);
  });

  it("compacts nothing at all with no budget, but still records the migration status", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 400, deleted: 300 });
    const r = prestart(["--budget-seconds", "0"]);
    expect(r.status).toBe(0);
    expect(calledWith()).toEqual([]);
    expect(status().state).toBe("ok");
  });

  it("stops a compaction that outruns its deadline, records it, and keeps going", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 400, deleted: 300 });
    const started = Date.now();
    // estimate 1 s -> allowed at most 2 s; the stub would take 30.
    const r = prestart(["--live-rate-bps", "1e12"], { OC_SLEEP: "30", OC_PIDFILE: path.join(root, "pid") });
    expect(r.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(25_000);
    expect(r.out).toMatch(/compacting agent main ran out of its 2 s and was stopped/);
    expect(record().databases["agent:main"].lastCompact).toMatchObject({ ok: false, exit: null });
  });

  it("records a refused compaction as failed, never as verified", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 400, deleted: 300 });
    const r = prestart([], { OC_COMPACT_EXIT: "1" });
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/compacting agent main failed \(exit 1, integrity unreported\): compaction refused/);
    expect(record().databases["agent:main"].lastCompact.ok).toBe(false);
  });

  it("does not count an integrity check the core reports as failed", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 400, deleted: 300 });
    prestart([], { OC_QUICK: "row 12 missing from index" });
    expect(record().databases["agent:main"].lastCompact).toMatchObject({ ok: false, exit: 0, integrity: "failed" });
  });

  it("never compacts a database that is not on the schema the core declares", () => {
    makeDb(agentDb("main"), { userVersion: 21, rows: 400, deleted: 300 });
    const r = prestart();
    expect(calledWith()).toEqual([]);
    expect(r.out).toMatch(/agent main not compacted: on schema 21, the core declares 24/);
  });

  it("finds an agent the config keeps outside the default tree", () => {
    const elsewhere = path.join(root, "elsewhere", "agent");
    makeDb(path.join(elsewhere, "openclaw-agent.sqlite"), { userVersion: AGENT_SCHEMA, rows: 400, deleted: 300 });
    writeFileSync(configPath, JSON.stringify({ agents: { entries: { ops: { agentDir: elsewhere } } } }));
    prestart();
    expect(calledWith()).toEqual(["doctor --session-sqlite compact --session-sqlite-agent ops --json"]);
  });

  it("answers 0 and a WARN over a database that is not one, and an unreadable record", () => {
    mkdirSync(path.dirname(agentDb("main")), { recursive: true });
    writeFileSync(agentDb("main"), "not sqlite at all, but long enough to be read as a header ".repeat(4));
    writeFileSync(path.join(dataDir, "openclaw-db-maintenance.json"), "{torn");
    const r = prestart();
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/agent main not compacted: unreadable/);
    expect(r.out).toMatch(/openclaw-db-maintenance.json is unreadable; starting a new record/);
  });

  it("stops the compaction it started when it is itself stopped, so no doctor outlives the pre-start", async () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 400, deleted: 300 });
    const pidFile = path.join(root, "pid");
    const child = spawn(
      "python3",
      ["-I", HELPER, "prestart", "--state-dir", stateDir, "--data-dir", dataDir, "--openclaw-bin", path.join(binDir, "openclaw"),
        "--core-pkg", corePkg, "--budget-seconds", "300", "--cli-overhead-seconds", "100"],
      { env: env({ OC_SLEEP: "60", OC_PIDFILE: pidFile }), stdio: "ignore" },
    );
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 100));
    const stubPid = Number(readFileSync(pidFile, "utf-8").trim());
    child.kill("SIGTERM");
    expect(await exited).toBe(128 + 15);
    const alive = (() => { try { process.kill(stubPid, 0); return true; } catch { return false; } })();
    expect(alive).toBe(false);
  });
});

describe.skipIf(!hasPython3)("openclaw-db-maintenance.py prestart — the owner's switch", () => {
  const OFF_LINE = /compaction is off: the owner has not turned on nightly maintenance \(Settings → Advanced → Power and storage → The assistant's records\); nothing compacted at this start/;

  function bloated(): number {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 400, deleted: 300 });
    makeDb(stateDb(), { userVersion: STATE_SCHEMA, rows: 300, deleted: 200 });
    return statSync(agentDb("main")).size;
  }

  it("compacts nothing on a box whose owner never saved a choice, and still records the migration status", () => {
    const before = bloated();
    const r = prestart();
    expect(r.status).toBe(0);
    expect(calledWith()).toEqual([]);
    expect(statSync(agentDb("main")).size).toBe(before);
    expect(r.out).toMatch(OFF_LINE);
    expect(status()).toMatchObject({ state: "ok", reason: null, core: "2026.10.3", databases: { total: 2, behind: 0 } });
    expect(record().databases?.["agent:main"]?.lastCompact).toBeUndefined();
  });

  it("compacts nothing when the switch is off, malformed, or the store cannot be read", () => {
    const before = bloated();
    for (const value of [{ enabled: false, time: "04:30" }, { enabled: "true", time: "04:30" }, { enabled: 1 }, { time: "04:30" }, true, null]) {
      setSwitch(value);
      const r = prestart();
      expect(r.status).toBe(0);
      expect(r.out).toMatch(OFF_LINE);
    }
    writeFileSync(path.join(dataDir, "config.json"), "{torn");
    expect(prestart().out).toMatch(OFF_LINE);
    // Python's json takes NaN; the web server's JSON.parse refuses the whole
    // store and the card reads it as off — so the pre-start does too.
    writeFileSync(path.join(dataDir, "config.json"), '{"openclaw_db_maintenance": {"enabled": true, "time": "04:30"}, "x": NaN}');
    expect(prestart().out).toMatch(OFF_LINE);
    expect(calledWith()).toEqual([]);
    expect(statSync(agentDb("main")).size).toBe(before);
  });

  it("compacts once the owner turns it on — read from the store the pre-start names", () => {
    const before = bloated();
    const elsewhere = path.join(root, "elsewhere.json");
    writeFileSync(elsewhere, JSON.stringify({ openclaw_db_maintenance: { enabled: true, time: "02:00" } }));
    const r = prestart(["--device-store", elsewhere]);
    expect(r.out).not.toMatch(OFF_LINE);
    expect(calledWith()).toEqual([
      "doctor --session-sqlite compact --session-sqlite-agent main --json",
      "doctor --state-sqlite compact --json",
    ]);
    expect(statSync(agentDb("main")).size).toBeLessThan(before / 2);
  });

  it("still retires a rollback copy whose database already passed a recorded integrity check after it", () => {
    // The check came from a compaction the owner asked for (a "Run now", or a
    // start while the switch was on: both record `lastCompact` the same way),
    // before the gateway had started on the migrated database. Off now, the
    // pre-start compacts nothing, but the copy is as provably safe to remove.
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const bak = `${agentDb("main")}.pre-startup-migration-20261020T101010Z-abc.bak`;
    writeFileSync(bak, "x".repeat(50_000));
    turnOn();
    prestart();
    expect(record().databases["agent:main"].lastCompact).toMatchObject({ ok: true, integrity: "ok" });
    expect(existsSync(bak)).toBe(true);

    setSwitch({ enabled: false, time: "04:30" });
    writeFileSync(path.join(dataDir, "openclaw-start-guard.json"), JSON.stringify({ version: 1, provenAt: Date.now() / 1000 + 1 }));
    writeFileSync(calls, "");
    const r = prestart();
    expect(r.out).toMatch(OFF_LINE);
    expect(calledWith()).toEqual(["update cleanup --yes --json"]);
    expect(existsSync(bak)).toBe(false);
    expect(r.out).toMatch(/removed the pre-migration copy of agent main \(50 KB\): the migrated database passed its integrity check/);
  });
});

describe.skipIf(!hasPython3)("openclaw-db-maintenance.py prestart — migration status", () => {
  it("reports agents a migration has not reached as degraded, with what the migration needs", () => {
    makeDb(agentDb("main"), { userVersion: 21 });
    makeDb(agentDb("ops"), { userVersion: AGENT_SCHEMA });
    const r = prestart();
    const s = status();
    expect(s).toMatchObject({ state: "degraded", reason: "schema-behind", databases: { total: 3, behind: 1 } });
    expect(s.requiredBytes).toBeGreaterThan(statSync(agentDb("main")).size * 6);
    expect(typeof s.freeBytes).toBe("number");
    expect(r.out).toMatch(/OpenClaw databases need attention: schema-behind \(1 of 3 behind/);
  });

  it("names a shortfall of disk as the reason when the free space cannot hold the migration", () => {
    makeDb(agentDb("main"), { userVersion: 21 });
    prestart(["--free-bytes-override", "1000"]);
    expect(status()).toMatchObject({ state: "degraded", reason: "insufficient-disk", freeBytes: 1000 });
  });

  it("reports a database on a NEWER schema than the core as degraded too", () => {
    makeDb(agentDb("main"), { userVersion: 25 });
    prestart();
    expect(status()).toMatchObject({ state: "degraded", reason: "schema-newer" });
  });

  it("keeps saying degraded after an incomplete doctor run until one completes", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA });
    run("record-doctor", ["--state-dir", stateDir, "--data-dir", dataDir, "--core-pkg", corePkg, "--verdict", "incomplete"]);
    expect(status()).toMatchObject({ state: "degraded", reason: "migration-incomplete", source: "install" });
    prestart();
    expect(status()).toMatchObject({ state: "degraded", reason: "migration-incomplete", source: "gateway-pre-start" });
    run("record-doctor", ["--state-dir", stateDir, "--data-dir", dataDir, "--core-pkg", corePkg, "--verdict", "complete"]);
    prestart();
    expect(status()).toMatchObject({ state: "ok", reason: null });
  });

  it("says unknown, never ok, when the installed core declares no schema", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA });
    writeFileSync(corePkg, JSON.stringify({ name: "openclaw", version: "2026.10.3" }));
    prestart();
    expect(status()).toMatchObject({ state: "unknown", reason: "core-schema-unknown" });
  });
});

describe.skipIf(!hasPython3)("openclaw-db-maintenance.py prestart — the migration's rollback copies", () => {
  beforeEach(turnOn);

  function backup(db: string, id = "20261020T101010Z-abc"): string {
    const bak = `${db}.pre-startup-migration-${id}.bak`;
    writeFileSync(bak, "x".repeat(50_000));
    return bak;
  }

  /**
   * The gateway reached `gateway ready` after the copies were taken: what
   * `start-guard` records at the next start. Without it a copy is the way
   * back from a row the core refuses, and stays.
   */
  function gatewayStartedSince(): void {
    writeFileSync(path.join(dataDir, "openclaw-start-guard.json"), JSON.stringify({ version: 1, provenAt: Date.now() / 1000 + 1 }));
  }

  it("compacts a migrated database whatever its free pages, then retires its copy", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const bak = backup(agentDb("main"));
    const stateBak = backup(stateDb());

    gatewayStartedSince();
    const r = prestart();

    expect(calledWith()).toEqual([
      "doctor --session-sqlite compact --session-sqlite-agent main --json",
      "doctor --state-sqlite compact --json",
      "update cleanup --yes --json",
    ]);
    expect(existsSync(bak)).toBe(false);
    expect(existsSync(stateBak)).toBe(false);
    expect(r.out).toMatch(/removed the pre-migration copy of agent main \(50 KB\): the migrated database passed its integrity check/);
    expect(record().cleanup.removedBytes).toBe(100_000);
  });

  it("keeps a verified copy until the gateway has started on the migrated database", () => {
    // Every SQLite check can pass over a row the core refuses at startup —
    // the start loop this copy is the way back from. The first start after an
    // update used to retire it before the new core had ever run.
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const bak = backup(agentDb("main"));

    const r = prestart();

    expect(record().databases["agent:main"].lastCompact.ok).toBe(true);
    expect(existsSync(bak)).toBe(true);
    expect(r.out).toMatch(/rollback copy of agent main kept until the gateway has started on the migrated database/);
    expect(calledWith()).not.toContain("update cleanup --yes --json");
  });

  it("keeps every copy while a start-loop recovery has not settled", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const bak = backup(agentDb("main"));
    const now = Date.now() / 1000;
    writeFileSync(path.join(dataDir, "openclaw-start-guard.json"), JSON.stringify({
      version: 1,
      // A ready line from before the recovery proves nothing about after it.
      provenAt: now + 1,
      episode: { stage: "repaired", actedFrom: now + 2, actedTo: now + 3 },
    }));

    const r = prestart();

    expect(existsSync(bak)).toBe(true);
    expect(r.out).toMatch(/migration rollback copies kept: the gateway's start-loop recovery has not settled/);
  });

  it("keeps every copy while a start-loop recovery older than a week has not settled", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const bak = backup(agentDb("main"));
    const now = Date.now() / 1000;
    // A start after the copy, then a recovery, and no start since: eight days on,
    // that earlier start still proves nothing about the recovered state.
    writeFileSync(path.join(dataDir, "openclaw-start-guard.json"), JSON.stringify({
      version: 1,
      provenAt: now + 1,
      episode: { stage: "restored", actedFrom: now + 2, actedTo: now + 3 },
    }));

    const r = prestart([], {}, 8);

    expect(existsSync(bak)).toBe(true);
    expect(r.out).toMatch(/migration rollback copies kept: the gateway's start-loop recovery has not settled/);
  });

  it("keeps every copy while any database is still behind the declared schema", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    makeDb(agentDb("ops"), { userVersion: 21 });
    const bak = backup(agentDb("main"));
    const r = prestart();
    expect(existsSync(bak)).toBe(true);
    expect(r.out).toMatch(/migration rollback copies kept: agent ops is not on the declared schema/);
    expect(calledWith()).not.toContain("update cleanup --yes --json");
  });

  it("keeps a copy while another is still being captured", () => {
    makeDb(agentDb("ops"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const capturing = backup(agentDb("ops"));
    writeFileSync(`${agentDb("ops")}.pre-startup-migration-next.bak.capturing`, "");
    gatewayStartedSince();
    const r = prestart();
    expect(existsSync(capturing)).toBe(true);
    expect(r.out).toMatch(/rollback copy of agent ops kept: a copy is still being written/);
  });

  it("keeps the copies after an incomplete doctor run for this core", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const bak = backup(agentDb("main"));
    run("record-doctor", ["--state-dir", stateDir, "--data-dir", dataDir, "--core-pkg", corePkg, "--verdict", "incomplete"]);
    const r = prestart();
    expect(existsSync(bak)).toBe(true);
    expect(r.out).toMatch(/kept: the last doctor --fix for this core did not complete/);
  });

  it("checks every database after an update capture, and only then retires it — with no .bak anywhere", () => {
    // The capture holds the whole state; no rollback copy forces a compaction
    // here, so the capture itself must.
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const captures = `${stateDir}.update-captures`;
    mkdirSync(path.join(captures, "run-1"), { recursive: true });
    writeFileSync(path.join(captures, ".openclaw-private-update-capture"), "openclaw-private-update-capture-v1\n");
    writeFileSync(path.join(captures, "run-1", "openclaw.sqlite"), "y".repeat(5_000));

    gatewayStartedSince();
    const r = prestart();

    expect(calledWith()).toEqual([
      "doctor --session-sqlite compact --session-sqlite-agent main --json",
      "doctor --state-sqlite compact --json",
    ]);
    expect(existsSync(path.join(captures, "run-1"))).toBe(false);
    expect(existsSync(captures)).toBe(false);
    expect(r.out).toMatch(/removed the update capture run-1/);
  });

  it("never retires an update capture when there are no databases left — it may be the only copy", () => {
    rmSync(stateDb());
    const captures = `${stateDir}.update-captures`;
    mkdirSync(path.join(captures, "run-1"), { recursive: true });
    writeFileSync(path.join(captures, "run-1", ".openclaw-private-update-capture"), "openclaw-private-update-capture-v1\n");
    prestart();
    expect(existsSync(path.join(captures, "run-1"))).toBe(true);
  });

  /** `n` marked runs `run-1`… of one 5,000-byte file each, the core's marker at the capture root. */
  function captureRuns(n: number): string[] {
    const captures = `${stateDir}.update-captures`;
    mkdirSync(captures, { recursive: true });
    writeFileSync(path.join(captures, ".openclaw-private-update-capture"), "openclaw-private-update-capture-v1\n");
    return Array.from({ length: n }, (_, i) => {
      const run = path.join(captures, `run-${i + 1}`);
      mkdirSync(run, { recursive: true });
      writeFileSync(path.join(run, "openclaw.sqlite"), "y".repeat(5_000));
      return run;
    });
  }

  /** What the clean-up says about the captures (the compaction plan names them too). */
  const captureLines = (out: string) => out.split("\n").filter((line) => /\[db-maintenance\] update capture/.test(line));

  it("says in ONE line how many update captures it keeps, never one line per capture", () => {
    // Off by default, the switch compacts nothing, so a box keeps every capture
    // until the core retires it — and printed each of them on every start.
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const runs = captureRuns(5);

    const r = prestart([], { OC_COMPACT_EXIT: "1" });

    expect(r.status).toBe(0);
    for (const run of runs) expect(existsSync(run)).toBe(true);
    expect(captureLines(r.out)).toEqual([expect.stringMatching(/^ {2}\[db-maintenance\] update captures: 5 kept /)]);
    expect(r.out).not.toMatch(/update capture run-\d kept until/);
  });

  it("names the reason, the size and the age in that line, and warns of nothing", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    captureRuns(5);

    const r = prestart([], { OC_COMPACT_EXIT: "1" });

    const [line] = captureLines(r.out);
    expect(line).toContain("update captures: 5 kept (25 KB, oldest 0 days): 5 wait for a gateway start on the migrated databases");
    expect(line).toContain("OpenClaw's own standalone doctor --fix retires sealed Doctor captures once they are over 30 days old");
    // Not every host's update runs a standalone doctor (an x64 one at the pin
    // runs none), so the line names the doctor run, never the update.
    expect(line).not.toMatch(/at the next update/);
    expect(r.out.split("\n").filter((l) => /update capture/.test(l) && l.includes("WARN:"))).toEqual([]);
  });

  // Root reads a mode-000 directory all the same, so only a non-root run can
  // make one unreadable.
  it.skipIf(process.getuid?.() === 0)("never reports a capture it could not read as decades old", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const [, unreadable] = captureRuns(2);
    chmodSync(unreadable, 0o000);
    try {
      const r = prestart([], { OC_COMPACT_EXIT: "1" });

      expect(r.status).toBe(0);
      expect(captureLines(r.out)).toEqual([
        expect.stringMatching(/update captures: 2 kept \(5 KB, oldest 0 days, 1 of unknown age\): 2 wait for /),
      ]);
    } finally {
      chmodSync(unreadable, 0o755);
    }
  });

  it("counts the captures it keeps with no databases left in that one line", () => {
    rmSync(stateDb());
    const runs = captureRuns(2);

    const r = prestart();

    expect(r.status).toBe(0);
    for (const run of runs) expect(existsSync(run)).toBe(true);
    expect(captureLines(r.out)).toHaveLength(1);
    expect(captureLines(r.out)[0]).toMatch(/update captures: 2 kept \(10 KB, oldest 0 days\): 2 kept with no databases left \(it may be the only copy there is\)/);
  });

  it("counts the captures waiting for a gateway start on the migrated databases", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const [run] = captureRuns(1);

    const r = prestart();

    expect(existsSync(run)).toBe(true);
    expect(captureLines(r.out)).toEqual([
      expect.stringMatching(/update captures: 1 kept \(5 KB, oldest 0 days\): 1 waits for a gateway start on the migrated databases;/),
    ]);
  });

  it("retires the core's marked update captures once everything is verified, and nothing unmarked", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    backup(agentDb("main"));
    const captures = `${stateDir}.update-captures`;
    mkdirSync(path.join(captures, "run-1", "state"), { recursive: true });
    writeFileSync(path.join(captures, "run-1", ".openclaw-private-update-capture"), "openclaw-private-update-capture-v1\n");
    writeFileSync(path.join(captures, "run-1", "state", "openclaw.sqlite"), "y".repeat(20_000));
    mkdirSync(path.join(captures, "someone-elses"), { recursive: true });
    writeFileSync(path.join(captures, "someone-elses", "keep.txt"), "mine");

    gatewayStartedSince();
    const r = prestart();

    expect(existsSync(path.join(captures, "run-1"))).toBe(false);
    expect(existsSync(path.join(captures, "someone-elses", "keep.txt"))).toBe(true);
    expect(r.out).toMatch(/removed the update capture run-1 \(20 KB\)/);
  });
});

describe.skipIf(!hasPython3)("openclaw-db-maintenance.py prestart — rollback copies with compaction off (the default)", () => {
  // No switch saved: the pre-start compacts nothing, and the clean-up's own
  // read-only integrity check is what lets a verified update's copies go.
  const maintenanceLog = () => readFileSync(path.join(dataDir, "openclaw-db-maintenance.log"), "utf-8");

  function backup(db: string, id = "20261020T101010Z-abc"): string {
    const bak = `${db}.pre-startup-migration-${id}.bak`;
    writeFileSync(bak, "x".repeat(50_000));
    return bak;
  }

  /** One marked update capture `run-1` holding a 5,000-byte file. */
  function captureRun(): string {
    const captures = `${stateDir}.update-captures`;
    const run = path.join(captures, "run-1");
    mkdirSync(run, { recursive: true });
    writeFileSync(path.join(captures, ".openclaw-private-update-capture"), "openclaw-private-update-capture-v1\n");
    writeFileSync(path.join(run, "openclaw.sqlite"), "y".repeat(5_000));
    return run;
  }

  /** What start-guard records once the gateway reached `gateway ready` at `at` (seconds). */
  function gatewayStartedAt(at: number): void {
    writeFileSync(path.join(dataDir, "openclaw-start-guard.json"), JSON.stringify({ version: 1, provenAt: at }));
  }
  const gatewayStartedSince = () => gatewayStartedAt(Date.now() / 1000 + 1);

  it("removes the copies once the gateway has started on the migrated databases and they pass the check, compacting nothing", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const bak = backup(agentDb("main"));
    const stateBak = backup(stateDb(), "20261020T101010Z-def");
    const run = captureRun();
    gatewayStartedSince();

    const r = prestart();

    expect(r.status).toBe(0);
    expect(r.out).toMatch(/compaction is off/);
    expect(calledWith()).toEqual(["update cleanup --yes --json"]);
    expect(record().databases?.["agent:main"]?.lastCompact).toBeUndefined();
    expect(existsSync(bak)).toBe(false);
    expect(existsSync(stateBak)).toBe(false);
    expect(existsSync(run)).toBe(false);
    expect(existsSync(agentDb("main"))).toBe(true);
    expect(record().cleanup.removedBytes).toBe(105_000);
    const logged = maintenanceLog();
    expect(logged).toContain(`removed the pre-migration copy of agent main (50 KB): the migrated database passed its integrity check — ${bak}, 50000 bytes`);
    expect(logged).toContain(`removed the pre-migration copy of the shared state database (50 KB): the migrated database passed its integrity check — ${stateBak}, 50000 bytes`);
    expect(logged).toContain(`removed the update capture run-1 (5 KB): every database passed its integrity check — ${run}, 5000 bytes`);
  });

  // Agent schema 48 has an index on `->>`, which the box's Python (SQLite 3.37)
  // cannot parse, so it read nothing of the database and no copy ever went. The
  // digit separator (SQLite 3.46) stands in for it, so a newer Python than the
  // box's fails the same way; one with 3.46 or later parses it.
  it("reads and checks a database whose schema only the core's SQLite can parse", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const db = new DatabaseSync(agentDb("main"));
    db.exec(`CREATE TABLE memory_index_meta (key TEXT, value TEXT);
      INSERT INTO memory_index_meta VALUES ('memory_index_meta_v1', '{"provider":"none","model":"fts-only"}');
      CREATE INDEX newer ON t(id) WHERE id > 1_000;`);
    db.close();
    const bak = backup(agentDb("main"));
    gatewayStartedSince();

    const r = prestart();

    expect(r.out).not.toMatch(/malformed/);
    expect(r.out).toMatch(/removed the pre-migration copy of agent main/);
    expect(existsSync(bak)).toBe(false);
    const facts = spawnSync("python3", ["-c", [
      "import json, runpy, sys",
      "m = runpy.run_path(sys.argv[1], run_name='helper')",
      "print(json.dumps([m['sqlite_facts'](sys.argv[2])['source'], m['memory_index_built'](sys.argv[2])]))",
    ].join("\n"), HELPER, agentDb("main")], { encoding: "utf-8" });
    expect(JSON.parse(facts.stdout)).toEqual(["sqlite", { provider: "none", model: "fts-only" }]);
  });

  it("skips the core's own cleanup when the integrity check used up the start's time", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 10 });
    const bak = backup(agentDb("main"));
    gatewayStartedSince();

    const r = prestart([], { OC_CHECKS: path.join(root, "checks.log"), OC_OUT_OF_TIME: "1" });

    expect(r.status).toBe(0);
    expect(calledWith()).not.toContain("update cleanup --yes --json");
    expect(r.out).toMatch(/openclaw update cleanup skipped: no time left in this gateway start/);
    expect(existsSync(bak)).toBe(false);
  });

  it("keeps the copies of a database that fails the integrity check, and the update capture, saying why", () => {
    // agent main: a b-tree page overwritten (quick_check); agent ops: a row
    // whose parent is missing (foreign_key_check). The state database is fine.
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 40 });
    sh("import sys\nwith open(sys.argv[1], 'r+b') as f:\n    f.seek(4096 * 5)\n    f.write(b'\\xff' * 16)", [agentDb("main")]);
    makeDb(agentDb("ops"), { userVersion: AGENT_SCHEMA, rows: 10 });
    sh(
      [
        "import sqlite3, sys",
        "c = sqlite3.connect(sys.argv[1])",
        "c.execute('CREATE TABLE parent(id INTEGER PRIMARY KEY)')",
        "c.execute('CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id))')",
        "c.execute('INSERT INTO child VALUES (1, 42)')",
        "c.commit()",
      ].join("\n"),
      [agentDb("ops")],
    );
    const mainBak = backup(agentDb("main"));
    const opsBak = backup(agentDb("ops"));
    const stateBak = backup(stateDb());
    const run = captureRun();
    gatewayStartedSince();

    const r = prestart();

    expect(existsSync(mainBak)).toBe(true);
    expect(existsSync(opsBak)).toBe(true);
    expect(existsSync(run)).toBe(true);
    expect(existsSync(stateBak)).toBe(false);
    expect(r.out).toMatch(/rollback copy of agent main kept: its integrity check failed: quick_check: /);
    const logged = maintenanceLog();
    expect(logged).toMatch(new RegExp(`rollback copy of agent ops kept: its integrity check failed: foreign_key_check: a child row refers to a missing parent row; next try at the first gateway start after \\S+ — ${opsBak.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(50000 bytes\\)`));
    expect(logged).toMatch(new RegExp(`rollback copy of agent main kept: its integrity check failed: quick_check: .* — ${mainBak.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(50000 bytes\\)`));
    expect(logged).toMatch(/update captures: 1 kept \(5 KB, oldest 0 days\): 1 waits for every database to pass its integrity check \(agent main: its integrity check failed: quick_check: /);
  });

  it("keeps an update capture that holds a database no longer live, saying why: it may be its only copy", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 10 });
    makeDb(agentDb("ops"), { userVersion: AGENT_SCHEMA, rows: 10 });
    const captures = `${stateDir}.update-captures`;
    mkdirSync(captures);
    writeFileSync(path.join(captures, ".openclaw-private-update-capture"), "openclaw-private-update-capture-v1\n");
    // The core's layout: each database copied to payload/<n>, named in
    // manifest.json's databases and its entry's archivePath.
    const manifestRun = (name: string, held: { role: string; agentId?: string; path: string }[]) => {
      const run = path.join(captures, name);
      mkdirSync(path.join(run, "payload"), { recursive: true });
      held.forEach((_, i) => writeFileSync(path.join(run, "payload", String(i)), "y".repeat(5_000)));
      const entries = held.map((d, i) => ({ kind: "file", sourcePath: d.path, archivePath: `payload/${i}`, sqlite: true }));
      writeFileSync(path.join(run, "manifest.json"), JSON.stringify({ schemaVersion: 2, kind: "update-recovery", stateDir, databases: held, entries }));
      return run;
    };
    const both = manifestRun("run-1", [
      { role: "agent", agentId: "main", path: agentDb("main") },
      { role: "agent", agentId: "ops", path: agentDb("ops") },
      { role: "global", path: stateDb() },
    ]);
    // A capture laid out like the state directory itself.
    const tree = path.join(captures, "run-2");
    for (const id of ["main", "ops"]) {
      mkdirSync(path.join(tree, "agents", id, "agent"), { recursive: true });
      writeFileSync(path.join(tree, "agents", id, "agent", "openclaw-agent.sqlite"), "y".repeat(5_000));
    }
    // The control: a capture of the databases that are still live (and an
    // entry that names no path a file can have).
    const survivors = manifestRun("run-3", [
      { role: "agent", agentId: "main", path: agentDb("main") },
      { role: "global", path: stateDb() },
      { role: "agent", agentId: "x", path: `${agentDb("x")}\u0000` },
    ]);
    // Agent ops is removed; the gateway has started since the captures, and agent main passes.
    rmSync(path.join(stateDir, "agents", "ops"), { recursive: true });
    gatewayStartedSince();

    const r = prestart();

    expect(r.status).toBe(0);
    expect(existsSync(both)).toBe(true);
    expect(existsSync(tree)).toBe(true);
    expect(existsSync(survivors)).toBe(false);
    expect(r.out).toMatch(/removed the update capture run-3 /);
    expect(r.out).not.toMatch(/removed the update capture run-[12] /);
    expect(maintenanceLog()).toMatch(new RegExp(`update captures: 2 kept \\([^)]*\\): 2 kept holding a database that is no longer live \\(it may be its only copy: ${agentDb("ops").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\);`));
  });

  it("keeps an update capture whose payload its manifest does not account for, each case with its own reason", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 10 });
    const captures = `${stateDir}.update-captures`;
    mkdirSync(captures);
    writeFileSync(path.join(captures, ".openclaw-private-update-capture"), "openclaw-private-update-capture-v1\n");
    // The core's real layout: payload/<n> for each entry's archivePath — the
    // databases and openclaw.json — and entries for roots that were missing.
    const entries = [
      { kind: "file", sourcePath: agentDb("main"), archivePath: "payload/0", sqlite: true },
      { kind: "missing", sourcePath: path.join(stateDir, "client", "credentials.sqlite"), sqlite: true },
      { kind: "file", sourcePath: path.join(stateDir, "openclaw.json"), archivePath: "payload/2", sqlite: false },
      { kind: "file", sourcePath: stateDb(), archivePath: "payload/1", sqlite: true },
    ];
    const databases = [{ role: "agent", agentId: "main", path: agentDb("main") }, { role: "global", path: stateDb() }];
    const run = (name: string, payload: string[], manifest?: string) => {
      const dir = path.join(captures, name);
      mkdirSync(path.join(dir, "payload"), { recursive: true });
      for (const n of payload) writeFileSync(path.join(dir, "payload", n), "y".repeat(5_000));
      if (manifest !== undefined) writeFileSync(path.join(dir, "manifest.json"), manifest);
      return dir;
    };
    const interrupted = run("run-1", ["0"]);
    const unreadable = run("run-2", ["0"], "{");
    const unlisted = run("run-3", ["0"], JSON.stringify({ schemaVersion: 2, kind: "update-recovery", stateDir, entries }));
    const stray = run("run-4", ["0", "1", "2", "3"], JSON.stringify({ schemaVersion: 2, kind: "update-recovery", stateDir, databases, entries }));
    const covered = run("run-5", ["0", "1", "2"], JSON.stringify({ schemaVersion: 2, kind: "update-recovery", stateDir, databases, entries }));
    gatewayStartedSince();

    const r = prestart();

    expect(r.status).toBe(0);
    for (const kept of [interrupted, unreadable, unlisted, stray]) expect(existsSync(kept)).toBe(true);
    expect(existsSync(covered)).toBe(false);
    expect(r.out).toMatch(/removed the update capture run-5 /);
    expect(r.out).not.toMatch(/removed the update capture run-[1-4] /);
    expect(maintenanceLog()).toMatch(/update captures: 4 kept \([^)]*\): 3 kept/);
    expect(maintenanceLog()).toContain(
      "): 3 kept with a payload but no readable manifest listing its databases (it may hold one no longer live)"
        + ", 1 kept with a payload entry its manifest does not account for (run-4/payload/3);",
    );
  });

  it("keeps the copies until the gateway has started on the migrated databases", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    // The last start the guard saw was BEFORE the migration made its copies.
    gatewayStartedAt(Date.now() / 1000 - 3600);
    const bak = backup(agentDb("main"));
    const run = captureRun();

    const r = prestart();

    expect(existsSync(bak)).toBe(true);
    expect(existsSync(run)).toBe(true);
    expect(calledWith()).toEqual([]);
    expect(r.out).toMatch(/rollback copy of agent main kept until the gateway has started on the migrated database/);
    const logged = maintenanceLog();
    expect(logged).toContain(`rollback copy of agent main kept until the gateway has started on the migrated database — ${bak} (50000 bytes)`);
    expect(logged).toMatch(/update captures: 1 kept \(5 KB, oldest 0 days\): 1 waits for a gateway start on the migrated databases/);
  });

  it("keeps copies over a week old until the gateway has started on the migrated databases", () => {
    // Age proves nothing: a gateway that has not reached `gateway ready` on the
    // migrated databases may never have run on them at all.
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const bak = backup(agentDb("main"));
    const run = captureRun();

    // No start recorded at all, then only one from before the copies.
    for (const startedAt of [null, Date.now() / 1000 - 3600]) {
      if (startedAt !== null) gatewayStartedAt(startedAt);
      const r = prestart([], {}, 8);

      expect(r.status).toBe(0);
      expect(existsSync(bak)).toBe(true);
      expect(existsSync(run)).toBe(true);
      expect(r.out).toMatch(/rollback copy of agent main kept until the gateway has started on the migrated database/);
      expect(r.out).toMatch(/update captures: 1 kept \(5 KB, oldest 8 days\): 1 waits for a gateway start on the migrated databases/);
    }
    expect(calledWith()).toEqual([]);

    // The gateway's start on them is what lets them go.
    gatewayStartedSince();
    const r = prestart([], {}, 8);
    expect(existsSync(bak)).toBe(false);
    expect(existsSync(run)).toBe(false);
    expect(r.out).toMatch(/removed the pre-migration copy of agent main \(50 KB\)/);
    expect(r.out).toMatch(/removed the update capture run-1 \(5 KB\)/);
  });

  it("dates a copy by its ctime too: one with an mtime from before the gateway's start stays until a later start", () => {
    // A copy can keep its source's mtime; its ctime says when it was made.
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const now = Date.now() / 1000;
    const bak = backup(agentDb("main"));
    utimesSync(bak, now - 7200, now - 7200);
    gatewayStartedAt(now - 3600);

    const r = prestart();

    expect(statSync(bak).mtimeMs / 1000).toBeLessThan(now - 3600);
    expect(existsSync(bak)).toBe(true);
    expect(calledWith()).toEqual([]);
    expect(r.out).toMatch(/rollback copy of agent main kept until the gateway has started on the migrated database/);

    gatewayStartedSince();
    expect(prestart().out).toMatch(/removed the pre-migration copy of agent main \(50 KB\)/);
    expect(existsSync(bak)).toBe(false);
  });

  it("does not check a database again for 24 h after its check did not finish, and keeps its copies until one does", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const bak = backup(agentDb("main"));
    gatewayStartedSince();
    const checks = path.join(root, "checks.log");
    const checked = () => (existsSync(checks) ? readFileSync(checks, "utf-8").trim().split("\n").filter(Boolean) : []);
    const deferred = () => record().integrityCheckDeferred?.[agentDb("main")];

    // The check outruns the time this start has left: stopped, copies kept, and remembered.
    let r = prestart([], { OC_CHECKS: checks, OC_STALL: "1" });
    expect(r.status).toBe(0);
    expect(checked()).toEqual([agentDb("main")]);
    expect(existsSync(bak)).toBe(true);
    expect(calledWith()).toEqual([]);
    const at = deferred();
    expect(at).toBeGreaterThan(Date.now() / 1000 - 120);
    expect(r.out).toMatch(/rollback copy of agent main kept: its integrity check did not finish in the \d+ s left in this gateway start; next try at the first gateway start after \d{4}-\d\d-\d\dT[\d:]+Z — /);

    // 23 h later: no check at all, the copies stay, one line says when the next try is.
    r = prestart([], { OC_CHECKS: checks }, 23 / 24);
    expect(r.status).toBe(0);
    expect(checked()).toHaveLength(1);
    expect(existsSync(bak)).toBe(true);
    expect(calledWith()).toEqual([]);
    expect(deferred()).toBe(at);
    const next = new Date((at + 86400) * 1000).toISOString().replace(/\.\d+Z$/, "Z");
    const line = `rollback copy of agent main kept: its integrity check could not finish at an earlier gateway start; next try at the first gateway start after ${next} — ${bak} (50000 bytes)`;
    expect(r.out).toContain(line);
    expect(maintenanceLog().split("\n").filter((l) => l.includes("next try"))).toHaveLength(2);

    // 25 h later: checked again, it passes, and the copies go.
    r = prestart([], { OC_CHECKS: checks }, 25 / 24);
    expect(r.status).toBe(0);
    expect(checked()).toEqual([agentDb("main"), agentDb("main")]);
    expect(existsSync(bak)).toBe(false);
    expect(r.out).toMatch(/removed the pre-migration copy of agent main \(50 KB\)/);
    expect(deferred()).toBeUndefined();
  });

  it("does not check a database again for 24 h after its check failed, keeps its copies saying why, and only a pass clears it", () => {
    // A row whose parent is missing: the core may carry on over it, the check fails it.
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 10 });
    const orphan = [
      "import sqlite3, sys",
      "c = sqlite3.connect(sys.argv[1])",
      "c.execute('CREATE TABLE parent(id INTEGER PRIMARY KEY)')",
      "c.execute('CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id))')",
      "c.execute('INSERT INTO child VALUES (1, 42)')",
      "c.commit()",
    ].join("\n");
    sh(orphan, [agentDb("main")]);
    const bak = backup(agentDb("main"));
    gatewayStartedSince();
    const checks = path.join(root, "checks.log");
    const checked = () => (existsSync(checks) ? readFileSync(checks, "utf-8").trim().split("\n").filter(Boolean) : []);
    const deferred = () => record().integrityCheckDeferred?.[agentDb("main")];
    const nextTry = (at: number) => new Date((at + 86400) * 1000).toISOString().replace(/\.\d+Z$/, "Z");
    const why = "foreign_key_check: a child row refers to a missing parent row";

    // The check finishes and fails: copies kept, and remembered with the reason.
    let r = prestart([], { OC_CHECKS: checks });
    expect(r.status).toBe(0);
    expect(checked()).toEqual([agentDb("main")]);
    expect(existsSync(bak)).toBe(true);
    const at = deferred();
    expect(at).toBeGreaterThan(Date.now() / 1000 - 120);
    expect(r.out).toContain(`rollback copy of agent main kept: its integrity check failed: ${why}; next try at the first gateway start after ${nextTry(at)} — ${bak} (50000 bytes)`);

    // 23 h later: no check at all, the copies stay, with the earlier start's reason.
    r = prestart([], { OC_CHECKS: checks }, 23 / 24);
    expect(r.status).toBe(0);
    expect(checked()).toHaveLength(1);
    expect(existsSync(bak)).toBe(true);
    expect(calledWith()).toEqual([]);
    expect(deferred()).toBe(at);
    expect(r.out).toContain(`rollback copy of agent main kept: its integrity check failed at an earlier gateway start: ${why}; next try at the first gateway start after ${nextTry(at)} — ${bak} (50000 bytes)`);
    expect(r.out).not.toMatch(/could not finish/);

    // 25 h later: checked again; it still fails, so it is put off from now.
    r = prestart([], { OC_CHECKS: checks }, 25 / 24);
    expect(r.status).toBe(0);
    expect(checked()).toEqual([agentDb("main"), agentDb("main")]);
    expect(existsSync(bak)).toBe(true);
    expect(deferred()).toBeGreaterThan(at + 86400);
    expect(r.out).toContain(`rollback copy of agent main kept: its integrity check failed: ${why}; next try at the first gateway start after ${nextTry(deferred())} — `);

    // The row's parent comes back; 25 h after that, the check passes and the copies go.
    sh("import sqlite3, sys\nc = sqlite3.connect(sys.argv[1])\nc.execute('INSERT INTO parent VALUES (42)')\nc.commit()", [agentDb("main")]);
    r = prestart([], { OC_CHECKS: checks }, 50 / 24);
    expect(r.status).toBe(0);
    expect(checked()).toHaveLength(3);
    expect(existsSync(bak)).toBe(false);
    expect(r.out).toMatch(/removed the pre-migration copy of agent main \(50 KB\)/);
    expect(record().integrityCheckDeferred).toBeUndefined();
    expect(record().integrityCheckFailed).toBeUndefined();
  });

  it("keeps the reason a check failed with when a later start has no time for the check, or the check does not finish", () => {
    // agent ops: a row whose parent is missing. agent main passes, and is checked first.
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 10 });
    makeDb(agentDb("ops"), { userVersion: AGENT_SCHEMA, rows: 10 });
    sh(
      [
        "import sqlite3, sys",
        "c = sqlite3.connect(sys.argv[1])",
        "c.execute('CREATE TABLE parent(id INTEGER PRIMARY KEY)')",
        "c.execute('CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id))')",
        "c.execute('INSERT INTO child VALUES (1, 42)')",
        "c.commit()",
      ].join("\n"),
      [agentDb("ops")],
    );
    const run = captureRun();
    gatewayStartedSince();
    const checks = path.join(root, "checks.log");
    const why = "foreign_key_check: a child row refers to a missing parent row";
    const failedWhy = () => record().integrityCheckFailed?.[agentDb("ops")];
    const earlier = `agent ops: its integrity check failed at an earlier gateway start: ${why}; next try at`;

    // The check finishes and fails: remembered with the reason.
    let r = prestart([], { OC_CHECKS: checks });
    expect(failedWhy()).toBe(why);

    // 25 h later agent main's check takes the rest of the start: none is left for agent ops.
    r = prestart([], { OC_CHECKS: checks, OC_OUT_OF_TIME: "1" }, 25 / 24);
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/agent ops: no time left in this gateway start for its integrity check; next try at/);
    expect(failedWhy()).toBe(why);
    // The next start still names the failure, not a check that could not finish.
    r = prestart([], { OC_CHECKS: checks }, 26 / 24);
    expect(r.out).toContain(earlier);
    expect(r.out).not.toMatch(/could not finish/);

    // 50 h: agent ops' check does not finish.
    r = prestart([], { OC_CHECKS: checks, OC_STALL: agentDb("ops") }, 50 / 24);
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/agent ops: its integrity check did not finish in the \d+ s left in this gateway start; next try at/);
    expect(failedWhy()).toBe(why);
    r = prestart([], { OC_CHECKS: checks }, 51 / 24);
    expect(r.out).toContain(earlier);
    expect(r.out).not.toMatch(/could not finish/);
    expect(existsSync(run)).toBe(true);
  });

  it("checks no other database for an update capture while one's check is put off, or failed, within 24 h", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 10 });
    makeDb(agentDb("ops"), { userVersion: AGENT_SCHEMA, rows: 10 });
    const run = captureRun();
    gatewayStartedSince();
    const checks = path.join(root, "checks.log");
    const checked = () => (existsSync(checks) ? readFileSync(checks, "utf-8").trim().split("\n").filter(Boolean) : []);

    // agent main passes; agent ops' check does not finish, and is put off.
    let r = prestart([], { OC_CHECKS: checks, OC_STALL: agentDb("ops") });
    expect(checked()).toEqual([agentDb("main"), agentDb("ops")]);
    expect(existsSync(run)).toBe(true);

    // An hour later the capture stays for agent ops, and agent main is not checked again for it.
    r = prestart([], { OC_CHECKS: checks }, 1 / 24);
    expect(r.status).toBe(0);
    expect(checked()).toHaveLength(2);
    expect(existsSync(run)).toBe(true);
    expect(r.out).toMatch(/update captures: 1 kept \(5 KB, oldest 0 days\): 1 waits for every database to pass its integrity check \(agent ops: its integrity check could not finish at an earlier gateway start; next try at /);

    // The same while a finished check of agent ops failed.
    sh(
      [
        "import sqlite3, sys",
        "c = sqlite3.connect(sys.argv[1])",
        "c.execute('CREATE TABLE parent(id INTEGER PRIMARY KEY)')",
        "c.execute('CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id))')",
        "c.execute('INSERT INTO child VALUES (1, 42)')",
        "c.commit()",
      ].join("\n"),
      [agentDb("ops")],
    );
    r = prestart([], { OC_CHECKS: checks }, 25 / 24);
    expect(checked()).toEqual([agentDb("main"), agentDb("ops"), agentDb("main"), agentDb("ops")]);
    r = prestart([], { OC_CHECKS: checks }, 26 / 24);
    expect(r.status).toBe(0);
    expect(checked()).toHaveLength(4);
    expect(existsSync(run)).toBe(true);
    expect(r.out).toMatch(/1 waits for every database to pass its integrity check \(agent ops: its integrity check failed at an earlier gateway start: foreign_key_check: /);
  });

  // Root reads a mode-000 directory all the same, so only a non-root run can
  // make one unreadable.
  it.skipIf(process.getuid?.() === 0)("keeps an update capture with a directory it cannot read, as one of unknown age", () => {
    // The walk that dates a capture passed over what it could not list, and
    // the part it did see was older than the gateway's start.
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const run = captureRun();
    const nested = path.join(run, "state");
    mkdirSync(nested);
    writeFileSync(path.join(nested, "openclaw.sqlite"), "z".repeat(5_000));
    chmodSync(nested, 0o000);
    gatewayStartedSince();
    try {
      const r = prestart();

      expect(r.status).toBe(0);
      expect(existsSync(path.join(run, "openclaw.sqlite"))).toBe(true);
      expect(r.out).toMatch(/update captures: 1 kept \(5 KB, 1 of unknown age\): 1 waits for a gateway start on the migrated databases/);
      expect(r.out).not.toMatch(/removed the update capture|could not remove/);
    } finally {
      chmodSync(nested, 0o755);
    }
    expect(existsSync(path.join(nested, "openclaw.sqlite"))).toBe(true);
  });

  it("keeps the copies after a failed or rolled-back update", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 100, deleted: 1 });
    const bak = backup(agentDb("main"));
    const capture = captureRun();
    gatewayStartedSince();
    const pkg = readFileSync(corePkg, "utf-8");

    // Rolled back to the older core: the databases are newer than it declares.
    writeFileSync(corePkg, JSON.stringify({ name: "openclaw", version: "2026.10.2", openclaw: { schemaVersions: { state: STATE_SCHEMA, agent: AGENT_SCHEMA - 1 } } }));
    expect(prestart().out).toMatch(/migration rollback copies kept: agent main is not on the declared schema/);
    expect(status()).toMatchObject({ state: "degraded", reason: "schema-newer" });

    // The update's doctor --fix for this core did not complete.
    writeFileSync(corePkg, pkg);
    run("record-doctor", ["--state-dir", stateDir, "--data-dir", dataDir, "--core-pkg", corePkg, "--verdict", "incomplete"]);
    expect(prestart().out).toMatch(/migration rollback copies kept: the last doctor --fix for this core did not complete/);

    // A start loop put a rollback copy back, and no start has come after it.
    run("record-doctor", ["--state-dir", stateDir, "--data-dir", dataDir, "--core-pkg", corePkg, "--verdict", "complete"]);
    const now = Date.now() / 1000;
    writeFileSync(path.join(dataDir, "openclaw-start-guard.json"), JSON.stringify({
      version: 1,
      provenAt: now + 1,
      episode: { stage: "restored", actedFrom: now + 2, actedTo: now + 3 },
    }));
    expect(prestart().out).toMatch(/migration rollback copies kept: the gateway's start-loop recovery has not settled/);

    expect(existsSync(bak)).toBe(true);
    expect(existsSync(capture)).toBe(true);
    expect(calledWith()).toEqual([]);
    const logged = maintenanceLog();
    for (const why of ["agent main is not on the declared schema", "the last doctor --fix for this core did not complete", "the gateway's start-loop recovery has not settled"]) {
      expect(logged).toContain(`migration rollback copies kept: ${why} — ${bak} (50000 bytes)`);
    }
  });
});

describe.skipIf(!hasPython3)("openclaw-db-maintenance.py preflight (install.sh, before the core is replaced)", () => {
  const preflight = (extra: string[] = []) =>
    run("preflight", ["--state-dir", stateDir, "--config", configPath, "--data-dir", dataDir, "--core-pkg", corePkg, ...extra]);

  it("refuses with exit 3 and a sentence naming both sizes when the disk cannot hold the migration", () => {
    makeDb(agentDb("main"), { userVersion: 21, rows: 400 });
    const r = preflight(["--free-bytes-override", "1000000"]);
    expect(r.status).toBe(3);
    const last = r.stdout.trim().split("\n").pop() ?? "";
    expect(last).toMatch(/^OpenClaw 2026\.10\.3 has to migrate .* of agent data and needs about .* free on the disk, but only 1\.0 MB is free\. Free up .* and run the update again; nothing was changed\.$/);
    expect(status()).toMatchObject({ state: "blocked", reason: "insufficient-disk", freeBytes: 1_000_000, preflight: { target: "2026.10.3" } });
  });

  it("passes when the disk has room for six copies and a gigabyte", () => {
    makeDb(agentDb("main"), { userVersion: 21, rows: 400 });
    // Only the agent database is behind; the state database is already current.
    const size = statSync(agentDb("main")).size;
    expect(preflight(["--free-bytes-override", String(size * 6 + 1024 ** 3 + 1)]).status).toBe(0);
    expect(preflight(["--free-bytes-override", String(size * 6 + 1024 ** 3 - 4096 * 10)]).status).toBe(3);
  });

  it("counts only the databases the core would migrate", () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 400 });
    const r = preflight(["--free-bytes-override", "1"]);
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/no database needs a schema migration for OpenClaw 2026\.10\.3/);
  });

  it("stands down rather than refusing when the core's schema cannot be read", () => {
    makeDb(agentDb("main"), { userVersion: 21 });
    writeFileSync(corePkg, "{}");
    expect(preflight(["--free-bytes-override", "1"]).status).toBe(0);
  });

  it("clears its own refusal once the disk has room", () => {
    makeDb(agentDb("main"), { userVersion: 21, rows: 400 });
    preflight(["--free-bytes-override", "1"]);
    expect(status().preflight).toBeTruthy();
    expect(preflight(["--free-bytes-override", String(1024 ** 4)]).status).toBe(0);
    expect(status().preflight).toBeNull();
  });
});

describe.skipIf(!hasPython3)("openclaw-db-maintenance.py memory-rebuild (after the gateway starts)", () => {
  let server: http.Server;
  let port: number;
  let startupz = 200;

  beforeEach(async () => {
    startupz = 200;
    server = http.createServer((req, res) => {
      res.writeHead(req.url === "/startupz" ? startupz : 404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const rebuildRecord = () => path.join(dataDir, "openclaw-memory-rebuild.json");
  function rebuild(extra: Record<string, string> = {}, args: string[] = []): Promise<{ code: number | null; out: string }> {
    return new Promise((resolve) => {
      const child = spawn(
        "python3",
        ["-I", HELPER, "memory-rebuild", "--data-dir", dataDir, "--openclaw-bin", path.join(binDir, "openclaw"),
          "--gateway-port", String(port), "--poll-seconds", "0.1", "--wait-seconds", "2", ...args],
        { env: env(extra) },
      );
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("exit", (code) => resolve({ code, out }));
    });
  }

  it("for a new model: resets, then rebuilds, once — and records it done", async () => {
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["model", "sources"] }));
    const r = await rebuild();
    expect(r.code).toBe(0);
    expect(calledWith()).toEqual(["memory reset --yes", "memory index --force"]);
    const rec = JSON.parse(readFileSync(rebuildRecord(), "utf-8"));
    expect(rec).toMatchObject({ pending: false, attempts: 1 });
    expect(rec.doneAt).toBeTruthy();
    await rebuild();
    expect(calledWith()).toHaveLength(2);
  });

  it("for a change of sources alone keeps the embedding cache: no reset, so nothing it has seen is embedded again", async () => {
    // A box embedding with its own model would otherwise re-embed every memory
    // file and Memory Shard folder on the device itself.
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["rememberAcrossConversations", "sources"] }));
    const r = await rebuild();
    expect(r.code).toBe(0);
    expect(calledWith()).toEqual(["memory index --force"]);
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({ pending: false, attempts: 1 });
  });

  /**
   * The first-boot rebuild ran before the box had set any embedder; the core's
   * fallback for an unset provider indexed text only, exited 0, and this said
   * "memory index rebuilt for the new settings" — on a lab board whose memory
   * search then matched words only for nine hours.
   */
  it("says so when the core built the index keyword-only, instead of claiming the rebuild", async () => {
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["rememberAcrossConversations", "sources"] }));
    const r = await rebuild({ OC_INDEX_META: JSON.stringify({ model: "fts-only", provider: "none" }) }, ["--state-dir", stateDir, "--config", configPath]);
    expect(r.code).toBe(0);
    expect(calledWith()).toEqual(["memory index --force"]);
    expect(r.out).toMatch(/memory index rebuilt KEYWORD-ONLY/);
    expect(r.out).toMatch(/no embedding provider answered/);
    expect(r.out).not.toMatch(/rebuilt for the new settings/);
    // Done — another forced pass would build the same thing — and marked, so
    // the next gateway start asks again only once an embedder is set.
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({ pending: false, attempts: 1, keywordOnly: true });
  });

  it("says the embeddings are back when it rebuilt a keyword-only index with one", async () => {
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["keyword_only"], keywordOnly: true, keywordOnlyFor: "a1b2c3d4e5f60718" }));
    writeFileSync(path.join(dataDir, "openclaw-memory-rebuild.credential"), "{}");
    const r = await rebuild(
      { OC_INDEX_META: JSON.stringify({ model: "text-embedding-3-small", provider: "openai-compatible", vectorDims: 1536 }) },
      ["--state-dir", stateDir, "--config", configPath],
    );
    expect(r.code).toBe(0);
    expect(calledWith()).toEqual(["memory index --force"]);
    expect(r.out).toMatch(/memory index rebuilt with embeddings \(openai-compatible\/text-embedding-3-small\): it had been built keyword-only/);
    const rec = JSON.parse(readFileSync(rebuildRecord(), "utf-8"));
    expect(rec).toMatchObject({ pending: false, attempts: 1 });
    expect(rec.keywordOnly).toBeUndefined();
    // The once-per-setting guard goes with it: kept, an index that falls back
    // to text again under the same embedder (a swap to Hermes and back) would
    // never be asked for again by the gateway pre-start.
    expect(rec.keywordOnlyFor).toBeUndefined();
    // And what the pre-start kept to tell a corrected key apart goes with it.
    expect(existsSync(path.join(dataDir, "openclaw-memory-rebuild.credential"))).toBe(false);
  });

  it("keeps the once-per-setting guard when the rebuild came out keyword-only again", async () => {
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["keyword_only"], keywordOnlyFor: "a1b2c3d4e5f60718" }));
    await rebuild({ OC_INDEX_META: JSON.stringify({ model: "fts-only", provider: "none" }) }, ["--state-dir", stateDir, "--config", configPath]);
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({ pending: false, keywordOnly: true, keywordOnlyFor: "a1b2c3d4e5f60718" });
  });

  it("calls nothing embedded that does not say which provider and model built it", async () => {
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["keyword_only"], keywordOnlyFor: "a1b2c3d4e5f60718" }));
    writeFileSync(path.join(dataDir, "openclaw-memory-rebuild.credential"), "{}");
    const r = await rebuild({ OC_INDEX_META: "{}" }, ["--state-dir", stateDir, "--config", configPath]);
    expect(r.out).not.toMatch(/with embeddings/);
    expect(r.out).toMatch(/what it was built with could not be read back/);
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({ pending: false, keywordOnlyFor: "a1b2c3d4e5f60718" });
    expect(existsSync(path.join(dataDir, "openclaw-memory-rebuild.credential"))).toBe(true);
  });

  it("claims no embeddings it could not read back", async () => {
    // No agent database to read (or none it could open): the core exited 0,
    // and that is all this knows — not that the index has vectors now.
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["keyword_only"], keywordOnlyFor: "a1b2c3d4e5f60718" }));
    const r = await rebuild({}, ["--state-dir", stateDir, "--config", configPath]);
    expect(r.code).toBe(0);
    expect(calledWith()).toEqual(["memory index --force"]);
    expect(r.out).not.toMatch(/with embeddings/);
    expect(r.out).toMatch(/memory index rebuilt; what it was built with could not be read back/);
    // Nothing proved the index embedded, so the guard stays.
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({ pending: false, keywordOnlyFor: "a1b2c3d4e5f60718" });
  });

  it("stops trying after three attempts, rather than at every gateway start for ever", async () => {
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["model"], attempts: 3, lastError: "memory index: timed out" }));
    const r = await rebuild();
    expect(r.code).toBe(0);
    expect(calledWith()).toEqual([]);
    expect(r.out).toMatch(/memory index rebuild stopped after 3 attempts \(memory index: timed out\); a full reindex from Memory Shard finishes it/);
  });

  it("does nothing while an update owns the box, and leaves the rebuild pending", async () => {
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true }));
    writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ update_in_progress: true }));
    const r = await rebuild();
    expect(r.code).toBe(0);
    expect(calledWith()).toEqual([]);
    expect(r.out).toMatch(/waits for the next gateway start/);
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8")).pending).toBe(true);
  });

  it("waits for the gateway to have started", async () => {
    startupz = 503;
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true }));
    await rebuild();
    expect(calledWith()).toEqual([]);
  });

  it("keeps the rebuild pending, with the reason, when the reset fails — and does not index over it", async () => {
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["model"] }));
    await rebuild({ OC_RESET_EXIT: "3" });
    expect(calledWith()).toEqual(["memory reset --yes"]);
    const rec = JSON.parse(readFileSync(rebuildRecord(), "utf-8"));
    expect(rec).toMatchObject({ pending: true, lastError: "memory reset: exit 3" });
  });

  /**
   * TASK-3491: the pinned core refuses its memory CLI while a gateway owns the
   * state root, and this runs only once the gateway is up — on two trial VMs
   * the record stayed `{pending: true, lastError: "memory index: exit 1"}` and
   * no index was built. The core's own words, as read there:
   */
  const OFFLINE_ONLY =
    "Cannot admit memory.cli for memory stores in state root ~/.openclaw: This operation requires exclusive offline state ownership. " +
    "No local mutation was attempted. Inspect openclaw gateway status. This command is offline-only. To run offline, stop the Gateway through " +
    "its service owner, wait for ownership to release, then rerun this exact command.";
  const SEARCH = (params: string) => `gateway call memory.search --params ${params} --json --timeout 1800000`;

  it("asks the running gateway, per agent, when the core's memory CLI is offline-only — and records the index built", async () => {
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 1 });
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["rememberAcrossConversations", "sources"], attempts: 1, lastError: "memory index: exit 1" }));
    const r = await rebuild(
      { OC_OFFLINE_ONLY: OFFLINE_ONLY, OC_INDEX_META: JSON.stringify({ model: "text-embedding-3-small", provider: "openai-compatible", vectorDims: 1536 }) },
      ["--state-dir", stateDir, "--config", configPath],
    );
    expect(r.code).toBe(0);
    expect(calledWith()).toEqual(["memory index --force", SEARCH('{"agentId": "main", "maxResults": 1, "query": "ClawBox"}')]);
    expect(r.out).toMatch(/memory CLI is offline-only while the gateway runs; asking the running gateway to build the index/);
    expect(r.out).toMatch(/memory index rebuilt for the new settings/);
    const rec = JSON.parse(readFileSync(rebuildRecord(), "utf-8"));
    expect(rec).toMatchObject({ pending: false, attempts: 2 });
    expect(rec.doneAt).toBeTruthy();
    expect(rec.lastError).toBeUndefined();
    await rebuild({ OC_OFFLINE_ONLY: OFFLINE_ONLY });
    expect(calledWith()).toHaveLength(2);
  });

  it("passes over a folder left by an agent the gateway no longer serves", async () => {
    makeDb(agentDb("gone"), { userVersion: AGENT_SCHEMA, rows: 1 });
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 1 });
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["sources"] }));
    await rebuild({ OC_OFFLINE_ONLY: OFFLINE_ONLY }, ["--state-dir", stateDir, "--config", configPath]);
    expect(calledWith().slice(1)).toEqual([
      SEARCH('{"agentId": "gone", "maxResults": 1, "query": "ClawBox"}'),
      SEARCH('{"agentId": "main", "maxResults": 1, "query": "ClawBox"}'),
    ]);
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({ pending: false });
  });

  it("still asks the next agent after one agent's search failed, and keeps the rebuild pending with that failure", async () => {
    makeDb(agentDb("broken"), { userVersion: AGENT_SCHEMA, rows: 1 });
    makeDb(agentDb("main"), { userVersion: AGENT_SCHEMA, rows: 1 });
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["sources"] }));
    await rebuild({ OC_OFFLINE_ONLY: OFFLINE_ONLY }, ["--state-dir", stateDir, "--config", configPath]);
    expect(calledWith()).toEqual([
      "memory index --force",
      SEARCH('{"agentId": "broken", "maxResults": 1, "query": "ClawBox"}'),
      SEARCH('{"agentId": "main", "maxResults": 1, "query": "ClawBox"}'),
    ]);
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({
      pending: true,
      lastError: "memory.search on the running gateway (agent broken): exit 1: memory search unavailable for this agent",
    });
  });

  it("asks for the gateway's default agent when the only agent folders are of agents it no longer serves", async () => {
    makeDb(agentDb("gone"), { userVersion: AGENT_SCHEMA, rows: 1 });
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["sources"] }));
    await rebuild({ OC_OFFLINE_ONLY: OFFLINE_ONLY }, ["--state-dir", stateDir, "--config", configPath]);
    expect(calledWith().slice(1)).toEqual([
      SEARCH('{"agentId": "gone", "maxResults": 1, "query": "ClawBox"}'),
      SEARCH('{"maxResults": 1, "query": "ClawBox"}'),
    ]);
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({ pending: false });
  });

  it("takes no answer but a search's own as the index built", async () => {
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["sources"] }));
    await rebuild({ OC_OFFLINE_ONLY: OFFLINE_ONLY, OC_SEARCH_REPLY: '{"ok":false,"error":"memory search unavailable"}' });
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({
      pending: true,
      lastError: 'memory.search on the running gateway: exit 0: {"ok":false,"error":"memory search unavailable"}',
    });
  });

  it("keeps the rebuild pending, with the core's own reason, when the gateway answers from an index still stale", async () => {
    // A change of sources over an index that has chunks: the running gateway
    // leaves that for an offline pass, and says so.
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["sources"] }));
    const warning = "Memory index is stale: index sources changed (owner: configuration, code: sources). Search results may be incomplete.";
    const r = await rebuild({ OC_OFFLINE_ONLY: OFFLINE_ONLY, OC_SEARCH_REPLY: JSON.stringify({ agentId: "main", results: [], stale: true, warning }) });
    expect(calledWith()).toEqual(["memory index --force", SEARCH('{"maxResults": 1, "query": "ClawBox"}')]);
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({
      pending: true,
      attempts: 1,
      lastError: `memory.search on the running gateway: ${warning}`,
    });
    expect(r.out).toMatch(/WARN: memory index rebuild failed \(memory\.search on the running gateway: Memory index is stale/);
  });

  it("asks again while the gateway's own indexing still runs, and settles once the answer is current", async () => {
    // Seen on a board right after a gateway start: the first answer came from
    // the last published index, the next ones were current.
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["sources"] }));
    await rebuild({ OC_OFFLINE_ONLY: OFFLINE_ONLY, OC_SEARCH_DIRTY_ASKS: "2" });
    const search = SEARCH('{"maxResults": 1, "query": "ClawBox"}');
    expect(calledWith()).toEqual(["memory index --force", search, search, search]);
    const rec = JSON.parse(readFileSync(rebuildRecord(), "utf-8"));
    expect(rec).toMatchObject({ pending: false });
    expect(rec.lastError).toBeUndefined();
  });

  it("stops asking an index whose updates stay pending, and keeps the core's reason", async () => {
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["sources"] }));
    await rebuild({ OC_OFFLINE_ONLY: OFFLINE_ONLY, OC_SEARCH_DIRTY_ASKS: "99" });
    expect(calledWith().filter((call) => call.startsWith("gateway call"))).toHaveLength(12);
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({
      pending: true,
      attempts: 1,
      lastError: "memory.search on the running gateway: Memory index has pending updates. Results use the last published index.",
    });
  });

  it("records what the gateway call said when it failed, not only its exit code", async () => {
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["sources"] }));
    await rebuild({ OC_OFFLINE_ONLY: OFFLINE_ONLY, OC_SEARCH_EXIT: "1", OC_SEARCH_STDERR: "memory search unavailable: embeddings request failed: 401 Unauthorized" });
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({
      pending: true,
      lastError: "memory.search on the running gateway: exit 1: memory search unavailable: embeddings request failed: 401 Unauthorized",
    });
  });

  it("records the message of a JSON error answer, not its closing braces", async () => {
    // What the gateway call prints when the embedder refuses: pretty-printed
    // JSON, whose last lines alone say nothing.
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["sources"] }));
    const message = "memory search failed: openai-compatible embeddings failed (model: text-embedding-3-small, batch size: 1): HTTP 403";
    const answer = JSON.stringify({ ok: false, error: { type: "gateway_request_error", code: "UNAVAILABLE", message, retryable: false } }, null, 2);
    await rebuild({ OC_OFFLINE_ONLY: OFFLINE_ONLY, OC_SEARCH_EXIT: "1", OC_SEARCH_STDERR: answer });
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({
      pending: true,
      lastError: `memory.search on the running gateway: exit 1: ${message}`,
    });
  });

  it("records the CLI's own stderr when the rebuild failed for any other reason, and asks no gateway", async () => {
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["sources"] }));
    await rebuild({ OC_INDEX_EXIT: "1", OC_INDEX_STDERR: "Error: embeddings request failed: 401 Unauthorized" });
    expect(calledWith()).toEqual(["memory index --force"]);
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({
      pending: true,
      lastError: "memory index: exit 1: Error: embeddings request failed: 401 Unauthorized",
    });
  });

  it("for a new model the reset is offline-only too: no reset recorded, the running gateway is asked, and its reason kept", async () => {
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["model"] }));
    const warning = "Memory index is stale: index model changed (owner: configuration, code: model). Search results may be incomplete.";
    await rebuild({ OC_OFFLINE_ONLY: OFFLINE_ONLY, OC_SEARCH_REPLY: JSON.stringify({ results: [], stale: true, warning }) });
    expect(calledWith()).toEqual(["memory reset --yes", SEARCH('{"maxResults": 1, "query": "ClawBox"}')]);
    const rec = JSON.parse(readFileSync(rebuildRecord(), "utf-8"));
    expect(rec).toMatchObject({ pending: true, lastError: `memory.search on the running gateway: ${warning}` });
    expect(rec.resetAt).toBeUndefined();
  });

  it("spends no attempt while memory search is switched off (a trial VM in the pool), and leaves the rebuild pending", async () => {
    writeFileSync(configPath, JSON.stringify({ memory: { search: { enabled: false, sources: ["memory"] } } }));
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true, reasons: ["sources"], attempts: 0 }));
    const r = await rebuild({ OC_OFFLINE_ONLY: OFFLINE_ONLY }, ["--config", configPath]);
    expect(r.code).toBe(0);
    expect(calledWith()).toEqual([]);
    expect(r.out).toMatch(/memory search is switched off; the memory index rebuild waits until it is on/);
    expect(JSON.parse(readFileSync(rebuildRecord(), "utf-8"))).toMatchObject({ pending: true, attempts: 0 });
  });

  it("never runs beside the embeddings check's own forced reindex", async () => {
    writeFileSync(rebuildRecord(), JSON.stringify({ pending: true }));
    const holder = spawn("python3", ["-c", [
      "import fcntl, sys, time",
      "f = open(sys.argv[1], 'a'); fcntl.flock(f, fcntl.LOCK_EX); print('held', flush=True); time.sleep(20)",
    ].join("\n"), path.join(dataDir, "local-embeddings.state.lock")]);
    await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));
    try {
      const r = await rebuild({}, ["--lock-wait-seconds", "1"]);
      expect(calledWith()).toEqual([]);
      expect(r.out).toMatch(/another memory index run holds/);
    } finally {
      holder.kill("SIGKILL");
    }
  });
});
