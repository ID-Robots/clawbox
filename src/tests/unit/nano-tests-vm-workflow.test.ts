import { describe, it, expect, vi } from "vitest";
import * as childProcess from "child_process";
import fs from "fs";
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
    expect(token.text).toMatch(/if \[ -z "\$HCLOUD_TOKEN" \]; then\n\s+echo "::notice title=[^"]*::the repository secret HCLOUD_CI_TOKEN is not set/);
    expect(token.text).toMatch(/echo "ready=false" >> "\$GITHUB_OUTPUT"\n\s+exit 0\n/);
    for (const s of steps.slice(1)) {
      expect(s.if, `step "${s.name}" runs without the token`).toMatch(/steps\.token\.outputs\.ready == 'true'|steps\.redact\.outcome == 'success'/);
    }
    // The upload hangs off the redact step, which is gated itself.
    expect(step("redact").if).toContain("steps.token.outputs.ready == 'true'");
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
    expect(comment).toMatch(/^ {4}needs: \[plan, nano-vm-tests\]$/m);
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

  it("reports a job cancelled before it started instead of keeping an older result", async () => {
    const body = await render({ ...BASE, VM_RESULT: "cancelled", STARTED: "" });
    expect(body).toMatch(/^## ⏹️ Nano tests on a cloud VM$/m);
    expect(body).toContain("**cancelled before it started**");
  });
});
