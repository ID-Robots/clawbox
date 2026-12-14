#!/usr/bin/env node
// The trial base image, built on Hetzner Cloud and handed to the website
// (TASK-3490). Run by .github/workflows/trial-image.yml on every push to beta
// (the dev target) and to main (production), and by hand (workflow_dispatch).
//
//   node scripts/trial/image-pipeline.mjs resolve --event <push|workflow_dispatch> --ref <refs/heads/..> --workflow-sha <sha> [--target <dev|production>] [--commit <sha>]
//   node scripts/trial/image-pipeline.mjs build   --branch <beta|main> --commit <sha> --run-id <id> [--dry-run]
//   node scripts/trial/image-pipeline.mjs publish --branch <beta|main> --image <id> [--dry-run]
//   node scripts/trial/image-pipeline.mjs cleanup --branch <beta|main> --run-id <id> [--dry-run]
//
// resolve  decides what a run builds, before any credential is in reach: a push
//          builds its own commit; a manual run builds its target's branch
//          (dev: beta, production: main) and only from that branch's own
//          workflow, and a --commit must be in that branch's history and be
//          the revision the run checked out (install.sh installs the branch's
//          tip, so no other commit can be pinned). Writes branch, channel,
//          commit and environment to $GITHUB_OUTPUT.
// build    creates a throwaway SSH key and server (labelled with the target
//          and the run), runs scripts/trial/build-image.sh on it over SSH,
//          refuses the image unless it holds exactly that commit, from that
//          branch, with a working cloudflared, shuts it down, snapshots it
//          ("clawbox-trial-base <full sha> <note>", labelled
//          clawbox-trial-image=<target>), waits for it, then deletes the server
//          and the key.
// publish  checks the snapshot is this target's and available, sets the
//          website's TRIAL_HCLOUD_IMAGE (production: the production
//          environment; dev: preview for the develop branch, nothing else),
//          reads it back, redeploys the website's current deployment of that
//          environment at the same revision (a deployment reads its variables
//          when it is built), then deletes this workflow's snapshots beyond the
//          newest 3, never the one the website used until now or the one its
//          last deployment before this was built with, and only when the switch
//          is verified, the redeployment is ready and an older available image
//          stays as backup.
// cleanup  deletes what a run left behind (its server and SSH key, and any
//          build server or key older than 2 h): the workflow runs it always.
//
// --dry-run calls nothing: every request is printed (never a token) and
// answered with a made-up reply, so the whole path runs without credentials.
//
// Environment: HCLOUD_TRIAL_DEV_TOKEN (dev) or HCLOUD_TRIAL_PROD_TOKEN
// (production), only the target's own is read; for publish
// VERCEL_TRIAL_ENV_TOKEN, VERCEL_TRIAL_PROJECT, VERCEL_TRIAL_TEAM (optional).
// For a hand run: TRIAL_BUILD_SERVER_TYPE (cax21), TRIAL_BUILD_LOCATION
// (fsn1,nbg1,hel1: the first that has the server type), TRIAL_BUILD_BASE_IMAGE
// (ubuntu-22.04).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const HCLOUD_API = "https://api.hetzner.cloud/v1";
export const VERCEL_API = "https://api.vercel.com";
export const ENV_KEY = "TRIAL_HCLOUD_IMAGE";
export const CHANNELS = { beta: "dev", main: "production" };
export const BRANCHES = { dev: "beta", production: "main" };
export const ENVIRONMENTS = { dev: "trial-dev", production: "trial-production" };
export const HCLOUD_TOKENS = { dev: "HCLOUD_TRIAL_DEV_TOKEN", production: "HCLOUD_TRIAL_PROD_TOKEN" };
// Where each target's image goes on the website, and nowhere else.
export const WEBSITE = { dev: { target: "preview", gitBranch: "develop" }, production: { target: "production" } };
export const IMAGE_LABEL = "clawbox-trial-image";
export const BUILD_LABEL = "clawbox-trial-build";
// On a snapshot a website deployment was built with: when (unix seconds).
export const LIVE_LABEL = "website-live";
export const DESCRIPTION_PREFIX = "clawbox-trial-base";
export const RECORD_MARKER = "@@clawbox-trial-image@@";
const SHA_RE = /^[0-9a-f]{40}$/;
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
  // The job has 60 min in all, and every step of it a cap that together leave
  // the always-run cleanup its time. The build ends itself within buildBudgetMs
  // (each wait below is cut to what is left of it), before its step's timeout,
  // so its own clean-up always runs. A build takes about 10 min.
  buildBudgetMs: 33 * 60_000,
  redeployReadyMs: 5 * 60_000,
  serverReadyMs: 5 * 60_000,
  sshReadyMs: 5 * 60_000,
  buildMs: 28 * 60_000,
  shutdownMs: 3 * 60_000,
  poweroffMs: 2 * 60_000,
  snapshotMs: 20 * 60_000,
  staleMs: 2 * HOUR,
  requestMs: 30_000,
};

