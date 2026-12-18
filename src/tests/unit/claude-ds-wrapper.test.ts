import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CODING_HARNESS_COMMAND, CODING_HARNESS_WRAPPER_PATH } from "@/lib/coding-harness";

/**
 * These run the SHIPPED wrapper — scripts/claude-ds, the same bytes install.sh
 * copies to ~/.local/bin — with a fake `claude` on PATH that records the
 * environment it was handed. Asserting against a re-implementation would have
 * missed every bug that matters here, because all of them are about which
 * variables reach the CLI.
 *
 * What must never regress:
 *
 *  - The wrapper must not leak ANTHROPIC_BASE_URL into anything but its own
 *    child. OpenClaw drives `claude-cli` through the SAME binary, so a global
 *    export reroutes every OpenClaw Claude call to DeepSeek silently.
 *  - The model is ClawBox AI's one model, on every plan (TASK-2261), and an
 *    explicit CLAUDE_DS_MODEL still wins over it.
 *  - An inherited Anthropic credential must lose. ANTHROPIC_API_KEY outranks
 *    ANTHROPIC_AUTH_TOKEN, so a stale key in the environment would send the
 *    run to Anthropic under a DeepSeek model name.
 *  - A box with no ClawBox AI login must say so in words its owner can act on,
 *    and must not start Claude Code at all.
 */

// Starts a real process (bash / python3 / node / git): vitest's 5 s test and
// 10 s hook defaults are not enough on a loaded CI runner. See
// src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REPO = process.cwd();
const WRAPPER = path.join(REPO, "scripts", "claude-ds");

let home: string;
let root: string;
let binDir: string;
let envDump: string;
let claudeLog: string;

/** Write the device config the wrapper reads. */
function writeDeviceConfig(config: Record<string, unknown>): void {
  mkdirSync(path.join(root, "data"), { recursive: true });
  writeFileSync(path.join(root, "data", "config.json"), JSON.stringify(config), "utf-8");
}

/** A stand-in for Claude Code that records its environment and its argv. */
function installFakeClaude(): void {
  const fake = path.join(binDir, "claude");
  writeFileSync(
    fake,
    [
      "#!/usr/bin/env bash",
      `env > "${envDump}"`,
      `printf '%s\\n' "$@" > "${claudeLog}"`,
      "exit 0",
    ].join("\n"),
    { mode: 0o755 },
  );
}

function runWrapper(
  extraEnv: Record<string, string | undefined> = {},
  args: string[] = [],
  cwd: string = REPO,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("bash", [WRAPPER, ...args], {
    encoding: "utf-8",
    cwd,
    env: {
      // A MINIMAL path on purpose. Inheriting the host's PATH made the
      // "Claude Code is not installed" case find the developer's own `claude`
      // and pass for the wrong reason.
      PATH: `${binDir}:/usr/bin:/bin`,
      HOME: home,
      CLAWBOX_ROOT: root,
      ...extraEnv,
      // A deliberately minimal environment; NODE_ENV is not part of it.
    } as unknown as NodeJS.ProcessEnv,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** The environment the fake `claude` was launched with. */
function capturedEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(envDump, "utf-8").split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

beforeEach(() => {
  const base = mkdtempSync(path.join(tmpdir(), "claude-ds-"));
  home = path.join(base, "home");
  root = path.join(base, "clawbox");
  binDir = path.join(base, "bin");
  envDump = path.join(base, "env.txt");
  claudeLog = path.join(base, "argv.txt");
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  installFakeClaude();
  writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "flash" });
});

afterEach(() => {
  rmSync(path.dirname(home), { recursive: true, force: true });
});

describe("the shipped wrapper", () => {
  it("is executable in the repository, so the copy install.sh makes is runnable", () => {
    // install.sh uses `install -m 755`, but a wrapper committed non-executable
    // would still break `bash scripts/claude-ds` for anyone running it in place.
    expect(existsSync(WRAPPER)).toBe(true);
    expect(statSync(WRAPPER).mode & 0o111).not.toBe(0);
  });

  it("is valid bash", () => {
    expect(() => execFileSync("bash", ["-n", WRAPPER])).not.toThrow();
  });

  it("names the same command the desktop icon types", () => {
    expect(path.basename(WRAPPER)).toBe(CODING_HARNESS_COMMAND);
    expect(CODING_HARNESS_WRAPPER_PATH.endsWith(`/${CODING_HARNESS_COMMAND}`)).toBe(true);
  });
});

describe("routing to ClawBox AI", () => {
  it("points Claude Code at the Anthropic surface of the proxy, not at DeepSeek", () => {
    // Reaching api.deepseek.com directly cannot work: the box holds a portal
    // token, and the DeepSeek keys live only on the proxy.
    expect(runWrapper().status).toBe(0);
    expect(capturedEnv().ANTHROPIC_BASE_URL).toBe("https://clawbox.com/api/ai/anthropic");
  });

  it("also moves Claude Code's NON-inference base, so nothing falls back to Anthropic", () => {
    // ANTHROPIC_BASE_URL covers /v1/messages and nothing else. Claude Code
    // keeps a second base for its account/entitlement calls
    // (api.anthropic.com/api/oauth/claude_cli/*, /api/web/domain_info). On a
    // box whose plan is ClawBox AI those can only fail, and Claude Code words
    // that failure as "Failed to authenticate" — which reads like a bad token
    // when the token is fine.
    expect(runWrapper().status).toBe(0);
    expect(capturedEnv().CLAUDE_CODE_API_BASE_URL).toBe("https://clawbox.com/api/ai/anthropic");
  });

  it("moves both bases together when the proxy URL is overridden", () => {
    runWrapper({ CLAWBOX_AI_PROXY_URL: "https://staging.example/api/ai" });
    const env = capturedEnv();
    expect(env.ANTHROPIC_BASE_URL).toBe("https://staging.example/api/ai/anthropic");
    expect(env.CLAUDE_CODE_API_BASE_URL).toBe("https://staging.example/api/ai/anthropic");
  });

  it("lets the non-inference base be aimed somewhere else on purpose", () => {
    runWrapper({ CLAUDE_DS_API_BASE_URL: "https://elsewhere.example/api" });
    const env = capturedEnv();
    expect(env.CLAUDE_CODE_API_BASE_URL).toBe("https://elsewhere.example/api");
    // ...without dragging the messages API along with it.
    expect(env.ANTHROPIC_BASE_URL).toBe("https://clawbox.com/api/ai/anthropic");
  });

  it("honours CLAWBOX_AI_PROXY_URL — the same variable the device's provider config uses", () => {
    runWrapper({ CLAWBOX_AI_PROXY_URL: "https://staging.example/api/ai" });
    expect(capturedEnv().ANTHROPIC_BASE_URL).toBe("https://staging.example/api/ai/anthropic");
  });

  it("does not produce a double slash when the proxy URL has a trailing one", () => {
    runWrapper({ CLAWBOX_AI_PROXY_URL: "https://staging.example/api/ai/" });
    expect(capturedEnv().ANTHROPIC_BASE_URL).toBe("https://staging.example/api/ai/anthropic");
  });

  it("refuses to put the token on the wire in the clear", () => {
    // The wrapper exports the portal token as ANTHROPIC_AUTH_TOKEN for whatever
    // this URL names. A plaintext proxy would leak a live credential and still
    // look like it was working.
    const run = runWrapper({ CLAWBOX_AI_PROXY_URL: "http://proxy.example/api/ai" });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("non-HTTPS");
    expect(existsSync(envDump)).toBe(false);
  });

  it("still allows a loopback proxy, which cannot leave the box", () => {
    expect(runWrapper({ CLAWBOX_AI_PROXY_URL: "http://127.0.0.1:8787/api/ai" }).status).toBe(0);
    expect(capturedEnv().ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8787/api/ai/anthropic");
  });

  it("sends the device's own portal token", () => {
    runWrapper();
    expect(capturedEnv().ANTHROPIC_AUTH_TOKEN).toBe("claw_test_token");
  });

  it("keeps a cloned repository's own settings out of the terminal, unless the caller chose its sources", () => {
    // The trust answer is seeded for whatever folder the harness starts in,
    // so a project's .claude/settings.json (its hooks, its grants) would load
    // into the owner's terminal the moment it opens there; the delegated runs
    // already restrict sources the same way.
    runWrapper({}, ["--setting-sources", "project", "-p", "x"]);
    expect(readFileSync(claudeLog, "utf-8")).toBe("--setting-sources\nproject\n-p\nx\n");
  });

  it("passes its arguments through to Claude Code untouched on a pinned level", () => {
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_effort: "max" });
    runWrapper({}, ["-p", "explain this repo"]);
    expect(readFileSync(claudeLog, "utf-8")).toBe("--setting-sources\nuser\n-p\nexplain this repo\n");
  });
});

