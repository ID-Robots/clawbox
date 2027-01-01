import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

import { testEnv } from "@/tests/helpers/env";

// Starts a real process (bash / python3): vitest's 5 s test default is not
// enough on a loaded CI runner. See src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// What scripts/register-mcp.sh does for the on-device model on a Hermes box, at
// every web-server start: it installs and enables the clawbox_local_lean plugin
// (llm_request / llm_execution middleware: the lean prompt and tools for the
// box's own llama.cpp model).
//
// Same sandbox as register-mcp-email-hook.test.ts: a temporary HOME, a stub
// `hermes` and a fake bun, so nothing here reaches a real Hermes.

const REPO = path.resolve(__dirname, "../../..");
const SCRIPT = path.join(REPO, "scripts", "register-mcp.sh");
const LEAN = "clawbox_local_lean";

function have(bin: string, args: string[]): boolean {
  return spawnSync(bin, args, { stdio: "ignore" }).status === 0;
}

const CAN_RUN =
  process.platform !== "win32"
  && have("bash", ["-c", "true"])
  && have("python3", ["-c", "import yaml"]);
const d = CAN_RUN ? describe : describe.skip;

let home: string;
let configPath: string;
let pluginsDir: string;

function run(bin = "") {
  const hermesBin = path.join(home, "fake-hermes");
  const r = spawnSync("bash", [SCRIPT], {
    encoding: "utf-8",
    env: testEnv({
      PATH: bin + (process.env.PATH ?? ""),
      HOME: home,
      CLAWBOX_ROOT: REPO,
      HERMES_CONFIG: configPath,
      HERMES_BIN: hermesBin,
      BUN_BIN: path.join(home, "fake-bun"),
      CLAWBOX_EDITION_FILE: path.join(home, "edition.env"),
    }),
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function readConfig(): Record<string, unknown> {
  const out = execFileSync(
    "python3",
    ["-c", "import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1])) or {}))", configPath],
    { encoding: "utf-8" },
  );
  return JSON.parse(out);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-lean-home-"));
  configPath = path.join(home, ".hermes", "config.yaml");
  pluginsDir = path.join(home, ".hermes", "plugins");
  fs.mkdirSync(path.join(home, ".hermes"), { recursive: true });
  fs.writeFileSync(path.join(home, "edition.env"), "CLAWBOX_EDITION=hermes\n");
  fs.writeFileSync(path.join(home, "fake-bun"), "#!/bin/sh\nexit 0\n");
  fs.chmodSync(path.join(home, "fake-bun"), 0o755);
  fs.writeFileSync(path.join(home, "fake-hermes"), "#!/usr/bin/env bash\nexit 0\n");
  fs.chmodSync(path.join(home, "fake-hermes"), 0o755);
  fs.writeFileSync(configPath, "model:\n  default: deepseek-v4-flash\n  provider: clawai\n");
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

d("register-mcp.sh — the lean-mode plugin", () => {
  it("installs the shipped plugin, all of it, and enables it beside the others", () => {
    fs.writeFileSync(configPath, "plugins:\n  enabled:\n    - clawai\n");
    const r = run();
    expect(r.status).toBe(0);
    const dir = path.join(pluginsDir, LEAN);
    expect(fs.readdirSync(dir).sort()).toEqual(["__init__.py", "clawbox-apps-rule.json", "local_lean.py", "plugin.yaml"]);
    for (const file of ["__init__.py", "local_lean.py", "plugin.yaml"]) {
      expect(fs.readFileSync(path.join(dir, file), "utf-8"))
        .toBe(fs.readFileSync(path.join(REPO, "scripts/hermes-plugins", LEAN, file), "utf-8"));
    }
    expect(fs.readFileSync(path.join(dir, "clawbox-apps-rule.json"), "utf-8"))
      .toBe(fs.readFileSync(path.join(REPO, "config/clawbox-apps-rule.json"), "utf-8"));
    const enabled = (readConfig().plugins as { enabled: string[] }).enabled;
    expect(enabled[0]).toBe("clawai");
    expect(enabled).toContain(LEAN);
    expect(r.stdout).toContain(`enabled the ${LEAN} plugin`);
  });

  it("drops stale bytecode, and changes nothing on a second run", () => {
    run();
    const cache = path.join(pluginsDir, LEAN, "__pycache__");
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(cache, "local_lean.cpython-311.pyc"), "stale");
    const before = fs.readFileSync(configPath, "utf-8");
    const r = run();
    expect(fs.existsSync(cache)).toBe(false);
    expect(fs.readFileSync(configPath, "utf-8")).toBe(before);
    expect(r.stdout).toContain("already current");
  });

  it("removes a copy that died half-way rather than leaving Hermes to import it", () => {
    run();
    const target = path.join(pluginsDir, LEAN, "local_lean.py");
    fs.rmSync(target);
    fs.mkdirSync(target);
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`could not install the ${LEAN} plugin`);
    expect(fs.existsSync(path.join(pluginsDir, LEAN))).toBe(false);
  });
});

// The staff guard (scripts/hermes-plugins/clawbox_staff_guard, TASK-2444):
// installed by the same boot with the policy table and the chat's staging
// directory recorded beside it, and enabled after the lean plugin.
d("register-mcp.sh — the staff guard", () => {
  const STAFF = "clawbox_staff_guard";

  it("keeps the guard of the last start when the new one cannot be copied (TASK-4226)", () => {
    run();
    const dir = path.join(pluginsDir, STAFF);
    const files = () => Object.fromEntries(fs.readdirSync(dir).map((file) => [file, fs.readFileSync(path.join(dir, file), "utf-8")]));
    const before = files();
    // A full disk: cp writes a part of a file, and fails.
    const bin = path.join(home, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "cp"), `#!/bin/bash\n[[ "\${!#}" == *${STAFF}* ]] || exec /bin/cp "$@"\necho half > "\${!#}/contact_tools.py"\nexit 1\n`, { mode: 0o755 });
    const r = run(`${bin}:`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`could not install the ${STAFF} plugin`);
    expect(files()).toEqual(before);
    expect(fs.readdirSync(path.dirname(pluginsDir)).filter((name) => name.includes(STAFF))).toEqual([]);
    expect((readConfig().plugins as { enabled: string[] }).enabled).toContain(STAFF);
  });

  it("installs the plugin, the policy table and where the attachments are staged, and enables it", () => {
    fs.writeFileSync(configPath, "plugins:\n  enabled:\n    - clawai\n");
    const r = run();
    expect(r.status).toBe(0);
    const dir = path.join(pluginsDir, STAFF);
    expect(fs.readdirSync(dir).sort()).toEqual(["__init__.py", "clawbox-paths.json", "contact-tools.json", "contact_tools.py", "org-staff-policy.json", "plugin.yaml", "staff_guard.py"]);
    expect(fs.readFileSync(path.join(dir, "org-staff-policy.json"), "utf-8")).toBe(fs.readFileSync(path.join(REPO, "config/org-staff-policy.json"), "utf-8"));
    expect(JSON.parse(fs.readFileSync(path.join(dir, "clawbox-paths.json"), "utf-8"))).toEqual({ attachments: path.join(REPO, "data/chat-media/chat-attachments"), mediaOwners: path.join(REPO, "data/chat-media-owners.json"), contacts: path.join(REPO, "data/hermes-contacts.json") });
    const enabled = (readConfig().plugins as { enabled: string[] }).enabled;
    expect(enabled).toEqual(["clawai", "clawbox_email_directives", LEAN, STAFF, "clawbox_spend_cap"]);
    expect(r.stdout).toContain(`enabled the ${STAFF} plugin`);
  });

  it("keeps the time of a guard that did not change, and not of one an older ClawBox wrote over (TASK-4226)", () => {
    const init = path.join(pluginsDir, STAFF, "__init__.py");
    const old = new Date("2026-12-01T00:00:00Z");
    expect(run().status).toBe(0);
    const ours = fs.readFileSync(init, "utf-8");
    fs.utimesSync(init, old, old);
    expect(run().status).toBe(0);
    expect(fs.statSync(init).mtimeMs).toBe(old.getTime());
    fs.writeFileSync(init, "# an older one\n");
    fs.utimesSync(init, old, old);
    expect(run().status).toBe(0);
    expect(fs.readFileSync(init, "utf-8")).toBe(ours);
    expect(fs.statSync(init).mtimeMs).toBeGreaterThan(old.getTime());
  });
});

// The spend-cap gate (scripts/hermes-plugins/clawbox_spend_cap, TASK-3706):
// installed by the same boot with where ClawBox keeps the caps and the bearer
// recorded beside it, and enabled after the staff guard.
d("register-mcp.sh — the spend-cap gate", () => {
  const SPEND = "clawbox_spend_cap";

  it("installs the plugin with ClawBox's paths beside it, and enables it", () => {
    fs.writeFileSync(configPath, "plugins:\n  enabled:\n    - clawai\n");
    const r = run();
    expect(r.status).toBe(0);
    const dir = path.join(pluginsDir, SPEND);
    expect(fs.readdirSync(dir).sort()).toEqual(["__init__.py", "clawbox-paths.json", "plugin.yaml", "spend_cap.py"]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "clawbox-paths.json"), "utf-8"))).toEqual({
      caps: path.join(REPO, "data/agent-spend-caps.json"),
      token: path.join(REPO, "data/.mcp-token"),
      apiBase: expect.stringMatching(/^http:\/\//),
    });
    expect((readConfig().plugins as { enabled: string[] }).enabled.at(-1)).toBe(SPEND);
    expect(r.stdout).toContain(`enabled the ${SPEND} plugin`);
  });
});

