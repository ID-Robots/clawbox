import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import { afterEach, describe, expect, it, vi } from "vitest";

// A plain .mjs program the trial-image workflow runs (TASK-3490). Nothing runs
// on import: scripts/trial/image-pipeline.mjs guards main() on argv[1].
import {
  BUILD_LABEL,
  DEFAULTS,
  ENV_KEY,
  IMAGE_LABEL,
  LIVE_LABEL,
  RECORD_MARKER,
  build,
  channelFor,
  cleanup,
  cloudConfig,
  isWorkflowSnapshot,
  main,
  parseArgs,
  parseImageRecord,
  pickCurrentDeployment,
  publish,
  readSettings,
  redeployWebsite,
  remoteBuildCommand,
  resolveRun,
  setWebsiteImage,
  snapshotDescription,
  sshArgs,
} from "../../../scripts/trial/image-pipeline.mjs";

const REPO = path.resolve(__dirname, "../../..");
const SHA = "a".repeat(40);
const NEWER = "b".repeat(40);

type Call = { method: string; url: string; body?: Record<string, unknown>; auth?: string };
type Image = { id: number; type: string; status: string; labels: Record<string, string>; created: string; description?: string; image_size?: number; protection?: { delete: boolean } };
type Env = { id: string; key: string; target: string | string[]; gitBranch?: string };
type Deployment = { uid: string; name: string; target: string | null; readyState: string; created: number; meta?: Record<string, string> };

// A small Hetzner + Vercel: just enough state for the calls the script makes.
function fakeCloud(opts: {
  images?: Image[];
  envs?: Env[];
  servers?: { id: number; created: string }[];
  keys?: { id: number; created: string }[];
  ownServers?: { id: number; created: string }[];
  ownKeys?: { id: number; created: string }[];
  envValues?: Record<string, string | undefined>;
  sensitive?: boolean;
  patchIgnored?: boolean;
  deployments?: Deployment[];
  redeployMeta?: Record<string, string>;
  redeployState?: string;
  redeploySubstate?: string;
  productionId?: string | null;
  shutdownWorks?: boolean;
  snapshotStatus?: string;
  fail?: (call: Call) => number | undefined;
  failCode?: string;
} = {}) {
  const calls: Call[] = [];
  const images = new Map<number, Image>((opts.images ?? []).map((i) => [i.id, i]));
  const envs = [...(opts.envs ?? [])];
  const envValues: Record<string, string | undefined> = { ...opts.envValues };
  let redeployFrom = "";
  const serverStatus = new Map<number, string>();
  let nextId = 100;
  const json = (status: number, body?: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status });
  const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const call = { method, url, body, auth: (init.headers as Record<string, string>)?.Authorization };
    calls.push(call);
    const failed = opts.fail?.(call);
    if (failed) return json(failed, { error: { code: opts.failCode ?? "boom" } });
    if (u.hostname === "api.vercel.com") {
      const one = /\/v1\/projects\/[^/]+\/env\/([^/]+)$/.exec(u.pathname);
      if (method === "GET" && one) return json(200, { id: one[1], value: opts.sensitive ? undefined : envValues[one[1]] });
      if (method === "GET" && u.pathname.endsWith("/env")) return json(200, { envs });
      const patched = /\/v9\/projects\/[^/]+\/env\/([^/]+)$/.exec(u.pathname);
      if (method === "PATCH" && patched) { if (!opts.patchIgnored) envValues[patched[1]] = body.value; return json(200, {}); }
      if (method === "POST" && u.pathname.endsWith("/env")) {
        envs.push({ id: "envNew", key: body.key, target: body.target, gitBranch: body.gitBranch });
        envValues.envNew = body.value;
        return json(201, { created: { id: "envNew" } });
      }
      if (method === "GET" && /^\/v9\/projects\/[^/]+$/.test(u.pathname)) {
        const id = opts.productionId === undefined ? "dpl_prod" : opts.productionId;
        return json(200, id ? { targets: { production: { id } } } : {});
      }
      if (method === "GET" && u.pathname === "/v6/deployments") return json(200, { deployments: opts.deployments ?? [] });
      const redeployed = () => {
        const from = (opts.deployments ?? []).find((d) => d.uid === redeployFrom);
        return { id: "dpl_new", name: "site", meta: opts.redeployMeta ?? from?.meta ?? {} };
      };
      if (method === "POST" && u.pathname === "/v13/deployments") {
        redeployFrom = body.deploymentId;
        return json(200, { ...redeployed(), readyState: "QUEUED" });
      }
      const dep = /^\/v13\/deployments\/([^/]+)$/.exec(u.pathname);
      if (method === "GET" && dep) {
        if (dep[1] === "dpl_new") return json(200, { ...redeployed(), readyState: opts.redeployState ?? "READY", readySubstate: opts.redeploySubstate ?? "PROMOTED" });
        const d = (opts.deployments ?? []).find((x) => x.uid === dep[1]);
        return d ? json(200, { id: d.uid, name: d.name, target: d.target, readyState: d.readyState, meta: d.meta }) : json(404, {});
      }
      return json(404, {});
    }
    const p = u.pathname.replace(/^\/v1/, "");
    let m;
    if (method === "POST" && p === "/ssh_keys") return json(201, { ssh_key: { id: ++nextId } });
    if (method === "POST" && p === "/servers") {
      const id = ++nextId;
      serverStatus.set(id, "running");
      return json(201, { server: { id, public_net: { ipv4: { ip: "203.0.113.7" }, ipv6: { ip: "2001:db8:1:2::/64" } } } });
    }
    if ((m = /^\/servers\/(\d+)\/actions\/(\w+)$/.exec(p))) {
      const id = Number(m[1]);
      if (m[2] === "shutdown" && opts.shutdownWorks !== false) serverStatus.set(id, "off");
      if (m[2] === "poweroff") serverStatus.set(id, "off");
      if (m[2] === "create_image") {
        const image = { id: ++nextId, type: "snapshot", status: opts.snapshotStatus ?? "available", labels: body.labels, description: body.description, image_size: 3.456, created: "2026-12-13T12:00:00Z" };
        images.set(image.id, image);
        return json(201, { image: { id: image.id } });
      }
      return json(201, { action: {} });
    }
    if ((m = /^\/servers\/(\d+)$/.exec(p)) && method === "GET") return json(200, { server: { status: serverStatus.get(Number(m[1])) } });
    if ((m = /^\/images\/(\d+)$/.exec(p)) && method === "GET") {
      const image = images.get(Number(m[1]));
      return image ? json(200, { image }) : json(404, { error: { code: "not_found" } });
    }
    if ((m = /^\/images\/(\d+)$/.exec(p)) && method === "PUT") {
      const image = images.get(Number(m[1]));
      if (!image) return json(404, { error: { code: "not_found" } });
      images.set(image.id, { ...image, labels: body.labels });
      return json(200, { image: images.get(image.id) });
    }
    if (method === "DELETE") return json(204);
    const page = { meta: { pagination: { next_page: null } } };
    if (p === "/images") return json(200, { images: [...images.values()], ...page });
    if (p === "/servers") {
      const own = u.searchParams.get("label_selector")?.includes("github-run");
      return json(200, { servers: own ? opts.ownServers ?? [] : opts.servers ?? [], ...page });
    }
    if (p === "/ssh_keys") {
      const own = u.searchParams.get("label_selector")?.includes("github-run");
      return json(200, { ssh_keys: own ? opts.ownKeys ?? [] : opts.keys ?? [], ...page });
    }
    return json(404, {});
  });
  return { fetch, calls, images };
}

function makeDeps(cloud: ReturnType<typeof fakeCloud>, env: Record<string, string> = {}, sshImpl?: (command: string) => { code: number; stdout: string }) {
  const outputs: Record<string, string> = {};
  type Ssh = (key: unknown, ip: string, command: string, opts?: { input?: Buffer; stream?: boolean; timeoutMs?: number }) => Promise<{ code: number; stdout: string }>;
  const ssh = vi.fn<Ssh>(async (_key, _ip, command) => {
    if (sshImpl) return sshImpl(command);
    if (!command.includes(RECORD_MARKER)) return { code: 0, stdout: "" };
    return { code: 0, stdout: `installing...\n${RECORD_MARKER}\nTRIAL_IMAGE_BRANCH=beta\nTRIAL_IMAGE_COMMIT=${SHA}\nTRIAL_IMAGE_BUILT_AT=2026-12-13T12:00:00Z\n` };
  });
  let clock = 0;
  const dispose = vi.fn();
  const trust = vi.fn();
  const deps = {
    settings: readSettings({ HCLOUD_TRIAL_DEV_TOKEN: "hc-test", VERCEL_TRIAL_ENV_TOKEN: "vc-test", VERCEL_TRIAL_PROJECT: "prj_test", TRIAL_IMAGE_PRUNE_AFTER_HAND_CHECK: "true", ...env }, "dev"),
    fetch: cloud.fetch,
    sleep: vi.fn(async (ms: number) => { clock += ms; }),
    now: () => clock,
    keygen: async () => ({
      file: "k", knownHosts: "kh", publicKey: "ssh-ed25519 AAAA test",
      hostPrivateKey: "host-private-key-placeholder\nline-2\n",
      hostPublicKey: "ssh-ed25519 AAAAHOST", trust, dispose,
    }),
    ssh,
    readBuildScript: () => Buffer.from("#!/bin/bash\n"),
    mask: vi.fn(),
    output: (name: string, value: string) => { outputs[name] = value; },
    summary: vi.fn(),
  };
  return { deps, outputs, ssh, dispose, trust };
}