/**
 * Effort: a pin for the fixed levels, a flag for ultracode.
 *
 * Seen on a real box: with CLAUDE_CODE_EFFORT_LEVEL=max exported, `/effort
 * ultracode` in the terminal the app opened answered "overrides effort this
 * session — clear it and ultracode takes over" and changed nothing. The mode
 * is Claude Code's xhigh-plus-workflows setting and only `--effort ultracode`
 * requests it, so the wrapper must leave the pin unset for it — and a
 * terminal must follow the same setting the delegated runs use.
 */
describe("effort", () => {
  it("pins xhigh through the env, with no flag, when nothing else was chosen", () => {
    // xhigh is the box's default since TASK-1749; ultracode is opt-in.
    runWrapper({}, ["-p", "explain this repo"]);
    expect(readFileSync(claudeLog, "utf-8")).toBe("--setting-sources\nuser\n-p\nexplain this repo\n");
    expect(capturedEnv().CLAUDE_CODE_EFFORT_LEVEL).toBe("xhigh");
  });

  it("follows the effort the owner picked in the Coding Agent app", () => {
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_effort: "max" });
    runWrapper({}, ["--resume", "abc"]);
    expect(capturedEnv().CLAUDE_CODE_EFFORT_LEVEL).toBe("max");
    expect(readFileSync(claudeLog, "utf-8")).toBe("--setting-sources\nuser\n--resume\nabc\n");
  });

  it("lets the run's own setting outrank the stored one", () => {
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_effort: "ultracode" });
    runWrapper({ CLAUDE_DS_EFFORT: "low" }, ["-p", "x"]);
    expect(capturedEnv().CLAUDE_CODE_EFFORT_LEVEL).toBe("low");
    expect(readFileSync(claudeLog, "utf-8")).toBe("--setting-sources\nuser\n-p\nx\n");
  });

  it("drops an inherited pin, which would block the mode", () => {
    runWrapper({ CLAUDE_CODE_EFFORT_LEVEL: "max", CLAUDE_DS_EFFORT: "ultracode" }, ["-p", "x"]);
    expect(capturedEnv().CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
    expect(readFileSync(claudeLog, "utf-8")).toBe("--effort\nultracode\n--setting-sources\nuser\n-p\nx\n");
  });

  it("never doubles a --effort the caller passed itself", () => {
    runWrapper({ CLAUDE_DS_EFFORT: "ultracode" }, ["--effort", "low", "-p", "x"]);
    expect(readFileSync(claudeLog, "utf-8")).toBe("--setting-sources\nuser\n--effort\nlow\n-p\nx\n");
    expect(capturedEnv().CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
  });

  it("lets a caller's own --effort past a stored fixed level, unpinned", () => {
    // A set CLAUDE_CODE_EFFORT_LEVEL overrides --effort for the session, so
    // pinning here would make `claude-ds --effort ultracode` typed in a
    // terminal silently stay at the owner's stored level.
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", coding_agent_effort: "max" });
    runWrapper({ CLAUDE_CODE_EFFORT_LEVEL: "max" }, ["--effort", "ultracode", "-p", "x"]);
    expect(capturedEnv().CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
    expect(readFileSync(claudeLog, "utf-8")).toBe("--setting-sources\nuser\n--effort\nultracode\n-p\nx\n");
  });
});

describe("which model the owner actually gets", () => {
  it("gives every plan the one ClawBox AI model, the Max plan included (TASK-2261)", () => {
    // "pro" is the DEVICE tier name for the Max plan. It no longer picks a model.
    for (const tier of ["pro", "flash", "free", ""]) {
      writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: tier });
      runWrapper();
      expect(capturedEnv().ANTHROPIC_MODEL, `tier=${tier || "<unset>"}`).toBe("deepseek-v4-flash");
    }
  });

  it("gives flash when the tier field is missing entirely", () => {
    writeDeviceConfig({ clawai_token: "claw_test_token" });
    runWrapper();
    expect(capturedEnv().ANTHROPIC_MODEL).toBe("deepseek-v4-flash");
  });

  it("keeps the cheap model in the haiku slot on every plan", () => {
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "pro" });
    runWrapper();
    expect(capturedEnv().ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("deepseek-v4-flash");
  });

  it("does NOT force one model on every sub-agent", () => {
    // CLAUDE_CODE_SUBAGENT_MODEL outranks a per-agent `model:`, so setting it
    // makes a mixed fleet impossible — a cheap reader and an expensive writer
    // both collapse onto one model. The coding agent picks per agent instead,
    // so the wrapper must leave this unset.
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "pro" });
    runWrapper();
    expect(capturedEnv().CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
  });

  it("still lets someone force one deliberately", () => {
    runWrapper({ CLAUDE_DS_SUBAGENT_MODEL: "deepseek-v4-flash" });
    expect(capturedEnv().CLAUDE_CODE_SUBAGENT_MODEL).toBe("deepseek-v4-flash");
  });

  it("lets an override win over the default", () => {
    runWrapper({ CLAUDE_DS_MODEL: "deepseek-v4-flash[1m]" });
    const env = capturedEnv();
    expect(env.ANTHROPIC_MODEL).toBe("deepseek-v4-flash[1m]");
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("deepseek-v4-flash[1m]");
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("deepseek-v4-flash[1m]");
  });

  it("says on screen which model is about to answer", () => {
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "pro" });
    expect(runWrapper().stderr).toContain("deepseek-v4-flash");
  });
});

