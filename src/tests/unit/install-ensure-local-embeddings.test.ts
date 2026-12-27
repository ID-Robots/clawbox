import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The local embedding model was fresh-install-only, then it lived inside
 * ollama, and now it runs on ClawBox's own llama.cpp as clawbox-embed.service,
 * reached through the web server's local-AI proxy. Three things install.sh has
 * to get right for that, on an UPDATE as well as on a fresh install:
 *
 *  - the GGUF is cached as root ONLY on the owner's click (`step_embed_model`,
 *    behind /setup-api/embed/install) — never by a flash and never by an
 *    update, since 2026-09-15 (the owner's ruling: install.sh forces nothing
 *    but the llama.cpp runtime and Gemma 4);
 *  - `ensure_local_embeddings` wires a GGUF that is already on disk (the
 *    helper, `--no-download`), asks the CORE what it resolved, and cannot fail
 *    the update whatever it finds — and on a box without the GGUF says so in
 *    one line and asks nothing;
 *  - the old embedder inside ollama is stopped afterwards, and the build frees
 *    the new unit's memory the way it frees ollama's.
 */

// Starts a real process (bash / python3 / node / git): vitest's 5 s test and
// 10 s hook defaults are not enough on a loaded CI runner. See
// src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REPO = process.cwd();
const INSTALL_SH_PATH = path.join(REPO, "install.sh");
const INSTALL_SH = readFileSync(INSTALL_SH_PATH, "utf-8");
const NL = String.fromCharCode(10);

function extractShellFunction(name: string): string {
  const start = INSTALL_SH.indexOf(`${name}() {`);
  if (start < 0) throw new Error(`${name} not found in install.sh`);
  const end = INSTALL_SH.indexOf(`${NL}}`, start);
  if (end < 0) throw new Error(`${name} has no closing brace`);
  return INSTALL_SH.slice(start, end);
}

