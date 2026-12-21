/**
 * @vitest-environment node
 *
 * TASK-3117: scripts/trial/clone-firstboot.sh `--wipe` (build-image.sh's
 * snapshot cleanup, and the cleanup a clone's first boot runs) fails when a
 * required removal fails, so no clone is recorded as cleaned with its
 * per-machine data still on it. Runs the real script in a sandbox home:
 * `runuser` runs the command as the test's own user, `rm` refuses the paths
 * named in FAIL_ON (and removes the rest), as a file it may not unlink would.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { testEnv } from "@/tests/helpers/env";

// Starts a real bash: see src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const NL = String.fromCharCode(10);
const SCRIPT = readFileSync(path.join(process.cwd(), "scripts", "trial", "clone-firstboot.sh"), "utf-8");

let dir: string;
let home: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "trial-firstboot-"));
  home = path.join(dir, "home");
  fs.mkdirSync(path.join(dir, "bin"));
  const stub = (name: string, body: string) => {
    fs.writeFileSync(path.join(dir, "bin", name), `#!/bin/bash${NL}${body}${NL}`);
    fs.chmodSync(path.join(dir, "bin", name), 0o755);
  };
  // runuser -u <user> -- <command...>
  stub("runuser", 'shift 3; exec "$@"');
  stub("rm", [
    "s=0; args=()",
    'for a in "$@"; do if [ -n "$FAIL_ON" ] && [[ "$a" == *"$FAIL_ON"* ]]; then s=1; else args+=("$a"); fi; done',
    '/bin/rm "${args[@]}" || s=$?',
    "exit $s",
  ].join(NL));
  for (const f of [
    "clawbox/data/.session-secret",
    "clawbox/data/.mcp-run-token",
    // Left by an interrupted atomic write (mcp-token.ts ensureMcpRunTokenFile).
    "clawbox/data/.mcp-run-token.4242.a1b2c3d4e5f6",
    "clawbox/data/.mcp-run-token.77.0f0f0f0f0f0f",
    ".openclaw/client/credentials.sqlite",
    ".openclaw/state/openclaw.sqlite",
    ".clawbox-vault/key",
    ".config/google-chrome/Crash Reports/settings.dat",
    ".cache/clawbox/browser.env",
  ]) {
    fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true });
    fs.writeFileSync(path.join(home, f), "x");
  }
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function wipe(failOn = ""): { status: number; out: string } {
  const script = path.join(dir, "clone-firstboot.sh");
  fs.writeFileSync(script, SCRIPT
    .replace("CLAWBOX_USER=clawbox", `CLAWBOX_USER=${JSON.stringify(os.userInfo().username)}`)
    .replace("CLAWBOX_HOME=/home/clawbox", `CLAWBOX_HOME=${JSON.stringify(home)}`)
    .replace("IDENTITY_FILE=/var/lib/clawbox/trial-clone-identity", `IDENTITY_FILE=${JSON.stringify(path.join(dir, "identity"))}`));
  const r = spawnSync("bash", [script, "--wipe"], {
    encoding: "utf-8",
    env: testEnv({ PATH: `${path.join(dir, "bin")}:${process.env.PATH ?? ""}`, FAIL_ON: failOn }),
  });
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

const exists = (f: string) => fs.existsSync(path.join(home, f));

describe("clone-firstboot.sh --wipe (TASK-3117)", () => {
  it("removes the per-machine data and succeeds", () => {
    const r = wipe();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("per-machine secrets removed for the snapshot");
    for (const f of ["clawbox/data/.session-secret", ".openclaw/client/credentials.sqlite", ".openclaw/state/openclaw.sqlite", ".clawbox-vault"]) {
      expect(exists(f), f).toBe(false);
    }
    // The run token, and the temp files an interrupted write of it left (TASK-3780).
    expect(fs.readdirSync(path.join(home, "clawbox/data")).filter((f) => f.startsWith(".mcp-run-token"))).toEqual([]);
  });

  it("removes Google Chrome's own config directory and keeps the browser the image selected (TASK-3481)", () => {
    expect(wipe().status).toBe(0);
    expect(exists(".config/google-chrome")).toBe(false);
    expect(exists(".cache/clawbox/browser.env")).toBe(true);
  });

  it("fails when the credential store cannot be removed beside its state database, and a retry finishes it", () => {
    const failed = wipe("credentials.sqlite");
    expect(failed.status).not.toBe(0);
    expect(failed.out).toContain("ERROR: per-machine data was not removed");
    expect(failed.out).not.toContain("per-machine secrets removed for the snapshot");
    // The mismatched pair is left as found: the state database gone, its credential store not.
    expect(exists(".openclaw/state/openclaw.sqlite")).toBe(false);
    expect(exists(".openclaw/client/credentials.sqlite")).toBe(true);

    // Writes recover: the retry removes what is left, and what is already gone is no failure.
    const retried = wipe();
    expect(retried.status, retried.out).toBe(0);
    expect(exists(".openclaw/client/credentials.sqlite")).toBe(false);
  });

  it("fails when a ClawBox secret or the vault key cannot be removed", () => {
    expect(wipe(".session-secret").status).not.toBe(0);
    expect(wipe(".clawbox-vault").status).not.toBe(0);
    expect(wipe().status).toBe(0);
  });
});