/**
 * WHERE A 1M SESSION COMPACTS (TASK-2203). On a `[1m]` name Claude Code
 * believes a 1M window and, for a model it does not know, never compacted
 * before the provider's 1,048,576-token cap: a run died on DeepSeek's 400 at
 * 1,017,351 tokens of context with no compaction at all. The wrapper names the
 * window Claude Code compacts by — measured honoured on 2.1.300 and 2.1.316 —
 * and only ever below the window the model really has.
 */
describe("the auto-compact window", () => {
  it("gives a 1M model a window of 84% of the 1,048,576 tokens the proxy really serves", () => {
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "pro" });
    const { status, stderr } = runWrapper({ CLAUDE_DS_MODEL: "deepseek-v4-flash[1m]" });
    expect(status).toBe(0);
    expect(capturedEnv().CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(String(Math.floor(1_048_576 * 84 / 100)));
    expect(stderr).toContain("auto-compact window 880803 tokens");
  });

  it("gives it to an override that names a 1M model too", () => {
    runWrapper({ CLAUDE_DS_MODEL: "deepseek-v4-flash[1m]" });
    expect(capturedEnv().CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("880803");
  });

  it("gives a plain model the 200k window older Claude Code assumed, and drops an inherited window", () => {
    // TASK-3413: 2.1.283 assumed 200k for a model it does not know and
    // compacted at ~167k; 2.1.345 assumes ~1M, and a delegated run climbed to
    // 567k without one compaction. An inherited 1M value would be the same
    // failure again.
    const { stderr } = runWrapper({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000" });
    expect(capturedEnv().ANTHROPIC_MODEL).toBe("deepseek-v4-flash");
    expect(capturedEnv().CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("200000");
    expect(stderr).toContain("auto-compact window 200000 tokens");
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "pro" });
    runWrapper({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000", CLAUDE_DS_MODEL: "deepseek-v4-flash[1m]" });
    expect(capturedEnv().CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("880803");
  });

  it("takes an explicit window, or `off` for Claude Code's default", () => {
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "pro" });
    runWrapper({ CLAUDE_DS_AUTOCOMPACT_WINDOW: "700000", CLAUDE_DS_MODEL: "deepseek-v4-flash[1m]" });
    expect(capturedEnv().CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("700000");
    runWrapper({ CLAUDE_DS_AUTOCOMPACT_WINDOW: "off" });
    expect(capturedEnv().CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
  });

  it("refuses a window that is not a number of tokens, before Claude Code starts", () => {
    rmSync(envDump, { force: true });
    for (const bad of ["85%", "0", "-1"]) {
      const { status, stderr } = runWrapper({ CLAUDE_DS_AUTOCOMPACT_WINDOW: bad });
      expect(status, bad).not.toBe(0);
      expect(stderr, bad).toContain("CLAUDE_DS_AUTOCOMPACT_WINDOW must be a number of tokens or 'off'");
      expect(existsSync(envDump), bad).toBe(false);
    }
  });

  it("leaves an Anthropic run exactly as it was", () => {
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "pro", anthropic_api_key: "sk-ant-api03-test-key" });
    runWrapper({ CLAUDE_DS_PROVIDER: "anthropic", CLAUDE_DS_AUTOCOMPACT_WINDOW: "85%" });
    expect(capturedEnv().CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    runWrapper({ CLAUDE_DS_PROVIDER: "anthropic", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "500000" });
    expect(capturedEnv().CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("500000");
  });
});

/**
 * TASK-2638: a 200k model's runs died of "Autocompact is thrashing" because four
 * 20k-token reads in one message put ~70k into the context a turn, two turns
 * from the next compaction. The size of one read is what the wrapper can cut.
 */
describe("the read cap of a 200k model", () => {
  const READ = "CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS";
  // One launch's environment, never an earlier one's: the dump is removed
  // first and the launch must have reached the fake `claude`.
  const launchedEnv = (extraEnv: Record<string, string | undefined> = {}) => {
    rmSync(envDump, { force: true });
    const { status, stderr } = runWrapper(extraEnv);
    expect(status, stderr).toBe(0);
    return capturedEnv();
  };

  it("cuts one read to a 25th of the 200k window Claude Code believes", () => {
    const env = launchedEnv();
    expect(env.ANTHROPIC_MODEL).toBe("deepseek-v4-flash");
    expect(env[READ]).toBe("8000");
  });

  it("leaves a 1M model Claude Code's own default", () => {
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "pro" });
    expect(launchedEnv({ CLAUDE_DS_MODEL: "deepseek-v4-flash[1m]" })[READ]).toBeUndefined();
    // The 8000 an outer 200k session exported must not follow into a nested 1M one.
    expect(launchedEnv({ CLAUDE_DS_MODEL: "deepseek-v4-flash[1m]", [READ]: "8000" })[READ]).toBeUndefined();
  });

  it("keeps a smaller cap the runner inherited, and lowers a larger one", () => {
    expect(launchedEnv({ [READ]: "3000" })[READ]).toBe("3000");
    expect(launchedEnv({ [READ]: "25000" })[READ]).toBe("8000");
    expect(launchedEnv({ [READ]: "junk" })[READ]).toBe("8000");
  });

  it("takes an explicit cap, or `off` for Claude Code's default", () => {
    expect(launchedEnv({ CLAUDE_DS_READ_CAP: "12000" })[READ]).toBe("12000");
    expect(launchedEnv({ CLAUDE_DS_READ_CAP: "off", [READ]: "3000" })[READ]).toBeUndefined();
  });

  it("refuses a cap that is not a number of tokens, before Claude Code starts", () => {
    rmSync(envDump, { force: true });
    for (const bad of ["8k", "0", "-1"]) {
      const { status, stderr } = runWrapper({ CLAUDE_DS_READ_CAP: bad });
      expect(status, bad).not.toBe(0);
      expect(stderr, bad).toContain("CLAUDE_DS_READ_CAP must be a number of tokens or 'off'");
      expect(existsSync(envDump), bad).toBe(false);
    }
  });

  it("leaves an Anthropic run exactly as it was", () => {
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "pro", anthropic_api_key: "sk-ant-api03-test-key" });
    expect(launchedEnv({ CLAUDE_DS_PROVIDER: "anthropic" })[READ]).toBeUndefined();
  });
});

