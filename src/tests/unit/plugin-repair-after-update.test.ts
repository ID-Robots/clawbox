import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

vi.mock("@/lib/harness", () => ({ getActiveHarness: vi.fn(async () => "openclaw") }));
vi.mock("child_process", () => ({ execFile: vi.fn() }));
vi.mock("@/lib/openclaw-config", () => ({
  findOpenclawBin: vi.fn(() => "/usr/bin/openclaw"),
  runOpenclawConfigSet: vi.fn(),
}));
vi.mock("@/lib/openclaw-deepseek-plugin", () => ({
  installDeepseekProviderPlugin: vi.fn(),
  installedOpenclawRelease: vi.fn(),
}));

// TASK-1088: the retry the 2026.9.4 update owes the rows 2026.9.3 left.
//
// The customer box: its V4.0 update stopped against OpenClaw 2026.9.3, whose
// core refused the schema-17 store, so the boot script could install neither
// Codex nor the DeepSeek provider ClawBox AI runs on — it switched both off and
// filed both as "Needs repair". The update that lands 2026.9.4 removes the
// cause and, before this, looked at neither row again: the gateway came up
// healthy WITHOUT the two plugins, so there was no refusal in its journal for
// the updater's repair to act on.
//
// The marker here is the REAL file (a temp CLAWBOX_ROOT); the CLI and the
// config writer are a small in-memory box, so what is asserted is what the box
// ends up in, not which mocks were called.

let dir: string;
let previousRoot: string | undefined;
let execFile: Mock;
let runOpenclawConfigSet: Mock;
let installDeepseek: Mock;

/** The box: which entries are on, which packages are on disk, what the CLI refuses. */
interface Box {
  entries: Record<string, boolean>;
  installed: Record<string, string>;
  refuseInstall: Map<string, string>;
  refuseEnable: Map<string, string>;
  /** Plugins the runtime reports as loaded-but-not-activated even when on and installed. */
  inert: Set<string>;
  execCalls: string[][];
  configWrites: string[][];
  events: string[];
  /** Whether the gateway is running — the updater's quiesce STOPS it, and only a restart starts it. */
  gatewayUp: boolean;
}
let box: Box;

const RELEASE = "2026.9.4";

function markerPath(): string {
  return path.join(dir, "data", "plugin-repair.json");
}

function writeMarker(rows: Record<string, unknown>) {
  mkdirSync(path.join(dir, "data"), { recursive: true });
  writeFileSync(markerPath(), JSON.stringify(rows, null, 2));
}

type Row = {
  id: string; stage: string; reason: string; atMs: number; disabled: boolean; spec: string;
  retriedCore?: string; repairingSinceMs?: number;
};

function marker(): Record<string, Row> {
  return existsSync(markerPath()) ? JSON.parse(readFileSync(markerPath(), "utf-8")) : {};
}

const CODEX_ROW: Row = {
  id: "codex",
  stage: "install",
  reason: "The ChatGPT (Codex) plugin could not be installed. The device may be offline, or the package registry unreachable.",
  atMs: 1,
  disabled: true,
  spec: "@openclaw/codex@2026.9.3",
};
const DEEPSEEK_ROW: Row = {
  id: "deepseek",
  stage: "install",
  reason: "The DeepSeek provider plugin, which ClawBox AI runs on, could not be installed.",
  atMs: 2,
  disabled: true,
  spec: "clawhub:@openclaw/deepseek-provider@2026.9.3",
};

function cliError(stderr: string): Error {
  return Object.assign(new Error(`Command failed\n${stderr}`), { code: 1, stdout: "", stderr });
}