/** A single-quoted shell word for an arbitrary string, so a hostile pin reaches the stub verbatim. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function shellCode(fn: string): string {
  return fn
    .split(NL)
    .filter((l) => !l.trim().startsWith("#"))
    .join(NL)
    .replace(new RegExp("\\\\" + NL + "\\s*", "g"), " ");
}

describe("the embedding model is repaired on an update, not only on a fresh install", () => {
  const POST_UPDATE = shellCode(extractShellFunction("step_post_update"));

  it("post_update calls it", () => {
    expect(POST_UPDATE).toMatch(/^\s*optional_step \S+ ensure_local_embeddings\b/m);
  });

  it("and cannot be failed by it", () => {
    // errexit is live and step bodies are called bare, so a missing embedding
    // model must never be the reason an update stops.
    // `optional_step` is what makes it non-fatal now: it cannot fail the step and it RECORDS the name, so a skipped fixup reaches the update's own status through the `CLAWBOX-WARN:` line instead of only the journal.
    const line = POST_UPDATE.split(NL).find((l) => l.trim().endsWith("ensure_local_embeddings"));
    expect(line).toBeDefined();
    expect(line).toContain("optional_step ");
  });

  it("runs after the unit, its sudoers grant and its memory cap are installed", () => {
    // The helper reaches the embedder through the proxy, and the proxy starts
    // clawbox-embed.service through `sudo systemctl start` — a grant
    // step_systemd_services writes. Called earlier it would wake nothing.
    // indexOf answers -1 for a step that is gone, and -1 is "before" anything,
    // so each marker has to be there before its position means a thing.
    expect(POST_UPDATE).toContain("ensure_local_embeddings");
    expect(POST_UPDATE).toContain("step_systemd_services");
    expect(POST_UPDATE).toContain("step_resource_limits");
    const at = POST_UPDATE.indexOf("ensure_local_embeddings");
    expect(POST_UPDATE.indexOf("step_systemd_services")).toBeLessThan(at);
    expect(POST_UPDATE.indexOf("step_resource_limits")).toBeLessThan(at);
  });

  it("stops the old embedder inside ollama afterwards — stop, never disable", () => {
    const at = POST_UPDATE.indexOf("ensure_local_embeddings");
    // Through the pause helper since TASK-724, so the stop has a start; the
    // ordering it has to keep — after the embeddings helper — is unchanged.
    const stop = POST_UPDATE.indexOf("pause_engine_unit ollama.service");
    expect(stop).toBeGreaterThan(at);
    expect(POST_UPDATE).not.toMatch(/systemctl disable[^\n]*ollama/);
  });

  it("no longer pulls the model through ollama anywhere", () => {
    expect(INSTALL_SH).not.toMatch(/ollama pull qwen3/);
    expect(INSTALL_SH).not.toContain("ollama_wait_ready");
    const OLLAMA = shellCode(extractShellFunction("step_ollama_install"));
    expect(OLLAMA).not.toContain("ensure-local-embeddings");
    expect(OLLAMA).not.toContain("memory status");
  });

  it("frees the embedder's memory before a build, the way it frees ollama's", () => {
    const FREE = shellCode(extractShellFunction("free_memory_for_build"));
    // Both go through the pause helper now (TASK-724), which is what gives each
    // stop a matching start; the order between them is unchanged.
    expect(FREE).toContain("pause_engine_unit clawbox-embed.service");
    expect(FREE).toContain("pause_engine_unit ollama.service");
    expect(FREE.indexOf("pause_engine_unit ollama.service"))
      .toBeLessThan(FREE.indexOf("pause_engine_unit clawbox-embed.service"));
  });

  it("registers the unit as installed-but-never-enabled, and dispatches the model step", () => {
    const listStart = INSTALL_SH.indexOf("EXPECTED_INSTALLED_SERVICES=(");
    const listEnd = INSTALL_SH.indexOf(")", listStart);
    expect(INSTALL_SH.slice(listStart, listEnd)).toContain("clawbox-embed.service");
    const SYSTEMD = shellCode(extractShellFunction("step_systemd_services"));
    expect(SYSTEMD).toMatch(/"\$svc" == "clawbox-embed\.service" \]\] && continue/);
    const dispatchStart = INSTALL_SH.indexOf("DISPATCH_STEPS=(");
    const dispatchEnd = INSTALL_SH.indexOf(")", dispatchStart);
    expect(INSTALL_SH.slice(dispatchStart, dispatchEnd)).toMatch(/\bembed_model\b/);
  });

  it("on a fresh install, downloads no embedder and points memory search at one only once the web server is up", () => {
    const main = INSTALL_SH.slice(INSTALL_SH.lastIndexOf('log "Installing llama.cpp runtime..."'));
    const code = main.split(NL).filter((l) => !/^\s*#/.test(l)).join(NL);
    expect(code, "a flash still caches the embedder").not.toMatch(/\bstep_embed_model\b/);
    expect(code.indexOf("ensure_local_embeddings")).toBeGreaterThan(code.indexOf("step_start_services"));
  });
});

describe("every HF pin read from .env is checked before it reaches an as_clawbox_login command", () => {
  // as_clawbox_login runs its argument through `su -c`; a pin with shell
  // syntax in it would run as clawbox. The check has to sit between the read
  // and the command in BOTH functions that build one from these pins.
  for (const [fn, repoKey, fileKey] of [
    ["ensure_llamacpp_model_cached", "LLAMACPP_HF_REPO", "LLAMACPP_HF_FILE"],
    ["ensure_embed_model_cached", "EMBED_HF_REPO", "EMBED_HF_FILE"],
  ] as const) {
    it(`${fn} validates ${repoKey} and ${fileKey} first`, () => {
      const code = shellCode(extractShellFunction(fn));
      const repoCheck = `require_safe_hf_ref "${repoKey}" "$HF_REPO" || return 1`;
      const fileCheck = `require_safe_hf_ref "${fileKey}" "$HF_FILE" || return 1`;
      expect(code).toContain(repoCheck);
      expect(code).toContain(fileCheck);
      expect(code).toContain("as_clawbox_login");
      expect(code.indexOf(repoCheck)).toBeLessThan(code.indexOf("as_clawbox_login"));
      expect(code.indexOf(fileCheck)).toBeLessThan(code.indexOf("as_clawbox_login"));
    });
  }

  function verdicts(values: readonly string[]): string[] {
    const script = [
      "set -uo pipefail",
      `sed -n '/^require_safe_hf_ref() {/,/^}/p' "$1" > "$2"`,
      '. "$2"',
      'shift 2; for v in "$@"; do if require_safe_hf_ref KEY "$v" 2>/dev/null; then echo ok; else echo refused; fi; done',
    ].join(NL);
    const fn = path.join(os.tmpdir(), `hf-ref-${process.pid}-${Math.random().toString(36).slice(2)}.sh`);
    try {
      return execFileSync("bash", ["-c", script, "bash", INSTALL_SH_PATH, fn, ...values], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      })
        .split(NL)
        .filter(Boolean);
    } finally {
      fs.rmSync(fn, { force: true });
    }
  }

  it("accepts every pin this installer ships or migrates from, and a subfolder inside a repo", () => {
    const shipped = [
      "google/gemma-4-E2B-it-qat-q4_0-gguf",
      "gemma-4-E2B_q4_0-it.gguf",
      "gguf-org/gemma-4-e2b-it-gguf",
      "gemma-4-e2b-it-edited-q4_0.gguf",
      "Qwen/Qwen3-Embedding-0.6B-GGUF",
      "Qwen3-Embedding-0.6B-Q8_0.gguf",
      "q8_0/model.gguf",
    ];
    expect(verdicts(shipped)).toEqual(shipped.map(() => "ok"));
  });

  it("refuses shell syntax, a `..` segment, a leading dash or slash, and an empty pin", () => {
    const hostile = [
      "Qwen/$(id)",
      "Qwen/`id`",
      'x" ; id ; "',
      "a;b",
      "a b",
      "..",
      "../x.gguf",
      "a/../x.gguf",
      "a/..",
      "-rf",
      "--local-dir",
      "/etc/passwd",
      "",
      "a\nb",
    ];
    expect(verdicts(hostile)).toEqual(hostile.map(() => "refused"));
  });
});

/**
 * The behaviour that matters most cannot be read out of a regex: that these
 * never fail the run and never fetch what is already there. Drive the real
 * functions against stubs.
 */