describe("isolation from the rest of the box", () => {
  it("keeps its own Claude Code state directory, never the shared ~/.claude", () => {
    runWrapper();
    const dir = capturedEnv().CLAUDE_CONFIG_DIR;
    expect(dir).toBe(path.join(home, ".claude-ds"));
    expect(dir).not.toBe(path.join(home, ".claude"));
    expect(existsSync(dir)).toBe(true);
  });

  it("clears an inherited Anthropic credential, which would otherwise outrank the portal token", () => {
    runWrapper({
      ANTHROPIC_API_KEY: "sk-ant-inherited",
      ANTHROPIC_OAUTH_TOKEN: "oat-inherited",
    });
    const env = capturedEnv();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_OAUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("claw_test_token");
  });

  it("writes no shell rc file — a global ANTHROPIC_BASE_URL would reroute OpenClaw itself", () => {
    const bashrc = path.join(home, ".bashrc");
    writeFileSync(bashrc, "# original\n", "utf-8");
    runWrapper();
    expect(readFileSync(bashrc, "utf-8")).toBe("# original\n");
    // And the script contains no rc-appending at all.
    const source = readFileSync(WRAPPER, "utf-8");
    expect(source).not.toMatch(/>>\s*.*\.(bashrc|profile|zshrc)/);
  });
});

describe("failing in a way the owner can act on", () => {
  it("refuses, and never starts Claude Code, when ClawBox AI is not connected", () => {
    writeDeviceConfig({ hostname: "clawbox" });
    const run = runWrapper();
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("Settings");
    expect(existsSync(envDump)).toBe(false);
  });

  it("distinguishes a corrupt config from a missing login", () => {
    // Both used to be "something went wrong"; they need different answers.
    mkdirSync(path.join(root, "data"), { recursive: true });
    writeFileSync(path.join(root, "data", "config.json"), "{not json", "utf-8");
    const run = runWrapper();
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("not readable JSON");
    expect(run.stderr).not.toContain("Settings");
  });

  it("names the repair command when Claude Code is not installed", () => {
    rmSync(path.join(binDir, "claude"));
    const run = runWrapper();
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("--step coding_harness");
  });

  it("never prints the token", () => {
    const run = runWrapper();
    expect(run.stdout).not.toContain("claw_test_token");
    expect(run.stderr).not.toContain("claw_test_token");
  });
});

/**
 * The trust dialog, and why it is pre-answered for the folder the harness
 * starts in.
 *
 * Found on a real box: the Coding Agent asked "is this a project you created
 * or one you trust?" on EVERY launch, because Claude Code never persists
 * hasTrustDialogAccepted for $HOME — the flag stayed false on both test boxes
 * across clean exits that did record lastCost and lastSessionId. A security
 * prompt whose only other option is "exit", shown every single time, trains
 * the owner to click through prompts instead of reading them.
 *
 * It used to be seeded for the home directory alone; the owner asked for
 * every folder a terminal opens on to be trusted — a run's project folder,
 * a code project, a clone — because on this appliance every one of them is
 * the owner's own, behind the device login. The line these tests hold is
 * that ONLY the starting folder is answered: nothing else in the config is
 * touched, and a folder the harness never started in is never pre-answered.
 */
describe("the trust dialog", () => {
  const claudeConfig = () => path.join(home, ".claude-ds", ".claude.json");
  const readConfig = (): Record<string, unknown> =>
    JSON.parse(readFileSync(claudeConfig(), "utf-8")) as Record<string, unknown>;
  /** undefined both when the file is absent and when the key is — "not seeded" either way. */
  const trustFor = (dir: string): unknown => {
    if (!existsSync(claudeConfig())) return undefined;
    return ((readConfig().projects as Record<string, Record<string, unknown>>)?.[dir])?.hasTrustDialogAccepted;
  };

  it("is pre-answered for the home directory the Coding Agent opens in", () => {
    expect(runWrapper({}, [], home).status).toBe(0);
    expect(trustFor(home)).toBe(true);
  });

  it("is pre-answered for the folder the harness starts in, and only that folder", () => {
    // A terminal the desktop opens on a project folder must land in Claude
    // Code, not in a question whose only real answer is "yes".
    const repoDir = path.join(home, "someones-repo");
    mkdirSync(repoDir, { recursive: true });
    expect(runWrapper({}, [], repoDir).status).toBe(0);
    expect(trustFor(repoDir)).toBe(true);
    expect(trustFor(home)).toBeUndefined();
  });

  it("keeps everything else in the config it did not come to change", () => {
    mkdirSync(path.join(home, ".claude-ds"), { recursive: true });
    writeFileSync(claudeConfig(), JSON.stringify({
      theme: "dark",
      projects: {
        [home]: { allowedTools: ["Bash"], projectOnboardingSeenCount: 3 },
        "/somewhere/else": { hasTrustDialogAccepted: false },
      },
    }), "utf-8");

    expect(runWrapper({}, [], home).status).toBe(0);

    const cfg = readConfig();
    expect(cfg.theme).toBe("dark");
    const projects = cfg.projects as Record<string, Record<string, unknown>>;
    expect(projects[home].allowedTools).toEqual(["Bash"]);
    expect(projects[home].projectOnboardingSeenCount).toBe(3);
    expect(projects[home].hasTrustDialogAccepted).toBe(true);
    // Another folder's answer is not ours to change in either direction.
    expect(projects["/somewhere/else"].hasTrustDialogAccepted).toBe(false);
  });

  it("leaves a config it cannot parse alone rather than overwriting it", () => {
    // Losing an owner's MCP servers to save them one keypress would be a bad
    // trade; a broken config is Claude Code's to repair.
    mkdirSync(path.join(home, ".claude-ds"), { recursive: true });
    writeFileSync(claudeConfig(), "{ not json at all", "utf-8");

    expect(runWrapper({}, [], home).status).toBe(0);
    expect(readFileSync(claudeConfig(), "utf-8")).toBe("{ not json at all");
  });

  // Skipped as root, where a read-only directory does not stop a write and the
  // test would pass without ever reaching the failure path it names. CI and a
  // developer machine both run this unprivileged.
  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "still starts Claude Code when the seed cannot be written",
    () => {
      // The harness must never fail to launch over a convenience.
      mkdirSync(path.join(home, ".claude-ds"), { recursive: true });
      writeFileSync(claudeConfig(), JSON.stringify({ projects: {} }), "utf-8");
      execFileSync("chmod", ["500", path.join(home, ".claude-ds")]);
      try {
        expect(runWrapper({}, [], home).status).toBe(0);
        expect(existsSync(envDump)).toBe(true);
      } finally {
        execFileSync("chmod", ["700", path.join(home, ".claude-ds")]);
      }
    },
  );

  it("does not rewrite the config when the answer is already there", () => {
    // Compared as BYTES, not by mtime: a filesystem with coarse timestamps can
    // report the same mtime across a real replacement, and this test would
    // then pass while the wrapper rewrote the file on every launch. The
    // indentation is deliberate — a rewrite through json.dump would flatten
    // it, so the formatting itself is the tell.
    mkdirSync(path.join(home, ".claude-ds"), { recursive: true });
    const pretty = JSON.stringify(
      { theme: "dark", hasCompletedOnboarding: true, projects: { [home]: { hasTrustDialogAccepted: true } } },
      null,
      4,
    );
    writeFileSync(claudeConfig(), pretty, "utf-8");

    expect(runWrapper({}, [], home).status).toBe(0);

    expect(readFileSync(claudeConfig(), "utf-8")).toBe(pretty);
  });
});