const log = (msg) => console.log(`[trial-image] ${msg}`);

// The stage a run is in, written as the step's `stage` output so the job
// summary can name where a failed (or timed-out) run stopped.
function enter(deps, stage) {
  deps.stage = stage;
  deps.output("stage", stage);
}

export function channelFor(branch) {
  const channel = Object.hasOwn(CHANNELS, branch) ? CHANNELS[branch] : undefined;
  if (!channel) throw new Error(`no trial image channel for branch "${branch}" (beta or main)`);
  return channel;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!["resolve", "build", "publish", "cleanup"].includes(command)) throw new Error("usage: resolve | build | publish | cleanup (see the header)");
  const opts = { command, dryRun: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--dry-run") { opts.dryRun = true; continue; }
    const name = {
      "--branch": "branch", "--commit": "commit", "--run-id": "runId", "--image": "imageId",
      "--event": "event", "--ref": "ref", "--target": "target", "--workflow-sha": "workflowSha",
    }[arg];
    if (!name || i + 1 >= rest.length) throw new Error(`unknown option or missing value: ${arg}`);
    opts[name] = rest[++i];
  }
  if (command === "resolve") return opts;
  opts.channel = channelFor(opts.branch);
  if (command === "build" && !SHA_RE.test(opts.commit ?? "")) throw new Error("--commit must be a full commit sha");
  if (command !== "publish" && !/^[0-9]{1,20}$/.test(opts.runId ?? "")) throw new Error("--run-id must be a number");
  if (command === "publish" && !/^[0-9]{1,20}$/.test(opts.imageId ?? "")) throw new Error("--image must be a snapshot id");
  return opts;
}

// What a run builds. Pure: the git questions are asked through `git`
// (isAncestor(commit, ref), tip(ref)). A manual run executes the workflow and
// scripts of the ref it was started on, with the target's credentials: only
// the target's own branch is trusted for that, and only its history is built.
/**
 * @param {{ event?: string, ref?: string, target?: string, commit?: string, workflowSha?: string }} run
 * @param {{ isAncestor: (commit: string, ref: string) => boolean }} git
 */
export function resolveRun({ event: trigger, ref, target, commit, workflowSha }, git) {
  if (!SHA_RE.test(workflowSha ?? "")) throw new Error("--workflow-sha must be a full commit sha");
  let branch;
  if (trigger === "push") {
    branch = /^refs\/heads\/(beta|main)$/.exec(ref ?? "")?.[1];
    if (!branch) throw new Error(`a push to ${ref} builds no trial image (beta or main only)`);
    if (target || commit) throw new Error("a push builds its own commit: no --target or --commit");
    commit = workflowSha;
  } else if (trigger === "workflow_dispatch") {
    if (!Object.hasOwn(BRANCHES, target ?? "")) throw new Error(`target must be dev or production, not "${target}"`);
    branch = BRANCHES[target];
    if (ref !== `refs/heads/${branch}`) {
      throw new Error(`a ${target} image is built only by the workflow on ${branch}: run it from ${branch}, not ${ref}`);
    }
    commit = commit ? String(commit).trim().toLowerCase() : workflowSha;
    if (!SHA_RE.test(commit)) throw new Error("the sha must be a full 40-character commit sha");
  } else {
    throw new Error(`the ${trigger} event builds no trial image`);
  }
  const upstream = `refs/remotes/origin/${branch}`;
  if (!git.isAncestor(commit, upstream)) throw new Error(`${commit} is not in ${branch}'s history: refused`);
  if (commit !== workflowSha) {
    throw new Error(`${commit} is in ${branch}'s history but this run is at ${workflowSha}: install.sh installs the branch's tip, so only that commit can be built; start the run again without a sha`);
  }
  const channel = CHANNELS[branch];
  return { branch, channel, commit, environment: ENVIRONMENTS[channel] };
}