function pluginOfSpec(spec: string): string {
  const name = spec.replace(/^(clawhub|npm):/, "").replace(/@[^@/]+$/, "");
  return name.replace(/^@openclaw\//, "").replace(/-provider$/, "");
}

async function load() {
  vi.resetModules();
  ({ execFile } = (await import("child_process")) as unknown as { execFile: Mock });
  ({ runOpenclawConfigSet } = (await import("@/lib/openclaw-config")) as unknown as { runOpenclawConfigSet: Mock });
  const deepseek = (await import("@/lib/openclaw-deepseek-plugin")) as unknown as {
    installDeepseekProviderPlugin: Mock;
    installedOpenclawRelease: Mock;
  };
  installDeepseek = deepseek.installDeepseekProviderPlugin;
  // `promisify(execFile)` reads the custom symbol at MODULE LOAD, so it goes on
  // the mock before the runner is imported.
  (execFile as unknown as Record<symbol, unknown>)[Symbol.for("nodejs.util.promisify.custom")] =
    async (_cmd: string, args: string[]) => {
      box.execCalls.push(args);
      const [, verb, subject] = args;
      if (verb === "install") {
        const refusal = box.refuseInstall.get(subject);
        if (refusal) throw cliError(refusal);
        box.installed[pluginOfSpec(subject)] = subject;
        return { stdout: "Installed. Restart the gateway to load plugins.", stderr: "" };
      }
      if (verb === "enable") {
        const refusal = box.refuseEnable.get(subject);
        if (refusal) throw cliError(refusal);
        box.entries[subject] = true;
        return { stdout: "", stderr: "" };
      }
      if (verb === "inspect") {
        const on = box.entries[subject] === true && !!box.installed[subject];
        const activated = on && !box.inert.has(subject);
        return { stdout: JSON.stringify({ plugin: { id: subject, status: on ? "loaded" : "disabled", activated } }), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
  runOpenclawConfigSet.mockImplementation(async (args: string[]) => {
    box.configWrites.push(args);
    const match = /^plugins\.entries\["(.+)"\]\.enabled$/.exec(args[0]);
    if (!match) throw new Error(`unexpected config write ${args[0]}`);
    box.entries[match[1]] = args[1] === "true";
  });
  installDeepseek.mockImplementation(async (options: { force?: boolean } = {}) => {
    box.execCalls.push(["deepseek-installer", options.force ? "--force" : ""]);
    const refusal = box.refuseInstall.get("deepseek");
    if (refusal) return { installed: null, failures: [`clawhub:@openclaw/deepseek-provider@${RELEASE}: ${refusal}`] };
    box.installed.deepseek = `clawhub:@openclaw/deepseek-provider@${RELEASE}`;
    return { installed: `clawhub:@openclaw/deepseek-provider@${RELEASE}`, failures: [] };
  });
  return await import("@/lib/plugin-repair-after-update");
}

/** The updater's hooks, against the in-memory box. */
function hooks(overrides: {
  release?: string | null;
  /** What the restart's gateway pre-start does before the gateway is up. */
  onRestart?: (attempt: number) => Promise<void> | void;
  /** Make the gateway not come back on these restart attempts (1-based). */
  notReadyOn?: number[];
} = {}) {
  let restarts = 0;
  const release = vi.fn(async () => (overrides.release === undefined ? RELEASE : overrides.release));
  return {
    release,
    // As `withGatewayQuiesced` does it: masked and STOPPED, and the mask lifted
    // afterwards WITHOUT starting it again.
    quiesce: async <T>(operation: () => Promise<T>): Promise<T> => {
      box.events.push("quiesce");
      box.gatewayUp = false;
      try {
        return await operation();
      } finally {
        box.events.push("unquiesce");
      }
    },
    restartAndVerify: vi.fn(async () => {
      restarts += 1;
      box.events.push(`restart:${restarts}`);
      await overrides.onRestart?.(restarts);
      if (overrides.notReadyOn?.includes(restarts)) throw new Error("OpenClaw gateway still offline");
      box.gatewayUp = true;
    }),
    log: vi.fn(),
  };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "clawbox-after-update-"));
  previousRoot = process.env.CLAWBOX_ROOT;
  process.env.CLAWBOX_ROOT = dir;
  box = {
    entries: { codex: false, deepseek: false },
    installed: {},
    refuseInstall: new Map(),
    refuseEnable: new Map(),
    inert: new Set(),
    execCalls: [],
    configWrites: [],
    events: [],
    gatewayUp: true,
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.CLAWBOX_ROOT;
  else process.env.CLAWBOX_ROOT = previousRoot;
});

describe("after a core update — the rows an older core left", () => {
  it("repairs ChatGPT and ClawBox AI on the new core, and clears them only after the gateway came back", async () => {
    writeMarker({ codex: CODEX_ROW, deepseek: DEEPSEEK_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    const h = hooks();
    // While it runs, the rows say so — and the retry is already spent.
    let seenDuringRepair: Record<string, Row> = {};
    const inner = h.quiesce;
    h.quiesce = async (operation) => {
      seenDuringRepair = marker();
      return inner(operation);
    };

    const result = await retryPluginRepairsAfterCoreUpdate(h);

    expect(result).toEqual({ release: RELEASE, repaired: ["codex", "deepseek"], failed: [] });
    // The package built for the core on the box, not the one the row named.
    expect(box.execCalls).toContainEqual([
      "plugins", "install", "npm:@openclaw/codex@2026.9.4", "--force", "--accept-capabilities",
    ]);
    expect(box.execCalls).toContainEqual(["deepseek-installer", "--force"]);
    expect(box.entries).toEqual({ codex: true, deepseek: true });
    expect(marker()).toEqual({});
    expect(seenDuringRepair.codex.repairingSinceMs).toEqual(expect.any(Number));
    expect(seenDuringRepair.codex.retriedCore).toBe(RELEASE);
    expect(seenDuringRepair.deepseek.retriedCore).toBe(RELEASE);
    // Installed with the gateway stopped, THEN restarted and proved.
    expect(box.events).toEqual(["quiesce", "unquiesce", "restart:1"]);
    expect(box.gatewayUp).toBe(true);
  });

  it("writes nothing to openclaw.json but the two entries' enabled bits — never the credentials or the provider choice", async () => {
    writeMarker({ codex: CODEX_ROW, deepseek: DEEPSEEK_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();

    await retryPluginRepairsAfterCoreUpdate(hooks());

    expect(box.configWrites.map((args) => args[0]).sort()).toEqual([
      'plugins.entries["codex"].enabled',
      'plugins.entries["deepseek"].enabled',
    ]);
  });

  it("is a no-op the second time: a resumed update does nothing twice", async () => {
    writeMarker({ codex: CODEX_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    await retryPluginRepairsAfterCoreUpdate(hooks());
    box.execCalls = [];

    const h = hooks();
    const again = await retryPluginRepairsAfterCoreUpdate(h);

    expect(again.repaired).toEqual([]);
    expect(box.execCalls).toEqual([]);
    // A healthy box pays one file read: not even the release is asked.
    expect(h.release).not.toHaveBeenCalled();
    expect(h.restartAndVerify).not.toHaveBeenCalled();
  });

  it("re-files a failure with the core's own words, switched off, and does not retry it again on this core", async () => {
    writeMarker({ codex: CODEX_ROW });
    box.refuseInstall.set("npm:@openclaw/codex@2026.9.4", "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@openclaw%2fcodex");
    const { retryPluginRepairsAfterCoreUpdate } = await load();

    const result = await retryPluginRepairsAfterCoreUpdate(hooks());

    expect(result).toEqual({ release: RELEASE, repaired: [], failed: ["codex"] });
    const row = marker().codex;
    expect(row.disabled).toBe(true);
    expect(row.retriedCore).toBe(RELEASE);
    expect(row.repairingSinceMs).toBeUndefined();
    expect(row.spec).toBe("npm:@openclaw/codex@2026.9.4");
    expect(row.reason).toBe(
      "The ChatGPT (Codex) plugin was retried after the OpenClaw 2026.9.4 update and could not be reinstalled, "
      + "so it stays switched off. openclaw plugins install exited 1: "
      + "npm error 404 Not Found - GET https://registry.npmjs.org/@openclaw%2fcodex",
    );
    expect(box.entries.codex).toBe(false);

    // BOUNDED: the same core does not buy it a second attempt…
    box.execCalls = [];
    const h = hooks();
    await retryPluginRepairsAfterCoreUpdate(h);
    expect(box.execCalls).toEqual([]);
    expect(h.restartAndVerify).not.toHaveBeenCalled();

    // …and the next core does.
    box.refuseInstall.clear();
    const next = await retryPluginRepairsAfterCoreUpdate(hooks({ release: "2026.9.5" }));
    expect(next.repaired).toEqual(["codex"]);
    expect(box.execCalls[0]).toEqual([
      "plugins", "install", "npm:@openclaw/codex@2026.9.5", "--force", "--accept-capabilities",
    ]);
  });

  it("does not claim a plugin the runtime will not activate, and puts it back off", async () => {
    writeMarker({ deepseek: DEEPSEEK_ROW });
    box.inert.add("deepseek");
    const { retryPluginRepairsAfterCoreUpdate } = await load();

    const h = hooks();
    const result = await retryPluginRepairsAfterCoreUpdate(h);

    expect(result.failed).toEqual(["deepseek"]);
    expect(box.entries.deepseek).toBe(false);
    expect(marker().deepseek.reason).toContain("was reinstalled but the core does not report it loaded");
    // Nothing to load — but the quiesce stopped the gateway, so it is brought
    // back up, without the plugin.
    expect(h.restartAndVerify).toHaveBeenCalledTimes(1);
    expect(box.gatewayUp).toBe(true);
  });

  it("never leaves the gateway stopped when every retry failed", async () => {
    // The updater's quiesce stops the gateway and lifts the mask without
    // starting it; an early return here ended the update with no gateway.
    writeMarker({ codex: CODEX_ROW, deepseek: DEEPSEEK_ROW });
    box.refuseInstall.set("npm:@openclaw/codex@2026.9.4", "npm error code ETIMEDOUT");
    box.refuseInstall.set("deepseek", "clawhub registry answered 503");
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    const h = hooks();

    const result = await retryPluginRepairsAfterCoreUpdate(h);

    expect(result.failed).toEqual(["codex", "deepseek"]);
    expect(box.events).toEqual(["quiesce", "unquiesce", "restart:1"]);
    expect(box.gatewayUp).toBe(true);
    expect(box.entries).toEqual({ codex: false, deepseek: false });
  });

  it("puts the plugins back off when the gateway does not come back with them, and says so", async () => {
    writeMarker({ codex: CODEX_ROW, deepseek: DEEPSEEK_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    const h = hooks({ notReadyOn: [1] });

    const result = await retryPluginRepairsAfterCoreUpdate(h);

    expect(result.repaired).toEqual([]);
    expect(result.failed.sort()).toEqual(["codex", "deepseek"]);
    expect(box.entries).toEqual({ codex: false, deepseek: false });
    for (const row of Object.values(marker())) {
      expect(row.disabled).toBe(true);
      expect(row.retriedCore).toBe(RELEASE);
      expect(row.reason).toContain("the gateway did not report ready with it switched on, so it was switched off again");
    }
    // …and the gateway is brought back WITHOUT them, as the update found it.
    expect(box.events).toEqual(["quiesce", "unquiesce", "restart:1", "quiesce", "unquiesce", "restart:2"]);
  });

  it("still switches the plugins off and says why when the gateway cannot even be quiesced for the rollback", async () => {
    writeMarker({ codex: CODEX_ROW, deepseek: DEEPSEEK_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    const h = hooks({ notReadyOn: [1] });
    const inner = h.quiesce;
    let quiesces = 0;
    h.quiesce = async (operation) => {
      quiesces += 1;
      // The first quiesce runs the installs; the second — the rollback — finds
      // a gateway restart-looping over the plugin it just loaded and gives up.
      if (quiesces === 2) throw new Error("gateway pre-start did not finish in 90 s");
      return inner(operation);
    };

    const result = await retryPluginRepairsAfterCoreUpdate(h);

    expect(result.repaired).toEqual([]);
    expect(result.failed.sort()).toEqual(["codex", "deepseek"]);
    expect(box.entries).toEqual({ codex: false, deepseek: false });
    for (const row of Object.values(marker())) {
      expect(row.disabled).toBe(true);
      expect(row.repairingSinceMs).toBeUndefined();
      expect(row.reason).toContain("so it was switched off again");
    }
    expect(h.restartAndVerify).toHaveBeenCalledTimes(2);
    expect(h.log).toHaveBeenCalledWith(expect.stringContaining("switching them off anyway"));
  });

  it("leaves a row an owner's Retry claimed after the read to that Retry", async () => {
    writeMarker({ codex: CODEX_ROW, deepseek: DEEPSEEK_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    const { claimPluginRepair } = await import("@/lib/plugin-repair");
    const h = hooks();
    // The press lands while the updater asks the core its release: after the
    // rows were read idle, before the updater's own claim.
    h.release = vi.fn(async () => {
      expect(await claimPluginRepair("codex")).toBe("claimed");
      return RELEASE;
    });

    const result = await retryPluginRepairsAfterCoreUpdate(h);

    expect(result).toEqual({ release: RELEASE, repaired: ["deepseek"], failed: [] });
    expect(box.execCalls.flat()).not.toContain("npm:@openclaw/codex@2026.9.4");
    // The Retry's stamp stands, and this core's retry was not spent on its row.
    expect(marker().codex.repairingSinceMs).toEqual(expect.any(Number));
    expect(marker().codex.retriedCore).toBeUndefined();
  });

  it("leaves a row the restart's own boot script filed again as that boot filed it", async () => {
    writeMarker({ codex: CODEX_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    const { recordPluginRepair } = await import("@/lib/plugin-repair");
    const h = hooks({
      onRestart: async () => {
        // The pre-start asked the core itself, got no, switched it off again.
        box.entries.codex = false;
        await recordPluginRepair({
          id: "codex", stage: "consent", disabled: true, spec: "@openclaw/codex@2026.9.4",
          reason: "The ChatGPT (Codex) plugin is installed but its capabilities could not be accepted.",
        });
      },
    });

    const result = await retryPluginRepairsAfterCoreUpdate(h);

    expect(result).toEqual({ release: RELEASE, repaired: [], failed: ["codex"] });
    const row = marker().codex;
    expect(row.reason).toContain("capabilities could not be accepted");
    // Still spent on this core, whoever wrote the row last.
    expect(row.retriedCore).toBe(RELEASE);
  });

  it("counts a row the restart's boot script cleared itself as repaired", async () => {
    writeMarker({ codex: CODEX_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    const { clearPluginRepair } = await import("@/lib/plugin-repair");

    const result = await retryPluginRepairsAfterCoreUpdate(hooks({ onRestart: async () => { await clearPluginRepair("codex"); } }));

    expect(result.repaired).toEqual(["codex"]);
    expect(marker()).toEqual({});
  });

  it("repairs a consent row whose payload the core bump stranded as the install it is", async () => {
    writeMarker({ codex: { ...CODEX_ROW, stage: "consent" } });
    box.refuseEnable.set("codex", "Plugin not found: codex");
    const { retryPluginRepairsAfterCoreUpdate } = await load();

    const result = await retryPluginRepairsAfterCoreUpdate(hooks());

    expect(result.repaired).toEqual(["codex"]);
    expect(box.execCalls.map((args) => args.slice(0, 3).join(" "))).toEqual([
      "plugins enable codex",
      "plugins install npm:@openclaw/codex@2026.9.4",
      "plugins inspect codex",
    ]);
  });

  it("installs Codex at the core's own pin for a row filed before rows carried a spec", async () => {
    writeMarker({ codex: { ...CODEX_ROW, spec: "" } });
    const { retryPluginRepairsAfterCoreUpdate } = await load();

    expect((await retryPluginRepairsAfterCoreUpdate(hooks())).repaired).toEqual(["codex"]);
    expect(box.execCalls[0]).toEqual([
      "plugins", "install", "npm:@openclaw/codex@2026.9.4", "--force", "--accept-capabilities",
    ]);
  });

  it("leaves alone what the owner switched off, the channels, and plugins nobody on the box chose", async () => {
    writeMarker({
      codex: { ...CODEX_ROW, disabled: false },
      discord: { ...CODEX_ROW, id: "discord", spec: "@openclaw/discord@2026.9.3" },
      byteplus: { ...CODEX_ROW, id: "byteplus", stage: "not-installed", spec: "@openclaw/byteplus-provider" },
      deepseek: { ...DEEPSEEK_ROW, stage: "not-installed" },
    });
    const before = marker();
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    const h = hooks();

    const result = await retryPluginRepairsAfterCoreUpdate(h);

    expect(result.repaired).toEqual([]);
    expect(box.execCalls).toEqual([]);
    expect(h.release).not.toHaveBeenCalled();
    expect(marker()).toEqual(before);
  });

  it("leaves a row another repair is already running alone", async () => {
    writeMarker({ codex: { ...CODEX_ROW, repairingSinceMs: Date.now() - 5_000 } });
    const { retryPluginRepairsAfterCoreUpdate } = await load();

    await retryPluginRepairsAfterCoreUpdate(hooks());

    expect(box.execCalls).toEqual([]);
  });

  it("stands down, and says so, when the installed release cannot be read", async () => {
    writeMarker({ codex: CODEX_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    const h = hooks({ release: null });

    const result = await retryPluginRepairsAfterCoreUpdate(h);

    expect(result).toEqual({ release: null, repaired: [], failed: [] });
    expect(box.execCalls).toEqual([]);
    expect(marker().codex).toEqual(CODEX_ROW);
    expect(h.log).toHaveBeenCalledWith(expect.stringContaining("left to the Retry in Settings"));
  });

  it("stops saying 'Repairing…' when the gateway could not be quiesced at all", async () => {
    writeMarker({ codex: CODEX_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    const h = hooks();
    h.quiesce = async () => { throw new Error("could not mask the gateway"); };

    await expect(retryPluginRepairsAfterCoreUpdate(h)).rejects.toThrow("could not mask the gateway");
    expect(marker().codex.repairingSinceMs).toBeUndefined();
    expect(box.execCalls).toEqual([]);
  });

  // TASK-1198. The stamp is what turns the owner's Retry into a 409, and a
  // stamp nothing ends holds that 409 for 20 minutes. These are the throws
  // that used to carry a stamp out with them: the rows had been ATTEMPTED, so
  // the "never attempted" clean-up passed them by, and nothing after it ran.
  it("stops saying 'Repairing…' on rows it attempted when the quiesce throws on the way out", async () => {
    writeMarker({ codex: CODEX_ROW, deepseek: DEEPSEEK_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    const h = hooks();
    const inner = h.quiesce;
    h.quiesce = async (operation) => {
      await inner(operation);
      throw new Error("could not lift the gateway mask");
    };

    await expect(retryPluginRepairsAfterCoreUpdate(h)).rejects.toThrow("could not lift the gateway mask");
    // Both were installed before the throw…
    expect(box.execCalls).toContainEqual(["deepseek-installer", "--force"]);
    // …and neither row is left "Repairing…" for the Retry to refuse over. The
    // after-update retry stays spent: this core does not get to run it twice.
    for (const row of [marker().codex, marker().deepseek]) {
      expect(row.repairingSinceMs).toBeUndefined();
      expect(row.retriedCore).toBe(RELEASE);
    }
    const { claimPluginRepair } = await import("@/lib/plugin-repair");
    expect(await claimPluginRepair("codex")).toBe("claimed");
  });

  it("stops saying 'Repairing…' on every row when an installer throws mid-loop", async () => {
    writeMarker({ codex: CODEX_ROW, deepseek: DEEPSEEK_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    installDeepseek.mockRejectedValue(new Error("ENOSPC: no space left on device"));

    await expect(retryPluginRepairsAfterCoreUpdate(hooks())).rejects.toThrow("ENOSPC");
    expect(marker().codex.repairingSinceMs).toBeUndefined();
    expect(marker().deepseek.repairingSinceMs).toBeUndefined();
  });

  // GitHub #1269: the stop this retry makes waits for running agent work — up
  // to 20 minutes with the drain. That wait comes BEFORE the claim: inside the
  // quiesce it outlasted the claim's stamp with the retry already spent.
  it("waits out agent work before it claims the rows, and stops the gateway right after", async () => {
    writeMarker({ codex: CODEX_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    let seenWhileHeld: Record<string, Row> = {};
    const holdStop = async <T>(run: () => Promise<T>): Promise<T> => {
      box.events.push("hold");
      seenWhileHeld = marker();
      return run();
    };

    const result = await retryPluginRepairsAfterCoreUpdate({ ...hooks(), holdStop });

    expect(result.repaired).toEqual(["codex"]);
    expect(seenWhileHeld.codex).toEqual(CODEX_ROW);
    expect(box.events).toEqual(["hold", "quiesce", "unquiesce", "restart:1"]);
  });

  it("leaves the rows unclaimed and their retry unspent when the wait itself fails", async () => {
    writeMarker({ codex: CODEX_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    const holdStop = async <T>(): Promise<T> => { throw new Error("gateway call failed"); };

    await expect(retryPluginRepairsAfterCoreUpdate({ ...hooks(), holdStop })).rejects.toThrow("gateway call failed");
    expect(marker().codex).toEqual(CODEX_ROW);
    expect(box.events).toEqual([]);
  });

  // CodeRabbit on #1645: a Settings Retry that fails during the wait re-files
  // the row (new atMs, spec, stage). The rows read before the wait are stale.
  it("leaves a row re-filed during the wait to its new filer: no retry of the old one, no failure", async () => {
    writeMarker({ codex: CODEX_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    const refiled: Row = { ...CODEX_ROW, stage: "consent", spec: "npm:@openclaw/codex@2026.9.4", atMs: 50 };
    const holdStop = async <T>(run: () => Promise<T>): Promise<T> => {
      writeMarker({ codex: refiled });
      return run();
    };

    const result = await retryPluginRepairsAfterCoreUpdate({ ...hooks(), holdStop });

    expect(result).toEqual({ release: RELEASE, repaired: [], failed: [] });
    expect(box.execCalls).toEqual([]);
    expect(box.events).toEqual([]);
    expect(marker().codex).toEqual(refiled);
  });

  it("never waits on a box with no row due", async () => {
    const holdStop = async <T>(run: () => Promise<T>): Promise<T> => {
      box.events.push("hold");
      return run();
    };
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    // Nothing filed at all, then a row this core has already retried.
    await retryPluginRepairsAfterCoreUpdate({ ...hooks(), holdStop });
    writeMarker({ codex: { ...CODEX_ROW, retriedCore: RELEASE } });
    await retryPluginRepairsAfterCoreUpdate({ ...hooks(), holdStop });

    // Not even the hold: that is where the wait is.
    expect(box.events).toEqual([]);
  });
});

describe("after a core update — ClawBox AI on a core ClawHub has no build for (TASK-1302)", () => {
  it("repairs it from npm and clears the row once the gateway came back", async () => {
    writeMarker({ deepseek: DEEPSEEK_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    installDeepseek.mockImplementation(async () => {
      box.installed.deepseek = `npm:@openclaw/deepseek-provider@${RELEASE}`;
      return {
        installed: `npm:@openclaw/deepseek-provider@${RELEASE}`,
        failures: [`clawhub:@openclaw/deepseek-provider@${RELEASE}: Version not found on ClawHub: @openclaw/deepseek-provider@${RELEASE}.`],
      };
    });

    const result = await retryPluginRepairsAfterCoreUpdate(hooks());

    expect(result).toEqual({ release: RELEASE, repaired: ["deepseek"], failed: [] });
    expect(box.entries.deepseek).toBe(true);
    expect(marker()).toEqual({});
  });

  it("re-files the refusal of the LAST registry asked, not the first", async () => {
    writeMarker({ deepseek: DEEPSEEK_ROW });
    const { retryPluginRepairsAfterCoreUpdate } = await load();
    installDeepseek.mockResolvedValue({
      installed: null,
      failures: [
        `clawhub:@openclaw/deepseek-provider@${RELEASE}: Version not found on ClawHub: @openclaw/deepseek-provider@${RELEASE}.`,
        `npm:@openclaw/deepseek-provider@${RELEASE}: npm error code ENOTFOUND`,
        `clawhub:@openclaw/deepseek-provider: Plugin "@openclaw/deepseek-provider" requires plugin API >=2026.9.6, `
          + `but this OpenClaw runtime exposes ${RELEASE}.`,
      ],
    });

    const result = await retryPluginRepairsAfterCoreUpdate(hooks());

    expect(result.failed).toEqual(["deepseek"]);
    const row = marker().deepseek;
    expect(row.reason).toContain(
      `openclaw plugins install failed: Plugin "@openclaw/deepseek-provider" requires plugin API >=2026.9.6, but this OpenClaw runtime exposes ${RELEASE}.`,
    );
    expect(row.reason).not.toContain("Version not found");
    expect(row.disabled).toBe(true);
    expect(box.entries.deepseek).toBe(false);
  });
});