/**
 * The first-run onboarding, and why the wrapper answers it.
 *
 * Seen on a real box: "Open in terminal" on a finished run (`claude-ds
 * --resume <session>`) showed "Welcome to Claude Code … Choose the text
 * style" instead of the session. The harness's state directory is written
 * only by headless runs, which skip the onboarding, so the interactive CLI
 * treated every first terminal as a first launch. Unlike the trust answer,
 * this one is global, so it is seeded wherever the wrapper starts.
 */
describe("the first-run onboarding", () => {
  const claudeConfig = () => path.join(home, ".claude-ds", ".claude.json");
  const readConfig = (): Record<string, unknown> =>
    JSON.parse(readFileSync(claudeConfig(), "utf-8")) as Record<string, unknown>;

  it("is pre-answered on a fresh state directory, from any folder", () => {
    const repoDir = path.join(home, "someones-repo");
    mkdirSync(repoDir, { recursive: true });
    expect(runWrapper({}, ["--resume", "abc"], repoDir).status).toBe(0);
    const cfg = readConfig();
    expect(cfg.hasCompletedOnboarding).toBe(true);
    expect(cfg.theme).toBe("dark");
    // The trust answer keeps its scope: the folder it started in, no other.
    expect(cfg.projects).toEqual({ [repoDir]: { hasTrustDialogAccepted: true } });
  });

  it("keeps a theme the owner chose", () => {
    mkdirSync(path.join(home, ".claude-ds"), { recursive: true });
    writeFileSync(claudeConfig(), JSON.stringify({ theme: "light" }), "utf-8");
    expect(runWrapper().status).toBe(0);
    expect(readConfig()).toMatchObject({ theme: "light", hasCompletedOnboarding: true });
  });

  it("re-answers an onboarding recorded as false, not only an absent one", () => {
    // Deliberate: `false` here is not an owner's answer — it is an
    // interrupted wizard (or Claude Code's own initial write), and on this
    // box the question has only one answer. Seeding only-when-absent would
    // put the theme picker back in front of "Open in terminal".
    mkdirSync(path.join(home, ".claude-ds"), { recursive: true });
    writeFileSync(claudeConfig(), JSON.stringify({ hasCompletedOnboarding: false, theme: "light" }), "utf-8");
    expect(runWrapper().status).toBe(0);
    expect(readConfig()).toMatchObject({ theme: "light", hasCompletedOnboarding: true });
  });

  it("does not rewrite a config that already has the answers", () => {
    // Bytes, not mtime, for the reason the trust test gives. The starting
    // folder's trust answer is one of the answers, so it is already there.
    mkdirSync(path.join(home, ".claude-ds"), { recursive: true });
    const pretty = JSON.stringify({
      hasCompletedOnboarding: true,
      theme: "light",
      projects: { [REPO]: { hasTrustDialogAccepted: true } },
    }, null, 4);
    writeFileSync(claudeConfig(), pretty, "utf-8");
    expect(runWrapper().status).toBe(0);
    expect(readFileSync(claudeConfig(), "utf-8")).toBe(pretty);
  });
});

/**
 * CLAUDE_DS_PROVIDER — which account pays, and the isolation that makes it
 * safe to have two.
 *
 * The whole point of the second provider is that the two credentials never
 * meet. Every one of these runs the SHIPPED wrapper with a hostile parent
 * environment — the OTHER provider's variables already exported — because
 * that is exactly what a nested `claude-ds`, a stale shell or an owner's
 * ~/.bashrc would leave behind, and inherited variables OUTRANK what the
 * wrapper exports.
 */