function gitQuestions(cwd = process.cwd()) {
  const git = (...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
  return {
    isAncestor: (commit, ref) => git("merge-base", "--is-ancestor", commit, ref).status === 0,
  };
}

export function readSettings(env, channel) {
  const tokenName = HCLOUD_TOKENS[channel];
  return {
    // Only the target's own token is ever read: a dev run never holds the
    // production one, and a production run never falls back to the dev one.
    hcloudTokenName: tokenName ?? "",
    hcloudToken: (tokenName && env[tokenName]) || "",
    serverType: env.TRIAL_BUILD_SERVER_TYPE || DEFAULTS.serverType,
    location: env.TRIAL_BUILD_LOCATION || DEFAULTS.location,
    baseImage: env.TRIAL_BUILD_BASE_IMAGE || DEFAULTS.baseImage,
    keep: DEFAULTS.keep,
    vercelToken: env.VERCEL_TRIAL_ENV_TOKEN || "",
    vercelProject: env.VERCEL_TRIAL_PROJECT || "",
    vercelTeam: env.VERCEL_TRIAL_TEAM || "",
    // No API answer says which image a deployment actually serves with (the
    // website reads the variable while it runs), so nothing is deleted until a
    // person has checked one real run per target and switched this on.
    pruneConfirmed: env.TRIAL_IMAGE_PRUNE_AFTER_HAND_CHECK === "true",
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
    `/usr/local/bin/cloudflared --version >/dev/null 2>&1 || exit ${NO_TUNNEL_EXIT}`,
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
  if (!SHA_RE.test(record.commit ?? "") || !record.branch) return null;
  return record;
}

export function imageLabels(channel, record, runId) {
  return { [IMAGE_LABEL]: channel, branch: record.branch, commit: record.commit, "github-run": runId };
}

// "clawbox-trial-base <full sha> <note>", the format the hand-built images use.
export function snapshotDescription(channel, record, runId) {
  return `${DESCRIPTION_PREFIX} ${record.commit} ${channel} from ${record.branch}, run ${runId}, built ${record.builtAt ?? "?"}`;
}

// A snapshot this workflow made: its label, its run and its description. A
// snapshot made by hand (or by anything else) is never deleted.
export function isWorkflowSnapshot(image, channel) {
  return image?.type === "snapshot"
    && image.labels?.[IMAGE_LABEL] === channel
    && /^[0-9]{1,20}$/.test(image.labels?.["github-run"] ?? "")
    && SHA_RE.test(image.labels?.commit ?? "")
    && String(image.description ?? "").startsWith(`${DESCRIPTION_PREFIX} ${image.labels.commit} `);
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
  const started = deps.now();
  const within = (ms) => Math.max(0, Math.min(ms, started + DEFAULTS.buildBudgetMs - deps.now()));
  const key = await deps.keygen();
  let serverId;
  let sshKeyId;
  try {
    enter(deps, "create the build server");
    log(`Building the ${channel} trial image from ${branch} at ${commit} on a ${settings.serverType}`);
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
    enter(deps, "wait for the build server");
    await waitFor(deps, "the server to run", within(DEFAULTS.serverReadyMs),
      async () => (await serverStatus(deps, serverId)) === "running");
    await waitFor(deps, "SSH", within(DEFAULTS.sshReadyMs), async () => (await deps.ssh(key, ip, "true", { quiet: true })).code === 0);

    enter(deps, "run build-image.sh");
    log("Running scripts/trial/build-image.sh on the server");
    const upload = await deps.ssh(key, ip, `cat > ${REMOTE_SCRIPT}`, { input: deps.readBuildScript() });
    if (upload.code !== 0) throw new Error(`uploading build-image.sh failed (ssh exit ${upload.code})`);
    const run = await deps.ssh(key, ip, remoteBuildCommand(branch), { stream: true, timeoutMs: within(DEFAULTS.buildMs) });
    if (run.code === NO_TUNNEL_EXIT) throw new Error("the build left no cloudflared on the server (its download failed during the install): no snapshot is made");
    if (run.code !== 0) throw new Error(`build-image.sh failed (ssh exit ${run.code})`);
    enter(deps, "verify the image");
    const record = parseImageRecord(run.stdout);
    if (!record) throw new Error("the server reported no /etc/clawbox/trial-image record");
    if (record.branch !== branch) throw new Error(`the image was built from ${record.branch}, not ${branch}`);
    if (record.commit !== commit) {
      // install.sh syncs to the branch's newest commit: a push that landed
      // during the build. That push's own run builds it; this one makes none.
      throw new Error(`the image holds ${record.commit}, not ${commit} (${branch} moved on during the build): no snapshot is made`);
    }
    log(`The image holds ${branch} at ${commit}, cloudflared runs`);

    enter(deps, "power off");
    log("Shutting the server down for its snapshot");
    await hcloud(deps, "POST", `/servers/${serverId}/actions/shutdown`);
    const isOff = async () => (await serverStatus(deps, serverId)) === "off";
    try {
      await waitFor(deps, "the shutdown", within(DEFAULTS.shutdownMs), isOff);
    } catch {
      log("WARN: no clean shutdown in time; powering it off");
      await hcloud(deps, "POST", `/servers/${serverId}/actions/poweroff`);
      await waitFor(deps, "the power-off", within(DEFAULTS.poweroffMs), isOff);
    }

    enter(deps, "snapshot");
    const description = snapshotDescription(channel, record, runId);
    const snap = await hcloud(deps, "POST", `/servers/${serverId}/actions/create_image`, {
      type: "snapshot",
      description,
      labels: imageLabels(channel, record, runId),
    });
    const imageId = snap.image?.id;
    if (!imageId) throw new Error("Hetzner started no snapshot");
    log(`Snapshot ${imageId} started; waiting for it to be available`);
    let image;
    try {
      image = await waitFor(deps, "the snapshot", within(DEFAULTS.snapshotMs), async () => {
        const found = (await hcloud(deps, "GET", `/images/${imageId}`)).image;
        const status = found?.status;
        if (status && status !== "creating" && status !== "available") throw new Error(`snapshot ${imageId} is ${status}`);
        return status === "available" ? found : null;
      });
      if (!isWorkflowSnapshot(image, channel) || image.labels.commit !== commit) {
        throw new Error(`snapshot ${imageId} does not carry this run's labels and description: not handed on`);
      }
    } catch (err) {
      // This run's own snapshot, never handed on to anything: it goes too.
      try {
        await hcloud(deps, "DELETE", `/images/${imageId}`);
        log(`Deleted the snapshot ${imageId} this run could not finish`);
      } catch (del) {
        log(`WARN: could not delete the unfinished snapshot ${imageId} (${del.message}); a later run's retention removes it`);
      }
      throw err;
    }
    const sizeGb = Number.isFinite(image.image_size) ? image.image_size.toFixed(2) : "";
    const seconds = Math.round((deps.now() - started) / 1000);
    log(`Snapshot ${imageId} is available (${sizeGb || "?"} GB, ${seconds} s): ${description}`);
    deps.output("image_id", String(imageId));
    deps.output("image_commit", record.commit);
    deps.output("image_size_gb", sizeGb);
    deps.output("build_seconds", String(seconds));
    return { imageId: String(imageId), record, sizeGb, seconds };
  } finally {
    // Whatever happened; the stage a failure stopped at stays the one named.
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
  enter(deps, "cleanup");
  const mine = selector({ [BUILD_LABEL]: opts.channel, "github-run": opts.runId });
  const any = encodeURIComponent(BUILD_LABEL);
  const stale = (item) => deps.now() - Date.parse(item.created) > DEFAULTS.staleMs;
  // Each list on its own: one that fails never stops the deletes of what the
  // others found; the run still fails, naming it.
  const unread = [];
  const list = async (what, p, key) => {
    try {
      return await hcloudList(deps, p, key);
    } catch (err) {
      log(`WARN: could not list ${what}: ${err.message}`);
      unread.push(what);
      return [];
    }
  };
  const servers = await list("this run's build servers", `/servers?label_selector=${mine}`, "servers");
  const keys = await list("this run's SSH keys", `/ssh_keys?label_selector=${mine}`, "ssh_keys");
  for (const s of (await list("older build servers", `/servers?label_selector=${any}`, "servers")).filter(stale)) {
    if (!servers.some((x) => x.id === s.id)) servers.push(s);
  }
  for (const k of (await list("older build SSH keys", `/ssh_keys?label_selector=${any}`, "ssh_keys")).filter(stale)) {
    if (!keys.some((x) => x.id === k.id)) keys.push(k);
  }
  const failed = [];
  for (const s of servers) failed.push(...await removeBuildResources(deps, s.id, undefined));
  for (const k of keys) failed.push(...await removeBuildResources(deps, undefined, k.id));
  const problems = [];
  if (failed.length) problems.push(`still on Hetzner, delete by hand: ${failed.join(", ")}`);
  if (unread.length) problems.push(`could not list ${unread.join(", ")}: what they hold may still be on Hetzner`);
  if (problems.length) throw new Error(problems.join("; "));
  if (!servers.length && !keys.length) log("Nothing left behind");
  return { servers: servers.map((s) => s.id), keys: keys.map((k) => k.id) };
}

function vercelUrl(settings, p) {
  const url = new URL(`${VERCEL_API}${p}`);
  if (settings.vercelTeam) url.searchParams.set("teamId", settings.vercelTeam);
  return url.toString();
}

const asList = (target) => (Array.isArray(target) ? target : target ? [target] : []);

// TRIAL_HCLOUD_IMAGE in the target's own Vercel environment: production for
// production, preview for the develop branch for dev, never anything else. Only
// a variable that is that environment's alone is changed: one shared with
// another environment would switch that one too, so it is refused. The value is
// read back after the write.
export async function setWebsiteImage(channel, imageId, deps) {
  const { settings } = deps;
  if (!settings.vercelProject) throw new Error("VERCEL_TRIAL_PROJECT is not set");
  if (!Object.hasOwn(WEBSITE, channel)) throw new Error(`no website environment for ${channel}`);
  const { target, gitBranch } = WEBSITE[channel];
  const project = encodeURIComponent(settings.vercelProject);
  const call = vercelCall(deps, project);
  const where = `${target}${gitBranch ? ` (${gitBranch})` : ""}`;
  const list = async () => (await call("GET", `/v10/projects/${project}/env`)).envs ?? [];
  const find = async (envs) => {
    const matches = envs.filter((e) => e.key === ENV_KEY && asList(e.target).includes(target)
      && (e.gitBranch || undefined) === gitBranch);
    if (matches.length > 1) throw new Error(`${ENV_KEY} is set ${matches.length} times for ${where}; leave one`);
    const [found] = matches;
    if (found && asList(found.target).length !== 1) {
      throw new Error(`${ENV_KEY} for ${where} is shared with ${asList(found.target).filter((t) => t !== target).join(", ")}: give ${where} a variable of its own`);
    }
    return found;
  };
  const read = async (env) => (await call("GET", `/v1/projects/${project}/env/${encodeURIComponent(env.id)}`)).value ?? null;
  const envs = await list();
  const current = await find(envs);
  // What the website pointed at until now: pruning keeps it. Unknown (a
  // sensitive variable reads back empty) is null, and then nothing is pruned.
  let previous = "";
  // The variable for all previews (no branch), when there is one: the other
  // preview branches read it, and develop did until it got its own. It is
  // never changed here, and its image is kept on every run.
  let shared = "";
  if (gitBranch) {
    const all = envs.filter((e) => e.key === ENV_KEY && asList(e.target).includes(target) && !e.gitBranch);
    if (all.length === 1) shared = await read(all[0]);
    else if (all.length > 1) shared = null;
  }
  if (current) {
    previous = await read(current);
    await call("PATCH", `/v9/projects/${project}/env/${encodeURIComponent(current.id)}`, { value: imageId });
  } else {
    await call("POST", `/v10/projects/${project}/env`, {
      key: ENV_KEY, value: imageId, type: "encrypted", target: [target], ...(gitBranch ? { gitBranch } : {}),
    });
  }
  // Written: the summary says so even when what follows fails.
  deps.output("switched", `${ENV_KEY}=${imageId} (${where}), not read back`);
  const written = await find(await list());
  const readBack = written ? await read(written) : undefined;
  if (readBack !== null && readBack !== imageId) {
    throw new Error(`${ENV_KEY} for ${where} reads back as ${readBack === undefined ? "missing" : `"${readBack}"`}, not ${imageId}`);
  }
  const verified = readBack === imageId;
  log(`${ENV_KEY} is ${imageId} for the website's ${where} environment${verified ? " (read back)" : " (WARN: it cannot be read back)"}`);
  return { target, gitBranch, where, created: !current, previous, shared, verified };
}

function vercelCall(deps, project) {
  const { settings } = deps;
  return (method, p, body) => request(deps, "Vercel", method, vercelUrl(settings, p), {
    token: settings.vercelToken, body, label: p.replace(project, "<project>"),
  });
}

const deploymentSha = (d) => d?.meta?.githubCommitSha || d?.gitSource?.sha || "";
const normalizeDeployment = (d) => d && ({
  uid: d.uid ?? d.id, name: d.name, target: d.target ?? null, readyState: d.readyState ?? d.state,
  created: d.created ?? d.createdAt ?? 0, meta: d.meta ?? {}, gitSource: d.gitSource,
});

// The deployment the target serves now: production's is the one the project's
// production target names (after a rollback, the rolled-back-to one, not the
// newest); the develop preview's is its newest ready deployment.
async function currentDeployment(channel, call, deps, project) {
  const { gitBranch } = WEBSITE[channel];
  if (channel === "production") {
    const id = (await call("GET", `/v9/projects/${project}`)).targets?.production?.id;
    if (!id) return null;
    const one = normalizeDeployment(await call("GET", `/v13/deployments/${encodeURIComponent(id)}`));
    return pickCurrentDeployment([one], channel);
  }
  const query = new URLSearchParams({ projectId: deps.settings.vercelProject, branch: gitBranch, state: "READY", limit: "100" });
  const { deployments = [] } = await call("GET", `/v6/deployments?${query}`);
  return pickCurrentDeployment(deployments.map(normalizeDeployment), channel);
}

// A deployment reads its environment variables when it is built, so the new
// value reaches the website only with a new deployment. This one rebuilds the
// target's current deployment, at its own revision: withLatestCommit false
// keeps the commit it was made from, so no newer website code goes out with it.
// It waits (redeployReadyMs) for the new deployment to be ready.
export async function redeployWebsite(channel, deps) {
  const { settings } = deps;
  const { target, gitBranch } = WEBSITE[channel];
  const project = encodeURIComponent(settings.vercelProject);
  const call = vercelCall(deps, project);
  const where = `${target}${gitBranch ? ` (${gitBranch})` : ""}`;
  const current = await currentDeployment(channel, call, deps, project);
  if (!current) {
    throw new Error(`the website has no ready ${where} deployment to redeploy: ${ENV_KEY} is set and reaches the website with its next ${where} deployment`);
  }
  const sha = deploymentSha(current);
  const created = await call("POST", "/v13/deployments?forceNew=1", {
    name: current.name,
    deploymentId: current.uid,
    withLatestCommit: false,
    ...(target === "production" ? { target: "production" } : {}),
  });
  const id = String(created.id ?? created.uid ?? "");
  if (!id) throw new Error("Vercel started no redeployment");
  deps.output("redeployment", id);
  log(`Redeploying the website's current ${where} deployment ${current.uid} at ${sha || "its own files"}: ${id}`);
  const deadline = deps.now() + DEFAULTS.redeployReadyMs;
  let latest = created;
  for (;;) {
    const newSha = deploymentSha(latest);
    if (sha && newSha && newSha !== sha) throw new Error(`the redeployment ${id} is at ${newSha}, not the current ${sha}`);
    const state = latest.readyState ?? latest.state ?? "";
    // READY says the build is done, not that production serves it: after a
    // rollback Vercel gives a new production deployment no domain until one
    // is promoted. PROMOTED says it serves; it is waited for like READY.
    const serving = target !== "production" || latest.readySubstate === "PROMOTED";
    if (state === "READY" && (serving || deps.now() >= deadline)) {
      if (sha && !newSha) log(`WARN: the redeployment ${id} reports no revision; it was asked for ${sha}`);
      return { from: current.uid, id, sha, state, serving };
    }
    if (["ERROR", "CANCELED"].includes(state)) throw new Error(`the redeployment ${id} ended ${state}`);
    if (deps.now() >= deadline) {
      log(`WARN: the redeployment ${id} is still ${state || "starting"}; see it on Vercel`);
      return { from: current.uid, id, sha, state: state || "BUILDING" };
    }
    await deps.sleep(DEFAULTS.pollMs);
    latest = await call("GET", `/v13/deployments/${encodeURIComponent(id)}`);
  }
}

// The newest ready deployment of the target: production's, or the develop
// branch's preview (filtered here as well, whatever the API made of `branch`).
export function pickCurrentDeployment(deployments, channel) {
  const { target, gitBranch } = WEBSITE[channel];
  return deployments
    .filter((d) => d && (d.readyState ?? d.state) === "READY" && d.uid && d.name)
    .filter((d) => (target === "production"
      ? d.target === "production"
      : d.target !== "production" && d.meta?.githubCommitRef === gitBranch))
    .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))[0] ?? null;
}

export async function publish(opts, deps) {
  const { channel, imageId } = opts;
  enter(deps, "check the snapshot");
  const image = (await hcloud(deps, "GET", `/images/${imageId}`)).image;
  if (!image || image.type !== "snapshot" || image.status !== "available") {
    throw new Error(`image ${imageId} is not an available snapshot`);
  }
  if (!isWorkflowSnapshot(image, channel)) throw new Error(`image ${imageId} is not a ${channel} trial image this workflow made`);
  enter(deps, "switch the website");
  const result = await setWebsiteImage(channel, String(image.id), deps);
  deps.output("switched", `${ENV_KEY}=${image.id} (${result.where})${result.verified ? "" : ", cannot be read back"}`);
  enter(deps, "redeploy the website");
  const redeploy = await redeployWebsite(channel, deps);
  deps.output("redeployment", `${redeploy.id} (${redeploy.state}${redeploy.serving === false ? ", not serving production" : ""}, from ${redeploy.from})`);
  enter(deps, "retention");
  let deleted = [];
  // The label goes on with every ready redeployment, also while retention is
  // off: the first run that may delete then already knows which snapshot the
  // deployment it replaces was built with.
  const marked = redeploy.state === "READY" && redeploy.serving && await markLive(image, deps);
  if (redeploy.state !== "READY") log(`WARN: the redeployment is still ${redeploy.state}; no snapshot is deleted`);
  else if (!redeploy.serving) log(`WARN: the redeployment ${redeploy.id} is ready, but production does not serve it (after a rollback, promote it on Vercel); no snapshot is deleted`);
  else if (result.previous === null || result.shared === null) log(`WARN: a previous ${ENV_KEY} could not be read back; no snapshot is deleted`);
  else if (!result.verified) log(`WARN: the new ${ENV_KEY} could not be read back; no snapshot is deleted`);
  else if (!deps.settings.pruneConfirmed) log("WARN: no run has been checked by hand yet (repository variable TRIAL_IMAGE_PRUNE_AFTER_HAND_CHECK=true switches retention on); no snapshot is deleted");
  else if (!marked) log("WARN: the snapshot could not be marked as the website's; no snapshot is deleted");
  else deleted = await prune(channel, image.id, deps, [result.previous, result.shared]);
  deps.output("deleted", deleted.join(" "));
  return { ...result, redeploy, deleted };
}

// A website deployment was built with this snapshot: the label says when. The
// variable only says what the next deployment gets; after a publish whose
// redeployment failed, the website still serves a deployment built with an
// older image, and this label is how retention knows which.
async function markLive(image, deps) {
  try {
    await hcloud(deps, "PUT", `/images/${image.id}`, { labels: { ...image.labels, [LIVE_LABEL]: String(Math.floor(deps.now() / 1000)) } });
    return true;
  } catch (err) {
    log(`WARN: Hetzner did not label snapshot ${image.id}: ${err.message}`);
    return false;
  }
}

// This workflow's own snapshots of the target beyond the newest `keep`
// available ones go, and its failed ones (`unavailable`); the published one,
// the ones the website's variables pointed at until now, the last two a
// website deployment was built with (this one and the one it replaces, for a
// rollback), one still being made and a delete-protected one stay. Nothing goes unless an available snapshot other
// than the published one stays as a backup. Snapshots the workflow did not
// make (no label, run or description of its own) are never touched.
export async function prune(channel, publishedId, deps, keptValues = []) {
  const images = await hcloudList(deps, `/images?type=snapshot&label_selector=${selector({ [IMAGE_LABEL]: channel })}`, "images");
  const newest = images
    .filter((i) => isWorkflowSnapshot(i, channel))
    .sort((a, b) => Date.parse(b.created) - Date.parse(a.created) || b.id - a.id);
  const available = newest.filter((i) => i.status === "available");
  const keep = new Set([publishedId, ...available.slice(0, deps.settings.keep).map((i) => i.id)]);
  for (const value of keptValues) {
    if (/^[0-9]+$/.test(String(value ?? "").trim())) keep.add(Number(String(value).trim()));
  }
  const liveAt = (i) => (/^[0-9]+$/.test(i.labels?.[LIVE_LABEL] ?? "") ? Number(i.labels[LIVE_LABEL]) : -1);
  const live = newest.filter((x) => liveAt(x) >= 0).sort((a, b) => liveAt(b) - liveAt(a) || b.id - a.id);
  for (const i of live.slice(0, 2)) keep.add(i.id);
  // The deployment this publish replaced was built with the last snapshot
  // labelled before this one or, when a label could not be written then, with
  // one made after it: no available snapshot as new as that one goes, and
  // none at all while no earlier snapshot carries the label.
  const replaced = live.find((i) => i.id !== publishedId);
  if (!replaced) {
    log("No earlier snapshot is recorded as the website's: none is deleted");
    return [];
  }
  if (!available.some((i) => keep.has(i.id) && i.id !== publishedId)) {
    log("No older available snapshot stays as a backup: none is deleted");
    return [];
  }
  const deleted = [];
  for (const image of newest) {
    if (keep.has(image.id) || image.protection?.delete || !["available", "unavailable"].includes(image.status)) continue;
    if (image.status === "available" && !(Date.parse(image.created) < Date.parse(replaced.created))) continue;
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
  const envs = new Map();
  const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const fakeFetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    const shown = body && { ...body };
    if (shown?.public_key) shown.public_key = "<generated key>";
    if (shown?.user_data) shown.user_data = "<cloud-config: the generated host key>";
    print(`[dry-run] ${method} ${u.origin}${u.pathname}${u.search}${shown ? ` ${JSON.stringify(shown)}` : ""}`);
    const p = u.pathname.replace(/^\/v1/, "");
    if (u.origin === VERCEL_API) {
      // The variable as written, and one current deployment to redeploy.
      if (method === "GET" && /\/env$/.test(u.pathname)) return reply(200, { envs: [...envs.values()] });
      if (method === "GET" && /\/env\//.test(u.pathname)) return reply(200, envs.get(u.pathname.split("/").pop()) ?? {});
      if (method === "POST" && /\/env$/.test(u.pathname)) {
        envs.set("env-dry-run", { id: "env-dry-run", ...body });
        return reply(201, { created: { id: "env-dry-run" } });
      }
      const site = { githubCommitRef: WEBSITE[settings.dryRunChannel]?.gitBranch ?? "main", githubCommitSha: "1".repeat(40) };
      if (method === "GET" && /^\/v9\/projects\/[^/]+$/.test(u.pathname)) return reply(200, { targets: { production: { id: "dpl_current" } } });
      if (method === "GET" && u.pathname === "/v6/deployments") {
        return reply(200, { deployments: [{ uid: "dpl_current", name: "website", target: null, readyState: "READY", created: 1, meta: site }] });
      }
      if (method === "GET" && u.pathname.startsWith("/v13/deployments/")) {
        const id = u.pathname.split("/").pop();
        return reply(200, { id, name: "website", target: id === "dpl_current" ? "production" : null, readyState: "READY", readySubstate: "PROMOTED", meta: site });
      }
      if (method === "POST" && u.pathname === "/v13/deployments") return reply(200, { id: "dpl_redeploy", readyState: "QUEUED", meta: site });
      return reply(200, {});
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
      images.set(id, { id, type: "snapshot", status: "available", labels: body.labels, description: body.description, image_size: 4.2, created: new Date().toISOString() });
      return reply(201, { image: { id }, action: { id: ++nextId } });
    }
    if ((m = /^\/servers\/(\d+)$/.exec(p)) && method === "GET") return reply(200, { server: { id: Number(m[1]), status: servers.get(Number(m[1])) ?? "running" } });
    if ((m = /^\/images\/(\d+)$/.exec(p)) && method === "GET") {
      const id = Number(m[1]);
      const commit = "0".repeat(40);
      return reply(200, { image: images.get(id) ?? {
        id, type: "snapshot", status: "available", image_size: 4.2, created: new Date().toISOString(),
        labels: { [IMAGE_LABEL]: settings.dryRunChannel, branch: BRANCHES[settings.dryRunChannel], commit, "github-run": "0" },
        description: `${DESCRIPTION_PREFIX} ${commit} (dry run)`,
      } });
    }
    if (method === "PUT" && /^\/images\/\d+$/.test(p)) return reply(200, { image: {} });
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
    summary: (text) => print(`[dry-run] summary ${text.trim()}`),
  };
}

export function requireCredentials(opts, settings) {
  const missing = [];
  if (!settings.hcloudToken) missing.push(settings.hcloudTokenName);
  if (opts.command === "publish") {
    if (!settings.vercelToken) missing.push("VERCEL_TRIAL_ENV_TOKEN");
    if (!settings.vercelProject) missing.push("VERCEL_TRIAL_PROJECT");
  }
  if (missing.length) throw new Error(`not set: ${missing.join(", ")}`);
}

/**
 * @param {string[]} [argv]
 * @param {Record<string, string | undefined>} [env] the variables it reads (process.env by default)
 */
export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv);
  if (opts.command === "resolve") {
    const run = resolveRun(opts, gitQuestions());
    const output = opts.dryRun ? (name, value) => log(`[dry-run] output ${name}=${value}`) : (name, value) => githubFile("GITHUB_OUTPUT")(`${name}=${value}\n`);
    for (const [name, value] of Object.entries(run)) output(name, value);
    log(`This run builds the ${run.channel} image from ${run.branch} at ${run.commit} (environment ${run.environment})`);
    return run;
  }
  const settings = readSettings(env, opts.channel);
  let deps;
  if (opts.dryRun) {
    deps = dryRunDeps({ ...settings, hcloudToken: "dry-run", vercelToken: "dry-run", vercelProject: settings.vercelProject || "website",
      dryRunChannel: opts.channel, dryRunCommit: opts.commit });
  } else {
    requireCredentials(opts, settings);
    deps = systemDeps(settings);
  }
  try {
    if (opts.command === "build") return await build(opts, deps);
    if (opts.command === "publish") return await publish(opts, deps);
    return await cleanup(opts, deps);
  } catch (err) {
    err.stage = deps.stage;
    // The stage only: the summary is public and is not passed through the
    // redactor; the reason is in the step's log, which is.
    deps.summary(`**${opts.command} failed at: ${deps.stage ?? "start"}** (the reason is in the step's log)\n`);
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    const where = err?.stage ? ` at ${err.stage}` : "";
    if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=Trial image failed${where}::${err?.message || err}`);
    console.error(`[trial-image] Error${where}: ${err?.message || err}`);
    process.exit(1);
  });
}
