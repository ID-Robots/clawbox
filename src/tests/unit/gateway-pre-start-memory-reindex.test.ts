import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

// Starts a real process (bash): vitest's 5 s test default is not enough on a
// loaded CI runner. See src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// A write that changes the embedding identity leaves the memory index foreign
// and search fail-closed. The rebuild needs exclusive offline state, so it can
// only run in ExecStartPre, before the gateway starts — the detached post-start
// helper cannot own it and leaves the marker set for a hand-run rebuild.
//
// The block under test is extracted verbatim from gateway-pre-start.sh, so this
// stays a test of the shipped script rather than of a copy that can drift.

const SCRIPT = path.resolve(process.cwd(), "scripts/gateway-pre-start.sh");
const SCRIPT_DIR = path.dirname(SCRIPT);
const hasBash = spawnSync("bash", ["--version"], { stdio: "ignore" }).status === 0;

/** Pull the memory-reindex block out of the .sh verbatim. */
function extractReindex(): string {
  const src = readFileSync(SCRIPT, "utf-8");
  const start = src.indexOf("# --- rebuild the memory index while nothing owns it");
  const end = src.indexOf('LOCAL_EMBEDDINGS="$SCRIPT_DIR/ensure-local-embeddings.sh"', start);
  if (start < 0 || end < 0) throw new Error("memory-reindex block not found");
  return src.slice(start, end);
}

const BLOCK = hasBash ? extractReindex() : "";

// The box's own embedder as ensure-local-embeddings.sh writes it: the local-AI
// proxy on loopback, with the web server's token (a placeholder here).
const TOKEN = "local-ai-test-token-0123456789abcdef";
const LOCAL = {
  provider: "openai-compatible",
  model: "qwen3-embedding-0.6b",
  remote: { baseUrl: "http://127.0.0.1/setup-api/local-ai/embed/v1", apiKey: TOKEN },
  queryInputType: "query",
  documentInputType: "document",
};

