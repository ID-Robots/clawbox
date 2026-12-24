import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import * as childProcess from "child_process";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

// The comment cases run the job's own script, which runs the real redactor
// (node) once each: more than vitest's 5 s default under load. See
// src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * The cloud VM leg of .github/workflows/nano-hardware-tests.yml (TASK-3414):
 * `On-device tests (cloud VM)` makes a Hetzner Cloud server for the run,
 * installs the commit under test on it in cloud-VM mode, runs the on-device
 * suite through scripts/nano-tests/vm-ci.sh and deletes the server again.
 *
 * Nothing here can run that job — it needs the cloud and a secret — so these
 * pin, as text, the properties that cost money or leak something when they
 * slip: the trigger, the hosted runner, the gated secret, the one-at-a-time
 * group, the time limits, the labels, the always() delete, the masked address
 * and the comment. As in ci-workflows.test.ts the file is cut into jobs and
 * steps rather than matched whole (a step's doc comment quoting a command once
 * kept a check green with the step deleted), and the job's `if:` and the
 * comment's script are executed rather than read.
 */

const REPO = path.resolve(__dirname, "../../..");
const yml = fs.readFileSync(path.join(REPO, ".github/workflows/nano-hardware-tests.yml"), "utf-8");

/** Every job by key, bounded by the next two-space key after `jobs:`. */
function jobsOf(text: string): Map<string, string> {
  const jobsAt = text.indexOf("\njobs:\n");
  expect(jobsAt).toBeGreaterThan(-1);
  const headers = [...text.slice(jobsAt).matchAll(/^ {2}([\w-]+):$/gm)];
  return new Map(headers.map((h, i) => [h[1], text.slice(
    jobsAt + h.index!,
    headers[i + 1] ? jobsAt + headers[i + 1].index! : text.length,
  )]));
}
const noComments = (text: string) => text.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");

const jobs = jobsOf(yml);
const job = (key: string) => {
  const text = jobs.get(key);
  expect(text, `no \`${key}\` job`).toBeDefined();
  return noComments(text!);
};
const header = (key: string) => job(key).slice(0, job(key).indexOf("\n    steps:\n"));

type Step = { name: string; id: string; if: string; timeout: number | null; text: string };
function stepsOf(key: string): Step[] {
  return job(key).slice(job(key).indexOf("\n    steps:\n")).split(/^ {6}- (?=name:|uses:)/m).slice(1).map((text) => ({
    name: /^name: (.*)$/m.exec(text)?.[1] ?? text.split("\n")[0],
    id: /^ {8}id: (.*)$/m.exec(text)?.[1] ?? "",
    if: /^ {8}if: (.*)$/m.exec(text)?.[1] ?? "",
    timeout: Number(/^ {8}timeout-minutes: (\d+)$/m.exec(text)?.[1] ?? NaN) || null,
    text,
  }));
}
const VM = "nano-vm-tests";
const steps = stepsOf(VM);
const step = (id: string) => {
  const s = steps.find((x) => x.id === id);
  expect(s, `the cloud VM job has no step with id ${id}`).toBeDefined();
  return s!;
};

/** A step's `run: |` script as GitHub hands it to bash: dedented, its comments kept. */
function runScript(id: string): string {
  const raw = jobs.get(VM)!.split(/^ {6}- (?=name:|uses:)/m).find((t) => new RegExp(`^ {8}id: ${id}$`, "m").test(t));
  expect(raw, `the cloud VM job has no step with id ${id}`).toBeDefined();
  const out: string[] = [];
  for (const line of raw!.slice(raw!.indexOf("\n", raw!.indexOf("\n        run: |\n") + 1) + 1).split("\n")) {
    if (line.trim() === "") { out.push(""); continue; }
    if (!line.startsWith(" ".repeat(10))) break;
    out.push(line.slice(10));
  }
  return out.join("\n");
}

/** Every `run:` and `script:` body in a workflow, block or inline. */
function scriptBlocks(text: string): string[] {
  const lines = text.split("\n");
  const blocks: string[] = [];
  lines.forEach((line, i) => {
    const m = /^(\s*)(?:- )?(?:run|script): ?(.*)$/.exec(line);
    if (!m) return;
    if (!/^[|>]/.test(m[2])) { blocks.push(m[2]); return; }
    const body: string[] = [];
    let indent = -1;
    for (const next of lines.slice(i + 1)) {
      if (next.trim() === "") { body.push(""); continue; }
      const n = next.length - next.trimStart().length;
      if (indent < 0) indent = n;
      if (n < indent || n <= m[1].length) break;
      body.push(next);
    }
    blocks.push(body.join("\n"));
  });
  return blocks;
}

/** The first step's script, run as GitHub's `shell: bash` runs it, with the cloud token and whether the ClawBox AI one is set. */
function runGate(hcloudToken: string, clawaiTokenSet: "true" | "false") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-gate-"));
  try {
    const output = path.join(dir, "output");
    const summary = path.join(dir, "summary");
    fs.writeFileSync(path.join(dir, "step.sh"), runScript("token"));
    const r = childProcess.spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", path.join(dir, "step.sh")], {
      env: { PATH: process.env.PATH, HCLOUD_TOKEN: hcloudToken, CLAWAI_TOKEN_SET: clawaiTokenSet, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, RUNNER_TEMP: dir } as unknown as NodeJS.ProcessEnv,
      encoding: "utf-8", timeout: 20_000,
    });
    const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "");
    return {
      status: r.status,
      stdout: r.stdout,
      outputs: Object.fromEntries(read(output).split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])),
      summary: read(summary),
      helper: fs.existsSync(path.join(dir, "hcloud.sh")),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A job's folded `if: >-` expression as one line. */
function jobIf(key: string): string {
  const m = /^ {4}if: >-\n((?: {6}.*\n)+)/m.exec(header(key));
  expect(m, `${key} has no folded if:`).not.toBeNull();
  return m![1].split("\n").map((l) => l.trim()).join(" ").trim();
}

/** Evaluates a GitHub expression of `==`, `!=`, `&&`, `||`, `!` and status functions against a context. */
function evaluate(expr: string, ctx: Record<string, unknown>): boolean {
  const get = (p: string) => p.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), ctx);
  const js = expr
    .replace(/!cancelled\(\)|always\(\)/g, "true")
    .replace(/\b(?:github|needs|inputs)(?:\.[\w-]+)+/g, (p) => `get(${JSON.stringify(p)})`)
    .replace(/==/g, "===").replace(/!===/g, "!==");
  return Boolean(new Function("get", `return (${js});`)(get));
}

