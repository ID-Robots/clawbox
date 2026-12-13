import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { afterEach, describe, expect, it, vi } from "vitest";

// A plain .mjs program the trial-image workflow runs (TASK-3490). Nothing runs
// on import: scripts/trial/image-pipeline.mjs guards main() on argv[1].
import {
  BUILD_LABEL,
  ENV_KEY,
  IMAGE_LABEL,
  RECORD_MARKER,
  build,
  channelFor,
  cleanup,
  cloudConfig,
  main,
  parseArgs,
  parseImageRecord,
  publish,
  readSettings,
  remoteBuildCommand,
  setWebsiteImage,
  sshArgs,
} from "../../../scripts/trial/image-pipeline.mjs";

const REPO = path.resolve(__dirname, "../../..");
const SHA = "a".repeat(40);
const NEWER = "b".repeat(40);

type Call = { method: string; url: string; body?: Record<string, unknown>; auth?: string };
type Image = { id: number; type: string; status: string; labels: Record<string, string>; created: string; protection?: { delete: boolean } };
type Env = { id: string; key: string; target: string | string[]; gitBranch?: string };

// A small Hetzner + Vercel: just enough state for the calls the script makes.
function fakeCloud(opts: {
  images?: Image[];
  envs?: Env[];
  servers?: { id: number; created: string }[];
  keys?: { id: number; created: string }[];
  ownServers?: { id: number; created: string }[];
  ownKeys?: { id: number; created: string }[];
  envValues?: Record<string, string | undefined>;
  shutdownWorks?: boolean;
  snapshotStatus?: string;
  fail?: (call: Call) => number | undefined;
  failCode?: string;
} = {}) {
  const calls: Call[] = [];
  const images = new Map<number, Image>((opts.images ?? []).map((i) => [i.id, i]));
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
    if (u.hostname === "hooks.example") return json(201, {});
    if (u.hostname === "api.vercel.com") {
      const one = /\/v1\/projects\/[^/]+\/env\/([^/]+)$/.exec(u.pathname);
      if (method === "GET" && one) return json(200, { id: one[1], value: opts.envValues?.[one[1]] });
      if (method === "GET") return json(200, { envs: opts.envs ?? [] });
      return json(200, {});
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
        const image = { id: ++nextId, type: "snapshot", status: opts.snapshotStatus ?? "available", labels: body.labels, created: "2026-12-13T12:00:00Z" };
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
  type Ssh = (key: unknown, ip: string, command: string, opts?: { input?: Buffer; stream?: boolean }) => Promise<{ code: number; stdout: string }>;
  const ssh = vi.fn<Ssh>(async (_key, _ip, command) => {
    if (sshImpl) return sshImpl(command);
    if (!command.includes(RECORD_MARKER)) return { code: 0, stdout: "" };
    return { code: 0, stdout: `installing...\n${RECORD_MARKER}\nTRIAL_IMAGE_BRANCH=beta\nTRIAL_IMAGE_COMMIT=${SHA}\nTRIAL_IMAGE_BUILT_AT=2026-12-13T12:00:00Z\n` };
  });
  let clock = 0;
  const dispose = vi.fn();
  const trust = vi.fn();
  const deps = {
    settings: readSettings({ HCLOUD_TOKEN: "hc-test", VERCEL_TOKEN: "vc-test", VERCEL_PROJECT_ID: "prj_test", ...env }),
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

  it("keeps at least two snapshots whatever TRIAL_IMAGE_KEEP says, and defaults the build server", () => {
    expect(readSettings({}).keep).toBe(3);
    expect(readSettings({ TRIAL_IMAGE_KEEP: "1" }).keep).toBe(2);
    expect(readSettings({ TRIAL_IMAGE_KEEP: "nope" }).keep).toBe(3);
    expect(readSettings({ TRIAL_IMAGE_KEEP: "5" }).keep).toBe(5);
    expect(readSettings({})).toMatchObject({ serverType: "cax21", location: "fsn1,nbg1,hel1", baseImage: "ubuntu-22.04" });
  });
});

describe("the remote build", () => {
  it("runs build-image.sh for the branch without its own power-off and prints the image record", () => {
    const cmd = remoteBuildCommand("main");
    expect(cmd).toMatch(/^bash \/root\/clawbox-build-image\.sh --branch main --no-poweroff <\/dev\/null$/m);
    expect(cmd).toContain(`[ -x /usr/local/bin/cloudflared ] || exit 97\necho ${RECORD_MARKER}\ncat /etc/clawbox/trial-image`);
    expect(() => remoteBuildCommand("main; reboot")).toThrow();
  });

  it("reads the record after the last marker only", () => {
    const out = `${RECORD_MARKER}\nTRIAL_IMAGE_COMMIT=${NEWER}\n...\n${RECORD_MARKER}\nTRIAL_IMAGE_BRANCH=beta\nTRIAL_IMAGE_COMMIT=${SHA}\nTRIAL_IMAGE_BUILT_AT=x\n`;
    expect(parseImageRecord(out)).toEqual({ branch: "beta", commit: SHA, builtAt: "x" });
    expect(parseImageRecord("no marker")).toBeNull();
    expect(parseImageRecord(`${RECORD_MARKER}\nTRIAL_IMAGE_BRANCH=beta\nTRIAL_IMAGE_COMMIT=short\n`)).toBeNull();
  });
});

describe("build", () => {
  it("builds, snapshots with the channel's labels, and deletes the server and the key", async () => {
    const cloud = fakeCloud();
    const { deps, outputs, ssh, dispose, trust } = makeDeps(cloud);
    const result = await build(BUILD, deps);

    expect(hetznerPaths(cloud.calls)).toEqual([
      "POST /ssh_keys", "POST /servers", "GET /servers/102",
      "POST /servers/102/actions/shutdown", "GET /servers/102",
      "POST /servers/102/actions/create_image", "GET /images/103",
      "DELETE /servers/102", "DELETE /ssh_keys/101",
    ]);
    const server = cloud.calls[1].body!;
    expect(server).toMatchObject({ server_type: "cax21", image: "ubuntu-22.04", location: "fsn1", ssh_keys: [101], labels: { [BUILD_LABEL]: "dev", "github-run": "42" } });
    expect(cloud.calls[5].body).toMatchObject({ type: "snapshot", labels: { [IMAGE_LABEL]: "dev", branch: "beta", commit: SHA, "github-run": "42" } });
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
    expect(result).toMatchObject({ imageId: "103" });
    expect(outputs).toEqual({ image_id: "103", image_commit: SHA });
    expect(dispose).toHaveBeenCalled();
  });

  it("labels the image with the commit it holds when the branch moved on during the build", async () => {
    const cloud = fakeCloud();
    const { deps, outputs } = makeDeps(cloud, {}, (cmd) => ({
      code: 0,
      stdout: cmd.includes(RECORD_MARKER) ? `${RECORD_MARKER}\nTRIAL_IMAGE_BRANCH=beta\nTRIAL_IMAGE_COMMIT=${NEWER}\n` : "",
    }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await build(BUILD, deps);
    expect(cloud.calls.find((c) => c.url.endsWith("/create_image"))!.body).toMatchObject({ labels: { commit: NEWER } });
    expect(outputs.image_commit).toBe(NEWER);
    expect(log.mock.calls.some(([m]) => /moved on during the build/.test(m))).toBe(true);
  });

  it("refuses an image built from another branch, and still deletes the server and the key", async () => {
    const cloud = fakeCloud();
    const { deps } = makeDeps(cloud, {}, (cmd) => ({
      code: 0,
      stdout: cmd.includes(RECORD_MARKER) ? `${RECORD_MARKER}\nTRIAL_IMAGE_BRANCH=main\nTRIAL_IMAGE_COMMIT=${SHA}\n` : "",
    }));
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(build(BUILD, deps)).rejects.toThrow(/built from main, not beta/);
    expect(hetznerPaths(cloud.calls)).not.toContain("POST /servers/102/actions/create_image");
    expect(hetznerPaths(cloud.calls).slice(-2)).toEqual(["DELETE /servers/102", "DELETE /ssh_keys/101"]);
  });

  it("fails on a failed build-image.sh, makes no snapshot and deletes the server and the key", async () => {
    const cloud = fakeCloud();
    const { deps, outputs, dispose } = makeDeps(cloud, {}, (cmd) => ({ code: cmd.includes(RECORD_MARKER) ? 1 : 0, stdout: "" }));
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(build(BUILD, deps)).rejects.toThrow(/build-image\.sh failed/);
    expect(hetznerPaths(cloud.calls).some((p) => p.includes("create_image"))).toBe(false);
    expect(hetznerPaths(cloud.calls).slice(-2)).toEqual(["DELETE /servers/102", "DELETE /ssh_keys/101"]);
    expect(outputs).toEqual({});
    expect(dispose).toHaveBeenCalled();
  });

  it("makes no snapshot of a build that left no cloudflared, and deletes the server and the key", async () => {
    const cloud = fakeCloud();
    const { deps, outputs } = makeDeps(cloud, {}, (cmd) => ({ code: cmd.includes(RECORD_MARKER) ? 97 : 0, stdout: "" }));
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(build(BUILD, deps)).rejects.toThrow(/no cloudflared/);
    expect(hetznerPaths(cloud.calls).some((p) => p.includes("create_image"))).toBe(false);
    expect(hetznerPaths(cloud.calls).slice(-2)).toEqual(["DELETE /servers/102", "DELETE /ssh_keys/101"]);
    expect(outputs).toEqual({});
  });

  it("tries the next location when one has no server of the type, and stops at the last", async () => {
    const servers = (calls: Call[]) => calls.filter((c) => c.method === "POST" && c.url.endsWith("/servers"));
    const cloud = fakeCloud({ failCode: "resource_unavailable", fail: (c) => (c.body?.location === "fsn1" ? 412 : undefined) });
    const { deps } = makeDeps(cloud);
    vi.spyOn(console, "log").mockImplementation(() => {});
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
    vi.spyOn(console, "log").mockImplementation(() => {});
    await build(BUILD, deps);
    const paths = hetznerPaths(cloud.calls);
    expect(paths.indexOf("POST /servers/102/actions/poweroff")).toBeGreaterThan(paths.indexOf("POST /servers/102/actions/shutdown"));
    expect(paths.indexOf("POST /servers/102/actions/create_image")).toBeGreaterThan(paths.indexOf("POST /servers/102/actions/poweroff"));
  });

  it("fails on a snapshot that ends in another state, and outputs no image", async () => {
    const cloud = fakeCloud({ snapshotStatus: "unavailable" });
    const { deps, outputs } = makeDeps(cloud);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(build(BUILD, deps)).rejects.toThrow(/snapshot 103 is unavailable/);
    expect(outputs).toEqual({});
    expect(hetznerPaths(cloud.calls).slice(-2)).toEqual(["DELETE /servers/102", "DELETE /ssh_keys/101"]);
  });

  it("names the failed call and its status, never the token, and does not retry a create", async () => {
    const cloud = fakeCloud({ fail: (c) => (c.method === "POST" && c.url.endsWith("/servers") ? 503 : undefined) });
    const { deps } = makeDeps(cloud);
    vi.spyOn(console, "log").mockImplementation(() => {});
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
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(build(BUILD, deps)).resolves.toMatchObject({ imageId: "103" });
  });
});

const snapshot = (id: number, channel: string, created: string, extra: Partial<Image> = {}): Image =>
  ({ id, type: "snapshot", status: "available", labels: { [IMAGE_LABEL]: channel }, created, ...extra });

describe("setWebsiteImage", () => {
  const vercel = (calls: Call[]) => calls.filter((c) => c.url.startsWith("https://api.vercel.com"));

  it("changes the production variable of its own in place, on main", async () => {
    const cloud = fakeCloud({ envs: [
      { id: "env1", key: ENV_KEY, target: ["production"] },
      { id: "env2", key: ENV_KEY, target: ["preview"] },
    ] });
    const { deps } = makeDeps(cloud, { VERCEL_TEAM_ID: "team_x" });
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(setWebsiteImage("production", "555", deps)).resolves.toMatchObject({ target: "production", created: false });
    const [list, read, patch] = vercel(cloud.calls);
    expect(list.url).toBe("https://api.vercel.com/v10/projects/prj_test/env?teamId=team_x");
    expect(read).toMatchObject({ method: "GET", url: "https://api.vercel.com/v1/projects/prj_test/env/env1?teamId=team_x" });
    expect(patch).toMatchObject({ method: "PATCH", url: "https://api.vercel.com/v9/projects/prj_test/env/env1?teamId=team_x", body: { value: "555" }, auth: "Bearer vc-test" });
    expect(vercel(cloud.calls)).toHaveLength(3);
  });

  it("creates the preview variable for beta's branch when there is none", async () => {
    const cloud = fakeCloud({ envs: [{ id: "env9", key: ENV_KEY, target: "preview", gitBranch: "other" }] });
    const { deps } = makeDeps(cloud, { VERCEL_ENV_GIT_BRANCH: "dev" });
    vi.spyOn(console, "log").mockImplementation(() => {});
    await setWebsiteImage("dev", "556", deps);
    expect(vercel(cloud.calls)[1]).toMatchObject({
      method: "POST",
      url: "https://api.vercel.com/v10/projects/prj_test/env",
      body: { key: ENV_KEY, value: "556", type: "encrypted", target: ["preview"], gitBranch: "dev" },
    });
  });

  it("never switches a variable another environment shares, nor one set twice", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const shared = fakeCloud({ envs: [{ id: "e", key: ENV_KEY, target: ["production", "preview"] }] });
    await expect(setWebsiteImage("dev", "1", makeDeps(shared).deps)).rejects.toThrow(/shared with production/);
    expect(vercel(shared.calls).map((c) => c.method)).toEqual(["GET"]);
    const twice = fakeCloud({ envs: [{ id: "a", key: ENV_KEY, target: "production" }, { id: "b", key: ENV_KEY, target: ["production"] }] });
    await expect(setWebsiteImage("production", "1", makeDeps(twice).deps)).rejects.toThrow(/set 2 times/);
    expect(vercel(twice.calls).map((c) => c.method)).toEqual(["GET"]);
  });

  it("never sends a dev image to the production website, whatever VERCEL_ENV_TARGET says", async () => {
    const cloud = fakeCloud();
    await expect(setWebsiteImage("dev", "7", makeDeps(cloud, { VERCEL_ENV_TARGET: "production" }).deps)).rejects.toThrow(/never goes to the production website/);
    expect(cloud.calls).toHaveLength(0);
  });

  it("honours VERCEL_ENV_TARGET", async () => {
    const cloud = fakeCloud();
    vi.spyOn(console, "log").mockImplementation(() => {});
    await setWebsiteImage("dev", "7", makeDeps(cloud, { VERCEL_ENV_TARGET: "development" }).deps);
    expect(vercel(cloud.calls)[1].body).toMatchObject({ target: ["development"] });
  });
});

describe("publish", () => {
  it("switches the website, asks for a deployment, then prunes beyond the kept snapshots", async () => {
    const cloud = fakeCloud({ images: [
      snapshot(1, "production", "2026-12-01T00:00:00Z"),
      snapshot(2, "production", "2026-12-02T00:00:00Z", { protection: { delete: true } }),
      snapshot(3, "production", "2026-12-03T00:00:00Z"),
      snapshot(4, "production", "2026-12-04T00:00:00Z"),
      snapshot(5, "production", "2026-12-05T00:00:00Z"),
      snapshot(6, "dev", "2026-11-01T00:00:00Z"),
    ] });
    const { deps } = makeDeps(cloud, { VERCEL_DEPLOY_HOOK_URL: "https://hooks.example/deploy/abc", TRIAL_IMAGE_KEEP: "3" });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await publish({ channel: "production", imageId: "5" }, deps);
    const order = cloud.calls.map((c) => `${c.method} ${new URL(c.url).hostname}${new URL(c.url).pathname}`);
    const switched = order.findIndex((c) => c.startsWith("POST api.vercel.com"));
    const hook = order.indexOf("POST hooks.example/deploy/abc");
    const firstDelete = order.findIndex((c) => c.startsWith("DELETE"));
    expect(switched).toBeGreaterThan(-1);
    expect(hook).toBeGreaterThan(switched);
    expect(firstDelete).toBeGreaterThan(hook);
    expect(cloud.calls[hook].auth).toBeUndefined();
    // Newest three kept (5, 4, 3), the protected one kept, the other channel untouched.
    expect(result.deleted).toEqual([1]);
    expect(order.filter((c) => c.startsWith("DELETE"))).toEqual(["DELETE api.hetzner.cloud/v1/images/1"]);
  });

  it("keeps the image the website pointed at until now, counts only available snapshots, and drops failed ones", async () => {
    const cloud = fakeCloud({
      envs: [{ id: "envp", key: ENV_KEY, target: ["production"] }],
      envValues: { envp: "2" },
      images: [
        snapshot(1, "production", "2026-12-01T00:00:00Z"),
        snapshot(2, "production", "2026-12-02T00:00:00Z"),
        snapshot(3, "production", "2026-12-03T00:00:00Z", { status: "unavailable" }),
        snapshot(4, "production", "2026-12-04T00:00:00Z"),
        snapshot(5, "production", "2026-12-05T00:00:00Z", { status: "creating" }),
        snapshot(6, "production", "2026-12-06T00:00:00Z"),
      ],
    });
    const { deps } = makeDeps(cloud, { TRIAL_IMAGE_KEEP: "2" });
    vi.spyOn(console, "log").mockImplementation(() => {});
    // Kept: 6 (published), 4 (the second newest available), 2 (the website's
    // until now), 5 (still being made). Gone: 1 (old) and 3 (failed).
    await expect(publish({ channel: "production", imageId: "6" }, deps)).resolves.toMatchObject({ previous: "2", deleted: [3, 1] });
  });

  it("deletes no snapshot when the previous value cannot be read back", async () => {
    const cloud = fakeCloud({
      envs: [{ id: "envp", key: ENV_KEY, target: ["production"] }],
      images: [1, 2, 3, 4, 5].map((id) => snapshot(id, "production", `2026-12-0${id}T00:00:00Z`)),
    });
    const { deps } = makeDeps(cloud);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(publish({ channel: "production", imageId: "5" }, deps)).resolves.toMatchObject({ previous: null, deleted: [] });
    expect(cloud.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(cloud.calls.some((c) => c.method === "PATCH")).toBe(true);
  });

  it("refuses an image of the other channel, or one not available, before touching the website", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    for (const image of [snapshot(9, "dev", "2026-12-01T00:00:00Z"), snapshot(9, "production", "2026-12-01T00:00:00Z", { status: "creating" }), snapshot(9, "production", "2026-12-01T00:00:00Z", { type: "backup" })]) {
      const cloud = fakeCloud({ images: [image] });
      await expect(publish({ channel: "production", imageId: "9" }, makeDeps(cloud).deps)).rejects.toThrow(/image 9 is not/);
      expect(cloud.calls.some((c) => !c.url.startsWith("https://api.hetzner.cloud"))).toBe(false);
      expect(cloud.calls.some((c) => c.method === "DELETE")).toBe(false);
    }
  });

  it("deletes nothing when the website could not be switched", async () => {
    const cloud = fakeCloud({
      images: [snapshot(1, "dev", "2026-12-01T00:00:00Z"), snapshot(2, "dev", "2026-12-02T00:00:00Z"), snapshot(3, "dev", "2026-12-03T00:00:00Z"), snapshot(4, "dev", "2026-12-04T00:00:00Z")],
      fail: (c) => (c.url.startsWith("https://api.vercel.com") && c.method !== "GET" ? 403 : undefined),
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(publish({ channel: "dev", imageId: "4" }, makeDeps(cloud).deps)).rejects.toThrow(/Vercel POST \/v10\/projects\/<project>\/env answered 403/);
    expect(cloud.calls.some((c) => c.method === "DELETE")).toBe(false);
  });
});

describe("cleanup", () => {
  it("deletes build servers and keys older than 6 h, and leaves newer ones of other runs", async () => {
    const cloud = fakeCloud({
      servers: [{ id: 1, created: "2026-12-13T00:00:00Z" }, { id: 2, created: "2026-12-13T11:00:00Z" }],
      keys: [{ id: 3, created: "2026-12-12T00:00:00Z" }],
    });
    const { deps } = makeDeps(cloud);
    deps.now = () => Date.parse("2026-12-13T12:00:00Z");
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(cleanup({ channel: "dev", runId: "42" }, deps)).resolves.toEqual({ servers: [1], keys: [3] });
    expect(hetznerPaths(cloud.calls).filter((p) => p.startsWith("DELETE"))).toEqual(["DELETE /servers/1", "DELETE /ssh_keys/3"]);
    expect(cloud.calls[0].url).toContain(`label_selector=${encodeURIComponent(`${BUILD_LABEL}=dev,github-run=42`)}`);
  });
});

describe("cleanup of this run", () => {
  it("deletes this run's own server and key however new they are", async () => {
    const now = "2026-12-13T11:59:00Z";
    const cloud = fakeCloud({ ownServers: [{ id: 7, created: now }], ownKeys: [{ id: 8, created: now }], servers: [{ id: 7, created: now }] });
    const { deps } = makeDeps(cloud);
    deps.now = () => Date.parse("2026-12-13T12:00:00Z");
    vi.spyOn(console, "log").mockImplementation(() => {});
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
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(cleanup({ channel: "dev", runId: "42" }, deps)).rejects.toThrow(/delete by hand: build server 7/);
    expect(hetznerPaths(cloud.calls)).toContain("DELETE /ssh_keys/8");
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
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(build(BUILD, deps)).rejects.toThrow("Hetzner POST /v1/servers failed: TypeError");
    expect(cloud.fetch.mock.calls.filter(([u, i]) => i?.method === "POST" && String(u).endsWith("/servers"))).toHaveLength(1);
  });
});

describe("--dry-run", () => {
  it("runs every command through without credentials and without a request leaving the process", async () => {
    const realFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in a dry run"));
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m) => { lines.push(String(m)); });
    const env = { GITHUB_OUTPUT: "", VERCEL_DEPLOY_HOOK_URL: "https://hooks.example/secret-hook" };
    await expect(main(["build", "--branch", "beta", "--commit", SHA, "--run-id", "1", "--dry-run"], env)).resolves.toMatchObject({ record: { commit: SHA } });
    await expect(main(["publish", "--branch", "main", "--image", "12", "--dry-run"], env)).resolves.toMatchObject({ target: "production" });
    await expect(main(["cleanup", "--branch", "main", "--run-id", "1", "--dry-run"], env)).resolves.toEqual({ servers: [], keys: [] });
    expect(realFetch).not.toHaveBeenCalled();
    const text = lines.join("\n");
    expect(text).toContain("[dry-run] POST https://api.hetzner.cloud/v1/servers");
    expect(text).toContain("[dry-run] POST <deploy hook>");
    expect(text).not.toContain("secret-hook");
    expect(text).toContain("[dry-run] ssh root@<server> bash /root/clawbox-build-image.sh --branch beta --no-poweroff");
  });

  it("asks for the credentials it needs when it is not a dry run", async () => {
    await expect(main(["build", "--branch", "beta", "--commit", SHA, "--run-id", "1"], {})).rejects.toThrow(/not set: HCLOUD_TOKEN/);
    await expect(main(["publish", "--branch", "beta", "--image", "1"], { HCLOUD_TOKEN: "x" })).rejects.toThrow(/not set: VERCEL_TOKEN, VERCEL_PROJECT_ID/);
  });
});

describe(".github/workflows/trial-image.yml", () => {
  const text = fs.readFileSync(path.join(REPO, ".github/workflows/trial-image.yml"), "utf8");
  type Step = { name?: string; id?: string; if?: string; run?: string; env?: Record<string, string>; uses?: string };
  const wf = yaml.load(text) as {
    on: Record<string, { branches?: string[] } | null>;
    concurrency: { group: string; "cancel-in-progress": boolean };
    permissions: Record<string, string>;
    env?: unknown;
    jobs: Record<string, { if: string; environment: string; env?: Record<string, string>; steps: Step[] }>;
  };
  const job = wf.jobs.image;
  const step = (id: string) => job.steps.find((s) => s.id === id || s.name === id)!;

  it("runs on pushes to beta and main only, never on a pull request", () => {
    expect(Object.keys(wf.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(wf.on.push!.branches).toEqual(["beta", "main"]);
    expect(job.if).toContain("github.repository == 'ID-Robots/clawbox'");
    expect(job.if).toContain("github.ref_name == 'beta' || github.ref_name == 'main'");
    expect(wf.permissions).toEqual({ contents: "read" });
  });

  it("fails, never skips, when the environment lacks a credential", () => {
    const run = step("configured").run!;
    expect(run.match(/exit 1/g)).toHaveLength(2);
    expect(run).not.toContain("ok=false");
    expect(run).not.toContain("::warning");
  });

  it("uses one environment per channel, and one build per channel that is never cancelled half-way", () => {
    expect(job.environment).toBe("${{ github.ref_name == 'main' && 'trial-image-production' || 'trial-image-dev' }}");
    expect(wf.concurrency).toEqual({ group: "trial-image-${{ github.ref_name }}", "cancel-in-progress": false });
  });

  it("keeps secrets in the steps that use them, and every script's output through the redactor", () => {
    expect(JSON.stringify(wf.env ?? {})).not.toContain("secrets.");
    expect(JSON.stringify(job.env ?? {})).not.toContain("secrets.");
    const scripted = job.steps.filter((s) => s.run?.includes("image-pipeline.mjs"));
    expect(scripted.map((s) => s.run!.match(/image-pipeline\.mjs (\w+)/)![1])).toEqual(["build", "publish", "cleanup"]);
    for (const s of scripted) {
      expect(s.run).toMatch(/set -o pipefail/);
      expect(s.run).toMatch(/2>&1 \\\n\s+\| node scripts\/public-hygiene\.mjs redact\s*$/);
      expect(s.run).not.toContain("--dry-run");
    }
    expect(step("build").run).toContain('--commit "$GITHUB_SHA"');
    expect(step("build").env!.HCLOUD_TOKEN).toBe("${{ secrets.HCLOUD_TOKEN }}");
  });

  it("publishes only a built image, and always cleans up after a configured run", () => {
    const publishStep = job.steps.find((s) => s.run?.includes("image-pipeline.mjs publish"))!;
    expect(publishStep.if).toContain("steps.build.outputs.image_id != ''");
    expect(publishStep.env!.IMAGE_ID).toBe("${{ steps.build.outputs.image_id }}");
    const cleanupStep = job.steps.find((s) => s.run?.includes("image-pipeline.mjs cleanup"))!;
    expect(cleanupStep.if).toMatch(/^always\(\) && /);
    expect(job.steps.indexOf(cleanupStep)).toBe(job.steps.length - 1);
  });
});
