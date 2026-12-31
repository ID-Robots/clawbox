import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { mainSetupCli, type CliResult } from "../../../e2e-install/helpers/openclaw-plugin-migration";

/**
 * The upgrade spec's setup commands on main's build, asked again only after the
 * gateway restart the released build causes itself (TASK-4154). Pinned here
 * because the spec needs a container.
 */

const OK: CliResult = { stdout: "Installed plugin: codex", stderr: "", exit: 0 };
const failed = (stderr: string): CliResult => ({ stdout: "", stderr, exit: 1 });
// As core 2026.12.6 prints it: one line with escaped line breaks; `config set` names its request first.
const RESTARTED_TEXT = "gateway closed (1012): service restart\\nGateway target: ws://127.0.0.1:18789\\nBind: lan";
const CONFIG_PREFIX =
  "Gateway owning /state/.openclaw on local port 18789 could not complete config.patch for auth.profiles.openai:chatgpt: ";
const RESTARTED = failed(`${RESTARTED_TEXT}\n`);
const RESTARTED_CONFIG = failed(
  `gateway connect failed: some notice\n${CONFIG_PREFIX}${RESTARTED_TEXT}. The outcome may be partial. | 1012\n`,
);

const LIMIT = 100_000;

/** Runs one command against scripted answers; each call and each wait costs clock time. */
async function run(answers: CliResult[], cliMs = 10_000, readyMs = 20_000) {
  let clock = 0;
  let stopping = 2;
  const steps: string[] = [];
  const log = vi.fn();
  const result = await mainSetupCli(["config", "set", "key", "value"], LIMIT, {
    cli: async (_args, timeoutMs) => {
      steps.push(`cli ${timeoutMs}`);
      clock += cliMs;
      return answers.shift() ?? OK;
    },
    gatewayStopping: async () => stopping-- > 0,
    sleep: async (ms) => {
      steps.push("old gateway still stopping");
      clock += ms;
    },
    gatewayReady: async (opts) => {
      steps.push(`ready ${opts?.timeoutMs}`);
      clock += readyMs;
    },
    now: () => clock,
    log,
  });
  return { result, steps, log };
}

describe("mainSetupCli", () => {
  it.each([["plugins install", RESTARTED], ["config set", RESTARTED_CONFIG]])(
    "repeats %s after the 1012 service restart, once the old gateway is gone and the new one ready, inside one time limit",
    async (_what, restarted) => {
      const { result, steps, log } = await run([restarted, OK]);
      expect(result).toBe(OK);
      expect(steps).toEqual([
        "cli 100000", "old gateway still stopping", "old gateway still stopping", "ready 88000", "cli 68000",
      ]);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0][0]).toContain("TASK-4154");
    },
  );

  it("gives up with the error after 3 tries", async () => {
    const { result, steps, log } = await run([RESTARTED, RESTARTED, RESTARTED, OK]);
    expect(result).toBe(RESTARTED);
    expect(steps.filter((step) => step.startsWith("cli"))).toHaveLength(3);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("starts no other try once the time limit is used up", async () => {
    const { result, steps } = await run([RESTARTED, OK], LIMIT);
    expect(result).toBe(RESTARTED);
    expect(steps).toEqual(["cli 100000"]);
  });

  it.each([
    "gateway closed (1006 abnormal closure (no close frame)): no close reason",
    "gateway closed (1012): no close reason",
    "gateway closed (1012): service restart cancelled",
    "gateway closed (1012): service restarting",
    `${CONFIG_PREFIX}gateway closed (1012): service restart cancelled`,
    `${CONFIG_PREFIX}invalid config: ${RESTARTED_TEXT}`,
    `${RESTARTED_TEXT}\ninvalid config`,
    "agent run aborted for restart",
    "gateway rejected websocket upgrade (HTTP 503)",
    "invalid config",
  ])("returns any other error at once: %s", async (stderr) => {
    const { result, steps, log } = await run([failed(stderr), OK]);
    expect(result.exit).toBe(1);
    expect(steps).toEqual(["cli 100000"]);
    expect(log).not.toHaveBeenCalled();
  });

  it("starts no other try when the waits use up the time limit", async () => {
    const { result, steps } = await run([RESTARTED, OK], 10_000, 88_000);
    expect(result).toBe(RESTARTED);
    expect(steps.filter((step) => step.startsWith("cli"))).toEqual(["cli 100000"]);
    expect(steps.at(-1)).toBe("ready 88000");
  });

  it("does not take a restart notice on stdout for the error", async () => {
    const { result, steps } = await run([{ ...failed("invalid config"), stdout: RESTARTED_TEXT }, OK]);
    expect(result.exit).toBe(1);
    expect(steps).toEqual(["cli 100000"]);
  });

  it("is used only by the fixture that runs before the upgrade", () => {
    const spec = readFileSync(path.join(process.cwd(), "e2e-install/90-upgrade-main-to-beta.spec.ts"), "utf8");
    const [before, after] = spec.split("test(`pin .update-branch to");
    expect(before.match(/await mainSetupCli\(/g)).toHaveLength(4);
    expect(after).toContain('test("trigger updater"');
    expect(after).not.toContain("mainSetupCli");
  });
});