const PLAN_OK = { plan: { result: "success", outputs: { hardware: "true" } } };
const pr = (base: string, head: string, opts: { fork?: boolean; labels?: string[] } = {}) => ({
  github: {
    event_name: "pull_request",
    repository: "ID-Robots/clawbox",
    event: { pull_request: {
      base: { ref: base },
      head: { ref: head, repo: { full_name: opts.fork ? "someone/clawbox" : "ID-Robots/clawbox" } },
      labels: (opts.labels ?? []).map((name) => ({ name })),
    } },
  },
  needs: PLAN_OK,
});

describe("the cloud VM job's trigger and runner", () => {
  it("runs only on a dispatch and on the beta → main promotion PR of this repository", () => {
    const expr = jobIf(VM);
    const dispatch = { github: { event_name: "workflow_dispatch", repository: "ID-Robots/clawbox", event: {} }, needs: PLAN_OK };
    expect(evaluate(expr, dispatch), "a dispatch (the night run is one)").toBe(true);
    expect(evaluate(expr, pr("main", "beta")), "the promotion PR").toBe(true);
    for (const [why, ctx] of [
      ["a PR into beta", pr("beta", "task-1")],
      ["a PR into beta labelled nano-full", pr("beta", "task-1", { labels: ["nano-full"] })],
      ["a PR into beta labelled nano-long", pr("beta", "task-1", { labels: ["nano-long"] })],
      ["a feature branch into main", pr("main", "task-1")],
      ["a feature branch into main labelled nano-full", pr("main", "task-1", { labels: ["nano-full"] })],
      ["a fork's beta into main", pr("main", "beta", { fork: true })],
      ["a push", { github: { event_name: "push", repository: "ID-Robots/clawbox", event: {} }, needs: PLAN_OK }],
    ] as const) {
      expect(evaluate(expr, ctx as Record<string, unknown>), why).toBe(false);
    }
    // `plan` still decides whether the commit needs a board at all.
    expect(evaluate(expr, { ...pr("main", "beta"), needs: { plan: { result: "success", outputs: { hardware: "false" } } } })).toBe(false);
    expect(evaluate(expr, { ...pr("main", "beta"), needs: { plan: { result: "failure", outputs: {} } } })).toBe(false);
  });

  it("runs on a GitHub-hosted runner, never the lab host, and the board job keeps its own", () => {
    const runsOn = /^ {4}runs-on: (.*)$/m.exec(header(VM))?.[1] ?? "";
    expect(runsOn).toMatch(/^ubuntu-\d/);
    expect(runsOn).not.toMatch(/self-hosted|nano-lab/);
    expect(header(VM)).toMatch(/^ {4}name: On-device tests \(cloud VM\)$/m);
    // The required check is untouched: same name, runner and needs.
    expect(header("nano-hardware-tests")).toMatch(/^ {4}name: On-device tests \(nano-lab\)$/m);
    expect(header("nano-hardware-tests")).toMatch(/^ {4}runs-on: \[self-hosted, nano-lab\]$/m);
    expect(header("nano-hardware-tests")).toMatch(/^ {4}needs: \[plan, pin\]$/m);
    expect(header(VM)).toMatch(/^ {4}permissions:\n {6}contents: read\n(?! {6})/m);
  });
});

describe("the cloud VM job's cost guard", () => {
  it("holds one global concurrency group that never cancels a running job", () => {
    const m = /^ {4}concurrency:\n {6}group: (.*)\n {6}cancel-in-progress: (.*)$/m.exec(header(VM));
    expect(m, "no job-level concurrency group").not.toBeNull();
    expect(m![1], "the group must be one for the whole repository, not per PR or ref").not.toContain("${{");
    expect(m![2]).toBe("false");
    // Its own group: not shared with the board job's per-PR one.
    expect(header("nano-hardware-tests")).not.toContain(`group: ${m![1]}\n`);
  });

  it("caps the job well under 180 minutes, every step too, and leaves the always() steps their room", () => {
    const total = Number(/^ {4}timeout-minutes: (\d+)$/m.exec(header(VM))?.[1]);
    expect(total).toBeGreaterThan(0);
    expect(total).toBeLessThanOrEqual(150);
    for (const s of steps) expect(s.timeout, `step "${s.name}" has no timeout-minutes`).not.toBeNull();
    const sum = steps.reduce((n, s) => n + (s.timeout ?? 0), 0);
    expect(sum, "the step caps add up to more than the job's: its timeout could cut the delete").toBeLessThanOrEqual(total);
  });

  it("labels the server and its key ci=clawbox-nano-tests and the run id", () => {
    const create = step("create").text;
    expect(create).toContain(`'{ci: "clawbox-nano-tests", run: $run, attempt: $attempt}'`);
    expect(create).toContain('--arg run "$RUN_ID"');
    expect(create).toContain("RUN_ID: ${{ github.run_id }}");
    expect(create).toContain("labels: $labels");
    expect(create).toMatch(/SERVER_TYPE: cax21$/m);
    expect(create).toMatch(/IMAGE: ubuntu-22\.04$/m);
  });

  it("deletes every labelled server older than 3 h before it makes one", () => {
    const sweep = step("sweep");
    const at = steps.indexOf(sweep);
    expect(at, "the sweep runs after the create").toBeLessThan(steps.indexOf(step("create")));
    expect(sweep.text).toContain("label_selector=ci%3Dclawbox-nano-tests");
    expect(sweep.text).toMatch(/MAX_AGE_S: "10800"/);
    expect(sweep.text).toContain('hc DELETE "/$kind/$id"');
    expect(sweep.text).toContain("for kind in servers ssh_keys");
  });

  it("reads the list once more after its last delete, so a server that delete removed is not reported left", () => {
    const run = (goneAfter: number) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-delete-"));
      try {
        const calls = path.join(dir, "calls");
        // The cloud API as the step sees it: the server is listed until the
        // `goneAfter`-th DELETE has removed it. No real sleep.
        fs.writeFileSync(path.join(dir, "hcloud.sh"), [
          "sleep() { :; }",
          "hc() {",
          `  echo "$1 $2" >> '${calls}'`,
          '  case "$1 $2" in',
          `    "GET /ssh_keys"*) echo '{"ssh_keys":[]}' ;;`,
          `    GET*) if [ "$(grep -c '^DELETE /servers/' '${calls}')" -ge ${goneAfter} ]; then echo '{"servers":[]}'; else echo '{"servers":[{"id":7}]}'; fi ;;`,
          "  esac",
          "}",
          "hc_error() { echo 'Cloud API: error'; }",
        ].join("\n"));
        fs.writeFileSync(path.join(dir, "step.sh"), runScript("delete"));
        const r = childProcess.spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", path.join(dir, "step.sh")], {
          env: { NODE_ENV: "test", PATH: process.env.PATH, RUNNER_TEMP: dir, RUN_ID: "1", GITHUB_STEP_SUMMARY: path.join(dir, "summary") },
          encoding: "utf-8", timeout: 20_000,
        });
        const deletes = fs.readFileSync(calls, "utf-8").split("\n").filter((l) => l.startsWith("DELETE /servers/")).length;
        return { status: r.status, stdout: r.stdout, deletes };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    // Gone with the last of its 30 deletes: confirmed by one more list.
    const last = run(30);
    expect(last.status, last.stdout).toBe(0);
    expect(last.deletes).toBe(30);
    expect(last.stdout).toContain("No server labelled run=1 is left");
    // Never gone: still the loud failure.
    const stuck = run(1_000);
    expect(stuck.status).toBe(1);
    expect(stuck.stdout).toContain("::error title=Cloud VM NOT deleted::");
  });

  it("deletes this run's server in an always() step found by its run label, and fails loudly when it cannot", () => {
    const del = step("delete");
    expect(del.if).toMatch(/^always\(\) && /);
    // By label, never by the create step's output: a timed-out create has none.
    expect(del.text).toContain('selector="ci%3Dclawbox-nano-tests%2Crun%3D$RUN_ID"');
    expect(del.text).not.toContain("steps.create");
    expect(del.if).not.toContain("steps.create");
    expect(del.text).toContain('hc DELETE "/servers/$id"');
    expect(del.text).toMatch(/::error title=Cloud VM NOT deleted::[\s\S]*\n\s+exit 1\n/);
    // The first always() step after the suite: it is what the run costs.
    const firstAlways = steps.findIndex((s) => s.if.startsWith("always()"));
    expect(steps[firstAlways].id).toBe("delete");
    expect(firstAlways).toBe(steps.indexOf(step("suite")) + 1);
  });
});