/** Memory-search settings where the installed core reads them. */
function at(v2: boolean, search: object): object {
  return v2 ? { memory: { search } } : { agents: { defaults: { memorySearch: search } } };
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "memory-reindex-"));
  mkdirSync(path.join(root, "data"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Outcome {
  stdout: string;
  /** `reindex_pending` after the block ran. */
  pending: string;
  /** `reindex_prestart_failures` after the block ran. */
  failures: string;
  /** Every argv the stub binary was called with, one per line. */
  calls: string;
  /** The arguments the rebuild handed `timeout`, empty when it never ran. */
  timeout: string;
}

function run(opts: {
  /** Seeds a fresh state file; "keep" leaves the one the last start left. */
  pending: "0" | "1" | "keep";
  updateOwnsBox?: boolean;
  binExit?: number;
  /** The start dies mid-rebuild (power cut, a stop): the stub SIGKILLs the shell. */
  cutOff?: boolean;
  /** What `systemctl show -p TimeoutStartUSec --value` answers for the unit. */
  unitTimeout?: string;
  /** Seconds the pre-start has already spent when the block runs. */
  elapsed?: number;
  /** A `reindex_prestart_failures` to seed the fresh state file with. */
  failures?: string;
  /** Whether the installed core is OpenClaw 2 (memory.search). Default true. */
  v2?: boolean;
  /** openclaw.json, as an object or raw text. Default: local settings under the core's key. */
  config?: object | string;
  /** Where the block finds ensure-local-embeddings.sh. Default: the repo's scripts/. */
  scriptDir?: string;
}): Outcome {
  const v2 = opts.v2 ?? true;
  const config = opts.config ?? at(v2, LOCAL);
  writeFileSync(path.join(root, "openclaw.json"), typeof config === "string" ? config : JSON.stringify(config));
  writeFileSync(path.join(root, "data/.local-ai-token"), TOKEN);
  const bin = path.join(root, "openclaw-stub.sh");
  const end = opts.cutOff ? `kill -KILL "$PPID"; exit 1` : `exit ${opts.binExit ?? 0}`;
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> "${root}/data/calls.log"\n${end}\n`);
  chmodSync(bin, 0o755);
  rmSync(path.join(root, "data/calls.log"), { force: true });
  rmSync(path.join(root, "data/timeout.log"), { force: true });
  if (opts.pending !== "keep") {
    writeFileSync(
      path.join(root, "data/local-embeddings.state"),
      `model=qwen3-embedding-0.6b\nreindex_pending=${opts.pending}\n` +
        (opts.failures ? `reindex_prestart_failures=${opts.failures}\n` : ""),
    );
  }

  const program = [
    `update_owns_box() { return ${opts.updateOwnsBox ? 0 : 1}; }`,
    `systemctl() { echo "${opts.unitTimeout ?? "30min"}"; }`,
    // The script's own hook, called before each budget is worked out.
    `clawbox_test_elapsed() { CLAWBOX_PRESTART_ELAPSED_S=${opts.elapsed ?? 0}; }`,
    `CLAWBOX_ELAPSED=clawbox_test_elapsed`,
    // Records what the rebuild is bounded by, then runs it: -k <kill> <duration> <command…>.
    `timeout() { echo "$*" > "${root}/data/timeout.log"; shift 3; "$@"; }`,
    `CLAWBOX_ROOT="${root}"`,
    `OPENCLAW_BIN="${bin}"`,
    `SCRIPT_DIR="${opts.scriptDir ?? SCRIPT_DIR}"`,
    `OPENCLAW_CONFIG="${root}/openclaw.json"`,
    // What the helper's --check-only reads besides openclaw.json, pinned to this tree.
    `unset CLAWBOX_LOCAL_AI_PROXY_BASE_URL EMBED_PROXY_URL EMBED_MODEL`,
    `export CLAWBOX_OPENCLAW_V2=${v2 ? 1 : 0} CLAWBOX_PORT=80`,
    `export LOCAL_AI_TOKEN_FILE="${root}/data/.local-ai-token" CLAWBOX_CONFIG_JSON="${root}/data/config.json"`,
    BLOCK,
  ].join("\n");

  let stdout: string;
  try {
    stdout = execFileSync("bash", ["-c", program], { encoding: "utf-8" });
  } catch (err) {
    if (!opts.cutOff) throw err;
    stdout = String((err as { stdout?: string }).stdout ?? "");
  }
  const state = readFileSync(path.join(root, "data/local-embeddings.state"), "utf-8");
  const pending = /^reindex_pending=(.*)$/m.exec(state)?.[1] ?? "missing";
  const failures = /^reindex_prestart_failures=(.*)$/m.exec(state)?.[1] ?? "missing";
  let calls = "";
  try {
    calls = readFileSync(path.join(root, "data/calls.log"), "utf-8").trim();
  } catch {
    // no call file: the rebuild never ran
  }
  let timeout = "";
  try {
    timeout = readFileSync(path.join(root, "data/timeout.log"), "utf-8").trim();
  } catch {
    // no timeout file: the rebuild never ran
  }
  return { stdout, pending, failures, calls, timeout };
}

/**
 * Set a new marker the way the only writer of reindex_pending=1 does:
 * ensure-local-embeddings.sh's state helpers, extracted verbatim.
 */
function setMarkerLikeTheHelper(): void {
  const src = readFileSync(path.resolve(process.cwd(), "scripts/ensure-local-embeddings.sh"), "utf-8");
  const start = src.indexOf("state_get() {");
  const end = src.indexOf("# --- is the model there?", start);
  if (start < 0 || end < 0) throw new Error("state helpers not found");
  const program = [
    `EMBED_STATE_FILE="${root}/data/local-embeddings.state"`,
    src.slice(start, end),
    "state_set_reindex_pending 1",
  ].join("\n");
  execFileSync("bash", ["-c", program]);
}

describe.skipIf(!hasBash)("gateway-pre-start.sh memory index rebuild", () => {
  it("rebuilds a pending index before the gateway starts, then clears the marker", () => {
    const out = run({ pending: "1" });
    expect(out.calls).toBe("memory index --force");
    expect(out.pending).toBe("0");
    expect(out.stdout).toContain("memory index rebuilt");
    expect(out.stdout).toContain("up to 1500s");
    expect(out.timeout).toMatch(/^-k 10 1500 .*openclaw-stub\.sh memory index --force$/);
  });

  it("leaves a clean index untouched", () => {
    const out = run({ pending: "0" });
    expect(out.calls).toBe("");
    expect(out.pending).toBe("0");
    expect(out.stdout).not.toContain("rebuild owed");
  });

  it("does not contend with an update that owns the box", () => {
    const out = run({ pending: "1", updateOwnsBox: true });
    expect(out.calls).toBe("");
    expect(out.pending).toBe("1");
  });

  it("keeps the marker set when the rebuild fails", () => {
    const out = run({ pending: "1", binExit: 1 });
    expect(out.calls).toBe("memory index --force");
    expect(out.pending).toBe("1");
    expect(out.stdout).toContain("WARN: memory index rebuild failed");
  });

  // A store that needs longer than the budget fails the same way on every start:
  // without a stop, each reboot or Restart=always loses up to 25 min to it.
  it("skips the rebuild after two failed or timed-out starts", () => {
    const first = run({ pending: "1", binExit: 1 });
    expect(first.calls).toBe("memory index --force");
    expect(first.failures).toBe("1");

    // 124: what `timeout` answers when the rebuild ran out of time.
    const second = run({ pending: "keep", binExit: 124 });
    expect(second.calls).toBe("memory index --force");
    expect(second.failures).toBe("2");

    const third = run({ pending: "keep" });
    expect(third.calls).toBe("");
    expect(third.timeout).toBe("");
    expect(third.pending).toBe("1");
    expect(third.failures).toBe("2");
    expect(third.stdout).toContain("memory index rebuild owed, but skipped: it did not finish in 2 earlier starts");
    expect(third.stdout).toContain("memory index --force, then set reindex_pending=0");
  });

  // Counted before the rebuild runs: an owner who power-cycles a box stuck in
  // the long boot must not leave the next start to run the same rebuild again.
  it("counts a start that is cut off mid-rebuild", () => {
    const first = run({ pending: "1", cutOff: true });
    expect(first.calls).toBe("memory index --force");
    expect(first.stdout).not.toContain("WARN: memory index rebuild failed");
    expect(first.failures).toBe("1");

    expect(run({ pending: "keep", cutOff: true }).failures).toBe("2");
    const third = run({ pending: "keep" });
    expect(third.calls).toBe("");
    expect(third.pending).toBe("1");
  });

  it("clears the failure count once a rebuild succeeds", () => {
    expect(run({ pending: "1", binExit: 1 }).failures).toBe("1");
    const out = run({ pending: "keep" });
    expect(out.calls).toBe("memory index --force");
    expect(out.pending).toBe("0");
    expect(out.failures).toBe("missing");
    expect(out.stdout).toContain("memory index rebuilt");
  });

  it("rebuilds again for a new marker after the rebuild was skipped", () => {
    run({ pending: "1", binExit: 1 });
    run({ pending: "keep", binExit: 1 });
    expect(run({ pending: "keep" }).calls).toBe("");

    // A new embedding identity is owed a rebuild of its own.
    setMarkerLikeTheHelper();
    const out = run({ pending: "keep" });
    expect(out.calls).toBe("memory index --force");
    expect(out.pending).toBe("0");
    expect(out.failures).toBe("missing");
  });

  it("bounds the rebuild by the unit's own budget when the unit never got the raise", () => {
    // An x64 PC's updates do not rewrite its unit, and a Jetson's drop-in step
    // can fail: such a unit still kills ExecStartPre at 600 s, so a 25-min bound
    // would be killed with it on every restart while the marker stays set.
    const out = run({ pending: "1", unitTimeout: "10min" });
    expect(out.stdout).toContain("up to 300s");
    expect(out.timeout).toMatch(/^-k 10 300 /);
    expect(out.calls).toBe("memory index --force");
    expect(out.pending).toBe("0");
  });

  it("takes the time pre-start has already spent off that budget", () => {
    // 600 s unit - 300 s for the rest of pre-start - 240 s spent = 60 s: room.
    const out = run({ pending: "1", unitTimeout: "10min", elapsed: 240 });
    expect(out.timeout).toMatch(/^-k 10 60 /);
    expect(out.calls).toBe("memory index --force");
    expect(out.pending).toBe("0");
  });

  it("defers the rebuild once less than a minute of that budget is left", () => {
    const out = run({ pending: "1", unitTimeout: "10min", elapsed: 241 });
    expect(out.timeout).toBe("");
    expect(out.calls).toBe("");
    expect(out.pending).toBe("1");
    expect(out.stdout).toContain("stays pending for a later start");
  });

  it("leaves the rebuild to the post-start check when the unit's budget has no room", () => {
    const out = run({ pending: "1", unitTimeout: "5min" });
    expect(out.calls).toBe("");
    expect(out.pending).toBe("1");
    expect(out.stdout).toContain("stays pending for a later start");
  });

  it("leaves the marker alone while the local embeddings helper holds its lock", () => {
    // ensure-local-embeddings.sh sets the marker BEFORE it writes the new
    // provider config, under its flock, and reads it again after. A rebuild
    // here that cleared it in between would index the old provider and tell
    // the helper nothing is owed: memory search stays fail-closed for good.
    const lock = path.join(root, "data/local-embeddings.state.lock");
    const holder = spawn("flock", ["--no-fork", lock, "sleep", "30"], { stdio: "ignore" });
    try {
      // Held for certain before the block runs, not after a guessed delay.
      const deadline = Date.now() + 10_000;
      while (spawnSync("flock", ["-n", lock, "true"]).status === 0) {
        if (Date.now() > deadline) throw new Error("the stand-in helper never took the lock");
      }
      const out = run({ pending: "1" });
      expect(out.calls).toBe("");
      expect(out.pending).toBe("1");
      expect(out.stdout).toContain("stays pending for a later start");
    } finally {
      holder.kill("SIGKILL");
    }
  });

  // The helper sets the marker BEFORE it writes the local settings and keeps it
  // when that write fails or does not land. A forced rebuild against whatever
  // the config names then would re-embed every memory note through it: a cloud
  // embedder, or a server the owner chose. The rebuild is only ever local.
  const NOT_LOCAL: [string, object | null][] = [
    ["a cloud provider", { provider: "openai", model: "text-embedding-3-small" }],
    ["no memory-search block at all", null],
    [
      "the owner's own openai-compatible server",
      { ...LOCAL, remote: { baseUrl: "http://embedder.example:8080/v1", apiKey: TOKEN } },
    ],
  ];
  for (const v2 of [true, false]) {
    const core = v2 ? "OpenClaw 2 (memory.search)" : "an older core (agents.defaults.memorySearch)";

    for (const [what, search] of NOT_LOCAL) {
      it(`rebuilds nothing while the settings name ${what}, on ${core}`, () => {
        const out = run({ pending: "1", failures: "1", v2, config: search ? at(v2, search) : {} });
        expect(out.calls).toBe("");
        expect(out.timeout).toBe("");
        expect(out.pending).toBe("1");
        expect(out.failures).toBe("1");
        expect(out.stdout).toContain(
          "memory index rebuild owed, but the memory-search settings are not on the local embedder yet; the embeddings helper finishes it",
        );
      });
    }

    it(`rebuilds through the box's own embedder, on ${core}`, () => {
      const out = run({ pending: "1", failures: "1", v2, config: at(v2, LOCAL) });
      expect(out.calls).toBe("memory index --force");
      expect(out.pending).toBe("0");
      expect(out.failures).toBe("missing");
      expect(out.stdout).toContain("memory index rebuilt");
    });

    // OpenClaw embeds through `fallback` when the primary fails, and the box's
    // embedder may not be up at pre-start: only "none" (any case) or unset is local.
    it(`rebuilds nothing while a cloud fallback is set beside the local settings, on ${core}`, () => {
      const out = run({ pending: "1", failures: "1", v2, config: at(v2, { ...LOCAL, fallback: "openai" }) });
      expect(out.calls).toBe("");
      expect(out.timeout).toBe("");
      expect(out.pending).toBe("1");
      expect(out.failures).toBe("1");
      expect(out.stdout).toContain("not on the local embedder yet");
    });

    for (const fallback of ["none", "NONE"]) {
      it(`rebuilds with fallback "${fallback}" beside the local settings, on ${core}`, () => {
        const out = run({ pending: "1", v2, config: at(v2, { ...LOCAL, fallback }) });
        expect(out.calls).toBe("memory index --force");
        expect(out.pending).toBe("0");
      });
    }

    it(`does not read local settings under the other core's key, on ${core}`, () => {
      const out = run({ pending: "1", v2, config: at(!v2, LOCAL) });
      expect(out.calls).toBe("");
      expect(out.pending).toBe("1");
      expect(out.stdout).toContain("not on the local embedder yet");
    });
  }

  it("rebuilds nothing when the settings cannot be read or the check cannot run", () => {
    const unreadable = run({ pending: "1", config: "{ not json" });
    expect(unreadable.calls).toBe("");
    expect(unreadable.pending).toBe("1");
    expect(unreadable.failures).toBe("missing");

    const noHelper = run({ pending: "1", scriptDir: path.join(root, "nowhere") });
    expect(noHelper.calls).toBe("");
    expect(noHelper.pending).toBe("1");
    expect(noHelper.failures).toBe("missing");
    expect(noHelper.stdout).toContain("not on the local embedder yet");
  });
  // systemd's TimeoutStartSec is the budget for the WHOLE ExecStartPre, and this
  // rebuild is one step of it. At equal values systemd SIGKILLs the pre-start at
  // the deadline before `timeout` can return 124, so the warn-and-continue path
  // never runs and a slow rebuild takes the gateway down instead of leaving it
  // up and fail-closed. The rebuild must therefore finish inside the budget.
  it("bounds the rebuild inside the unit's start budget", () => {
    const mine = Number(/\|\| _mr_budget=(\d+)/.exec(BLOCK)?.[1]);
    expect(mine).toBeGreaterThan(0);

    // The Jetson unit gets its budget from install.sh's drop-in.
    const install = readFileSync(path.resolve(process.cwd(), "install.sh"), "utf-8");
    const dropIn = /30-memory-reindex\.conf[\s\S]{0,400}?TimeoutStartSec=(\d+)(min)?/.exec(install);
    expect(dropIn).not.toBeNull();
    const jetson = Number(dropIn![1]) * (dropIn![2] === "min" ? 60 : 1);

    // The x64 unit has no drop-in — install-x64.sh never runs step_gateway_setup,
    // so the gateway unit has to carry the value itself.
    const x64Script = readFileSync(path.resolve(process.cwd(), "install-x64.sh"), "utf-8");
    const unit = x64Script.slice(x64Script.indexOf("ClawBox x64 OpenClaw Gateway"));
    const x64 = Number(/TimeoutStartSec=(\d+)/.exec(unit)?.[1]);

    expect(jetson).toBeGreaterThan(mine);
    expect(x64).toBeGreaterThan(mine);
  });
});
