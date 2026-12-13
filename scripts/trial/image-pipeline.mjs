#!/usr/bin/env node
// The trial base image, built on Hetzner Cloud and handed to the website
// (TASK-3490). Run by .github/workflows/trial-image.yml on every push to beta
// (the dev channel) and to main (production).
//
//   node scripts/trial/image-pipeline.mjs build   --branch <beta|main> --commit <sha> --run-id <id> [--dry-run]
//   node scripts/trial/image-pipeline.mjs publish --branch <beta|main> --image <id> [--dry-run]
//   node scripts/trial/image-pipeline.mjs cleanup --branch <beta|main> --run-id <id> [--dry-run]
//
// build    creates a throwaway SSH key and server (labelled with the channel
//          and the run), runs scripts/trial/build-image.sh on it over SSH,
//          shuts it down, snapshots it (labelled clawbox-trial-image=<channel>
//          plus the commit the image holds), then deletes the server and the
//          key. Writes image_id to $GITHUB_OUTPUT.
// publish  checks the snapshot is this channel's and available, sets the
//          website's TRIAL_HCLOUD_IMAGE to it in the channel's Vercel
//          environment (only a variable that is this environment's alone), asks
//          the optional deploy hook for a new deployment, then deletes this
//          channel's older snapshots beyond TRIAL_IMAGE_KEEP (never fewer than 2).
// cleanup  deletes what a run left behind (its server and SSH key, and any
//          build server or key older than 6 h): the workflow runs it always.
//
// --dry-run calls nothing: every request is printed (never a token) and
// answered with a made-up reply, so the whole path runs without credentials.
//
// Environment: HCLOUD_TOKEN; TRIAL_BUILD_SERVER_TYPE (cax21),
// TRIAL_BUILD_LOCATION (fsn1,nbg1,hel1: the first that has the server type),
// TRIAL_BUILD_BASE_IMAGE (ubuntu-22.04),
// TRIAL_IMAGE_KEEP (3); for publish VERCEL_TOKEN, VERCEL_PROJECT_ID,
// VERCEL_TEAM_ID (optional), VERCEL_ENV_TARGET (production on main, preview on
// beta), VERCEL_ENV_GIT_BRANCH (optional, a preview variable's branch),
// VERCEL_DEPLOY_HOOK_URL (optional).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const HCLOUD_API = "https://api.hetzner.cloud/v1";
export const VERCEL_API = "https://api.vercel.com";
export const ENV_KEY = "TRIAL_HCLOUD_IMAGE";
export const CHANNELS = { beta: "dev", main: "production" };
export const IMAGE_LABEL = "clawbox-trial-image";
export const BUILD_LABEL = "clawbox-trial-build";
export const RECORD_MARKER = "@@clawbox-trial-image@@";
const BUILD_SCRIPT = fileURLToPath(new URL("./build-image.sh", import.meta.url));
const REMOTE_SCRIPT = "/root/clawbox-build-image.sh";
const NO_TUNNEL_EXIT = 97;
const HOUR = 3600_000;

export const DEFAULTS = {
  serverType: "cax21",
  location: "fsn1,nbg1,hel1",
  baseImage: "ubuntu-22.04",
  keep: 3,
  pollMs: 10_000,
  serverReadyMs: 10 * 60_000,
  sshReadyMs: 10 * 60_000,
  buildMs: 120 * 60_000,
  shutdownMs: 5 * 60_000,
  poweroffMs: 3 * 60_000,
  snapshotMs: 90 * 60_000,
  staleMs: 6 * HOUR,
  requestMs: 30_000,
};

const log = (msg) => console.log(`[trial-image] ${msg}`);