describe("the cloud token", () => {
  const SECRET = /secrets\.HCLOUD_CI_TOKEN/;

  it("is read only by the steps that check it or call the cloud API, never at job or workflow level", () => {
    const readers = steps.filter((s) => SECRET.test(s.text)).map((s) => s.id);
    expect(readers).toEqual(["token", "sweep", "create", "delete"]);
    expect(header(VM)).not.toMatch(/secrets\./);
    expect(noComments(yml.slice(0, yml.indexOf("\njobs:\n")))).not.toMatch(/secrets\./);
    for (const [key] of jobs) if (key !== VM) expect(job(key), `${key} reads the cloud token`).not.toMatch(SECRET);
    // Never in an `if:` (secrets cannot be read there) and never where the PR's code runs.
    for (const s of steps) expect(s.if).not.toMatch(/secrets\./);
    for (const id of ["install", "suite", "verify", "healthy", "prepare", "ref"]) expect(step(id).text).not.toMatch(/secrets\./);
    for (const s of steps.filter((x) => SECRET.test(x.text))) {
      expect(s.text, `${s.name}: the token reaches curl other than on stdin`).not.toMatch(/Authorization: Bearer \$HCLOUD_TOKEN"/);
    }
  });

  it("skips every later step with a notice when the secret is missing, and the job stays green", () => {
    const token = steps[0];
    expect(token.id).toBe("token");
    expect(token.if).toBe("");
    expect(runGate("", "true").stdout).toMatch(/^::notice title=[^:]*::the repository secret HCLOUD_CI_TOKEN is not set/m);
    expect(token.text).toMatch(/echo "ready=false" >> "\$GITHUB_OUTPUT"\n\s+exit 0\n/);
    for (const s of steps.slice(1)) {
      expect(s.if, `step "${s.name}" runs without the token`).toMatch(/steps\.token\.outputs\.ready == 'true'|steps\.redact\.outcome == 'success'/);
    }
    // The upload hangs off the redact step, which is gated itself.
    expect(step("redact").if).toContain("steps.token.outputs.ready == 'true'");
  });

  it("needs the ClawBox AI token too, and names the missing secret or secrets when it skips", () => {
    // Of the ClawBox AI token the gate is handed whether it is set, never the value.
    expect(step("token").text).toMatch(/^ {10}CLAWAI_TOKEN_SET: \$\{\{ secrets\.NANO_CI_CLAWAI_TOKEN != '' \}\}$/m);
    for (const [hcloud, clawai, missing] of [
      ["", "true", ["HCLOUD_CI_TOKEN"]],
      ["hcloud-placeholder", "false", ["NANO_CI_CLAWAI_TOKEN"]],
      ["", "false", ["HCLOUD_CI_TOKEN", "NANO_CI_CLAWAI_TOKEN"]],
    ] as const) {
      const why = `without ${missing.join(" and ")}`;
      const r = runGate(hcloud, clawai);
      expect(r.status, why).toBe(0);
      expect(r.outputs, why).toEqual({ ready: "false", missing: missing.join(" ") });
      const notice = r.stdout.split("\n").find((l) => l.startsWith("::notice title=Cloud VM tests skipped::"));
      expect(notice, why).toContain(missing.length > 1
        ? "::the repository secrets HCLOUD_CI_TOKEN and NANO_CI_CLAWAI_TOKEN are not set, so no cloud VM was made"
        : `::the repository secret ${missing[0]} is not set, so no cloud VM was made`);
      expect(r.summary, why).toContain(missing.length > 1
        ? "**Skipped:** the repository secrets `HCLOUD_CI_TOKEN` and `NANO_CI_CLAWAI_TOKEN` are not set"
        : `**Skipped:** the repository secret \`${missing[0]}\` is not set`);
      for (const name of ["HCLOUD_CI_TOKEN", "NANO_CI_CLAWAI_TOKEN"].filter((n) => !(missing as readonly string[]).includes(n))) {
        expect(notice, `${why}: names ${name}, which is set`).not.toContain(name);
      }
      expect(r.helper, `${why}: the cloud API helper was written`).toBe(false);
    }
    const both = runGate("hcloud-placeholder", "true");
    expect(both.status).toBe(0);
    expect(both.outputs).toEqual({ ready: "true" });
    expect(both.helper).toBe(true);
    expect(both.stdout).not.toContain("::notice");
    // The comment job reads which secret was missing.
    expect(header(VM)).toMatch(/^ {6}missing: \$\{\{ steps\.token\.outputs\.missing \}\}$/m);
  });
});

describe("the ClawBox AI token", () => {
  const SECRET = /secrets\.NANO_CI_CLAWAI_TOKEN/;

  it("is in the env of the step that connects it only, and no secret is ever expanded inside a script", () => {
    expect(steps.filter((s) => SECRET.test(s.text)).map((s) => s.id)).toEqual(["token", "model"]);
    // The whole file: the value once, in that step's env; the gate's test of it once.
    expect(noComments(yml).match(/^.*secrets\.NANO_CI_CLAWAI_TOKEN.*$/gm)).toEqual([
      "          CLAWAI_TOKEN_SET: ${{ secrets.NANO_CI_CLAWAI_TOKEN != '' }}",
      "          CLAWAI_TOKEN: ${{ secrets.NANO_CI_CLAWAI_TOKEN }}",
    ]);
    expect(step("model").text).toMatch(/^ {8}env:\n(?: {10}.*\n)*? {10}CLAWAI_TOKEN: \$\{\{ secrets\.NANO_CI_CLAWAI_TOKEN \}\}$/m);
    // GitHub pastes a `${{ secrets.* }}` inside a script into the script's
    // text, and so onto a command line: every secret reaches a step as an env
    // value, and no run: or script: body names one.
    for (const line of noComments(yml).match(/^.*\bsecrets\..*$/gm) ?? []) {
      expect(line).toMatch(/^ {10}[A-Z_]+: \$\{\{ secrets\.[A-Z_]+(?: != '')? \}\}$/);
    }
    const blocks = scriptBlocks(yml);
    expect(blocks.some((b) => b.includes("box POST /setup-api/ai-models/configure")), "the model step's script was not found").toBe(true);
    for (const block of blocks) expect(block).not.toMatch(/\$\{\{\s*secrets\./);
  });

  it("is expanded in the model step's script only to mask it; jq and the redactor read it from the env", () => {
    const script = runScript("model");
    expect(script.split("\n")[0]).toBe('echo "::add-mask::$CLAWAI_TOKEN"');
    expect(script.match(/\$\{?CLAWAI_TOKEN\b/g)).toEqual(["$CLAWAI_TOKEN"]);
    expect(script).toContain("apiKey: env.CLAWAI_TOKEN");
    expect(script).toContain('--mask-env "NANO_IP=<board-ip>" --mask-env "CLAWAI_TOKEN=<clawai-token>"');
  });

  it("is connected in a step of its own, right after the VM is back up and right before the suite", () => {
    const model = step("model");
    expect(model.name).toBe("Connect ClawBox AI and switch the Coding Agent on");
    expect(steps.indexOf(model)).toBe(steps.indexOf(step("healthy")) + 1);
    expect(steps.indexOf(step("suite"))).toBe(steps.indexOf(model) + 1);
    expect(model.if).toBe("steps.token.outputs.ready == 'true'");
    expect(model.text).toContain("VM_NAME: ${{ steps.create.outputs.name }}");
    expect(step("summary").text).toContain("ClawBox AI ${{ steps.model.outcome || 'not run' }}");
  });
});

// The model step's script, run as GitHub runs it, through the job's real
// helper (scripts/nano-tests/vm-ci.sh) and redactor, with a stub `ssh` that
// runs the VM's side with bash in a home folder of its own, empty env and all,
// and a stub `curl` there that answers as the box would and records what it
// was sent. A stub `sleep` keeps the retries instant.
const canRunSteps = process.platform === "linux" && ["bash", "jq", "base64"].every(
  (c) => childProcess.spawnSync(c, ["--version"], { stdio: "ignore" }).status === 0);

describe.skipIf(!canRunSteps)("the model step, run against a stub VM", () => {
  // Shaped like a ClawBox AI token; not one.
  const TOKEN = "claw_0placeholder0not0a0real0token0123456789";
  const ADDRESS = "203.0.113.7";
  const SESSION_SECRET = "5e".repeat(32);
  const CONFIGURE = "POST /setup-api/ai-models/configure";
  const AI_STATUS = "GET /setup-api/ai-models/status";
  const ENABLE = "POST /setup-api/coding-agent/enable";
  const CA_STATUS = "GET /setup-api/coding-agent/status";
  let work = "";

  const exec = (file: string, body: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, { mode: 0o755 });
  };

  beforeAll(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), "vm-model-step-"));
    const runner = path.join(work, "runner");
    fs.mkdirSync(runner);
    fs.copyFileSync(path.join(REPO, "scripts/public-hygiene.mjs"), path.join(runner, "public-hygiene.mjs"));
    fs.copyFileSync(path.join(REPO, "scripts/nano-tests/vm-ci.sh"), path.join(runner, "vm-ci.sh"));
    // As the prepare step writes it.
    exec(path.join(runner, "vm-ci"), [
      "#!/usr/bin/env bash",
      'export VM_CI_KEY="$RUNNER_TEMP/vm-key" VM_CI_KNOWN_HOSTS="$RUNNER_TEMP/vm-known-hosts"',
      'exec bash "$RUNNER_TEMP/vm-ci.sh" "$@"',
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(runner, "vm-key"), "not a real key\n", { mode: 0o600 });
    fs.writeFileSync(path.join(runner, "box-call.sh"), "");
    // The runner's tools that could see the token: their argv recorded.
    const real = (cmd: string) => childProcess.spawnSync("bash", ["-c", `command -v ${cmd}`], { encoding: "utf-8" }).stdout.trim();
    for (const [cmd, target] of [["jq", real("jq")], ["node", process.execPath]]) {
      exec(path.join(work, "bin", cmd), `#!/usr/bin/env bash\nprintf 'argv\\t${cmd} %s\\n' "$*" >> "$STUB_LOG"\nexec ${JSON.stringify(target)} "$@"\n`);
    }
    exec(path.join(work, "bin/sleep"), `#!/usr/bin/env bash\nprintf 'sleep\\t%s\\n' "$*" >> "$STUB_LOG"\n`);
    exec(path.join(work, "bin/ssh"), [
      "#!/usr/bin/env bash",
      "opts=()",
      'while [ $# -gt 0 ] && [[ $1 == -* ]]; do opts+=("$1" "$2"); shift 2; done',
      'dest=$1',
      "shift",
      `printf 'argv\\tssh %s %s %s\\n' "\${opts[*]}" "$dest" "$*" >> "$STUB_LOG"`,
      'if [ -n "${STUB_SSH_DOWN:-}" ]; then echo "ssh: connect to host ${dest#*@} port 22: Connection refused" >&2; exit 255; fi',
      'cd "$STUB_HOME" || exit 1',
      // ssh hands the VM nothing of the runner's env.
      `exec env -i HOME="$STUB_HOME" PATH="/usr/local/bin:/usr/bin:/bin:${path.dirname(process.execPath)}" TMPDIR="$TMPDIR" STUB_LOG="$STUB_LOG" STUB_ANSWERS="$STUB_ANSWERS" bash -c "$*"`,
      "",
    ].join("\n"));
    // The VM: the owner's session secret, a session generation, and the box.
    const home = path.join(work, "home");
    fs.mkdirSync(path.join(home, "clawbox/data"), { recursive: true });
    fs.writeFileSync(path.join(home, "clawbox/data/.session-secret"), `${SESSION_SECRET}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(home, "clawbox/data/config.json"), JSON.stringify({ session_generation: 4 }));
    // First on the PATH the step's VM script sets.
    exec(path.join(home, ".npm-global/bin/curl"), [
      "#!/usr/bin/env bash",
      `printf 'argv\\tcurl %s\\n' "$*" >> "$STUB_LOG"`,
      'out="" method="" rc="" body="" url="" max=""',
      "while [ $# -gt 0 ]; do",
      '  case "$1" in',
      '    -o) out=$2; shift 2 ;;',
      '    -X) method=$2; shift 2 ;;',
      '    -K) rc=$2; shift 2 ;;',
      '    --data-binary) body=${2#@}; shift 2 ;;',
      '    --max-time) max=$2; shift 2 ;;',
      "    -w|-H) shift 2 ;;",
      "    -*) shift ;;",
      '    *) url=$1; shift ;;',
      "  esac",
      "done",
      'path=${url#http://localhost}',
      `printf 'call\\t%s %s\\t%s\\t%s\\t%s\\n' "$method" "$path" "$(base64 -w0 < "$rc")" "$([ -z "$body" ] || base64 -w0 < "$body")" "$max" >> "$STUB_LOG"`,
      `key=$(printf '%s %s' "$method" "$path" | tr -c 'A-Za-z0-9' '_')`,
      'n=$(( $(cat "$STUB_ANSWERS/$key.n" 2>/dev/null || echo 0) + 1 ))',
      'echo "$n" > "$STUB_ANSWERS/$key.n"',
      'line=$(sed -n "${n}p" "$STUB_ANSWERS/$key" 2>/dev/null)',
      '[ -n "$line" ] || line=$(tail -n 1 "$STUB_ANSWERS/$key" 2>/dev/null)',
      `[ -n "$line" ] || line=$(printf '404\\t{"error":"no stub answer"}')`,
      `printf '%s' "\${line#*$'\\t'}" > "$out"`,
      `printf '%s' "\${line%%$'\\t'*}"`,
      "",
    ].join("\n"));
  });

  afterAll(() => {
    if (work) fs.rmSync(work, { recursive: true, force: true });
  });

  type Answers = Record<string, Array<[number, unknown]>>;
  /** `elapsed`: the seconds the step has already used when it starts (bash's SECONDS). */
  function runModel(answers: Answers, extra: Record<string, string> = {}, elapsed = 0) {
    const answersDir = path.join(work, "answers");
    const tmp = path.join(work, "tmp");
    const log = path.join(work, "calls.log");
    for (const dir of [answersDir, tmp]) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
    }
    fs.writeFileSync(log, "");
    for (const [call, list] of Object.entries(answers)) {
      fs.writeFileSync(path.join(answersDir, call.replace(/[^A-Za-z0-9]/g, "_")),
        list.map(([code, body]) => `${code}\t${typeof body === "string" ? body : JSON.stringify(body)}\n`).join(""));
    }
    fs.writeFileSync(path.join(work, "step.sh"), `${elapsed ? `SECONDS=${elapsed}\n` : ""}${runScript("model")}`);
    const r = childProcess.spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", path.join(work, "step.sh")], {
      env: {
        PATH: `${path.join(work, "bin")}:${process.env.PATH}`,
        HOME: work,
        LANG: "C.UTF-8",
        TMPDIR: tmp,
        RUNNER_TEMP: path.join(work, "runner"),
        NANO_IP: ADDRESS,
        VM_NAME: "clawbox-nano-ci-1-1",
        CLAWAI_TOKEN: TOKEN,
        STUB_LOG: log,
        STUB_HOME: path.join(work, "home"),
        STUB_ANSWERS: answersDir,
        ...extra,
      } as unknown as NodeJS.ProcessEnv,
      encoding: "utf-8",
      timeout: 25_000,
    });
    const entries = fs.readFileSync(log, "utf-8").split("\n").filter(Boolean).map((l) => l.split("\t"));
    const b64 = (s: string | undefined) => Buffer.from(s ?? "", "base64").toString("utf-8");
    // What is left in TMPDIR, the VM's included: nothing may hold the token.
    const left = fs.readdirSync(tmp, { recursive: true }).map(String)
      .filter((f) => fs.statSync(path.join(tmp, f)).isFile() && fs.readFileSync(path.join(tmp, f), "utf-8").includes(TOKEN));
    return {
      status: r.status,
      out: `${r.stdout}${r.stderr}`,
      lines: `${r.stdout}${r.stderr}`.split("\n").filter(Boolean),
      argv: entries.filter((e) => e[0] === "argv").map((e) => e[1]),
      calls: entries.filter((e) => e[0] === "call").map((e) => ({ call: e[1], curlrc: b64(e[2]), body: b64(e[3]), max: Number(e[4]) })),
      sleeps: entries.filter((e) => e[0] === "sleep").map((e) => e[1]),
      left,
    };
  }
  type Run = ReturnType<typeof runModel>;

  /** The token: in the first line, to mask it, and nowhere else the step printed (not even in part) or any process was handed it. */
  function expectTokenKept(r: Run) {
    expect(r.lines[0]).toBe(`::add-mask::${TOKEN}`);
    expect(r.lines.slice(1).filter((l) => l.includes(TOKEN.slice(0, 12))), "the token was printed").toEqual([]);
    expect(r.argv.filter((a) => a.includes(TOKEN)), "the token was on a command line").toEqual([]);
    expect(r.argv.some((a) => a.startsWith("ssh ")), "no ssh was recorded").toBe(true);
    expect(r.left, "a file with the token was left behind").toEqual([]);
  }

  const READY = { enabled: true, ready: true, setupComplete: true };
  const CONNECTED = { connected: true, provider: "clawai", clawaiTokenRejected: false, clawaiPlan: "pro" };

  it("connects ClawBox AI after a first refusal, switches the Coding Agent on and checks both, as the owner", () => {
    const r = runModel({
      [CONFIGURE]: [[503, { error: "The gateway is still starting" }], [200, { success: true }]],
      [AI_STATUS]: [[200, CONNECTED]],
      [ENABLE]: [[200, { enabled: true }]],
      [CA_STATUS]: [[200, { ...READY, ready: false }], [200, READY]],
    });
    expect(r.status, r.out).toBe(0);
    expect(r.calls.map((c) => c.call)).toEqual([CONFIGURE, CONFIGURE, AI_STATUS, ENABLE, CA_STATUS, CA_STATUS]);
    expect(r.calls.map((c) => c.max)).toEqual([90, 90, 30, 60, 30, 30]);
    expect(r.sleeps).toEqual(["20", "10"]);
    expect(r.out).toContain(`${CONFIGURE} answered HTTP 503 (try 1): The gateway is still starting; again in 20 s`);
    expect(r.out).toContain("ClawBox AI is the connected provider (plan: pro)");
    expect(r.out).toContain("The Coding Agent is on, ready and set up");
    for (const c of r.calls.filter((x) => x.call === CONFIGURE)) {
      expect(JSON.parse(c.body)).toEqual({ provider: "clawai", apiKey: TOKEN, clawaiTier: "pro" });
    }
    expect(JSON.parse(r.calls.find((c) => c.call === ENABLE)!.body))
      .toEqual({ enabled: true, effort: "ultracode", generateMedia: true, realBrowser: true, reviewPass: false, autoPr: false });
    for (const c of r.calls.filter((x) => x.call.startsWith("GET "))) expect(c.body).toBe("");
    // An owner session minted on the VM, as the box signs one, with its generation.
    for (const c of r.calls) {
      const m = /^header = "Cookie: clawbox_session=([\w-]+)\.([0-9a-f]{64})"\nheader = "Origin: http:\/\/localhost"\n$/.exec(c.curlrc);
      expect(m, c.curlrc).not.toBeNull();
      expect(m![2]).toBe(crypto.createHmac("sha256", SESSION_SECRET).update(m![1]).digest("hex"));
      const claims = JSON.parse(Buffer.from(m![1], "base64url").toString("utf-8"));
      expect(claims.gen).toBe(4);
      expect(claims.exp).toBeGreaterThan(Date.now() / 1000);
    }
    expectTokenKept(r);
  });

  it("fails on the call that went wrong with its HTTP status and the box's own words, redacted and the token masked", () => {
    const r = runModel({
      [CONFIGURE]: [[200, { success: true }]],
      [AI_STATUS]: [[200, CONNECTED]],
      [ENABLE]: [[402, { error: `The account behind ${TOKEN} has no paid plan; asked at ${ADDRESS}` }]],
    });
    expect(r.status, r.out).toBe(1);
    expect(r.lines.filter((l) => l.startsWith("::error"))).toEqual([
      `::error title=Coding Agent not switched on::${ENABLE} answered HTTP 402: The account behind <clawai-token> has no paid plan; asked at <board-ip>`,
    ]);
    expect(r.calls.map((c) => c.call)).not.toContain(CA_STATUS);
    expectTokenKept(r);

    // A reply that is not JSON is quoted whole and redacted before it is cut:
    // a token across the 200th character is not printed in part.
    const page = runModel({
      [CONFIGURE]: [[200, { success: true }]],
      [AI_STATUS]: [[200, CONNECTED]],
      [ENABLE]: [[502, `<html>${"x".repeat(190)}${TOKEN} Bad Gateway</html>`]],
    });
    expect(page.status, page.out).toBe(1);
    expect(page.lines.filter((l) => l.startsWith("::error"))).toEqual([
      `::error title=Coding Agent not switched on::${ENABLE} answered HTTP 502: <html>${"x".repeat(190)}<clawai-token> Bad Gateway</html>`,
    ]);
    expectTokenKept(page);
  });

  it("ends in its own error before its time cap: no call outlives what is left of the step", () => {
    // The step has used 432 of its 440 s when it starts.
    const r = runModel({
      [CONFIGURE]: [[200, { success: true }]],
      [AI_STATUS]: [[200, CONNECTED]],
      [ENABLE]: [[200, { enabled: true }]],
      [CA_STATUS]: [[200, { ...READY, ready: false, readiness: { clawaiConnected: true }, planGate: { satisfied: true } }]],
    }, {}, 432);
    expect(r.status, r.out).toBe(1);
    expect(r.calls.map((c) => c.call)).toEqual([CONFIGURE, AI_STATUS, ENABLE, CA_STATUS]);
    for (const c of r.calls) {
      expect(c.max, c.call).toBeGreaterThanOrEqual(1);
      expect(c.max, c.call).toBeLessThanOrEqual(8);
    }
    expect(r.sleeps, "it waited past its end").toEqual([]);
    expect(r.lines.filter((l) => l.startsWith("::error"))).toEqual([
      `::error title=Coding Agent not ready::${CA_STATUS} answered HTTP 200: enabled true, ready false, setupComplete true, ClawBox AI connected true, plan gate satisfied true`,
    ]);
    expectTokenKept(r);
  });

  it("gives up after 10 tries when the VM does not answer, and says what a 200 answer lacked", () => {
    const down = runModel({}, { STUB_SSH_DOWN: "1" });
    expect(down.status, down.out).toBe(1);
    expect(down.argv.filter((a) => a.startsWith("ssh "))).toHaveLength(10);
    expect(down.sleeps).toEqual(Array(9).fill("20"));
    expect(down.lines.filter((l) => l.startsWith("::error"))).toEqual([
      `::error title=ClawBox AI not connected::${CONFIGURE} (try 10) answered HTTP 000: ssh: connect to host <board-ip> port 22: Connection refused`,
    ]);
    expectTokenKept(down);

    const other = runModel({ [CONFIGURE]: [[200, { success: true }]], [AI_STATUS]: [[200, { connected: true, provider: "openai", clawaiTokenRejected: false }]] });
    expect(other.status, other.out).toBe(1);
    expect(other.lines.filter((l) => l.startsWith("::error"))).toEqual([
      `::error title=ClawBox AI not connected::${AI_STATUS} answered HTTP 200: provider openai, connected true, token rejected false`,
    ]);

    const unready = runModel({
      [CONFIGURE]: [[200, { success: true }]],
      [AI_STATUS]: [[200, CONNECTED]],
      [ENABLE]: [[200, { enabled: true }]],
      [CA_STATUS]: [[200, { ...READY, ready: false, readiness: { clawaiConnected: false }, planGate: { satisfied: false } }]],
    });
    expect(unready.status, unready.out).toBe(1);
    expect(unready.calls.filter((c) => c.call === CA_STATUS)).toHaveLength(3);
    expect(unready.lines.filter((l) => l.startsWith("::error"))).toEqual([
      `::error title=Coding Agent not ready::${CA_STATUS} answered HTTP 200: enabled true, ready false, setupComplete true, ClawBox AI connected false, plan gate satisfied false`,
    ]);
  });
});

describe("the cloud VM job's install, suite and publishing", () => {
  it("masks the address before anything prints and hands it on only as NANO_IP", () => {
    const create = step("create").text;
    const read = create.indexOf("ip=$(jq -r '.server.public_net.ipv4.ip");
    const mask = create.indexOf('echo "::add-mask::$ip"');
    expect(read).toBeGreaterThan(-1);
    expect(mask).toBeGreaterThan(read);
    expect(create.slice(read, mask), "something is printed between reading the address and masking it").not.toMatch(/\becho\b|printf|hc_error/);
    expect(create).toContain("enable_ipv6: false");
    expect(create).toContain('rm -f "$reply"');
    const uses = [...job(VM).matchAll(/steps\.create\.outputs\.ip/g)].length;
    const asNanoIp = [...job(VM).matchAll(/^ {10}NANO_IP: \$\{\{ steps\.create\.outputs\.ip \}\}$/gm)].length;
    expect(asNanoIp).toBe(uses);
    expect(header(VM), "the address is a job output").not.toMatch(/outputs\.ip/);
    // Every helper call's output goes through the redactor, as in the board job.
    expect(job(VM)).toContain('exec node "$RUNNER_TEMP/public-hygiene.mjs" redact --mask-env "NANO_IP=<board-ip>"');
    expect(step("redact").text).toContain('redact-files --mask-env "NANO_IP=<board-ip>" "$NANO_RESULTS_DIR"');
  });

  it("names no address, host, key or person", () => {
    const text = job(VM) + job("vm-comment");
    expect(text).not.toMatch(/(?<![\w.])\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?![\w.])/);
    expect(text.replace(/\/home\/clawbox\b/g, "")).not.toMatch(/\/home\/|\/Users\//);
    expect(text).not.toMatch(/PRIVATE KEY|[\w.+-]+@[\w-]+\.[\w.]+/);
    // The key is made here, never printed: no fingerprint, no cat of it.
    expect(step("prepare").text).toContain('ssh-keygen -q -t ed25519 -N "" -C clawbox-nano-tests -f "$RUNNER_TEMP/vm-key"');
    expect(text).not.toMatch(/cat "\$RUNNER_TEMP\/vm-key"/);
  });

  it("installs the commit under test in cloud-VM mode as build-image.sh does, and checks the VM's HEAD", () => {
    const install = step("install").text;
    expect(install).toContain("BRANCH: ${{ steps.ref.outputs.install_branch }}");
    expect(install).toContain("printf 'CLAWBOX_CLOUD_VM=1\\nNETWORK_INTERFACE=wlan0\\n' > /etc/clawbox/cloud-vm.env.tmp");
    expect(install).toContain('useradd -m -s /bin/bash "$CLAWBOX_USER"');
    expect(install).toContain('as_clawbox git clone --branch "$BRANCH" "$REPO_URL" "$PROJECT_DIR"');
    expect(install).not.toMatch(/git clone[^\n]*--depth/);
    expect(install).toContain('CLAWBOX_BRANCH="$BRANCH" CLAWBOX_EDITION=openclaw bash install.sh');
    // First setup as build-image.sh's steps 2-3; no ClawBox AI.
    expect(install).toContain("chpasswd");
    expect(install).toContain("setup_complete=True");
    expect(install).toContain('"clawai_token"');
    // `pin`'s branch first, and `unpin` waits for this job before deleting it.
    expect(step("ref").text).toContain("PIN_BRANCH: ${{ needs.pin.outputs.branch }}");
    expect(header("unpin")).toMatch(/^ {4}needs: \[pin, nano-hardware-tests, nano-vm-tests\]$/m);
    const verify = step("verify");
    expect(steps.indexOf(verify)).toBeLessThan(steps.indexOf(step("suite")));
    expect(verify.text).toContain('git -C /home/clawbox/clawbox rev-parse HEAD');
    expect(verify.text).toContain('if [ "$head" = "$SHA" ]; then');
  });

  it("runs the board job's suite through the helper: every test, the long tier off", () => {
    const suite = step("suite").text;
    expect(suite).toMatch(/^ {8}run: NANO_CI="\$RUNNER_TEMP\/vm-ci" bash scripts\/nano-tests\/run\.sh "\$VM_NAME"$/m);
    for (const env of ["NANO_SHA: ${{ steps.ref.outputs.sha }}", "NANO_RUN_ID: gh${{ github.run_id }}-${{ github.run_attempt }}",
      "NANO_BRANCH: ${{ steps.ref.outputs.branch }}", "NANO_PIN_BRANCH: ${{ needs.pin.outputs.branch }}", "NANO_TESTS_SELECT: all"]) {
      expect(suite).toContain(env);
    }
    expect(header(VM)).toMatch(/^ {6}NANO_TESTS_LONG: "0"$/m);
    expect(step("prepare").text).toContain('cp scripts/nano-tests/vm-ci.sh "$RUNNER_TEMP/vm-ci.sh"');
  });

  it("publishes its own artifact, and its own section of the CI Summary comment from a hosted job", () => {
    expect(job(VM)).toContain("name: nano-vm-results-${{ github.run_id }}-${{ github.run_attempt }}");
    const comment = header("vm-comment");
    // After the board job's `comment`: in one group with one pending slot,
    // the second of two queued at once would cancel the first, and its
    // section would keep an older result.
    expect(comment).toMatch(/^ {4}needs: \[plan, nano-vm-tests, comment\]$/m);
    expect(jobIf("vm-comment")).toMatch(/^always\(\) && /);
    expect(comment).toMatch(/^ {4}runs-on: ubuntu-/m);
    expect(comment).toMatch(/^ {6}pull-requests: write$/m);
    const group = (key: string) => /^ {4}concurrency:\n {6}group: (.*)$/m.exec(header(key))?.[1];
    expect(group("vm-comment")).toBe(group("comment"));
    expect(job("vm-comment")).toContain("'<!-- clawbox-ci-nano-vm:start -->'");
    expect(job("comment")).toContain("'<!-- clawbox-ci-nano:start -->'");
    // Only the promotion PR: the one PR the job runs on.
    expect(evaluate(jobIf("vm-comment"), { ...pr("main", "beta"), needs: { plan: { result: "success" } } })).toBe(true);
    expect(evaluate(jobIf("vm-comment"), { ...pr("beta", "task-1"), needs: { plan: { result: "success" } } })).toBe(false);
  });
});

describe("what the cloud VM comment renders", () => {
  /** The vm-comment job's inline script, dedented out of the YAML. */
  function script(): string {
    const text = jobs.get("vm-comment")!;
    const rest = text.slice(text.indexOf("\n", text.indexOf("script: |")) + 1).split("\n");
    const indent = rest[0].length - rest[0].trimStart().length;
    const out: string[] = [];
    for (const line of rest) {
      if (line.trim() === "") { out.push(""); continue; }
      if (line.length - line.trimStart().length < indent) break;
      out.push(line.slice(indent));
    }
    return out.join("\n");
  }

  async function render(env: Record<string, string>, existing?: string): Promise<string> {
    let posted = "";
    const capture = async ({ body }: { body: string }) => { posted = body; };
    const github = {
      paginate: async () => (existing === undefined ? [] : [{ id: 1, user: { type: "Bot" }, body: existing }]),
      rest: { issues: { listComments: () => undefined, createComment: capture, updateComment: capture } },
    };
    const context = { repo: { owner: "ID-Robots", repo: "clawbox" }, issue: { number: 1 }, serverUrl: "https://github.com", runId: 1 };
    // The redactor is the real one, run as the job runs it.
    const req = (name: string) => (name === "path" ? path : name === "child_process" ? childProcess : undefined);
    const proc = { env: { GITHUB_WORKSPACE: REPO, ...env }, execPath: process.execPath };
    const run = new Function("github", "context", "process", "require",
      `return (async () => {\n${script()}\n})()`);
    await run(github, context, proc, req);
    expect(posted, "the comment job posted nothing").not.toBe("");
    return posted;
  }

  const BASE = { PLAN_RESULT: "success", HARDWARE: "true", HEAD_SHA: "0123456789abcdef0123456789abcdef01234567", STARTED: "success" };

  it("says skipped, never failed, when the secret is missing", async () => {
    const body = await render({ ...BASE, VM_RESULT: "success", READY: "false" });
    expect(body).toMatch(/^## ⏭️ Nano tests on a cloud VM$/m);
    expect(body).toContain("**skipped — no cloud token** at `0123456789ab`");
    expect(body).toContain("HCLOUD_CI_TOKEN");
  });

  it("says failed, and that the server was not deleted, on a red run", async () => {
    const body = await render({ ...BASE, VM_RESULT: "failure", READY: "true", CREATE: "success", SUITE: "failure", DELETE: "failure" });
    expect(body).toMatch(/^## ❌ Nano tests on a cloud VM$/m);
    expect(body).toContain("- Result: **failed** at");
    expect(body).toContain("suite failed; **delete NOT confirmed**");
  });

  it("rewrites only its own section of an existing CI Summary comment", async () => {
    const board = "<!-- clawbox-ci-nano:start -->\n## ✅ Nano hardware tests\n- Result: **passed**\n<!-- clawbox-ci-nano:end -->";
    const old = "<!-- clawbox-ci-nano-vm:start -->\n## ❌ Nano tests on a cloud VM\n- Result: **failed**\n<!-- clawbox-ci-nano-vm:end -->";
    const existing = `<!-- clawbox-ci-summary -->\n# CI Summary\n\n${board}\n\n${old}`;
    const body = await render({ ...BASE, VM_RESULT: "success", READY: "true", CREATE: "success", SUITE: "success", DELETE: "success",
      REPORT: "## Nano tests on a cloud VM\n\n**3 passed, 0 failed, 0 skipped** of 3" }, existing);
    expect(body).toContain(board);
    expect(body).not.toContain("## ❌ Nano tests on a cloud VM");
    expect(body).toMatch(/^## ✅ Nano tests on a cloud VM$/m);
    expect(body).toContain("Cloud VM (cax21, Ubuntu 22.04): suite passed; deleted.");
    expect(body).toContain("**3 passed, 0 failed, 0 skipped** of 3");
    expect(body.match(/clawbox-ci-nano-vm:start/g)).toHaveLength(1);
  });

  it("names the secret that is missing, the ClawBox AI token too", async () => {
    expect(job("vm-comment")).toMatch(/^ {10}MISSING: \$\{\{ needs\.nano-vm-tests\.outputs\.missing \}\}$/m);
    const clawai = await render({ ...BASE, VM_RESULT: "success", READY: "false", MISSING: "NANO_CI_CLAWAI_TOKEN" });
    expect(clawai).toMatch(/^## ⏭️ Nano tests on a cloud VM$/m);
    expect(clawai).toContain("- Result: **skipped — no ClawBox AI token** at `0123456789ab`. The repository secret `NANO_CI_CLAWAI_TOKEN` is not set, so no cloud VM was made.");
    expect(clawai).not.toContain("HCLOUD_CI_TOKEN");
    const both = await render({ ...BASE, VM_RESULT: "success", READY: "false", MISSING: "HCLOUD_CI_TOKEN NANO_CI_CLAWAI_TOKEN" });
    expect(both).toContain("- Result: **skipped — no cloud token** at `0123456789ab`. The repository secrets `HCLOUD_CI_TOKEN` and `NANO_CI_CLAWAI_TOKEN` are not set, so no cloud VM was made.");
  });

  it("reports a job cancelled before it started instead of keeping an older result", async () => {
    const body = await render({ ...BASE, VM_RESULT: "cancelled", STARTED: "" });
    expect(body).toMatch(/^## ⏹️ Nano tests on a cloud VM$/m);
    expect(body).toContain("**cancelled before it started**");
  });
});