describe("step_embed_model — driven against stubs", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "embed-model-"));
    fs.mkdirSync(path.join(tmp, "bin"), { recursive: true });
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function run({
    hermes = false,
    testMode = false,
    cloudVm = false,
    hf = true,
    present = false,
    hfRc = 0,
    shaBad = false,
    pins = {} as Record<string, string>,
  } = {}) {
    const project = path.join(tmp, "project");
    fs.mkdirSync(path.join(project, "data"), { recursive: true });
    fs.writeFileSync(path.join(project, ".env"), "");
    const modelDir = path.join(project, "data", "embed", "models");
    if (present) {
      fs.mkdirSync(modelDir, { recursive: true });
      fs.writeFileSync(path.join(modelDir, "Qwen3-Embedding-0.6B-Q8_0.gguf"), "gguf");
    }
    const log = path.join(tmp, "calls.log");
    fs.writeFileSync(log, "");
    // hf: record the argv; on success create the file the caller then looks for.
    fs.writeFileSync(
      path.join(tmp, "bin", "hf"),
      [
        "#!/bin/sh",
        'printf "hf %s\\n" "$*" >> "$LOG"',
        '[ "$HF_RC" = "0" ] || exit "$HF_RC"',
        'dir=""; while [ $# -gt 0 ]; do [ "$1" = "--local-dir" ] && dir="$2"; shift; done',
        'mkdir -p "$dir" && : > "$dir/Qwen3-Embedding-0.6B-Q8_0.gguf"',
      ].join(NL),
      { mode: 0o755 },
    );
    // sha256sum: the step verifies the shipped GGUF against the catalog's
    // sha256 (TASK-2411). The stub file is empty, so this answers the
    // catalog's hash for it — or a wrong one when a case asks.
    fs.writeFileSync(
      path.join(tmp, "bin", "sha256sum"),
      [
        "#!/bin/sh",
        'if [ "${SHA_BAD:-0}" = "1" ]; then echo "0000000000000000000000000000000000000000000000000000000000000000  $1"; exit 0; fi',
        'echo "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439  $1"',
      ].join(NL),
      { mode: 0o755 },
    );
    // pipx: record the argv; an install puts `hf` on the account's PATH. The
    // step must never call it (TASK-3413): a call is the proof it did.
    fs.writeFileSync(
      path.join(tmp, "bin", "pipx"),
      ["#!/bin/sh", 'printf "pipx %s\\n" "$*" >> "$LOG"', ': > "$LOG.hf-installed"'].join(NL),
      { mode: 0o755 },
    );
    const script = [
      "set -euo pipefail",
      // The step's refusals go to stderr, and a script that ends in `echo RC=`
      // exits 0 — execFileSync then hands back stdout alone. Fold the two so
      // the refusal is in what the cases read.
      "exec 2>&1",
      // The stub hf comes first on PATH on EVERY run: a box with the real CLI
      // on the developer's PATH must never download 640 MB inside a unit test.
      `export PATH="${tmp}/bin:$PATH"`,
      `PROJECT_DIR="${project}"`,
      'IFACE_ENV="$PROJECT_DIR/data/network.env"',
      "CLAWBOX_USER=$(id -un)",
      // The cache is the account's own work; here, us.
      'as_clawbox() { "$@"; }',
      `is_test_mode() { ${testMode ? "return 0" : "return 1"}; }`,
      `is_cloud_vm() { ${cloudVm ? "return 0" : "return 1"}; }`,
      "ensure_pipx() { return 0; }",
      `has_openclaw_harness() { ${hermes ? "return 1" : "return 0"}; }`,
      // as_clawbox_login runs a command string as the clawbox user; here, us.
      // "No hf" is the clawbox user's PATH lacking it, which is what the
      // step's `command -v hf` probe asks — so that probe is what says no,
      // until the pipx stub has installed it.
      hf
        ? 'as_clawbox_login() { eval "$*"; }'
        : 'as_clawbox_login() { case "$*" in *"command -v hf"*) [ -f "$LOG.hf-installed" ] ;; *) eval "$*" ;; esac; }',
      // What .env says for a key, or the function's own default: the way the
      // real helper answers, minus the file.
      `get_env_setting_or_default() { case "$2" in ${Object.entries(pins)
        .map(([k, v]) => `${k}) printf '%s' ${shellQuote(v)} ;;`)
        .join(" ")} *) printf '%s' "$3" ;; esac; }`,
      `sed -n '/^require_safe_hf_ref() {/,/^}/p' "$1" > "${tmp}/fn.sh"`,
      `sed -n '/^hand_over_checkout() {/,/^}/p' "$1" >> "${tmp}/fn.sh"`,
      `sed -n '/^ensure_embed_model_cached() {/,/^}/p' "$1" >> "${tmp}/fn.sh"`,
      `sed -n '/^step_embed_model() {/,/^}/p' "$1" >> "${tmp}/fn.sh"`,
      `. "${tmp}/fn.sh"`,
      "rc=0; step_embed_model || rc=$?; echo RC=$rc",
    ].join(NL);
    let out: string;
    let code = 0;
    try {
      out = execFileSync("bash", ["-c", script, "bash", INSTALL_SH_PATH], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, LOG: log, HF_RC: String(hfRc), SHA_BAD: shaBad ? "1" : "0" },
      });
    } catch (e: unknown) {
      const err = e as { status?: number; stdout?: string; stderr?: string };
      code = err.status ?? 1;
      out = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    }
    return {
      out,
      code,
      calls: fs.readFileSync(log, "utf8").split(NL).filter(Boolean),
      cached: fs.existsSync(path.join(modelDir, "Qwen3-Embedding-0.6B-Q8_0.gguf")),
    };
  }

  it("downloads the GGUF with hf into data/embed/models when it is missing", () => {
    const r = run();
    expect(r.out).toContain("RC=0");
    expect(r.calls).toEqual([
      expect.stringMatching(/^hf download Qwen\/Qwen3-Embedding-0\.6B-GGUF Qwen3-Embedding-0\.6B-Q8_0\.gguf --local-dir .*\/data\/embed\/models$/),
    ]);
    expect(r.cached).toBe(true);
  });

  it("deletes a download that does not verify against the catalog's sha256, and fails (TASK-2411)", () => {
    const r = run({ shaBad: true });
    expect(r.out).toContain("did not verify");
    expect(r.out).toContain("RC=1");
    expect(r.cached).toBe(false);
  });

  it("is a no-op when the file is already there", () => {
    const r = run({ present: true });
    expect(r.out).toContain("already cached");
    expect(r.calls).toEqual([]);
  });

  it("reports a failed download as a failure the caller can `|| echo` past", () => {
    const r = run({ hfRc: 1 });
    expect(r.out).toContain("RC=1");
    expect(r.cached).toBe(false);
  });

  // The pin is spliced into an as_clawbox_login command string, which the
  // real helper hands to `su -c`: without the check, $(...) inside .env runs
  // as the clawbox user, and here the eval-backed stub would run it just the
  // same and hand hf the expanded word.
  for (const [what, pins, key] of [
    // Expanded, the substitution leaves a marker file beside the call log:
    // the proof that nothing ran is that the file is never there. The refusal
    // itself may well quote the pin back, so its text is not the test.
    ["a repo id carrying a command substitution", { EMBED_HF_REPO: 'Qwen/$(touch "$LOG.injected")' }, "EMBED_HF_REPO"],
    ["a file name that climbs out of the models directory", { EMBED_HF_FILE: "../../.ssh/authorized_keys" }, "EMBED_HF_FILE"],
    ["a file name that would become an hf option", { EMBED_HF_FILE: "--local-dir" }, "EMBED_HF_FILE"],
  ] as const) {
    it(`refuses ${what} before anything runs as clawbox`, () => {
      const r = run({ pins: { ...pins } });
      expect(r.calls).toEqual([]);
      expect(fs.existsSync(path.join(tmp, "calls.log.injected"))).toBe(false);
      expect(r.out).toContain("RC=1");
      expect(r.out).toMatch(new RegExp(`Error: ${key}=`));
      expect(r.cached).toBe(false);
    });
  }

  it("downloads on a box with no OpenClaw too — that is the wizard's own dispatch", () => {
    // It used to refuse here ("Memory search is an OpenClaw feature"), which
    // was right while the index it fed was OpenClaw's. ClawBox owns an index on
    // that edition now, `/setup-api/embed/install` dispatches THIS step as
    // `--step embed_model`, and it is the Memory Shard wizard's provisioning
    // click — so a refusal would make the feature unreachable on the one SKU
    // that needs the route.
    const r = run({ hermes: true });
    expect(r.out).toContain("RC=0");
    expect(r.calls).toEqual([
      expect.stringMatching(/^hf download Qwen\/Qwen3-Embedding-0\.6B-GGUF /),
    ]);
    expect(r.cached).toBe(true);
  });

  it("is not what ANY flash spends 639 MB on — the main flow defers it on every edition", () => {
    // It used to be gated on the harness (a Hermes flash deferred, an OpenClaw
    // flash downloaded). Neither downloads now: the owner's click is the one
    // path. Read from the shipped installer, because that is where the
    // decision lives.
    const source = fs.readFileSync(INSTALL_SH_PATH, "utf8");
    const at = source.indexOf('log "Memory-search model');
    expect(at, "the step must still be announced on every edition").toBeGreaterThan(-1);
    const block = source.slice(at, source.indexOf('log "', at + 1));
    expect(block).toMatch(/^\s*echo "  Deferred:/m);
    expect(block.split(NL).filter((l) => !/^\s*#/.test(l)).join(NL)).not.toMatch(/step_embed_model|has_openclaw_harness/);
  });

  for (const [name, opts, said] of [
    ["the e2e container", { testMode: true }, /skipping/],
    ["a box without the Hugging Face CLI", { hf: false }, /Hugging Face CLI not installed/],
  ] as const) {
    it(`does nothing but say so on ${name}`, () => {
      const r = run(opts);
      expect(r.out).toContain("RC=0");
      expect(r.out).toMatch(said);
      expect(r.calls).toEqual([]);
    });
  }

  // TASK-3413 (the owner's decision): a cloud VM has no llama.cpp engine, so a
  // model fetched there could never run, and local memory search is not
  // offered at all. The step fetches nothing, installs no Hugging Face CLI
  // (the pipx stub would record it) and says why in one line — with `hf` on
  // the account's PATH or without. A physical box is the first case above.
  for (const [name, opts] of [
    ["a cloud VM", { testMode: true, cloudVm: true }],
    ["a cloud VM without the Hugging Face CLI", { testMode: true, cloudVm: true, hf: false }],
  ] as const) {
    it(`downloads nothing and installs no Hugging Face CLI on ${name}, saying why`, () => {
      const r = run(opts);
      expect(r.out).toContain("RC=0");
      expect(r.out.split(NL).filter((l) => l.includes("Local memory search needs the real ClawBox"))).toHaveLength(1);
      expect(r.out).toMatch(/runs in the cloud with ClawBox AI/);
      expect(r.calls).toEqual([]);
      expect(fs.existsSync(`${path.join(tmp, "calls.log")}.hf-installed`)).toBe(false);
      expect(r.cached).toBe(false);
    });
  }
});

describe("ensure_local_embeddings never fails the update", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "embed-ensure-"));
    fs.mkdirSync(path.join(tmp, "bin"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "bin", "sleep"), `#!/bin/sh${NL}exit 0${NL}`, { mode: 0o755 });
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  /**
   * @param hermes edition without a core; @param helper whether the script is
   * there; @param model whether the GGUF is on disk — the fact that decides
   * whether anything below is asked at all.
   */
  function run({ hermes = false, helper = true, testMode = false, model = true } = {}) {
    const project = path.join(tmp, "project");
    fs.mkdirSync(path.join(project, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "home", ".openclaw"), { recursive: true });
    if (model) {
      fs.mkdirSync(path.join(project, "data", "embed", "models"), { recursive: true });
      fs.writeFileSync(path.join(project, "data", "embed", "models", "Qwen3-Embedding-0.6B-Q8_0.gguf"), "gguf");
    }
    if (helper) {
      fs.writeFileSync(
        path.join(project, "scripts", "ensure-local-embeddings.sh"),
        `#!/bin/sh${NL}echo "HELPER_RAN $*"${NL}`,
        { mode: 0o755 },
      );
    }
    const script = [
      "set -euo pipefail",
      `export PATH="${tmp}/bin:$PATH"`,
      `PROJECT_DIR="${project}"`,
      `CLAWBOX_HOME="${tmp}/home"`,
      // A core that never answers: the verdict must then be "could not read".
      "OPENCLAW_BIN=/bin/false",
      `is_test_mode() { ${testMode ? "return 0" : "return 1"}; }`,
      `has_openclaw_harness() { ${hermes ? "return 1" : "return 0"}; }`,
      // A model step that, if it ran, would be the download the update must
      // not make.
      "step_embed_model() { echo MODEL_STEP_RAN; return 0; }",
      'get_env_setting_or_default() { printf "%s" "$3"; }',
      'as_clawbox() { "$@"; }',
      // as_clawbox_login runs a command string as the clawbox user; here, us.
      'as_clawbox_login() { eval "$*"; }',
      `sed -n '/^embed_model_path() {/,/^}/p' "$1" > "${tmp}/fn.sh"`,
      `sed -n '/^ensure_local_embeddings() {/,/^}/p' "$1" >> "${tmp}/fn.sh"`,
      `. "${tmp}/fn.sh"`,
      // Called the way `optional_step` calls it — `if "$@"` — so a non-zero
      // return is REPORTED rather than aborting this fixture's own shell under
      // `set -e`, which is exactly the difference the wrapper makes on the box.
      "if ensure_local_embeddings; then echo RC=0; else echo RC=$?; fi",
    ].join(NL);
    let out: string;
    let code = 0;
    try {
      out = execFileSync("bash", ["-c", script, "bash", INSTALL_SH_PATH], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e: unknown) {
      const err = e as { status?: number; stdout?: string; stderr?: string };
      code = err.status ?? 1;
      out = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    }
    return { out, code };
  }

  it("runs the helper with --no-download, and never the model step, on a box that has the GGUF", () => {
    const r = run();
    expect(r.out, "an update downloaded the embedder").not.toContain("MODEL_STEP_RAN");
    expect(r.out).toContain("HELPER_RAN --no-download");
    // The fixture's core is `/bin/false`, so nothing answers the status probe —
    // the state the case below names — and the function SAYS so instead of
    // answering 0 over a verdict it could not read. It still cannot fail the
    // update: `step_post_update` runs it through `optional_step`, which records
    // the name and returns 0 itself.
    expect(r.out).toContain("RC=1");
    expect(r.out).toMatch(/could not read an embedder/i);
  });

  it("says the embedder is not installed, and asks nothing else, on a box without the GGUF", () => {
    // Not a finding: nothing is wrong with a box whose owner has not pressed
    // Install. The helper is not run and the core is not asked about an
    // embedder nobody installed.
    const r = run({ model: false });
    expect(r.out).toContain("RC=0");
    expect(r.out).toMatch(/not installed on this box/);
    expect(r.out).toMatch(/Settings → AI → AI on this box/);
    expect(r.out).not.toContain("HELPER_RAN");
    expect(r.out).not.toContain("MODEL_STEP_RAN");
    expect(r.out).not.toMatch(/could not read an embedder/i);
  });

  it("puts no clock on the helper — it bounds itself", () => {
    // It used to be wrapped in `timeout -k 10 600`, to keep it from holding a
    // quiesced gateway open. The cure cost more than the disease: the helper
    // downloads a 639 MB GGUF and then runs `memory index --force`, and killed
    // at 600 s it left a partial model and a half-built index for the next run
    // to redo from the start. Owner's rule, 2026-09-14 — nothing in the
    // installer kills work for being slow.
    //
    // What ends it instead is its own design: a wall-clock wait for the proxy
    // (scripts/ensure-local-embeddings.sh, EMBED_PROXY_WAIT_SECONDS) after which
    // it exits 0 and leaves the work to the next gateway start, plus the `||
    // true` here, which is what keeps its outcome out of this step's verdict.
    const body = shellCode(extractShellFunction("ensure_local_embeddings"));
    expect(body).not.toMatch(/\btimeout\b/);
    expect(body).toMatch(/as_clawbox_login "\$helper" --no-download <\/dev\/null \|\| true/);
    // `</dev/null` on both the helper and the status probe: no clock closes off
    // the one way a non-interactive CLI hangs without doing any work — a prompt
    // on the stdin it inherits from the root step, which it would wait on for
    // ever. That is a bound on a STALL, not on slowness.
    expect(body).toMatch(/memory status --agent "\$MEMORY_AGENT" --deep --json 2>\/dev\/null <\/dev\/null/);
  });

  it("puts no verdict on a core that never answers", () => {
    const r = run();
    expect(r.out).toMatch(/could not read an embedder/i);
    expect(r.out).not.toContain("Local embeddings ready");
  });

  // The two SKIPS: nothing to do on this box, so nothing to report.
  for (const [name, opts] of [
    ["a hermes box with no core to point at the model", { hermes: true }],
    ["the e2e container", { testMode: true }],
  ] as const) {
    it(`returns 0 on ${name}`, () => {
      const r = run(opts);
      expect(r.out).toContain("RC=0");
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("HELPER_RAN");
      expect(r.out).not.toContain("MODEL_STEP_RAN");
    });
  }

  it("reports a checkout whose helper is missing, rather than skipping it quietly", () => {
    // Not a state of the box: the script is part of the tree the update just
    // checked out, so its absence is this installer's own gap and the owner's
    // memory search silently stays on lexical FTS. `optional_step` records it
    // without failing the update.
    const r = run({ helper: false });
    // The sentence itself goes to stderr, which this fixture does not capture
    // on a shell that exits 0; the RETURN is the contract `optional_step` reads.
    expect(r.out).toContain("RC=1");
    expect(r.out).not.toContain("HELPER_RAN");
    expect(r.out).not.toContain("MODEL_STEP_RAN");
  });
});