export function channelFor(branch) {
  const channel = Object.hasOwn(CHANNELS, branch) ? CHANNELS[branch] : undefined;
  if (!channel) throw new Error(`no trial image channel for branch "${branch}" (beta or main)`);
  return channel;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!["build", "publish", "cleanup"].includes(command)) throw new Error("usage: build | publish | cleanup (see the header)");
  const opts = { command, dryRun: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--dry-run") { opts.dryRun = true; continue; }
    const name = { "--branch": "branch", "--commit": "commit", "--run-id": "runId", "--image": "imageId" }[arg];
    if (!name || i + 1 >= rest.length) throw new Error(`unknown option or missing value: ${arg}`);
    opts[name] = rest[++i];
  }
  opts.channel = channelFor(opts.branch);
  if (command === "build" && !/^[0-9a-f]{40}$/.test(opts.commit ?? "")) throw new Error("--commit must be a full commit sha");
  if (command !== "publish" && !/^[0-9]{1,20}$/.test(opts.runId ?? "")) throw new Error("--run-id must be a number");
  if (command === "publish" && !/^[0-9]{1,20}$/.test(opts.imageId ?? "")) throw new Error("--image must be a snapshot id");
  return opts;
}

export function readSettings(env) {
  const keep = Number.parseInt(env.TRIAL_IMAGE_KEEP || `${DEFAULTS.keep}`, 10);
  return {
    hcloudToken: env.HCLOUD_TOKEN || "",
    serverType: env.TRIAL_BUILD_SERVER_TYPE || DEFAULTS.serverType,
    location: env.TRIAL_BUILD_LOCATION || DEFAULTS.location,
    baseImage: env.TRIAL_BUILD_BASE_IMAGE || DEFAULTS.baseImage,
    // The image the website pointed at until now stays: pool VMs may still be
    // created from it while the new deployment rolls out.
    keep: Number.isFinite(keep) ? Math.max(2, keep) : DEFAULTS.keep,
    vercelToken: env.VERCEL_TOKEN || "",
    vercelProject: env.VERCEL_PROJECT_ID || "",
    vercelTeam: env.VERCEL_TEAM_ID || "",
    vercelTarget: env.VERCEL_ENV_TARGET || "",
    vercelGitBranch: env.VERCEL_ENV_GIT_BRANCH || "",
    deployHook: env.VERCEL_DEPLOY_HOOK_URL || "",
  };
}