const hetznerPaths = (calls: Call[]) => calls
  .filter((c) => c.url.startsWith("https://api.hetzner.cloud"))
  .map((c) => `${c.method} ${new URL(c.url).pathname.replace(/^\/v1/, "")}`);

const BUILD = { command: "build", channel: "dev", branch: "beta", commit: SHA, runId: "42", dryRun: false };

afterEach(() => vi.restoreAllMocks());

const quiet = () => vi.spyOn(console, "log").mockImplementation(() => {});

describe("arguments and settings", () => {
  it("maps beta to dev and main to production, and nothing else", () => {
    expect(channelFor("beta")).toBe("dev");
    expect(channelFor("main")).toBe("production");
    for (const branch of ["feature/x", "", "constructor", "__proto__"]) expect(() => channelFor(branch)).toThrow(/no trial image channel/);
  });

  it("checks each command's options", () => {
    expect(parseArgs(["build", "--branch", "main", "--commit", SHA, "--run-id", "7"]))
      .toMatchObject({ command: "build", channel: "production", commit: SHA, runId: "7", dryRun: false });
    expect(() => parseArgs(["build", "--branch", "beta", "--commit", "abc", "--run-id", "7"])).toThrow(/full commit sha/);
    expect(() => parseArgs(["build", "--branch", "beta", "--commit", SHA, "--run-id", "7; rm"])).toThrow(/run-id/);
    expect(() => parseArgs(["publish", "--branch", "beta", "--image", "ubuntu-22.04"])).toThrow(/snapshot id/);
    expect(() => parseArgs(["deploy", "--branch", "beta"])).toThrow(/usage/);
    expect(() => parseArgs(["cleanup", "--branch"])).toThrow(/missing value/);
    expect(parseArgs(["cleanup", "--branch", "beta", "--run-id", "9", "--dry-run"]).dryRun).toBe(true);
  });

  it("reads only the target's own Hetzner token, keeps 3 snapshots, and defaults the build server", () => {
    const env = { HCLOUD_TRIAL_DEV_TOKEN: "d", HCLOUD_TRIAL_PROD_TOKEN: "p", VERCEL_TRIAL_ENV_TOKEN: "v", VERCEL_TRIAL_PROJECT: "prj", VERCEL_TRIAL_TEAM: "team" };
    expect(readSettings(env, "dev")).toMatchObject({ hcloudToken: "d", hcloudTokenName: "HCLOUD_TRIAL_DEV_TOKEN", vercelToken: "v", vercelProject: "prj", vercelTeam: "team" });
    expect(readSettings(env, "production")).toMatchObject({ hcloudToken: "p", hcloudTokenName: "HCLOUD_TRIAL_PROD_TOKEN" });
    expect(readSettings({ HCLOUD_TRIAL_DEV_TOKEN: "d" }, "production").hcloudToken).toBe("");
    expect(readSettings({ HCLOUD_TRIAL_PROD_TOKEN: "p" }, "dev").hcloudToken).toBe("");
    expect(readSettings({ TRIAL_IMAGE_KEEP: "1" }, "dev").keep).toBe(3);
    expect(readSettings({}, "dev")).toMatchObject({ serverType: "cax21", location: "fsn1,nbg1,hel1", baseImage: "ubuntu-22.04" });
    expect(DEFAULTS.staleMs).toBe(2 * 3600_000);
  });
});