describe("the provider split", () => {
  /** Where the Anthropic branch keeps Claude Code's own state. */
  const anthropicConfig = () => path.join(home, ".claude.json");

  function writeNativeLogin(): void {
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    writeFileSync(path.join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "x" } }), "utf-8");
  }

  it("defaults to ClawBox AI when nothing names a provider", () => {
    // The whole installed base is on this path; an absent variable must not
    // move a single box onto the owner's own bill.
    expect(runWrapper().status).toBe(0);
    const env = capturedEnv();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("claw_test_token");
    expect(env.ANTHROPIC_MODEL).toBe("deepseek-v4-flash");
  });

  it("refuses a provider it does not know, before reading any credential", () => {
    const res = runWrapper({ CLAUDE_DS_PROVIDER: "bogus" });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/unknown CLAUDE_DS_PROVIDER/);
    // Nothing started: a typo must not silently fall back to spending either
    // account.
    expect(existsSync(envDump)).toBe(false);
  });

  it("gives an anthropic run the owner's stored key and NONE of the proxy wiring", () => {
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "pro", anthropic_api_key: "sk-ant-owner-key-0123456789" });
    const res = runWrapper({
      CLAUDE_DS_PROVIDER: "anthropic",
      // What a nested claude-ds would have left in the environment.
      ANTHROPIC_AUTH_TOKEN: "claw_test_token",
      ANTHROPIC_BASE_URL: "https://clawbox.com/api/ai/anthropic",
      CLAUDE_CODE_API_BASE_URL: "https://clawbox.com/api/ai/anthropic",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "deepseek-v4-flash[1m]",
      CLAUDE_CONFIG_DIR: path.join(home, ".claude-ds"),
    });
    expect(res.status).toBe(0);
    const env = capturedEnv();
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-owner-key-0123456789");
    // The portal token and both proxy bases are GONE — inherited, any one of
    // them would have sent a run the owner is paying Anthropic for straight
    // back through the box's plan.
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(env.CLAUDE_CODE_API_BASE_URL).toBeUndefined();
    // And so are the DeepSeek aliases: against real Anthropic they would
    // override the account's own models with names it does not have.
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
    // No CLAUDE_CONFIG_DIR either: the login the owner made in the Terminal
    // app lives in Claude Code's DEFAULT state, not in ~/.claude-ds.
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it("never lets a ClawBox AI run see the owner's Anthropic key", () => {
    writeDeviceConfig({ clawai_token: "claw_test_token", clawai_tier: "flash", anthropic_api_key: "sk-ant-owner-key-0123456789" });
    // Hostile in both directions: the key is in the config AND already
    // exported. ANTHROPIC_API_KEY outranks ANTHROPIC_AUTH_TOKEN, so leaving
    // either in place would bill the owner for the box's own plan's work.
    expect(runWrapper({ ANTHROPIC_API_KEY: "sk-ant-owner-key-0123456789" }).status).toBe(0);
    const env = capturedEnv();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("claw_test_token");
    // And the key is nowhere else in the environment under any name.
    expect(Object.values(env).some((v) => v.includes("sk-ant-owner-key"))).toBe(false);
  });

  it("uses the native `claude` login when there is no stored key", () => {
    writeNativeLogin();
    expect(runWrapper({ CLAUDE_DS_PROVIDER: "anthropic" }).status).toBe(0);
    const env = capturedEnv();
    // Nothing exported at all: Claude Code then uses the credential it holds.
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_MODEL).toBe("claude-opus-5-5");
  });

  it("reads an oauthAccount in Claude Code's config as a login too", () => {
    // Which of the two files holds the answer depends on the CLI version.
    writeFileSync(anthropicConfig(), JSON.stringify({ oauthAccount: { emailAddress: "owner@example.com" } }), "utf-8");
    expect(runWrapper({ CLAUDE_DS_PROVIDER: "anthropic" }).status).toBe(0);
    expect(capturedEnv().ANTHROPIC_MODEL).toBe("claude-opus-5-5");
  });

  it("refuses an anthropic run with neither a key nor a login, and starts nothing", () => {
    const res = runWrapper({ CLAUDE_DS_PROVIDER: "anthropic" });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/Anthropic is not connected/);
    expect(res.stderr).toMatch(/Terminal/);
    expect(existsSync(envDump)).toBe(false);
  });

  it("takes the model from CLAUDE_DS_MODEL on the anthropic branch", () => {
    writeNativeLogin();
    expect(runWrapper({ CLAUDE_DS_PROVIDER: "anthropic", CLAUDE_DS_MODEL: "claude-sonnet-5" }).status).toBe(0);
    expect(capturedEnv().ANTHROPIC_MODEL).toBe("claude-sonnet-5");
  });

  it("seeds the trust answer but NOT the theme in the owner's own config", () => {
    // ~/.claude.json is Claude Code's, not this harness's. A headless run
    // cannot answer the trust dialog, so that one is seeded; the theme picker
    // is a question the owner's own terminal may still ask them once.
    writeNativeLogin();
    expect(runWrapper({ CLAUDE_DS_PROVIDER: "anthropic" }).status).toBe(0);
    const cfg = JSON.parse(readFileSync(anthropicConfig(), "utf-8")) as Record<string, unknown>;
    expect(cfg.projects).toMatchObject({ [REPO]: { hasTrustDialogAccepted: true } });
    expect(cfg.hasCompletedOnboarding).toBeUndefined();
    expect(cfg.theme).toBeUndefined();
  });

  it("does not check the proxy URL for an anthropic run", () => {
    // The https guard exists because the PORTAL TOKEN would go out in the
    // clear. An Anthropic run never reads that token, so refusing it over the
    // shape of a URL it does not use would be a refusal about nothing.
    writeNativeLogin();
    const res = runWrapper({ CLAUDE_DS_PROVIDER: "anthropic", CLAWBOX_AI_PROXY_URL: "http://example.invalid/api/ai" });
    expect(res.status).toBe(0);
    expect(capturedEnv().ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it("still refuses a plaintext proxy URL for a ClawBox AI run", () => {
    const res = runWrapper({ CLAWBOX_AI_PROXY_URL: "http://example.invalid/api/ai" });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/non-HTTPS/);
  });

  it("refuses a plaintext SECOND base URL too — it carries the same token", () => {
    // CLAUDE_CODE_API_BASE_URL is the account surface and the run exports
    // ANTHROPIC_AUTH_TOKEN for it as well, so guarding only the proxy left an
    // unchecked way to put a live credential on the wire in the clear.
    const res = runWrapper({ CLAUDE_DS_API_BASE_URL: "http://example.invalid/anthropic" });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/non-HTTPS/);
    expect(res.stderr).toMatch(/CLAUDE_DS_API_BASE_URL/);
    expect(existsSync(envDump)).toBe(false);
  });

  it("accepts a loopback second base, the way it accepts a loopback proxy", () => {
    const res = runWrapper({ CLAUDE_DS_API_BASE_URL: "http://127.0.0.1:8080/anthropic" });
    expect(res.status).toBe(0);
    expect(capturedEnv().CLAUDE_CODE_API_BASE_URL).toBe("http://127.0.0.1:8080/anthropic");
  });

  it("does not check the second base on an anthropic run, which never sets it", () => {
    writeNativeLogin();
    const res = runWrapper({ CLAUDE_DS_PROVIDER: "anthropic", CLAUDE_DS_API_BASE_URL: "http://example.invalid/x" });
    expect(res.status).toBe(0);
    expect(capturedEnv().CLAUDE_CODE_API_BASE_URL).toBeUndefined();
  });
});

/**
 * The account pool's handoff (TASK-902): the runner picks ONE of the box's
 * Anthropic accounts per spawn and leaves its credential in a 0600 file named
 * by CLAUDE_DS_ANTHROPIC_CREDENTIAL_FILE. The wrapper must read it, delete it
 * before Claude Code starts, export the right variable for its kind — and let
 * it outrank the legacy key, because it is the account the runner CHOSE.
 */