export class ApiError extends Error {
  constructor(message, status, code = "") {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

// One request with a JSON body, retried on 429/5xx/network errors when that
// cannot do something twice (GET, DELETE, or a 429 that did nothing).
async function request(deps, service, method, url, { token, body, label } = {}) {
  const what = `${service} ${method} ${label ?? new URL(url).pathname}`;
  for (let attempt = 1; ; attempt++) {
    let res;
    let text;
    try {
      res = await deps.fetch(url, {
        method,
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(DEFAULTS.requestMs),
      });
      text = await res.text();
    } catch (err) {
      if (attempt < 5 && (method === "GET" || method === "DELETE")) { await deps.sleep(2000 * attempt); continue; }
      throw new ApiError(`${what} failed: ${err?.name || "error"}`, 0);
    }
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
    if (res.ok) return json;
    const retry = res.status === 429 || (res.status >= 500 && (method === "GET" || method === "DELETE"));
    if (retry && attempt < 5) { await deps.sleep(2000 * attempt); continue; }
    const detail = json?.error?.code || json?.error?.message || "";
    throw new ApiError(`${what} answered ${res.status}${detail ? ` (${String(detail).slice(0, 120)})` : ""}`, res.status, String(json?.error?.code ?? ""));
  }
}

const hcloud = (deps, method, p, body) =>
  request(deps, "Hetzner", method, `${HCLOUD_API}${p}`, { token: deps.settings.hcloudToken, body });

async function hcloudList(deps, p, key) {
  const items = [];
  for (let page = 1; page <= 100; page++) {
    const sep = p.includes("?") ? "&" : "?";
    const json = await hcloud(deps, "GET", `${p}${sep}page=${page}&per_page=50`);
    items.push(...(json[key] ?? []));
    if (!json.meta?.pagination?.next_page) break;
  }
  return items;
}

export function selector(labels) {
  return encodeURIComponent(Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(","));
}

async function waitFor(deps, what, timeoutMs, check) {
  const deadline = deps.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (deps.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await deps.sleep(DEFAULTS.pollMs);
  }
}

async function serverStatus(deps, id) {
  return (await hcloud(deps, "GET", `/servers/${id}`)).server?.status;
}

export function remoteBuildCommand(branch) {
  channelFor(branch);
  // cloud-init's own apt run would hold the lock build-image.sh needs.
  return [
    "set -e",
    "cloud-init status --wait >/dev/null 2>&1 || true",
    `bash ${REMOTE_SCRIPT} --branch ${branch} --no-poweroff </dev/null`,
    `rm -f ${REMOTE_SCRIPT}`,
    // install.sh only warns when the cloudflared download fails, and a trial
    // VM is reached through its tunnel alone: no snapshot of such a build.
    `[ -x /usr/local/bin/cloudflared ] || exit ${NO_TUNNEL_EXIT}`,
    `echo ${RECORD_MARKER}`,
    "cat /etc/clawbox/trial-image",
  ].join("\n");
}

// /etc/clawbox/trial-image as build-image.sh wrote it, printed after the marker.
export function parseImageRecord(output) {
  const at = output.lastIndexOf(RECORD_MARKER);
  if (at < 0) return null;
  const record = {};
  for (const line of output.slice(at + RECORD_MARKER.length).split("\n")) {
    const m = /^TRIAL_IMAGE_(BRANCH|COMMIT|BUILT_AT)=(.*)$/.exec(line.trim());
    if (m) record[{ BRANCH: "branch", COMMIT: "commit", BUILT_AT: "builtAt" }[m[1]]] = m[2];
  }
  if (!/^[0-9a-f]{40}$/.test(record.commit ?? "") || !record.branch) return null;
  return record;
}

export function imageLabels(channel, record, runId) {
  return { [IMAGE_LABEL]: channel, branch: record.branch, commit: record.commit, "github-run": runId };
}

// The server's SSH host key is made here and handed over through cloud-init,
// so the root session that builds the image trusts that key alone, never
// whatever answered first. build-image.sh removes the host keys from the image.
export function cloudConfig(key) {
  const indent = (text) => text.trim().split("\n").map((l) => `    ${l}`).join("\n");
  return [
    "#cloud-config",
    "ssh_keys:",
    "  ed25519_private: |",
    indent(key.hostPrivateKey),
    `  ed25519_public: ${key.hostPublicKey}`,
    "",
  ].join("\n");
}

export async function build(opts, deps) {
  const { channel, branch, commit, runId } = opts;
  const { settings } = deps;
  const labels = { [BUILD_LABEL]: channel, "github-run": runId };
  const name = `clawbox-trial-build-${channel}-${runId}`;
  const key = await deps.keygen();
  let serverId;
  let sshKeyId;
  try {
    log(`Building the ${channel} trial image from ${branch} (${commit.slice(0, 12)}) on a ${settings.serverType}`);
    sshKeyId = (await hcloud(deps, "POST", "/ssh_keys", { name, public_key: key.publicKey, labels })).ssh_key?.id;
    // A location can be out of this server type for a while: the next one is tried.
    const locations = settings.location.split(",").map((l) => l.trim()).filter(Boolean);
    let created;
    for (const [i, location] of locations.entries()) {
      try {
        created = await hcloud(deps, "POST", "/servers", {
          name,
          server_type: settings.serverType,
          image: settings.baseImage,
          location,
          ssh_keys: [sshKeyId],
          labels,
          start_after_create: true,
          public_net: { enable_ipv4: true, enable_ipv6: true },
          user_data: cloudConfig(key),
        });
        break;
      } catch (err) {
        if (err?.code !== "resource_unavailable" || i === locations.length - 1) throw err;
        log(`WARN: no ${settings.serverType} in ${location} right now; trying ${locations[i + 1]}`);
      }
    }
    if (!created) throw new Error("TRIAL_BUILD_LOCATION names no location");
    serverId = created.server?.id;
    const ip = created.server?.public_net?.ipv4?.ip;
    if (!serverId || !ip) throw new Error("Hetzner created no server with an IPv4 address");
    deps.mask(ip);
    const ip6 = created.server?.public_net?.ipv6?.ip;
    if (ip6) deps.mask(String(ip6).split("/")[0]);
    key.trust(ip);
    log(`Server ${serverId} created; waiting for it to run`);
    await waitFor(deps, "the server to run", DEFAULTS.serverReadyMs,
      async () => (await serverStatus(deps, serverId)) === "running");
    await waitFor(deps, "SSH", DEFAULTS.sshReadyMs, async () => (await deps.ssh(key, ip, "true", { quiet: true })).code === 0);

    log("Running scripts/trial/build-image.sh on the server");
    const upload = await deps.ssh(key, ip, `cat > ${REMOTE_SCRIPT}`, { input: deps.readBuildScript() });
    if (upload.code !== 0) throw new Error(`uploading build-image.sh failed (ssh exit ${upload.code})`);
    const run = await deps.ssh(key, ip, remoteBuildCommand(branch), { stream: true, timeoutMs: DEFAULTS.buildMs });
    if (run.code === NO_TUNNEL_EXIT) throw new Error("the build left no cloudflared on the server (its download failed during the install): no snapshot is made");
    if (run.code !== 0) throw new Error(`build-image.sh failed (ssh exit ${run.code})`);
    const record = parseImageRecord(run.stdout);
    if (!record) throw new Error("the server reported no /etc/clawbox/trial-image record");
    if (record.branch !== branch) throw new Error(`the image was built from ${record.branch}, not ${branch}`);
    if (record.commit !== commit) {
      // install.sh syncs to the branch's newest commit: a push that landed
      // during the build. The image is labelled with the commit it holds.
      log(`WARN: ${branch} moved on during the build; the image holds ${record.commit.slice(0, 12)}, not ${commit.slice(0, 12)}`);
    }

    log("Shutting the server down for its snapshot");
    await hcloud(deps, "POST", `/servers/${serverId}/actions/shutdown`);
    const isOff = async () => (await serverStatus(deps, serverId)) === "off";
    try {
      await waitFor(deps, "the shutdown", DEFAULTS.shutdownMs, isOff);
    } catch {
      log("WARN: no clean shutdown in time; powering it off");
      await hcloud(deps, "POST", `/servers/${serverId}/actions/poweroff`);
      await waitFor(deps, "the power-off", DEFAULTS.poweroffMs, isOff);
    }

    const description = `ClawBox trial ${channel} ${record.commit.slice(0, 12)} ${record.builtAt ?? ""}`.trim();
    const snap = await hcloud(deps, "POST", `/servers/${serverId}/actions/create_image`, {
      type: "snapshot",
      description,
      labels: imageLabels(channel, record, runId),
    });
    const imageId = snap.image?.id;
    if (!imageId) throw new Error("Hetzner started no snapshot");
    log(`Snapshot ${imageId} started; waiting for it to be available`);
    await waitFor(deps, "the snapshot", DEFAULTS.snapshotMs, async () => {
      const status = (await hcloud(deps, "GET", `/images/${imageId}`)).image?.status;
      if (status && status !== "creating" && status !== "available") throw new Error(`snapshot ${imageId} is ${status}`);
      return status === "available";
    });
    log(`Snapshot ${imageId} is available: ${description}`);
    deps.output("image_id", String(imageId));
    deps.output("image_commit", record.commit);
    deps.summary(`### Trial image (${channel})\n\nSnapshot \`${imageId}\` from \`${branch}\` at \`${record.commit}\`.\n`);
    return { imageId: String(imageId), record };
  } finally {
    await removeBuildResources(deps, serverId, sshKeyId);
    key.dispose();
  }
}

// Returns what could not be deleted (the always-run cleanup step tries again,
// and fails the run when it cannot either).
async function removeBuildResources(deps, serverId, sshKeyId) {
  const failed = [];
  const tryDelete = async (what, p) => {
    try {
      await hcloud(deps, "DELETE", p);
      log(`Deleted ${what}`);
    } catch (err) {
      if (err?.status === 404) return;
      log(`WARN: could not delete ${what}: ${err.message}`);
      failed.push(what);
    }
  };
  if (serverId) await tryDelete(`build server ${serverId}`, `/servers/${serverId}`);
  if (sshKeyId) await tryDelete(`build SSH key ${sshKeyId}`, `/ssh_keys/${sshKeyId}`);
  return failed;
}

export async function cleanup(opts, deps) {
  const mine = selector({ [BUILD_LABEL]: opts.channel, "github-run": opts.runId });
  const any = encodeURIComponent(BUILD_LABEL);
  const stale = (item) => deps.now() - Date.parse(item.created) > DEFAULTS.staleMs;
  const servers = await hcloudList(deps, `/servers?label_selector=${mine}`, "servers");
  const keys = await hcloudList(deps, `/ssh_keys?label_selector=${mine}`, "ssh_keys");
  for (const s of (await hcloudList(deps, `/servers?label_selector=${any}`, "servers")).filter(stale)) {
    if (!servers.some((x) => x.id === s.id)) servers.push(s);
  }
  for (const k of (await hcloudList(deps, `/ssh_keys?label_selector=${any}`, "ssh_keys")).filter(stale)) {
    if (!keys.some((x) => x.id === k.id)) keys.push(k);
  }
  const failed = [];
  for (const s of servers) failed.push(...await removeBuildResources(deps, s.id, undefined));
  for (const k of keys) failed.push(...await removeBuildResources(deps, undefined, k.id));
  if (failed.length) throw new Error(`still on Hetzner, delete by hand: ${failed.join(", ")}`);
  if (!servers.length && !keys.length) log("Nothing left behind");
  return { servers: servers.map((s) => s.id), keys: keys.map((k) => k.id) };
}

function vercelUrl(settings, p) {
  const url = new URL(`${VERCEL_API}${p}`);
  if (settings.vercelTeam) url.searchParams.set("teamId", settings.vercelTeam);
  return url.toString();
}

const asList = (target) => (Array.isArray(target) ? target : target ? [target] : []);

// TRIAL_HCLOUD_IMAGE in the channel's Vercel environment. Only a variable that
// is this environment's alone is changed: one shared with another environment
// would switch that one too (production to a beta image), so it is refused.
export async function setWebsiteImage(channel, imageId, deps) {
  const { settings } = deps;
  if (!settings.vercelProject) throw new Error("VERCEL_PROJECT_ID is not set");
  const target = settings.vercelTarget || (channel === "production" ? "production" : "preview");
  if (target === "production" && channel !== "production") throw new Error(`a ${channel} image never goes to the production website`);
  const gitBranch = target === "preview" ? settings.vercelGitBranch || undefined : undefined;
  const project = encodeURIComponent(settings.vercelProject);
  const call = (method, p, body) => request(deps, "Vercel", method, vercelUrl(settings, p), {
    token: settings.vercelToken, body, label: p.replace(project, "<project>"),
  });
  const { envs = [] } = await call("GET", `/v10/projects/${project}/env`);
  const matches = envs.filter((e) => e.key === ENV_KEY && asList(e.target).includes(target)
    && (e.gitBranch || undefined) === gitBranch);
  const where = `${target}${gitBranch ? ` (${gitBranch})` : ""}`;
  if (matches.length > 1) throw new Error(`${ENV_KEY} is set ${matches.length} times for ${where}; leave one`);
  const [current] = matches;
  if (current && asList(current.target).length !== 1) {
    throw new Error(`${ENV_KEY} for ${where} is shared with ${asList(current.target).filter((t) => t !== target).join(", ")}: give ${where} a variable of its own`);
  }
  // What the website pointed at until now: pruning keeps it. Unknown (a
  // sensitive variable reads back empty) is null, and then nothing is pruned.
  let previous = "";
  if (current) {
    previous = (await call("GET", `/v1/projects/${project}/env/${encodeURIComponent(current.id)}`)).value ?? null;
    await call("PATCH", `/v9/projects/${project}/env/${encodeURIComponent(current.id)}`, { value: imageId });
  } else {
    await call("POST", `/v10/projects/${project}/env`, {
      key: ENV_KEY, value: imageId, type: "encrypted", target: [target], ...(gitBranch ? { gitBranch } : {}),
    });
  }
  log(`${ENV_KEY} is ${imageId} for the website's ${where} environment`);
  return { target, gitBranch, created: !current, previous };
}

export async function publish(opts, deps) {
  const { channel, imageId } = opts;
  const { settings } = deps;
  const image = (await hcloud(deps, "GET", `/images/${imageId}`)).image;
  if (!image || image.type !== "snapshot" || image.status !== "available") {
    throw new Error(`image ${imageId} is not an available snapshot`);
  }
  if (image.labels?.[IMAGE_LABEL] !== channel) throw new Error(`image ${imageId} is not a ${channel} trial image`);
  const result = await setWebsiteImage(channel, String(image.id), deps);
  if (settings.deployHook) {
    // A deployment reads its variables when it is built: the change reaches
    // the website with its next deployment, which this asks for.
    // The hook's URL is its credential: no token goes with it.
    await request(deps, "Vercel", "POST", settings.deployHook, { label: "<deploy hook>" });
    log("Asked the website for a new deployment");
  } else {
    log("No deploy hook: the website takes the new image with its next deployment");
  }
  let deleted = [];
  if (result.previous === null) log(`WARN: the previous ${ENV_KEY} could not be read back; no snapshot is deleted`);
  else deleted = await prune(channel, image.id, deps, result.previous);
  deps.summary(`Website \`${ENV_KEY}\` (${result.target}) is \`${image.id}\`${deleted.length ? `; deleted older snapshots ${deleted.map((id) => `\`${id}\``).join(", ")}` : ""}.\n`);
  return { ...result, deleted };
}

// This channel's available snapshots beyond the newest `keep` go, and its
// failed ones (`unavailable`); the published one, the one the website pointed
// at until now, one still being made and a delete-protected one stay.
export async function prune(channel, publishedId, deps, previousValue = "") {
  const images = await hcloudList(deps, `/images?type=snapshot&label_selector=${selector({ [IMAGE_LABEL]: channel })}`, "images");
  const newest = images
    .filter((i) => i.labels?.[IMAGE_LABEL] === channel)
    .sort((a, b) => Date.parse(b.created) - Date.parse(a.created) || b.id - a.id);
  const available = newest.filter((i) => i.status === "available");
  const keep = new Set([publishedId, ...available.slice(0, deps.settings.keep).map((i) => i.id)]);
  if (/^[0-9]+$/.test(String(previousValue ?? "").trim())) keep.add(Number(String(previousValue).trim()));
  const deleted = [];
  for (const image of newest) {
    if (keep.has(image.id) || image.protection?.delete || !["available", "unavailable"].includes(image.status)) continue;
    try {
      await hcloud(deps, "DELETE", `/images/${image.id}`);
      deleted.push(image.id);
      log(`Deleted the older ${channel} snapshot ${image.id}`);
    } catch (err) {
      log(`WARN: could not delete snapshot ${image.id}: ${err.message}`);
    }
  }
  return deleted;
}

// The client key (ours, on the server) and the server's host key (its, in
// our known_hosts): both made for this run, both gone with its temp dir.
function makeKey() {
  const dir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "trial-image-"));
  const gen = (file) => {
    const run = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "clawbox-trial-build", "-f", file], { stdio: "ignore" });
    if (run.status !== 0) throw new Error("ssh-keygen failed");
  };
  const file = path.join(dir, "id_ed25519");
  const hostFile = path.join(dir, "host_ed25519");
  try {
    gen(file);
    gen(hostFile);
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  const knownHosts = path.join(dir, "known_hosts");
  const hostPublicKey = fs.readFileSync(`${hostFile}.pub`, "utf8").trim().split(/\s+/).slice(0, 2).join(" ");
  return {
    file,
    knownHosts,
    publicKey: fs.readFileSync(`${file}.pub`, "utf8").trim(),
    hostPrivateKey: fs.readFileSync(hostFile, "utf8"),
    hostPublicKey,
    trust: (ip) => fs.writeFileSync(knownHosts, `${ip} ${hostPublicKey}\n`, { mode: 0o600 }),
    dispose: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

export function sshArgs(key, ip, command) {
  return [
    "-i", key.file, "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
    "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${key.knownHosts}`,
    "-o", "HostKeyAlgorithms=ssh-ed25519",
    "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=10",
    "-o", "LogLevel=ERROR", `root@${ip}`, command,
  ];
}

function runSsh(key, ip, command, { input, stream = false, quiet = false, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn("ssh", sshArgs(key, ip, command), { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    const keepTail = (chunk) => { stdout = (stdout + chunk).slice(-256 * 1024); };
    child.stdout.on("data", (c) => { keepTail(c.toString()); if (stream) process.stdout.write(c); });
    child.stderr.on("data", (c) => { if (!quiet) process.stderr.write(c); });
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.on("error", () => { clearTimeout(timer); resolve({ code: 255, stdout }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 255, stdout }); });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

function githubFile(name) {
  return (line) => {
    const file = process.env[name];
    if (file) fs.appendFileSync(file, line);
  };
}

export function systemDeps(settings) {
  const outputLine = githubFile("GITHUB_OUTPUT");
  return {
    settings,
    fetch: globalThis.fetch,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    keygen: async () => makeKey(),
    ssh: runSsh,
    readBuildScript: () => fs.readFileSync(BUILD_SCRIPT),
    mask: (value) => { if (process.env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${value}`); },
    output: (name, value) => outputLine(`${name}=${value}\n`),
    summary: githubFile("GITHUB_STEP_SUMMARY"),
  };
}

// Every request printed and answered with a made-up reply; no token is read.
export function dryRunDeps(settings, { print = log } = {}) {
  let nextId = 900000;
  const servers = new Map();
  const images = new Map();
  const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const fakeFetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    const shown = body && { ...body };
    if (shown?.public_key) shown.public_key = "<generated key>";
    if (shown?.user_data) shown.user_data = "<cloud-config: the generated host key>";
    const isHook = settings.deployHook && url === settings.deployHook;
    print(`[dry-run] ${method} ${isHook ? "<deploy hook>" : `${u.origin}${u.pathname}${u.search}`}${shown ? ` ${JSON.stringify(shown)}` : ""}`);
    const p = u.pathname.replace(/^\/v1/, "");
    if (isHook) return reply(201, { job: { state: "PENDING" } });
    if (u.origin === VERCEL_API) {
      if (method === "GET") return reply(200, { envs: [] });
      return reply(200, { id: "env-dry-run" });
    }
    if (method === "POST" && p === "/ssh_keys") return reply(201, { ssh_key: { id: ++nextId } });
    if (method === "POST" && p === "/servers") {
      const id = ++nextId;
      servers.set(id, "running");
      return reply(201, { server: { id, status: "initializing", public_net: { ipv4: { ip: "203.0.113.10" } } } });
    }
    let m = /^\/servers\/(\d+)\/actions\/(shutdown|poweroff|create_image)$/.exec(p);
    if (m && method === "POST") {
      if (m[2] !== "create_image") { servers.set(Number(m[1]), "off"); return reply(201, { action: { id: ++nextId } }); }
      const id = ++nextId;
      images.set(id, { id, type: "snapshot", status: "available", labels: body.labels, created: new Date().toISOString() });
      return reply(201, { image: { id }, action: { id: ++nextId } });
    }
    if ((m = /^\/servers\/(\d+)$/.exec(p)) && method === "GET") return reply(200, { server: { id: Number(m[1]), status: servers.get(Number(m[1])) ?? "running" } });
    if ((m = /^\/images\/(\d+)$/.exec(p)) && method === "GET") {
      const id = Number(m[1]);
      return reply(200, { image: images.get(id) ?? { id, type: "snapshot", status: "available", labels: { [IMAGE_LABEL]: settings.dryRunChannel }, created: new Date().toISOString() } });
    }
    if (method === "DELETE") return reply(204);
    if (method === "GET") return reply(200, { servers: [], ssh_keys: [], images: [], meta: { pagination: { next_page: null } } });
    return reply(404, { error: { code: "not_found" } });
  };
  return {
    settings,
    fetch: fakeFetch,
    sleep: async () => {},
    now: () => Date.now(),
    keygen: async () => ({
      file: "<key>", knownHosts: "<known_hosts>", publicKey: "ssh-ed25519 AAAA dry-run",
      hostPrivateKey: "<host key>", hostPublicKey: "ssh-ed25519 AAAA dry-run-host", trust: () => {}, dispose: () => {},
    }),
    ssh: async (_key, _ip, command, { input } = {}) => {
      const first = command.split("\n").find((l) => l.startsWith("bash ")) ?? command;
      print(`[dry-run] ssh root@<server> ${first}${input ? ` (stdin: ${input.length} bytes)` : ""}`);
      if (!command.includes(RECORD_MARKER)) return { code: 0, stdout: "" };
      const branch = /--branch (\S+)/.exec(command)?.[1] ?? "";
      return { code: 0, stdout: `${RECORD_MARKER}\nTRIAL_IMAGE_BRANCH=${branch}\nTRIAL_IMAGE_COMMIT=${settings.dryRunCommit ?? "0".repeat(40)}\nTRIAL_IMAGE_BUILT_AT=${new Date().toISOString()}\n` };
    },
    readBuildScript: () => fs.readFileSync(BUILD_SCRIPT),
    mask: () => {},
    output: (name, value) => print(`[dry-run] output ${name}=${value}`),
    summary: () => {},
  };
}

export function requireCredentials(opts, settings) {
  const missing = [];
  if (!settings.hcloudToken) missing.push("HCLOUD_TOKEN");
  if (opts.command === "publish") {
    if (!settings.vercelToken) missing.push("VERCEL_TOKEN");
    if (!settings.vercelProject) missing.push("VERCEL_PROJECT_ID");
  }
  if (missing.length) throw new Error(`not set: ${missing.join(", ")}`);
}

/**
 * @param {string[]} [argv]
 * @param {Record<string, string | undefined>} [env] the variables it reads (process.env by default)
 */
export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv);
  const settings = readSettings(env);
  let deps;
  if (opts.dryRun) {
    deps = dryRunDeps({ ...settings, hcloudToken: "dry-run", vercelToken: "dry-run", vercelProject: settings.vercelProject || "website",
      dryRunChannel: opts.channel, dryRunCommit: opts.commit });
  } else {
    requireCredentials(opts, settings);
    deps = systemDeps(settings);
  }
  if (opts.command === "build") return build(opts, deps);
  if (opts.command === "publish") return publish(opts, deps);
  return cleanup(opts, deps);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[trial-image] Error: ${err?.message || err}`);
    process.exit(1);
  });
}