describe("resolveRun: what a run builds", () => {
  const W = SHA;
  const git = (ancestors: string[] = [W]) => ({ isAncestor: vi.fn((commit: string, ref: string) => ref.startsWith("refs/remotes/origin/") && ancestors.includes(commit)) });

  it("builds a push's own commit, beta as dev and main as production", () => {
    const g = git();
    expect(resolveRun({ event: "push", ref: "refs/heads/beta", workflowSha: W }, g))
      .toEqual({ branch: "beta", channel: "dev", commit: W, environment: "trial-dev" });
    expect(g.isAncestor).toHaveBeenCalledWith(W, "refs/remotes/origin/beta");
    expect(resolveRun({ event: "push", ref: "refs/heads/main", workflowSha: W }, git()))
      .toEqual({ branch: "main", channel: "production", commit: W, environment: "trial-production" });
  });

  it("refuses a push to any other ref, or one that names a target or commit", () => {
    for (const ref of ["refs/heads/feature", "refs/tags/beta", "refs/heads/beta2", "refs/pull/1/merge"]) {
      expect(() => resolveRun({ event: "push", ref, workflowSha: W }, git())).toThrow(/builds no trial image/);
    }
    expect(() => resolveRun({ event: "push", ref: "refs/heads/beta", target: "production", workflowSha: W }, git())).toThrow(/its own commit/);
  });

  it("builds a manual run's target from that target's branch only, at its tip by default", () => {
    expect(resolveRun({ event: "workflow_dispatch", ref: "refs/heads/beta", target: "dev", workflowSha: W }, git()))
      .toMatchObject({ branch: "beta", commit: W, environment: "trial-dev" });
    expect(resolveRun({ event: "workflow_dispatch", ref: "refs/heads/main", target: "production", commit: ` ${W.toUpperCase()} `, workflowSha: W }, git()))
      .toMatchObject({ branch: "main", commit: W, environment: "trial-production" });
    // The workflow and scripts of another ref never run with a target's credentials.
    for (const [ref, target] of [["refs/heads/beta", "production"], ["refs/heads/main", "dev"], ["refs/heads/feature", "dev"], ["refs/tags/v1", "production"]]) {
      expect(() => resolveRun({ event: "workflow_dispatch", ref, target, workflowSha: W }, git())).toThrow(/only by the workflow on/);
    }
    for (const target of [undefined, "", "staging", "__proto__"]) {
      expect(() => resolveRun({ event: "workflow_dispatch", ref: "refs/heads/beta", target, workflowSha: W }, git())).toThrow(/dev or production/);
    }
  });

  it("refuses a manual sha outside the branch's history, short, or other than the run's tip", () => {
    const run = (commit: string, g = git([W, NEWER])) => resolveRun({ event: "workflow_dispatch", ref: "refs/heads/beta", target: "dev", commit, workflowSha: W }, g);
    expect(() => run("c".repeat(40))).toThrow(/not in beta's history/);
    expect(() => run("abc123")).toThrow(/full 40-character/);
    expect(() => run("--upload-pack=x")).toThrow(/full 40-character/);
    expect(() => run(NEWER)).toThrow(/only that commit can be built/);
  });

  it("refuses other events and a workflow sha that is not a full sha", () => {
    expect(() => resolveRun({ event: "pull_request", ref: "refs/heads/beta", workflowSha: W }, git())).toThrow(/pull_request event builds no trial image/);
    expect(() => resolveRun({ event: "push", ref: "refs/heads/beta", workflowSha: "HEAD" }, git())).toThrow(/workflow-sha/);
  });
});

describe("the remote build", () => {
  it("runs build-image.sh for the branch without its own power-off, checks cloudflared runs, and prints the image record", () => {
    const cmd = remoteBuildCommand("main");
    expect(cmd).toMatch(/^bash \/root\/clawbox-build-image\.sh --branch main --no-poweroff <\/dev\/null$/m);
    expect(cmd).toContain(`/usr/local/bin/cloudflared --version >/dev/null 2>&1 || exit 97\necho ${RECORD_MARKER}\ncat /etc/clawbox/trial-image`);
    expect(() => remoteBuildCommand("main; reboot")).toThrow();
  });

  it("reads the record after the last marker only", () => {
    const out = `${RECORD_MARKER}\nTRIAL_IMAGE_COMMIT=${NEWER}\n...\n${RECORD_MARKER}\nTRIAL_IMAGE_BRANCH=beta\nTRIAL_IMAGE_COMMIT=${SHA}\nTRIAL_IMAGE_BUILT_AT=x\n`;
    expect(parseImageRecord(out)).toEqual({ branch: "beta", commit: SHA, builtAt: "x" });
    expect(parseImageRecord("no marker")).toBeNull();
    expect(parseImageRecord(`${RECORD_MARKER}\nTRIAL_IMAGE_BRANCH=beta\nTRIAL_IMAGE_COMMIT=short\n`)).toBeNull();
  });

  it("describes the snapshot as clawbox-trial-base <full sha> <note>", () => {
    const text = snapshotDescription("dev", { branch: "beta", commit: SHA, builtAt: "2026-12-13T12:00:00Z" }, "42");
    expect(text).toBe(`clawbox-trial-base ${SHA} dev from beta, run 42, built 2026-12-13T12:00:00Z`);
  });
});

describe("build", () => {
  it("builds, snapshots with the target's labels and description, and deletes the server and the key", async () => {
    const cloud = fakeCloud();
    const { deps, outputs, ssh, dispose, trust } = makeDeps(cloud);
    quiet();
    const result = await build(BUILD, deps);

    expect(hetznerPaths(cloud.calls)).toEqual([
      "POST /ssh_keys", "POST /servers", "GET /servers/102",
      "POST /servers/102/actions/shutdown", "GET /servers/102",
      "POST /servers/102/actions/create_image", "GET /images/103",
      "DELETE /servers/102", "DELETE /ssh_keys/101",
    ]);
    const server = cloud.calls[1].body!;
    expect(server).toMatchObject({ server_type: "cax21", image: "ubuntu-22.04", location: "fsn1", ssh_keys: [101], labels: { [BUILD_LABEL]: "dev", "github-run": "42" } });
    expect(cloud.calls[0].body).toMatchObject({ labels: { [BUILD_LABEL]: "dev", "github-run": "42" } });
    expect(cloud.calls[5].body).toMatchObject({
      type: "snapshot",
      description: expect.stringMatching(new RegExp(`^clawbox-trial-base ${SHA} dev from beta, run 42, `)),
      labels: { [IMAGE_LABEL]: "dev", branch: "beta", commit: SHA, "github-run": "42" },
    });
    expect(cloud.calls.every((c) => c.auth === "Bearer hc-test")).toBe(true);
    expect(deps.mask).toHaveBeenCalledWith("203.0.113.7");
    expect(deps.mask).toHaveBeenCalledWith("2001:db8:1:2::");
    // The host key made for this run goes in through cloud-init and is the
    // only one SSH trusts for the server's address.
    expect(String(server.user_data)).toContain("ed25519_public: ssh-ed25519 AAAAHOST");
    expect(trust).toHaveBeenCalledWith("203.0.113.7");
    expect(trust.mock.invocationCallOrder[0]).toBeLessThan(ssh.mock.invocationCallOrder[0]);
    // SSH probe, upload of the checked-out build-image.sh, the build itself.
    expect(ssh.mock.calls.map((c) => String(c[2]).split("\n")[0])).toEqual(["true", "cat > /root/clawbox-build-image.sh", "set -e"]);
    expect(ssh.mock.calls[1][3]).toMatchObject({ input: Buffer.from("#!/bin/bash\n") });
    expect(result).toMatchObject({ imageId: "103", sizeGb: "3.46" });
    expect(outputs).toMatchObject({ image_id: "103", image_commit: SHA, image_size_gb: "3.46", build_seconds: expect.stringMatching(/^\d+$/), stage: "snapshot" });
    expect(dispose).toHaveBeenCalled();
  });

  it("makes no snapshot when the image holds another commit than the one asked for", async () => {
    const cloud = fakeCloud();
    const { deps, outputs } = makeDeps(cloud, {}, (cmd) => ({
      code: 0,
      stdout: cmd.includes(RECORD_MARKER) ? `${RECORD_MARKER}\nTRIAL_IMAGE_BRANCH=beta\nTRIAL_IMAGE_COMMIT=${NEWER}\n` : "",
    }));
    quiet();
    await expect(build(BUILD, deps)).rejects.toThrow(new RegExp(`holds ${NEWER}, not ${SHA}`));
    expect(hetznerPaths(cloud.calls).some((p) => p.includes("create_image"))).toBe(false);
    expect(hetznerPaths(cloud.calls).slice(-2)).toEqual(["DELETE /servers/102", "DELETE /ssh_keys/101"]);
    expect(outputs.image_id).toBeUndefined();
    expect(outputs.stage).toBe("verify the image");
  });

  it("refuses an image built from another branch, and still deletes the server and the key", async () => {
    const cloud = fakeCloud();
    const { deps } = makeDeps(cloud, {}, (cmd) => ({
      code: 0,
      stdout: cmd.includes(RECORD_MARKER) ? `${RECORD_MARKER}\nTRIAL_IMAGE_BRANCH=main\nTRIAL_IMAGE_COMMIT=${SHA}\n` : "",
    }));
    quiet();
    await expect(build(BUILD, deps)).rejects.toThrow(/built from main, not beta/);
    expect(hetznerPaths(cloud.calls)).not.toContain("POST /servers/102/actions/create_image");
    expect(hetznerPaths(cloud.calls).slice(-2)).toEqual(["DELETE /servers/102", "DELETE /ssh_keys/101"]);
  });

  it("fails on a failed build-image.sh, makes no snapshot and deletes the server and the key", async () => {
    const cloud = fakeCloud();
    const { deps, outputs, dispose } = makeDeps(cloud, {}, (cmd) => ({ code: cmd.includes(RECORD_MARKER) ? 1 : 0, stdout: "" }));
    quiet();
    await expect(build(BUILD, deps)).rejects.toThrow(/build-image\.sh failed/);
    expect(hetznerPaths(cloud.calls).some((p) => p.includes("create_image"))).toBe(false);
    expect(hetznerPaths(cloud.calls).slice(-2)).toEqual(["DELETE /servers/102", "DELETE /ssh_keys/101"]);
    expect(outputs).toEqual({ stage: "run build-image.sh" });
    expect(dispose).toHaveBeenCalled();
  });

  it("makes no snapshot of a build without a working cloudflared, and deletes the server and the key", async () => {
    const cloud = fakeCloud();
    const { deps, outputs } = makeDeps(cloud, {}, (cmd) => ({ code: cmd.includes(RECORD_MARKER) ? 97 : 0, stdout: "" }));
    quiet();
    await expect(build(BUILD, deps)).rejects.toThrow(/no cloudflared/);
    expect(hetznerPaths(cloud.calls).some((p) => p.includes("create_image"))).toBe(false);
    expect(hetznerPaths(cloud.calls).slice(-2)).toEqual(["DELETE /servers/102", "DELETE /ssh_keys/101"]);
    expect(outputs.image_id).toBeUndefined();
  });

  it("tries the next location when one has no server of the type, and stops at the last", async () => {
    const servers = (calls: Call[]) => calls.filter((c) => c.method === "POST" && c.url.endsWith("/servers"));
    const cloud = fakeCloud({ failCode: "resource_unavailable", fail: (c) => (c.body?.location === "fsn1" ? 412 : undefined) });
    const { deps } = makeDeps(cloud);
    quiet();
    await expect(build(BUILD, deps)).resolves.toMatchObject({ imageId: expect.any(String) });
    expect(servers(cloud.calls).map((c) => c.body!.location)).toEqual(["fsn1", "nbg1"]);

    const none = fakeCloud({ failCode: "resource_unavailable", fail: (c) => (c.method === "POST" && c.url.endsWith("/servers") ? 412 : undefined) });
    await expect(build(BUILD, makeDeps(none).deps)).rejects.toThrow(/POST \/v1\/servers answered 412 \(resource_unavailable\)/);
    expect(servers(none.calls).map((c) => c.body!.location)).toEqual(["fsn1", "nbg1", "hel1"]);
    expect(hetznerPaths(none.calls).at(-1)).toMatch(/^DELETE \/ssh_keys\//);
  });

  it("powers the server off when the clean shutdown does not finish in time", async () => {
    const cloud = fakeCloud({ shutdownWorks: false });
    const { deps } = makeDeps(cloud);
    quiet();
    await build(BUILD, deps);
    const paths = hetznerPaths(cloud.calls);
    expect(paths.indexOf("POST /servers/102/actions/poweroff")).toBeGreaterThan(paths.indexOf("POST /servers/102/actions/shutdown"));
    expect(paths.indexOf("POST /servers/102/actions/create_image")).toBeGreaterThan(paths.indexOf("POST /servers/102/actions/poweroff"));
  });

  it("ends within its budget when the snapshot never finishes, deleting it, the server and the key", async () => {
    const cloud = fakeCloud({ snapshotStatus: "creating" });
    const { deps, outputs, ssh } = makeDeps(cloud);
    quiet();
    await expect(build(BUILD, deps)).rejects.toThrow(/timed out waiting for the snapshot/);
    expect(deps.now()).toBeLessThanOrEqual(DEFAULTS.buildBudgetMs + DEFAULTS.pollMs);
    expect(hetznerPaths(cloud.calls).filter((p) => p.startsWith("DELETE"))).toEqual(["DELETE /images/103", "DELETE /servers/102", "DELETE /ssh_keys/101"]);
    expect(outputs.image_id).toBeUndefined();
    expect(ssh.mock.calls[2][3]?.timeoutMs).toBeLessThanOrEqual(DEFAULTS.buildBudgetMs);
  });

  it("fails on a snapshot that ends in another state, and outputs no image", async () => {
    const cloud = fakeCloud({ snapshotStatus: "unavailable" });
    const { deps, outputs } = makeDeps(cloud);
    quiet();
    await expect(build(BUILD, deps)).rejects.toThrow(/snapshot 103 is unavailable/);
    expect(outputs.image_id).toBeUndefined();
    expect(outputs.stage).toBe("snapshot");
    expect(hetznerPaths(cloud.calls).slice(-3)).toEqual(["DELETE /images/103", "DELETE /servers/102", "DELETE /ssh_keys/101"]);
  });

  it("names the failed call and its status, never the token, and does not retry a create", async () => {
    const cloud = fakeCloud({ fail: (c) => (c.method === "POST" && c.url.endsWith("/servers") ? 503 : undefined) });
    const { deps } = makeDeps(cloud);
    quiet();
    const err = await build(BUILD, deps).catch((e) => e);
    expect(err.message).toBe("Hetzner POST /v1/servers answered 503 (boom)");
    expect(err.message).not.toContain("hc-test");
    expect(hetznerPaths(cloud.calls).filter((p) => p === "POST /servers")).toHaveLength(1);
    expect(hetznerPaths(cloud.calls).at(-1)).toBe("DELETE /ssh_keys/101");
  });

  it("retries a read that met a 5xx", async () => {
    let failures = 2;
    const cloud = fakeCloud({ fail: (c) => (c.method === "GET" && c.url.includes("/servers/") && failures-- > 0 ? 502 : undefined) });
    const { deps } = makeDeps(cloud);
    quiet();
    await expect(build(BUILD, deps)).resolves.toMatchObject({ imageId: "103" });
  });
});

const snapshot = (id: number, channel: string, created: string, extra: Partial<Image> = {}): Image => ({
  id, type: "snapshot", status: "available", created,
  labels: { [IMAGE_LABEL]: channel, branch: channel === "dev" ? "beta" : "main", commit: SHA, "github-run": String(id) },
  description: `clawbox-trial-base ${SHA} ${channel} from x, run ${id}`,
  ...extra,
});
// Labelled by hand like the workflow's, but not made by it.
const handMade = (id: number, channel: string, created: string): Image =>
  ({ id, type: "snapshot", status: "available", created, labels: { [IMAGE_LABEL]: channel }, description: "made by hand" });

const prodDeployments: Deployment[] = [
  { uid: "dpl_old", name: "site", target: "production", readyState: "READY", created: 1, meta: { githubCommitRef: "main", githubCommitSha: "1".repeat(40) } },
  { uid: "dpl_prod", name: "site", target: "production", readyState: "READY", created: 3, meta: { githubCommitRef: "main", githubCommitSha: "2".repeat(40) } },
  { uid: "dpl_building", name: "site", target: "production", readyState: "BUILDING", created: 4, meta: { githubCommitRef: "main", githubCommitSha: "3".repeat(40) } },
  { uid: "dpl_preview", name: "site", target: null, readyState: "READY", created: 5, meta: { githubCommitRef: "develop", githubCommitSha: "4".repeat(40) } },
  { uid: "dpl_feature", name: "site", target: null, readyState: "READY", created: 6, meta: { githubCommitRef: "feature", githubCommitSha: "5".repeat(40) } },
];

describe("isWorkflowSnapshot", () => {
  it("knows the workflow's own snapshots by label, run, commit and description", () => {
    expect(isWorkflowSnapshot(snapshot(1, "dev", "x"), "dev")).toBe(true);
    expect(isWorkflowSnapshot(snapshot(1, "dev", "x"), "production")).toBe(false);
    expect(isWorkflowSnapshot(handMade(1, "dev", "x"), "dev")).toBe(false);
    expect(isWorkflowSnapshot(snapshot(1, "dev", "x", { description: `clawbox-trial-base ${NEWER} dev` }), "dev")).toBe(false);
    expect(isWorkflowSnapshot(snapshot(1, "dev", "x", { type: "backup" }), "dev")).toBe(false);
  });
});

describe("setWebsiteImage", () => {
  const vercel = (calls: Call[]) => calls.filter((c) => c.url.startsWith("https://api.vercel.com"));

  it("changes production's own variable in place, and reads it back", async () => {
    const cloud = fakeCloud({
      envs: [{ id: "env1", key: ENV_KEY, target: ["production"] }, { id: "env2", key: ENV_KEY, target: ["preview"], gitBranch: "develop" }],
      envValues: { env1: "444" },
    });
    const { deps } = makeDeps(cloud, { VERCEL_TRIAL_TEAM: "team_x" });
    quiet();
    await expect(setWebsiteImage("production", "555", deps)).resolves.toMatchObject({ target: "production", created: false, previous: "444", verified: true });
    const [list, read, patch, list2, read2] = vercel(cloud.calls);
    expect(list.url).toBe("https://api.vercel.com/v10/projects/prj_test/env?teamId=team_x");
    expect(read).toMatchObject({ method: "GET", url: "https://api.vercel.com/v1/projects/prj_test/env/env1?teamId=team_x" });
    expect(patch).toMatchObject({ method: "PATCH", url: "https://api.vercel.com/v9/projects/prj_test/env/env1?teamId=team_x", body: { value: "555" }, auth: "Bearer vc-test" });
    expect([list2.method, read2.url]).toEqual(["GET", read.url]);
    expect(vercel(cloud.calls)).toHaveLength(5);
  });

  it("creates dev's variable for preview on the develop branch only, never a branchless preview one", async () => {
    const cloud = fakeCloud({
      envs: [{ id: "env9", key: ENV_KEY, target: "preview" }, { id: "env8", key: ENV_KEY, target: ["preview"], gitBranch: "other" }],
      envValues: { env9: "77", env8: "88" },
    });
    const { deps } = makeDeps(cloud);
    quiet();
    // The branchless preview variable is what develop used until now: kept, unchanged.
    await expect(setWebsiteImage("dev", "556", deps)).resolves.toMatchObject({ target: "preview", gitBranch: "develop", created: true, previous: "", shared: "77", verified: true });
    expect(vercel(cloud.calls)[1]).toMatchObject({ method: "GET", url: "https://api.vercel.com/v1/projects/prj_test/env/env9" });
    expect(vercel(cloud.calls)[2]).toMatchObject({
      method: "POST",
      url: "https://api.vercel.com/v10/projects/prj_test/env",
      body: { key: ENV_KEY, value: "556", type: "encrypted", target: ["preview"], gitBranch: "develop" },
    });
    expect(vercel(cloud.calls).some((c) => c.method === "PATCH")).toBe(false);
  });

  it("never switches a variable another environment shares, nor one set twice", async () => {
    quiet();
    const shared = fakeCloud({ envs: [{ id: "e", key: ENV_KEY, target: ["production", "preview"], gitBranch: "develop" }] });
    await expect(setWebsiteImage("dev", "1", makeDeps(shared).deps)).rejects.toThrow(/shared with production/);
    expect(vercel(shared.calls).map((c) => c.method)).toEqual(["GET"]);
    const twice = fakeCloud({ envs: [{ id: "a", key: ENV_KEY, target: "production" }, { id: "b", key: ENV_KEY, target: ["production"] }] });
    await expect(setWebsiteImage("production", "1", makeDeps(twice).deps)).rejects.toThrow(/set 2 times/);
    expect(vercel(twice.calls).map((c) => c.method)).toEqual(["GET"]);
  });

  it("fails when the value does not read back as written, and is unverified when it cannot be read", async () => {
    quiet();
    const stuck = fakeCloud({ envs: [{ id: "env1", key: ENV_KEY, target: ["production"] }], envValues: { env1: "4" }, patchIgnored: true });
    await expect(setWebsiteImage("production", "5", makeDeps(stuck).deps)).rejects.toThrow(/reads back as "4", not 5/);
    const sensitive = fakeCloud({ envs: [{ id: "env1", key: ENV_KEY, target: ["production"] }], sensitive: true });
    await expect(setWebsiteImage("production", "5", makeDeps(sensitive).deps)).resolves.toMatchObject({ previous: null, verified: false });
  });

  it("knows no other target", async () => {
    await expect(setWebsiteImage("staging", "7", makeDeps(fakeCloud()).deps)).rejects.toThrow(/no website environment/);
  });
});

describe("redeployWebsite", () => {
  it("picks the newest ready production deployment, or the newest ready develop preview", () => {
    expect(pickCurrentDeployment(prodDeployments, "production")?.uid).toBe("dpl_prod");
    expect(pickCurrentDeployment(prodDeployments, "dev")?.uid).toBe("dpl_preview");
    expect(pickCurrentDeployment(prodDeployments.filter((d) => d.uid !== "dpl_preview"), "dev")).toBeNull();
  });

  it("rebuilds the deployment production serves at its own revision, and waits for it", async () => {
    const cloud = fakeCloud({ deployments: prodDeployments, redeployState: "READY" });
    const { deps, outputs } = makeDeps(cloud, { VERCEL_TRIAL_TEAM: "team_x" });
    quiet();
    await expect(redeployWebsite("production", deps)).resolves.toEqual({ from: "dpl_prod", id: "dpl_new", sha: "2".repeat(40), state: "READY", serving: true });
    expect(cloud.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "GET /v9/projects/prj_test", "GET /v13/deployments/dpl_prod", "POST /v13/deployments", "GET /v13/deployments/dpl_new",
    ]);
    const create = cloud.calls[2];
    expect(create.body).toEqual({ name: "site", deploymentId: "dpl_prod", withLatestCommit: false, target: "production" });
    expect(new URL(create.url).searchParams.get("forceNew")).toBe("1");
    expect(cloud.calls.every((c) => new URL(c.url).searchParams.get("teamId") === "team_x")).toBe(true);
    expect(outputs.redeployment).toBe("dpl_new");
  });

  it("after a rollback rebuilds the rolled-back-to deployment, not the newest", async () => {
    const cloud = fakeCloud({ deployments: prodDeployments, productionId: "dpl_old" });
    quiet();
    await expect(redeployWebsite("production", makeDeps(cloud).deps)).resolves.toMatchObject({ from: "dpl_old", sha: "1".repeat(40) });
    expect(cloud.calls[2].body).toMatchObject({ deploymentId: "dpl_old", withLatestCommit: false });
  });

  it("rebuilds the develop preview without a production target", async () => {
    const cloud = fakeCloud({ deployments: prodDeployments });
    quiet();
    await expect(redeployWebsite("dev", makeDeps(cloud).deps)).resolves.toMatchObject({ from: "dpl_preview" });
    const q = new URL(cloud.calls[0].url).searchParams;
    expect([q.get("branch"), q.get("target"), q.get("state")]).toEqual(["develop", null, "READY"]);
    expect(cloud.calls[1].body).toEqual({ name: "site", deploymentId: "dpl_preview", withLatestCommit: false });
  });

  it("fails on another revision, a failed build, or no current deployment, and accepts a reply without a revision", async () => {
    quiet();
    const moved = fakeCloud({ deployments: prodDeployments, redeployMeta: { githubCommitSha: "9".repeat(40) } });
    await expect(redeployWebsite("production", makeDeps(moved).deps)).rejects.toThrow(/at 9{40}, not the current 2{40}/);
    const broken = fakeCloud({ deployments: prodDeployments, redeployState: "ERROR" });
    await expect(redeployWebsite("production", makeDeps(broken).deps)).rejects.toThrow(/ended ERROR/);
    for (const cloud of [fakeCloud({ deployments: prodDeployments, productionId: "dpl_building" }), fakeCloud({ deployments: prodDeployments, productionId: null })]) {
      await expect(redeployWebsite("production", makeDeps(cloud).deps)).rejects.toThrow(/no ready production deployment/);
      expect(cloud.calls.some((c) => c.method === "POST")).toBe(false);
    }
    await expect(redeployWebsite("dev", makeDeps(fakeCloud({ deployments: prodDeployments.slice(0, 3) })).deps)).rejects.toThrow(/no ready preview \(develop\) deployment/);
    const silent = fakeCloud({ deployments: prodDeployments, redeployMeta: {} });
    await expect(redeployWebsite("production", makeDeps(silent).deps)).resolves.toMatchObject({ state: "READY" });
  });

  it("reports a redeployment still building when its wait is over", async () => {
    const cloud = fakeCloud({ deployments: prodDeployments, redeployState: "BUILDING" });
    quiet();
    await expect(redeployWebsite("production", makeDeps(cloud).deps)).resolves.toMatchObject({ id: "dpl_new", state: "BUILDING" });
  });
});

describe("publish", () => {
  const order = (calls: Call[]) => calls.map((c) => `${c.method} ${new URL(c.url).hostname}${new URL(c.url).pathname}`);
  // A snapshot an earlier website deployment was built with.
  const live = (i: Image): Image => ({ ...i, labels: { ...i.labels, [LIVE_LABEL]: "1700000000" } });

  it("deletes nothing until a real run has been checked by hand, and still redeploys and labels the snapshot", async () => {
    const cloud = fakeCloud({
      envs: [{ id: "envp", key: ENV_KEY, target: ["production"] }],
      envValues: { envp: "4" },
      deployments: prodDeployments,
      images: [1, 2, 3, 4, 5].map((id) => snapshot(id, "production", `2026-12-0${id}T00:00:00Z`)),
    });
    const { deps } = makeDeps(cloud, { TRIAL_IMAGE_PRUNE_AFTER_HAND_CHECK: "" });
    quiet();
    const result = await publish({ channel: "production", imageId: "5" }, deps);
    expect(result).toMatchObject({ verified: true, redeploy: { state: "READY" }, deleted: [] });
    // No API answer says which image the served deployment uses: nothing goes.
    // The label is set all the same: retention needs it once it is switched on.
    expect(cloud.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(cloud.calls.filter((c) => c.method === "PUT").map((c) => new URL(c.url).pathname)).toEqual(["/v1/images/5"]);
    expect(cloud.images.get(5)!.labels[LIVE_LABEL]).toMatch(/^[0-9]+$/);
    expect(cloud.calls.some((c) => c.method === "POST")).toBe(true);
  });


  it("switches the website, verifies it, redeploys, then prunes beyond the kept snapshots", async () => {
    const cloud = fakeCloud({
      envs: [{ id: "envp", key: ENV_KEY, target: ["production"] }],
      envValues: { envp: "4" },
      deployments: prodDeployments,
      images: [
        snapshot(1, "production", "2026-12-01T00:00:00Z"),
        snapshot(2, "production", "2026-12-02T00:00:00Z", { protection: { delete: true } }),
        snapshot(3, "production", "2026-12-03T00:00:00Z"),
        live(snapshot(4, "production", "2026-12-04T00:00:00Z")),
        snapshot(5, "production", "2026-12-05T00:00:00Z"),
        snapshot(6, "dev", "2026-11-01T00:00:00Z"),
        handMade(7, "production", "2026-10-01T00:00:00Z"),
      ],
    });
    const { deps, outputs } = makeDeps(cloud);
    quiet();
    const result = await publish({ channel: "production", imageId: "5" }, deps);
    const o = order(cloud.calls);
    const switched = o.indexOf("PATCH api.vercel.com/v9/projects/prj_test/env/envp");
    const redeploy = o.indexOf("POST api.vercel.com/v13/deployments");
    const firstDelete = o.findIndex((c) => c.startsWith("DELETE"));
    expect(switched).toBeGreaterThan(-1);
    expect(redeploy).toBeGreaterThan(switched);
    expect(firstDelete).toBeGreaterThan(redeploy);
    // Newest three kept (5, 4, 3), the protected one kept, the other target's
    // and the hand-made one untouched.
    expect(result.deleted).toEqual([1]);
    expect(o.filter((c) => c.startsWith("DELETE"))).toEqual(["DELETE api.hetzner.cloud/v1/images/1"]);
    expect(outputs).toMatchObject({ switched: `${ENV_KEY}=5 (production)`, redeployment: "dpl_new (READY, from dpl_prod)", deleted: "1", stage: "retention" });
  });

  it("keeps the image the website pointed at until now, counts only available snapshots, and drops failed ones", async () => {
    const cloud = fakeCloud({
      envs: [{ id: "envp", key: ENV_KEY, target: ["production"] }],
      deployments: prodDeployments,
      envValues: { envp: "1" },
      images: [
        snapshot(10, "production", "2026-11-30T00:00:00Z"),
        live(snapshot(1, "production", "2026-12-01T00:00:00Z")),
        snapshot(2, "production", "2026-12-02T00:00:00Z"),
        snapshot(3, "production", "2026-12-03T00:00:00Z", { status: "unavailable" }),
        snapshot(4, "production", "2026-12-04T00:00:00Z"),
        snapshot(5, "production", "2026-12-05T00:00:00Z", { status: "creating" }),
        snapshot(6, "production", "2026-12-06T00:00:00Z"),
      ],
    });
    quiet();
    // Kept: 6 (published), 4 and 2 (with 6 the newest three), 1 (the website's
    // until now: older than those, so only that keeps it), 5 (still being
    // made). Gone: 3 (failed), 10 (old).
    await expect(publish({ channel: "production", imageId: "6" }, makeDeps(cloud).deps)).resolves.toMatchObject({ previous: "1", deleted: [3, 10] });
  });

  it("deletes no snapshot when the previous or the new value cannot be read back", async () => {
    const cloud = fakeCloud({
      envs: [{ id: "envp", key: ENV_KEY, target: ["production"] }],
      deployments: prodDeployments,
      sensitive: true,
      images: [1, 2, 3, 4, 5].map((id) => snapshot(id, "production", `2026-12-0${id}T00:00:00Z`)),
    });
    quiet();
    await expect(publish({ channel: "production", imageId: "5" }, makeDeps(cloud).deps)).resolves.toMatchObject({ previous: null, verified: false, deleted: [] });
    expect(cloud.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(cloud.calls.some((c) => c.method === "PATCH")).toBe(true);
  });

  it("deletes nothing when no older available snapshot stays as a backup", async () => {
    const cloud = fakeCloud({
      deployments: prodDeployments,
      images: [snapshot(1, "dev", "2026-12-01T00:00:00Z", { status: "unavailable" }), snapshot(2, "dev", "2026-12-02T00:00:00Z")],
    });
    quiet();
    await expect(publish({ channel: "dev", imageId: "2" }, makeDeps(cloud).deps)).resolves.toMatchObject({ deleted: [] });
    expect(cloud.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("keeps the image a preview-wide variable named when dev gets its own develop variable", async () => {
    const cloud = fakeCloud({
      envs: [{ id: "envAll", key: ENV_KEY, target: ["preview"] }],
      envValues: { envAll: "1" },
      deployments: prodDeployments,
      images: [1, 2, 3, 4, 5].map((id) => snapshot(id, "dev", `2026-12-0${id}T00:00:00Z`)).map((i) => (i.id === 3 ? live(i) : i)),
    });
    quiet();
    // 1 is older than the last recorded image (3) and beyond the newest three: only the variable keeps it.
    await expect(publish({ channel: "dev", imageId: "5" }, makeDeps(cloud).deps)).resolves.toMatchObject({ created: true, previous: "", shared: "1", deleted: [2] });
    expect(cloud.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("keeps the image the variable for all previews names on every dev run, not only the first", async () => {
    const cloud = fakeCloud({
      envs: [{ id: "envAll", key: ENV_KEY, target: ["preview"] }, { id: "envDev", key: ENV_KEY, target: ["preview"], gitBranch: "develop" }],
      envValues: { envAll: "1", envDev: "4" },
      deployments: prodDeployments,
      images: [1, 2, 3, 4, 5].map((id) => snapshot(id, "dev", `2026-12-0${id}T00:00:00Z`)).map((i) => (i.id === 4 ? live(i) : i)),
    });
    quiet();
    // Other preview branches still read 1: only 2 goes.
    await expect(publish({ channel: "dev", imageId: "5" }, makeDeps(cloud).deps)).resolves.toMatchObject({ created: false, previous: "4", shared: "1", deleted: [2] });
    expect(cloud.calls.filter((c) => c.method === "PATCH").map((c) => new URL(c.url).pathname)).toEqual(["/v9/projects/prj_test/env/envDev"]);
  });

  it("keeps the image the replaced deployment was built with, also after publishes whose redeployment failed", async () => {
    // 1 went live. 3 and 4 were written to the variable, but their
    // redeployments failed: the website still serves a deployment built with 1.
    const cloud = fakeCloud({
      envs: [{ id: "envp", key: ENV_KEY, target: ["production"] }],
      envValues: { envp: "4" },
      deployments: prodDeployments,
      images: [snapshot(9, "production", "2026-11-25T00:00:00Z"), ...[1, 2, 3, 4, 5].map((id) => snapshot(id, "production", `2026-12-0${id}T00:00:00Z`))
        .map((i) => (i.id === 1 ? live(i) : i))],
    });
    quiet();
    // 9 is older than 1 and goes; 2 was made after 1, so it stays this time.
    await expect(publish({ channel: "production", imageId: "5" }, makeDeps(cloud).deps)).resolves.toMatchObject({ previous: "4", deleted: [9] });
    // The published snapshot is labelled as the website's before anything is deleted, its other labels kept.
    const o = order(cloud.calls);
    const put = cloud.calls.find((c) => c.method === "PUT")!;
    expect(new URL(put.url).pathname).toBe("/v1/images/5");
    expect(put.body!.labels).toMatchObject({ [IMAGE_LABEL]: "production", commit: SHA, "github-run": "5" });
    expect((put.body!.labels as Record<string, string>)[LIVE_LABEL]).toMatch(/^[0-9]+$/);
    expect(o.indexOf("PUT api.hetzner.cloud/v1/images/5")).toBeGreaterThan(o.indexOf("POST api.vercel.com/v13/deployments"));
    expect(o.indexOf("PUT api.hetzner.cloud/v1/images/5")).toBeLessThan(o.findIndex((c) => c.startsWith("DELETE")));
  });

  it("keeps the image a deployment checked by hand was built with when retention is switched on later", async () => {
    // 1 went live and was checked by hand while retention was still off. 4 was
    // written to the variable, but its redeployment failed: the website still
    // serves the deployment built with 1 when the switch goes on and 5 goes out.
    const opts: NonNullable<Parameters<typeof fakeCloud>[0]> = {
      envs: [{ id: "envp", key: ENV_KEY, target: ["production"] }],
      envValues: { envp: "2" },
      deployments: prodDeployments,
      images: [snapshot(9, "production", "2026-11-25T00:00:00Z"), ...[1, 2, 3, 4, 5].map((id) => snapshot(id, "production", `2026-12-0${id}T00:00:00Z`))],
    };
    const cloud = fakeCloud(opts);
    const off = { TRIAL_IMAGE_PRUNE_AFTER_HAND_CHECK: "" };
    quiet();
    await expect(publish({ channel: "production", imageId: "1" }, makeDeps(cloud, off).deps)).resolves.toMatchObject({ redeploy: { state: "READY" }, deleted: [] });
    expect(cloud.images.get(1)!.labels[LIVE_LABEL]).toMatch(/^[0-9]+$/);
    opts.redeployState = "ERROR";
    await expect(publish({ channel: "production", imageId: "4" }, makeDeps(cloud, off).deps)).rejects.toThrow(/ended ERROR/);
    expect(cloud.images.get(4)!.labels[LIVE_LABEL]).toBeUndefined();
    expect(cloud.calls.some((c) => c.method === "DELETE")).toBe(false);
    opts.redeployState = "READY";
    // Kept: 5 (published), 4 and 3 (with 5 the newest three), 1 (the replaced
    // deployment's, by its label alone), 2 (made after 1). Gone: 9.
    await expect(publish({ channel: "production", imageId: "5" }, makeDeps(cloud).deps)).resolves.toMatchObject({ previous: "4", deleted: [9] });
  });

  it("deletes nothing as new as the last snapshot recorded as the website's, and nothing without such a record", async () => {
    // 1 is live, but its label could not be written; 4 was written to the
    // variable and its redeployment failed. The last record is 9: 1 and 2 were
    // made after it and stay, only 8 goes.
    const images = () => [1, 2, 3, 4, 5].map((id) => snapshot(id, "production", `2026-12-0${id}T00:00:00Z`));
    const envs = { envs: [{ id: "envp", key: ENV_KEY, target: ["production"] }], envValues: { envp: "4" }, deployments: prodDeployments };
    const recorded = fakeCloud({ ...envs, images: [snapshot(8, "production", "2026-11-20T00:00:00Z"), live(snapshot(9, "production", "2026-11-25T00:00:00Z")), ...images()] });
    quiet();
    await expect(publish({ channel: "production", imageId: "5" }, makeDeps(recorded).deps)).resolves.toMatchObject({ previous: "4", deleted: [8] });
    // No earlier snapshot carries the label at all: nothing goes.
    const unrecorded = fakeCloud({ ...envs, images: [snapshot(8, "production", "2026-11-20T00:00:00Z"), ...images()] });
    await expect(publish({ channel: "production", imageId: "5" }, makeDeps(unrecorded).deps)).resolves.toMatchObject({ previous: "4", deleted: [] });
    expect(unrecorded.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("neither labels nor deletes when production does not serve the ready redeployment, as after a rollback", async () => {
    const cloud = fakeCloud({
      envs: [{ id: "envp", key: ENV_KEY, target: ["production"] }],
      envValues: { envp: "4" },
      deployments: prodDeployments,
      redeploySubstate: "STAGED",
      images: [snapshot(9, "production", "2026-11-25T00:00:00Z"), ...[1, 2, 3, 4, 5].map((id) => snapshot(id, "production", `2026-12-0${id}T00:00:00Z`)).map((i) => (i.id === 4 ? live(i) : i))],
    });
    const { deps, outputs } = makeDeps(cloud);
    quiet();
    // Ready, never promoted: waited for until the redeployment's time is up.
    await expect(publish({ channel: "production", imageId: "5" }, deps)).resolves.toMatchObject({ redeploy: { state: "READY", serving: false }, deleted: [] });
    expect(cloud.calls.some((c) => c.method === "DELETE" || c.method === "PUT")).toBe(false);
    expect(outputs.redeployment).toBe("dpl_new (READY, not serving production, from dpl_prod)");
    // The develop preview has no such state: it is served once it is ready.
    const dev = fakeCloud({ deployments: prodDeployments, redeploySubstate: "STAGED", images: [snapshot(2, "dev", "2026-12-02T00:00:00Z")] });
    await expect(publish({ channel: "dev", imageId: "2" }, makeDeps(dev).deps)).resolves.toMatchObject({ redeploy: { state: "READY", serving: true } });
    expect(dev.calls.filter((c) => c.method === "PUT").map((c) => new URL(c.url).pathname)).toEqual(["/v1/images/2"]);
  });

  it("deletes nothing when the snapshot cannot be labelled as the website's, or the redeployment is not ready yet", async () => {
    const images = () => [1, 2, 3, 4, 5].map((id) => snapshot(id, "production", `2026-12-0${id}T00:00:00Z`));
    quiet();
    const refused = fakeCloud({ deployments: prodDeployments, images: images(), fail: (c) => (c.method === "PUT" ? 423 : undefined) });
    await expect(publish({ channel: "production", imageId: "5" }, makeDeps(refused).deps)).resolves.toMatchObject({ redeploy: { state: "READY" }, deleted: [] });
    expect(refused.calls.some((c) => c.method === "DELETE")).toBe(false);
    const building = fakeCloud({ deployments: prodDeployments, images: images(), redeployState: "BUILDING" });
    await expect(publish({ channel: "production", imageId: "5" }, makeDeps(building).deps)).resolves.toMatchObject({ redeploy: { state: "BUILDING" }, deleted: [] });
    expect(building.calls.some((c) => c.method === "DELETE" || c.method === "PUT")).toBe(false);
  });

  it("says the website was switched when reading it back fails", async () => {
    let lists = 0;
    const cloud = fakeCloud({
      envs: [{ id: "envp", key: ENV_KEY, target: ["production"] }],
      fail: (c) => (c.method === "GET" && c.url.includes("/v10/projects/") && ++lists > 1 ? 403 : undefined),
      images: [snapshot(5, "production", "2026-12-05T00:00:00Z")],
    });
    const { deps, outputs } = makeDeps(cloud);
    quiet();
    await expect(publish({ channel: "production", imageId: "5" }, deps)).rejects.toThrow(/answered 403/);
    expect(outputs.switched).toBe(`${ENV_KEY}=5 (production), not read back`);
    expect(outputs.stage).toBe("switch the website");
  });

  it("deletes nothing when the redeployment is not at the current revision", async () => {
    const cloud = fakeCloud({
      deployments: prodDeployments,
      redeployMeta: { githubCommitSha: "9".repeat(40) },
      images: [1, 2, 3, 4, 5].map((id) => snapshot(id, "production", `2026-12-0${id}T00:00:00Z`)),
    });
    const { deps, outputs } = makeDeps(cloud);
    quiet();
    await expect(publish({ channel: "production", imageId: "5" }, deps)).rejects.toThrow(/redeployment/);
    expect(cloud.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(outputs.stage).toBe("redeploy the website");
  });

  it("refuses an image of the other target, one not available, or one it did not make, before touching the website", async () => {
    quiet();
    for (const image of [
      snapshot(9, "dev", "2026-12-01T00:00:00Z"),
      snapshot(9, "production", "2026-12-01T00:00:00Z", { status: "creating" }),
      snapshot(9, "production", "2026-12-01T00:00:00Z", { type: "backup" }),
      handMade(9, "production", "2026-12-01T00:00:00Z"),
    ]) {
      const cloud = fakeCloud({ images: [image] });
      await expect(publish({ channel: "production", imageId: "9" }, makeDeps(cloud).deps)).rejects.toThrow(/image 9 is not/);
      expect(cloud.calls.some((c) => !c.url.startsWith("https://api.hetzner.cloud"))).toBe(false);
      expect(cloud.calls.some((c) => c.method === "DELETE")).toBe(false);
    }
  });

  it("deletes nothing when the website could not be switched", async () => {
    const cloud = fakeCloud({
      images: [1, 2, 3, 4].map((id) => snapshot(id, "dev", `2026-12-0${id}T00:00:00Z`)),
      fail: (c) => (c.url.startsWith("https://api.vercel.com") && c.method !== "GET" ? 403 : undefined),
    });
    quiet();
    await expect(publish({ channel: "dev", imageId: "4" }, makeDeps(cloud).deps)).rejects.toThrow(/Vercel POST \/v10\/projects\/<project>\/env answered 403/);
    expect(cloud.calls.some((c) => c.method === "DELETE")).toBe(false);
  });
});

describe("cleanup", () => {
  it("deletes build servers and keys older than 2 h, and leaves newer ones of other runs", async () => {
    const cloud = fakeCloud({
      servers: [{ id: 1, created: "2026-12-13T09:30:00Z" }, { id: 2, created: "2026-12-13T10:30:00Z" }],
      keys: [{ id: 3, created: "2026-12-13T09:00:00Z" }, { id: 4, created: "2026-12-13T11:00:00Z" }],
    });
    const { deps } = makeDeps(cloud);
    deps.now = () => Date.parse("2026-12-13T12:00:00Z");
    quiet();
    await expect(cleanup({ channel: "dev", runId: "42" }, deps)).resolves.toEqual({ servers: [1], keys: [3] });
    expect(hetznerPaths(cloud.calls).filter((p) => p.startsWith("DELETE"))).toEqual(["DELETE /servers/1", "DELETE /ssh_keys/3"]);
    expect(cloud.calls[0].url).toContain(`label_selector=${encodeURIComponent(`${BUILD_LABEL}=dev,github-run=42`)}`);
    // Only build servers are ever listed: nothing else in the project (the
    // website's pool) is looked at or touched.
    expect(cloud.calls.every((c) => c.method !== "GET" || c.url.includes(`label_selector=${encodeURIComponent(BUILD_LABEL)}`))).toBe(true);
  });

  it("deletes this run's own server and key however new they are", async () => {
    const now = "2026-12-13T11:59:00Z";
    const cloud = fakeCloud({ ownServers: [{ id: 7, created: now }], ownKeys: [{ id: 8, created: now }], servers: [{ id: 7, created: now }] });
    const { deps } = makeDeps(cloud);
    deps.now = () => Date.parse("2026-12-13T12:00:00Z");
    quiet();
    await expect(cleanup({ channel: "dev", runId: "42" }, deps)).resolves.toEqual({ servers: [7], keys: [8] });
    expect(hetznerPaths(cloud.calls).filter((p) => p.startsWith("DELETE"))).toEqual(["DELETE /servers/7", "DELETE /ssh_keys/8"]);
  });

  it("fails when a delete is refused, after trying every one, so a leaked server is a red run", async () => {
    const cloud = fakeCloud({
      ownServers: [{ id: 7, created: "2026-12-13T11:00:00Z" }],
      ownKeys: [{ id: 8, created: "2026-12-13T11:00:00Z" }],
      fail: (c) => (c.method === "DELETE" && c.url.endsWith("/servers/7") ? 423 : undefined),
    });
    const { deps } = makeDeps(cloud);
    quiet();
    await expect(cleanup({ channel: "dev", runId: "42" }, deps)).rejects.toThrow(/delete by hand: build server 7/);
    expect(hetznerPaths(cloud.calls)).toContain("DELETE /ssh_keys/8");
  });

  it("deletes this run's own server and key when a list of older ones cannot be read, and still fails", async () => {
    const cloud = fakeCloud({
      ownServers: [{ id: 7, created: "2026-12-13T11:00:00Z" }],
      ownKeys: [{ id: 8, created: "2026-12-13T11:00:00Z" }],
      fail: (c) => (c.method === "GET" && c.url.includes("/ssh_keys?") && !c.url.includes("github-run") ? 500 : undefined),
    });
    const { deps } = makeDeps(cloud);
    quiet();
    await expect(cleanup({ channel: "dev", runId: "42" }, deps)).rejects.toThrow(/could not list older build SSH keys/);
    expect(hetznerPaths(cloud.calls).filter((p) => p.startsWith("DELETE"))).toEqual(["DELETE /servers/7", "DELETE /ssh_keys/8"]);
  });
});

describe("SSH to the build server", () => {
  it("trusts the pinned host key only", () => {
    const args = sshArgs({ file: "/t/id", knownHosts: "/t/kh" }, "203.0.113.7", "true");
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args).toContain("UserKnownHostsFile=/t/kh");
    expect(args).toContain("HostKeyAlgorithms=ssh-ed25519");
    expect(args.join(" ")).not.toMatch(/accept-new|StrictHostKeyChecking=no/);
    expect(args.slice(-2)).toEqual(["root@203.0.113.7", "true"]);
  });

  it("hands the host key over as cloud-config cloud-init reads", () => {
    const priv = "host-private-key-placeholder\nAAA\nBBB\n";
    const text = cloudConfig({ hostPrivateKey: priv, hostPublicKey: "ssh-ed25519 AAAAHOST" });
    expect(text.startsWith("#cloud-config\n")).toBe(true);
    expect(yaml.load(text)).toEqual({ ssh_keys: { ed25519_private: priv, ed25519_public: "ssh-ed25519 AAAAHOST" } });
  });

  it("does not retry a create whose request never got an answer", async () => {
    const cloud = fakeCloud();
    const fetch = cloud.fetch.getMockImplementation()!;
    cloud.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && url.endsWith("/servers")) throw new TypeError("fetch failed");
      return fetch(url, init);
    });
    const { deps } = makeDeps(cloud);
    quiet();
    await expect(build(BUILD, deps)).rejects.toThrow("Hetzner POST /v1/servers failed: TypeError");
    expect(cloud.fetch.mock.calls.filter(([u, i]) => i?.method === "POST" && String(u).endsWith("/servers"))).toHaveLength(1);
  });
});

describe("--dry-run", () => {
  it("runs both targets through without credentials and without a request leaving the process", async () => {
    const realFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in a dry run"));
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m) => { lines.push(String(m)); });
    const env = { GITHUB_OUTPUT: "", HCLOUD_TRIAL_PROD_TOKEN: "token-placeholder-p", VERCEL_TRIAL_ENV_TOKEN: "token-placeholder-v" };
    await expect(main(["build", "--branch", "beta", "--commit", SHA, "--run-id", "1", "--dry-run"], env)).resolves.toMatchObject({ record: { commit: SHA } });
    await expect(main(["build", "--branch", "main", "--commit", NEWER, "--run-id", "2", "--dry-run"], env)).resolves.toMatchObject({ record: { commit: NEWER, branch: "main" } });
    await expect(main(["publish", "--branch", "beta", "--image", "11", "--dry-run"], env)).resolves.toMatchObject({ target: "preview", gitBranch: "develop", verified: true, redeploy: { id: "dpl_redeploy", from: "dpl_current" } });
    await expect(main(["publish", "--branch", "main", "--image", "12", "--dry-run"], env)).resolves.toMatchObject({ target: "production", verified: true, redeploy: { id: "dpl_redeploy" } });
    await expect(main(["cleanup", "--branch", "main", "--run-id", "1", "--dry-run"], env)).resolves.toEqual({ servers: [], keys: [] });
    expect(realFetch).not.toHaveBeenCalled();
    const text = lines.join("\n");
    expect(text).toContain("[dry-run] POST https://api.hetzner.cloud/v1/servers");
    expect(text).toContain(`"description":"clawbox-trial-base ${NEWER} production from main, run 2,`);
    expect(text).toContain('"target":["preview"],"gitBranch":"develop"');
    expect(text).toContain('[dry-run] POST https://api.vercel.com/v13/deployments?forceNew=1 {"name":"website","deploymentId":"dpl_current","withLatestCommit":false,"target":"production"}');
    expect(text).not.toContain("token-placeholder");
    expect(text).toContain("[dry-run] ssh root@<server> bash /root/clawbox-build-image.sh --branch beta --no-poweroff");
  });

  it("writes only the failed stage to the public job summary, never the provider's own words", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trial-image-summary-"));
    const file = path.join(dir, "summary.md");
    vi.stubEnv("GITHUB_STEP_SUMMARY", file);
    vi.stubEnv("GITHUB_OUTPUT", "");
    vi.stubEnv("GITHUB_ACTIONS", "");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ error: { code: "provider-detail" } }), { status: 403 }));
    quiet();
    try {
      await expect(main(["cleanup", "--branch", "beta", "--run-id", "1"], { HCLOUD_TRIAL_DEV_TOKEN: "x" })).rejects.toThrow(/could not list/);
      expect(fs.readFileSync(file, "utf8")).toBe("**cleanup failed at: cleanup** (the reason is in the step's log)\n");
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names the target's own missing credential when it is not a dry run, and never falls back to the other", async () => {
    await expect(main(["build", "--branch", "beta", "--commit", SHA, "--run-id", "1"], {})).rejects.toThrow(/not set: HCLOUD_TRIAL_DEV_TOKEN$/);
    await expect(main(["build", "--branch", "main", "--commit", SHA, "--run-id", "1"], { HCLOUD_TRIAL_DEV_TOKEN: "x" })).rejects.toThrow(/not set: HCLOUD_TRIAL_PROD_TOKEN$/);
    await expect(main(["publish", "--branch", "beta", "--image", "1"], { HCLOUD_TRIAL_DEV_TOKEN: "x" })).rejects.toThrow(/not set: VERCEL_TRIAL_ENV_TOKEN, VERCEL_TRIAL_PROJECT$/);
  });
});

describe(".github/workflows/trial-image.yml", () => {
  const text = fs.readFileSync(path.join(REPO, ".github/workflows/trial-image.yml"), "utf8");
  type Step = { name?: string; id?: string; if?: string; run?: string; env?: Record<string, string>; uses?: string; with?: Record<string, unknown>; "timeout-minutes"?: number };
  type Job = { if?: string; needs?: string; environment?: string; concurrency?: { group: string; "cancel-in-progress": boolean }; "timeout-minutes": number; env?: Record<string, string>; outputs?: Record<string, string>; steps: Step[] };
  const wf = yaml.load(text) as {
    on: Record<string, { branches?: string[]; inputs?: Record<string, { type: string; options?: string[]; required: boolean }> } | null>;
    concurrency?: unknown;
    permissions: Record<string, string>;
    env?: unknown;
    jobs: Record<string, Job>;
  };
  const job = wf.jobs.image;
  const step = (id: string) => job.steps.find((s) => s.id === id || s.name === id)!;
  const allSteps = Object.values(wf.jobs).flatMap((j) => j.steps);

  it("runs on pushes to beta and main and by hand only, never on a pull request, with read-only contents", () => {
    expect(Object.keys(wf.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(wf.on.push!.branches).toEqual(["beta", "main"]);
    const inputs = wf.on.workflow_dispatch!.inputs!;
    expect(inputs.target).toMatchObject({ type: "choice", options: ["dev", "production"], required: true });
    expect(inputs.sha).toMatchObject({ type: "string", required: false });
    expect(wf.jobs.resolve.if).toContain("github.repository == 'ID-Robots/clawbox'");
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(Object.values(wf.jobs).every((j) => !("permissions" in j))).toBe(true);
  });

  it("decides what to build in a job with no credential, and runs the image job only after it", () => {
    expect(JSON.stringify(wf.jobs.resolve)).not.toMatch(/secrets\.|vars\./);
    expect(wf.jobs.resolve.environment).toBeUndefined();
    const resolve = wf.jobs.resolve.steps.find((s) => s.id === "resolve")!;
    expect(resolve.env).toMatchObject({ TARGET: "${{ inputs.target }}", SHA: "${{ inputs.sha }}", REF: "${{ github.ref }}" });
    expect(resolve.run).toContain('node scripts/trial/image-pipeline.mjs "$@"');
    expect(wf.jobs.resolve.steps[0].with).toMatchObject({ "fetch-depth": 0, "persist-credentials": false });
    expect(job.needs).toBe("resolve");
    expect(job.steps.find((s) => s.uses?.startsWith("actions/checkout@"))!.with).toMatchObject({ ref: "${{ needs.resolve.outputs.commit }}", "persist-credentials": false });
    expect(step("configured").run).toContain('"$(git rev-parse HEAD)" != "$COMMIT"');
  });

  it("puts no expression into a shell script, and pins every action by commit", () => {
    for (const s of allSteps) {
      if (s.run) expect(s.run).not.toContain("${{");
      if (s.uses) expect(s.uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}( |$)/);
    }
  });

  it("fails, never skips, when the environment lacks a credential, naming it", () => {
    const s = step("configured");
    expect(s.run!.match(/exit 1/g)).toHaveLength(3);
    expect(s.run).not.toContain("ok=false");
    expect(s.run).not.toContain("::warning");
    expect(s.env!.HAS_HCLOUD).toContain("secrets.HCLOUD_TRIAL_PROD_TOKEN");
    expect(s.env!.HAS_HCLOUD).toContain("secrets.HCLOUD_TRIAL_DEV_TOKEN");
    expect(s.env!.HAS_VERCEL).toBe("${{ secrets.VERCEL_TRIAL_ENV_TOKEN != '' && vars.VERCEL_TRIAL_PROJECT != '' && vars.VERCEL_TRIAL_TEAM != '' }}");
    expect(s.run).toContain("VERCEL_TRIAL_PROJECT or VERCEL_TRIAL_TEAM variable is missing");
  });

  it("uses one environment per target, 60 min in all, and one build per target that is never cancelled half-way", () => {
    expect(job.environment).toBe("${{ needs.resolve.outputs.environment }}");
    expect(job["timeout-minutes"]).toBe(60);
    // The queue is the image job's, keyed by what resolve allowed: a run that
    // resolve refuses never joins it, so it cannot replace a waiting build.
    expect(job.if).toBe("(needs.resolve.outputs.channel == 'dev' && (github.event_name == 'workflow_dispatch' || vars.TRIAL_IMAGE_AUTO_DEV == 'true')) || (needs.resolve.outputs.channel == 'production' && vars.TRIAL_IMAGE_ENABLE_PRODUCTION == 'true')");
    expect(wf.concurrency).toBeUndefined();
    expect(wf.jobs.resolve.concurrency).toBeUndefined();
    expect(job.needs).toBe("resolve");
    expect(job.concurrency).toEqual({
      group: "trial-image-${{ needs.resolve.outputs.channel }}",
      "cancel-in-progress": false,
    });
    // Every step has a deadline, and together they end before the job's: the
    // always-run cleanup and the summary keep their time whatever the others do.
    expect(job.steps.filter((s) => !s["timeout-minutes"])).toEqual([]);
    expect(job.steps.reduce((n, s) => n + s["timeout-minutes"]!, 0)).toBeLessThanOrEqual(57);
    // The build ends itself before its step's cap, so its own clean-up runs.
    expect(step("build")["timeout-minutes"]! * 60_000 - DEFAULTS.buildBudgetMs).toBeGreaterThanOrEqual(3 * 60_000);
  });

  it("hands each step only the target's own token, by the names the environments hold", () => {
    expect(JSON.stringify(wf.env ?? {})).not.toContain("secrets.");
    expect(JSON.stringify(job.env ?? {})).not.toContain("secrets.");
    const secrets = new Set([...text.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]));
    expect([...secrets].sort()).toEqual(["HCLOUD_TRIAL_DEV_TOKEN", "HCLOUD_TRIAL_PROD_TOKEN", "VERCEL_TRIAL_ENV_TOKEN"]);
    const vars = new Set([...text.matchAll(/vars\.([A-Z_]+)/g)].map((m) => m[1]));
    expect([...vars].sort()).toEqual(["TRIAL_IMAGE_AUTO_DEV", "TRIAL_IMAGE_ENABLE_PRODUCTION", "TRIAL_IMAGE_PRUNE_AFTER_HAND_CHECK", "VERCEL_TRIAL_PROJECT", "VERCEL_TRIAL_TEAM"]);
    for (const id of ["build", "publish", "cleanup"]) {
      expect(step(id).env!.HCLOUD_TRIAL_DEV_TOKEN).toBe("${{ needs.resolve.outputs.channel == 'dev' && secrets.HCLOUD_TRIAL_DEV_TOKEN || '' }}");
      expect(step(id).env!.HCLOUD_TRIAL_PROD_TOKEN).toBe("${{ needs.resolve.outputs.channel == 'production' && secrets.HCLOUD_TRIAL_PROD_TOKEN || '' }}");
    }
    expect(step("build").env!.VERCEL_TRIAL_ENV_TOKEN).toBeUndefined();
    expect(step("publish").env).toMatchObject({ VERCEL_TRIAL_ENV_TOKEN: "${{ secrets.VERCEL_TRIAL_ENV_TOKEN }}", VERCEL_TRIAL_PROJECT: "${{ vars.VERCEL_TRIAL_PROJECT }}", VERCEL_TRIAL_TEAM: "${{ vars.VERCEL_TRIAL_TEAM }}" });
  });

  it("sends every script's output through the redactor and builds the resolved commit", () => {
    const scripted = job.steps.filter((s) => s.run?.includes("image-pipeline.mjs"));
    expect(scripted.map((s) => s.run!.match(/image-pipeline\.mjs (\w+)/)![1])).toEqual(["build", "publish", "cleanup"]);
    for (const s of scripted) {
      expect(s.run).toMatch(/set -o pipefail/);
      expect(s.run).toMatch(/2>&1 \\\n\s+\| node scripts\/public-hygiene\.mjs redact\s*$/);
      expect(s.run).not.toContain("--dry-run");
    }
    expect(step("build").run).toContain('--commit "$COMMIT"');
    expect(job.env).toMatchObject({ COMMIT: "${{ needs.resolve.outputs.commit }}", BRANCH: "${{ needs.resolve.outputs.branch }}" });
  });

  it("publishes only a built image, always cleans up, and ends with a summary naming a failed stage", () => {
    expect(step("publish").if).toContain("steps.build.outcome == 'success' && steps.build.outputs.image_id != ''");
    expect(step("publish").env!.IMAGE_ID).toBe("${{ steps.build.outputs.image_id }}");
    expect(step("cleanup").if).toMatch(/^always\(\) && /);
    const summary = step("Summary");
    expect(summary.if).toBe("always()");
    expect(job.steps.indexOf(summary)).toBe(job.steps.length - 1);
    expect(job.steps.indexOf(step("cleanup"))).toBe(job.steps.length - 2);
    expect(summary.env).toMatchObject({ BUILD_STAGE: "${{ steps.build.outputs.stage }}", PUBLISH_STAGE: "${{ steps.publish.outputs.stage }}", IMAGE_SIZE: "${{ steps.build.outputs.image_size_gb }}" });
    for (const row of ["Commit", "Snapshot", "Size", "Build", "Run so far", "Website", "Redeployment", "Result"]) expect(summary.run).toContain(`| ${row} |`);
    expect(summary.run).toContain('echo "::error title=Trial image failed::failed at $failed"');
  });
});