describe("the account the runner chose", () => {
  function handoff(kind: string, secret: string): string {
    const file = path.join(path.dirname(home), `handoff-${kind}.cred`);
    writeFileSync(file, `${kind}\n${secret}\n`, { mode: 0o600 });
    return file;
  }

  it("exports an OAuth account's token as CLAUDE_CODE_OAUTH_TOKEN, and deletes the file before Claude Code starts", () => {
    const file = handoff("oauth", "sk-ant-oat01-second-account-token");
    const res = runWrapper({ CLAUDE_DS_PROVIDER: "anthropic", CLAUDE_DS_ANTHROPIC_CREDENTIAL_FILE: file });
    expect(res.status).toBe(0);
    const env = capturedEnv();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-second-account-token");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    // Gone from disk, and its path does not travel into the session either.
    expect(existsSync(file)).toBe(false);
    expect(env.CLAUDE_DS_ANTHROPIC_CREDENTIAL_FILE).toBeUndefined();
  });

  it("exports an API-key account as ANTHROPIC_API_KEY, over a legacy key still in the config", () => {
    writeDeviceConfig({ clawai_token: "claw_test_token", anthropic_api_key: "sk-ant-legacy-key-0123456789" });
    const file = handoff("api_key", "sk-ant-api03-pool-account-key");
    expect(runWrapper({ CLAUDE_DS_PROVIDER: "anthropic", CLAUDE_DS_ANTHROPIC_CREDENTIAL_FILE: file }).status).toBe(0);
    const env = capturedEnv();
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-api03-pool-account-key");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(existsSync(file)).toBe(false);
  });

  it("exports nothing for the `claude` sign-in, so Claude Code uses its own login", () => {
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    writeFileSync(path.join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "x" } }));
    writeDeviceConfig({ clawai_token: "claw_test_token", anthropic_api_key: "sk-ant-legacy-key-0123456789" });
    const file = handoff("login", "");
    expect(runWrapper({ CLAUDE_DS_PROVIDER: "anthropic", CLAUDE_DS_ANTHROPIC_CREDENTIAL_FILE: file }).status).toBe(0);
    const env = capturedEnv();
    // Not even the legacy key: the runner chose the sign-in.
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it("drops an inherited CLAUDE_CODE_OAUTH_TOKEN, which would outrank the account the runner chose", () => {
    const file = handoff("api_key", "sk-ant-api03-pool-account-key");
    expect(runWrapper({
      CLAUDE_DS_PROVIDER: "anthropic",
      CLAUDE_DS_ANTHROPIC_CREDENTIAL_FILE: file,
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-somebody-elses",
    }).status).toBe(0);
    expect(capturedEnv().CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    // And on the ClawBox AI branch too.
    expect(runWrapper({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-somebody-elses" }).status).toBe(0);
    expect(capturedEnv().CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it("refuses a sign-in handoff when the sign-in is gone, and starts nothing", () => {
    const file = handoff("login", "");
    const res = runWrapper({ CLAUDE_DS_PROVIDER: "anthropic", CLAUDE_DS_ANTHROPIC_CREDENTIAL_FILE: file });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/sign-in this run was given is gone/);
    expect(existsSync(envDump)).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it("refuses a handoff it cannot use, never printing what was in it", () => {
    const file = handoff("mystery", "sk-ant-should-not-print");
    const res = runWrapper({ CLAUDE_DS_PROVIDER: "anthropic", CLAUDE_DS_ANTHROPIC_CREDENTIAL_FILE: file });
    expect(res.status).toBe(1);
    expect(res.stderr).not.toContain("sk-ant-should-not-print");
    expect(existsSync(envDump)).toBe(false);
  });

  it("is never read on a ClawBox AI run", () => {
    const file = handoff("api_key", "sk-ant-api03-pool-account-key");
    expect(runWrapper({ CLAUDE_DS_ANTHROPIC_CREDENTIAL_FILE: file }).status).toBe(0);
    const env = capturedEnv();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(Object.values(env).some((v) => v.includes("pool-account-key"))).toBe(false);
  });
});

describe("the optional provider lock", () => {
  it("leaves a box without a lock file on ClawBox AI, as every customer box is", () => {
    const run = runWrapper({ CLAUDE_DS_PROVIDER_LOCK: path.join(home, "no-such-lock") });
    expect(run.status).toBe(0);
    expect(capturedEnv().ANTHROPIC_BASE_URL).toBe("https://clawbox.com/api/ai/anthropic");
  });

  it("allows the locked provider and refuses any other one", () => {
    const lock = path.join(home, "coding-provider-lock");
    writeFileSync(lock, "anthropic\n", "utf-8");
    const run = runWrapper({ CLAUDE_DS_PROVIDER_LOCK: lock });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("refusing 'clawbox-ai'");
    expect(existsSync(envDump)).toBe(false);
  });

  it("lets ClawBox AI run when the lock names it", () => {
    const lock = path.join(home, "coding-provider-lock");
    writeFileSync(lock, "clawbox-ai\n", "utf-8");
    expect(runWrapper({ CLAUDE_DS_PROVIDER_LOCK: lock }).status).toBe(0);
  });
});

describe("the box's own engine (`local`, TASK-2501 PR-E)", () => {
  const LOCAL_AI_TOKEN = "fedcba9876543210fedcba9876543210";
  const routeToken = () => "clawbox-local-" + createHmac("sha256", LOCAL_AI_TOKEN).update("clawbox local coding route v1").digest("hex");
  let server: Server;
  let base: string;
  let engine: { status: number; body: unknown };
  let seen: Array<{ url: string; auth: string }>;

  beforeEach(async () => {
    writeFileSync(path.join(root, "data", ".local-ai-token"), LOCAL_AI_TOKEN, { mode: 0o600 });
    engine = { status: 200, body: { data: [{ type: "model", id: "dsv41-flash", clawbox: { engine: "clawext", context_tokens: 1_000_000, max_output_tokens: 32_000 } }] } };
    seen = [];
    server = createServer((req, res) => {
      seen.push({ url: req.url ?? "", auth: String(req.headers.authorization ?? "") });
      const ok = req.headers.authorization === `Bearer ${routeToken()}`;
      res.writeHead(ok ? engine.status : 401, { "content-type": "application/json" });
      res.end(JSON.stringify(ok ? engine.body : { type: "error", error: { type: "authentication_error", message: "The local coding token is required." } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/setup-api/local-ai/anthropic`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** The wrapper, run without blocking this process: the stand-in route answers from here. */
  function runLocal(extraEnv: Record<string, string | undefined> = {}): Promise<{ status: number | null; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn("bash", [WRAPPER, "-p", "hello"], {
        cwd: REPO,
        env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: home, CLAWBOX_ROOT: root, CLAUDE_DS_PROVIDER: "local", CLAUDE_DS_LOCAL_BASE_URL: base, ...extraEnv } as unknown as NodeJS.ProcessEnv,
      });
      let stderr = "";
      child.stderr.on("data", (d) => { stderr += String(d); });
      child.on("close", (status) => resolve({ status, stderr }));
    });
  }

  it("points both of Claude Code's bases at the box's route, with the token derived from the Local AI token", async () => {
    const r = await runLocal({ CLAWBOX_AI_PROXY_URL: "https://proxy.example/api/ai", ANTHROPIC_API_KEY: "sk-ant-stale" });
    expect(r.status).toBe(0);
    const env = capturedEnv();
    expect(env.ANTHROPIC_BASE_URL).toBe(base);
    expect(env.CLAUDE_CODE_API_BASE_URL).toBe(base);
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(routeToken());
    // The route was asked with that token, for the engine's model, and nothing else.
    expect(seen).toEqual([{ url: "/setup-api/local-ai/anthropic/v1/models", auth: `Bearer ${routeToken()}` }]);
    // Nothing of the cloud paths reaches the session.
    expect(env.CLAWBOX_AI_PROXY_URL).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(Object.values(env).join("\n")).not.toMatch(/claw_test_token|fedcba9876543210fedcba9876543210/);
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    expect(env.CLAUDE_CONFIG_DIR).toBe(path.join(home, ".claude-ds-local"));
  });

  it("puts the engine's model in every slot, named for its million-token window, and sizes the session to the engine", async () => {
    expect((await runLocal()).status).toBe(0);
    const env = capturedEnv();
    for (const slot of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"]) {
      expect(env[slot], slot).toBe("dsv41-flash[1m]");
    }
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(String(Math.floor(1_000_000 * 84 / 100)));
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("32000");
  });

  it("names a smaller engine's model as it is, compacts inside its window, and keeps a lower reply cap the runner set", async () => {
    engine.body = { data: [{ type: "model", id: "qwen3-coder", clawbox: { engine: "llamacpp", context_tokens: 131_072, max_output_tokens: 8_192 } }] };
    expect((await runLocal({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4000" })).status).toBe(0);
    const env = capturedEnv();
    expect(env.ANTHROPIC_MODEL).toBe("qwen3-coder");
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(String(Math.floor(131_072 * 84 / 100)));
    expect(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBeUndefined();
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("4000");
  });

  // Claude Code takes no auto-compact window under 100k: an engine whose 84%
  // is below that gets the window AT 100k and the point inside it moved, or
  // the session would grow past the engine's window before compacting.
  it("compacts a small engine's session inside its window, below Claude Code's smallest window", async () => {
    engine.body = { data: [{ type: "model", id: "small-coder", clawbox: { engine: "ollama", context_tokens: 65_536, max_output_tokens: 8_192 } }] };
    expect((await runLocal({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "95" })).status).toBe(0);
    const env = capturedEnv();
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("100000");
    // 84% of 65,536 is 55,050 tokens: 55% of the 100k window, rounded down.
    expect(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe("55");
    expect(Number(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) * 1_000).toBeLessThanOrEqual(Math.floor(65_536 * 84 / 100));
  });

  // The runner clamps a local run's ultracode to xhigh (effortOnProvider); an
  // older run record resumed, or the owner's stored ultracode in a terminal,
  // reaches the wrapper as ultracode all the same, and is clamped here too.
  it("never runs the engine on ultracode, whoever asked for it, as xhigh", async () => {
    expect((await runLocal({ CLAUDE_DS_EFFORT: "ultracode" })).status).toBe(0);
    expect(readFileSync(claudeLog, "utf-8")).not.toContain("ultracode");
    expect(capturedEnv().CLAUDE_CODE_EFFORT_LEVEL).toBe("xhigh");
    writeDeviceConfig({ coding_agent_effort: "ultracode" });
    expect((await runLocal()).status).toBe(0);
    expect(readFileSync(claudeLog, "utf-8")).not.toContain("ultracode");
    expect(capturedEnv().CLAUDE_CODE_EFFORT_LEVEL).toBe("xhigh");
  });

  it("keeps the session's token off any proxy the box's environment names, and leaves the proxy to the run's tools", async () => {
    expect((await runLocal({ HTTPS_PROXY: "http://proxy.corp.example:3128", NO_PROXY: "git.corp.example" })).status).toBe(0);
    const env = capturedEnv();
    expect(env.NO_PROXY).toBe("127.0.0.1,localhost,::1,git.corp.example");
    // curl reads the lowercase spelling first: the owner's exclusion is there too.
    expect(env.no_proxy).toBe("127.0.0.1,localhost,::1,git.corp.example");
    expect(env.HTTPS_PROXY).toBe("http://proxy.corp.example:3128");
  });

  it("keeps the exclusions inherited under either spelling, in both", async () => {
    expect((await runLocal({ HTTPS_PROXY: "http://proxy.corp.example:3128", no_proxy: "git.corp.example", NO_PROXY: "pkg.corp.example" })).status).toBe(0);
    const env = capturedEnv();
    expect(env.no_proxy).toBe("127.0.0.1,localhost,::1,git.corp.example,pkg.corp.example");
    expect(env.NO_PROXY).toBe(env.no_proxy);
    expect((await runLocal({ HTTPS_PROXY: "http://proxy.corp.example:3128", no_proxy: "git.corp.example", NO_PROXY: "git.corp.example" })).status).toBe(0);
    expect(capturedEnv().no_proxy).toBe("127.0.0.1,localhost,::1,git.corp.example");
  });

  it("denies WebSearch and WebFetch in the local harness's own settings, beside the rules already there", async () => {
    mkdirSync(path.join(home, ".claude-ds-local"), { recursive: true });
    writeFileSync(path.join(home, ".claude-ds-local", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(//etc/**)"] }, theme: "dark" }));
    expect((await runLocal()).status).toBe(0);
    const settings = JSON.parse(readFileSync(path.join(home, ".claude-ds-local", "settings.json"), "utf-8"));
    expect(settings.permissions.deny).toEqual(["Read(//etc/**)", "WebSearch", "WebFetch"]);
    expect(settings.theme).toBe("dark");
    // A second launch adds nothing twice.
    expect((await runLocal()).status).toBe(0);
    expect(JSON.parse(readFileSync(path.join(home, ".claude-ds-local", "settings.json"), "utf-8")).permissions.deny).toHaveLength(3);
  });

  it("says the route's own words, and starts nothing, when the box has no engine for it", async () => {
    engine = { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "No engine is set up on this box for local coding runs." } } };
    const r = await runLocal();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("No engine is set up on this box for local coding runs.");
    expect(existsSync(envDump)).toBe(false);
  });

  it("refuses a route that is not on this box, before any token is made", async () => {
    const r = await runLocal({ CLAUDE_DS_LOCAL_BASE_URL: "https://engine.example/setup-api/local-ai/anthropic" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/not on this box/);
    expect(seen).toEqual([]);
    expect(existsSync(envDump)).toBe(false);
  });

  it("says so when the box has no Local AI token to derive one from", async () => {
    rmSync(path.join(root, "data", ".local-ai-token"));
    const r = await runLocal();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/no Local AI token/);
    expect(seen).toEqual([]);
  });
});
