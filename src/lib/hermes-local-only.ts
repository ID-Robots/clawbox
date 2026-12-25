/**
 * Local-only mode on the Hermes edition (TASK-3993). SERVER ONLY.
 *
 * ON is the local-only AI lock (src/lib/ai-cloud-lock.ts), which every cloud
 * path of ClawBox asks, plus ONE file for Hermes itself: its managed config
 * layer (hermes_cli/managed_scope.py). Hermes reads that layer live, over every
 * profile's config.yaml, and refuses `hermes config set` on what it names. So
 * the box's model becomes the main model, every background task's, every
 * sub-agent's and every unpinned scheduled job's, with no fallback behind it —
 * and nobody's config.yaml is rewritten: OFF deletes the file and every setting
 * is what it was.
 *
 * What a layer cannot reach has its own answer: a scheduled job pinned to a
 * model is unpinned and pinned again by OFF, and a conversation pinned to a
 * cloud model is refused by the clawbox_spend_cap plugin before a model is
 * asked (the ClawBox chat moves it to the box's model instead). And Hermes drops
 * what the layer holds from a config.yaml it saves itself, so ON keeps a copy of
 * each one beside the layer and OFF gives back what is missing.
 *
 * `/etc/hermes`, where Hermes looks, is a link into data/ made by
 * scripts/setup-hermes-edition.sh. With the mode off it points at nothing,
 * which is Hermes' "no layer"; a factory reset clears it with data/.
 */

import fs from "fs/promises";
import { isDeepStrictEqual } from "util";
import yaml from "js-yaml";
import path from "@/lib/runtime-path";
import { AI_CLOUD_LOCK_KEY, isCloudAiLocked, readCloudAiLock, writeCloudAiLock } from "@/lib/ai-cloud-lock";
import { restartHermesGatewayIfRunning } from "@/lib/clawbox-mcp-registration";
import { CONFIG_ROOT, DATA_DIR, get, set, setMany } from "@/lib/config-store";
import { runHermesCli } from "@/lib/hermes-cli";
import { invalidateHermesConfigCache } from "@/lib/hermes-config-cache";
import { hermesConfigPath, patchHermesConfig, resolveHermesConfigValue } from "@/lib/hermes-config-yaml";
import { bounceHermesDashboard } from "@/lib/hermes-dashboard-control";
import { HERMES_LOCAL_PROVIDER, type LocalAiProviderId } from "@/lib/hermes-local-ai";
import { invalidateModelOptions } from "@/lib/hermes-model-options";
import { HERMES_LOCAL_TTS_PROVIDER } from "@/lib/hermes-tts";
import { hermesJobFiles } from "@/lib/job-alerts-sources";
import { getLocalAiOpenAiBaseUrl } from "@/lib/local-ai-runtime";
import { getLocalAiToken } from "@/lib/local-ai-token";

/** The keys OpenClaw's half of the switch keeps its state in (the exclusive route). */
const MODE_KEY = "local_only_mode";
const SAVED_PRIMARY_KEY = "local_only_saved_primary";
const SAVED_JOBS_KEY = "local_only_saved_session_overrides";

const LINK = process.env.CLAWBOX_HERMES_MANAGED_LINK || "/etc/hermes";
const LAYER_DIR = path.join(DATA_DIR, "hermes-managed");
const LAYER_FILE = path.join(LAYER_DIR, "config.yaml");
const SAVED_CONFIGS_FILE = path.join(LAYER_DIR, "saved-configs.json");

/** Background tasks Hermes runs without declaring them in its defaults. */
const UNDECLARED_TASKS = ["side_question", "plugin_side_question", "plugin_fork", "cache_warm", "kanban_estimator"];

/** A refusal the owner reads as it is; anything else thrown here is a fault. */
export class HermesLocalOnlyError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

interface LocalModel {
  provider: LocalAiProviderId;
  model: string;
}

interface PinnedJob {
  home: string;
  id: string;
  model: string;
  provider: string;
}

function localModelFrom(ref: unknown): LocalModel | null {
  const [, provider, model] = typeof ref === "string" ? /^(llamacpp|ollama)\/(.+)$/.exec(ref) ?? [] : [];
  return model ? { provider: provider as LocalAiProviderId, model } : null;
}

function layerFor({ provider, model }: LocalModel, tasks: Iterable<string>) {
  const noAddress = { base_url: "", api_key: "", api_mode: "" };
  // `[]`, not null: Hermes' merge ignores a null laid over a section.
  const task = { ...noAddress, provider: HERMES_LOCAL_PROVIDER, model, key_env: "", api_key_env: "", fallback_chain: [] };
  return {
    model: { ...noAddress, provider: HERMES_LOCAL_PROVIDER, default: model },
    providers: {
      [HERMES_LOCAL_PROVIDER]: { base_url: getLocalAiOpenAiBaseUrl(provider), api_key: getLocalAiToken(), api_mode: "openai", models: model },
    },
    fallback_providers: [],
    fallback_model: [],
    auxiliary: Object.fromEntries([...new Set([...tasks, ...UNDECLARED_TASKS])].map((name) => [name, task])),
    delegation: { ...noAddress, provider: "", model: "", backend: "default", fallback_providers: [] },
    cron: { model: "", model_provider: "" },
    memory: { provider: "" },
    stt: { provider: "local" },
    // Defined here too: a voice name Hermes cannot resolve is Microsoft's cloud.
    tts: {
      provider: HERMES_LOCAL_TTS_PROVIDER,
      providers: {
        [HERMES_LOCAL_TTS_PROVIDER]: {
          type: "command",
          command: `${path.join(CONFIG_ROOT, "scripts/openclaw/clawbox-tts.sh")} --text-file={input_path} -- {output_path}`,
          output_format: "wav",
        },
      },
    },
  };
}

/** 0600: all of these carry tokens. */
async function writePrivate(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.local-only-tmp`;
  await fs.writeFile(tmp, text, { mode: 0o600 });
  await fs.rename(tmp, file);
}

/** JSON is YAML. */
const writeLayer = (layer: ReturnType<typeof layerFor>) => writePrivate(LAYER_FILE, JSON.stringify(layer, null, 2));

/** Every profile's config.yaml, by path. */
async function readConfigs(): Promise<Record<string, string>> {
  const configs: Record<string, string> = {};
  for (const jobs of await hermesJobFiles()) {
    const file = hermesConfigPath(path.dirname(path.dirname(jobs)));
    try {
      configs[file] = await fs.readFile(file, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return configs;
}

async function savedConfigs(): Promise<Record<string, string>> {
  try {
    return JSON.parse(await fs.readFile(SAVED_CONFIGS_FILE, "utf-8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

type Tree = Record<string, unknown>;
const isTree = (value: unknown): value is Tree => !!value && typeof value === "object" && !Array.isArray(value);

/** `into` with every value the layer holds that it lacks and `from` has. */
function filled(into: Tree, from: Tree, layer: Tree): Tree {
  const out = { ...into };
  for (const [key, held] of Object.entries(layer)) {
    if (from[key] === undefined) continue;
    if (out[key] === undefined) out[key] = from[key];
    else if (isTree(held) && isTree(out[key]) && isTree(from[key])) out[key] = filled(out[key], from[key], held);
  }
  return out;
}

/**
 * Give each config.yaml back the settings Hermes dropped from it while the mode
 * was on. One nothing else changed in comes back as the very file it was; a
 * profile made in the meantime is a copy of the owner's, and is filled from it.
 */
async function giveBackSettings(): Promise<void> {
  const saved = await savedConfigs();
  const layer = await fs.readFile(LAYER_FILE, "utf-8").then(JSON.parse, () => null);
  if (!layer) return;
  for (const [file, text] of Object.entries(await readConfigs())) {
    const before = saved[file] ?? saved[hermesConfigPath()];
    if (!before || before === text) continue;
    try {
      const [was, now] = [yaml.load(before) as Tree, yaml.load(text) as Tree];
      const whole = filled(now, was, layer);
      if (isDeepStrictEqual(whole, now)) continue;
      await writePrivate(file, isDeepStrictEqual(whole, was) ? before : yaml.dump(whole, { noRefs: true, lineWidth: -1 }));
    } catch (err) {
      // A file that does not parse is one Hermes cannot run on either.
      console.error(`[local-only] ${file} did not get its settings back:`, err);
    }
  }
}

async function readLayer(): Promise<ReturnType<typeof layerFor> | null> {
  try {
    const target = await fs.readlink(LINK);
    if (path.resolve(target) !== path.resolve(LAYER_DIR)) return null;
    return JSON.parse(await fs.readFile(LAYER_FILE, "utf-8"));
  } catch {
    return null;
  }
}

/**
 * The model Local-only mode holds this Hermes box to, or null when the mode is
 * not wholly on: the owner's switch, the lock and the layer all have to say so,
 * so a box with one of them missing never claims it.
 */
export async function hermesLocalOnlyModel(): Promise<string | null> {
  if (!(await get(MODE_KEY)) || !(await isCloudAiLocked())) return null;
  const layer = await readLayer();
  return layer?.model?.provider === HERMES_LOCAL_PROVIDER ? layer.model.default : null;
}

/** The owner put another on-box model in while the mode is on: the layer follows it. */
export async function followHermesLocalOnly(next: LocalModel): Promise<void> {
  if (!(await hermesLocalOnlyModel())) return;
  await writeLayer(layerFor(next, Object.keys((await readLayer())?.auxiliary ?? {})));
}

async function hermesJson(args: string[]): Promise<Record<string, unknown>> {
  const r = await runHermesCli(args, { timeoutMs: 20_000 });
  const value: unknown = r.code === 0 ? JSON.parse(r.stdout) : null;
  if (!value || typeof value !== "object") throw new Error(`hermes ${args.join(" ")} exited ${r.code}`);
  return value as Record<string, unknown>;
}

/** Scheduled jobs of any profile that name a model of their own. A store that cannot be read throws. */
async function pinnedJobs(localModel: string): Promise<PinnedJob[]> {
  const pinned: PinnedJob[] = [];
  for (const file of await hermesJobFiles()) {
    let raw: string;
    try {
      raw = await fs.readFile(file, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    const parsed = JSON.parse(raw);
    for (const job of (Array.isArray(parsed) ? parsed : parsed?.jobs) ?? []) {
      if (job.state === "completed") continue;
      if (job.base_url) {
        throw new HermesLocalOnlyError(
          409,
          `The scheduled job "${job.name || job.id}" has an AI address of its own, which Local-only mode cannot switch. Remove the job, then try again.`,
          "job_has_own_address",
        );
      }
      if ((job.model || job.provider) && job.model !== localModel) {
        pinned.push({ home: path.dirname(path.dirname(file)), id: String(job.id), model: job.model ?? "", provider: job.provider ?? "" });
      }
    }
  }
  return pinned;
}

async function editJob(job: PinnedJob, args: string[]): Promise<boolean> {
  const r = await runHermesCli(["cron", "edit", job.id, ...args], { timeoutMs: 20_000, env: { HERMES_HOME: job.home } }).catch(() => null);
  if (r?.code !== 0) console.error(`[local-only] scheduled job ${job.id} was not changed:`, r?.stderr ?? "no answer");
  return r?.code === 0;
}

/**
 * What a switch-on saved, or null. OpenClaw's half of the switch keeps an
 * object under the same key, left there when the box changed edition: only a
 * list is this one's.
 */
async function savedState(): Promise<{ primary: string; jobs: PinnedJob[] } | null> {
  const [primary, jobs] = await Promise.all([get(SAVED_PRIMARY_KEY), get(SAVED_JOBS_KEY)]);
  return Array.isArray(jobs) ? { primary: typeof primary === "string" ? primary : "", jobs } : null;
}

/** The main pair as the owner's own config.yaml has it, `provider/model`; "" when it names none. */
async function ownPrimary(): Promise<string> {
  const [provider, model] = await Promise.all([resolveHermesConfigValue("model.provider"), resolveHermesConfigValue("model.default")]);
  if (provider.state === "unreadable" || model.state === "unreadable") throw new Error("the Hermes config could not be read");
  return provider.state === "value" && model.state === "value" ? `${provider.value}/${model.value}` : "";
}

/**
 * Put back what the layer could not cover, then take the layer away — last, so
 * a step that fails leaves the box on its own model. Answers how many jobs did
 * not get their model back.
 */
async function putBack(): Promise<number> {
  await giveBackSettings();
  const saved = await savedState();
  if (saved?.primary && saved.primary !== (await ownPrimary())) {
    const slash = saved.primary.indexOf("/");
    await patchHermesConfig({ set: { "model.provider": saved.primary.slice(0, slash), "model.default": saved.primary.slice(slash + 1) } });
  }
  let lost = 0;
  for (const job of saved?.jobs ?? []) {
    const args = [...(job.model ? ["--model", job.model] : []), ...(job.provider ? ["--provider", job.provider] : [])];
    if (!(await editJob(job, args))) lost += 1;
  }
  await fs.rm(LAYER_DIR, { recursive: true, force: true });
  await setMany({ [MODE_KEY]: undefined, [SAVED_PRIMARY_KEY]: undefined, [SAVED_JOBS_KEY]: undefined });
  invalidateHermesConfigCache();
  invalidateModelOptions();
  return lost;
}

export async function turnHermesLocalOnlyOn(): Promise<{ warning?: string }> {
  const local = localModelFrom(await get("local_ai_model"));
  if (!local) throw new HermesLocalOnlyError(400, "Local AI is not configured");
  const target = await fs.readlink(LINK).catch(() => "");
  if (!target || path.resolve(target) !== path.resolve(LAYER_DIR)) {
    throw new HermesLocalOnlyError(409, "This ClawBox needs its latest update before Local-only mode can be switched on.", "update_required");
  }

  // Everything that can refuse comes first, while nothing has changed. What an
  // earlier switch-on already saved is kept: it is the only copy.
  const tasks = Object.entries(await hermesJson(["config", "get", "auxiliary", "--json"]))
    .filter(([, value]) => value !== null && typeof value === "object" && !Array.isArray(value))
    .map(([name]) => name);
  const jobs = await pinnedJobs(local.model);
  const saved = await savedState();
  const lock = await readCloudAiLock();
  await setMany({
    [SAVED_PRIMARY_KEY]: saved ? saved.primary : await ownPrimary(),
    [SAVED_JOBS_KEY]: [...(saved?.jobs ?? []).filter((k) => !jobs.some((j) => j.id === k.id && j.home === k.home)), ...jobs],
  });

  try {
    await writeCloudAiLock({ locked: true, pinned: lock.pinned });
    await writePrivate(SAVED_CONFIGS_FILE, JSON.stringify({ ...(await readConfigs()), ...(await savedConfigs()) }));
    await writeLayer(layerFor(local, tasks));
    invalidateHermesConfigCache();
    invalidateModelOptions();
    // Asked of Hermes, not assumed: a build that does not read the layer would
    // keep answering from the cloud behind a switch that says it does not.
    const main = await hermesJson(["config", "get", "model", "--json"]);
    if (main.provider !== HERMES_LOCAL_PROVIDER || main.default !== local.model) throw new Error("Hermes did not take the box's model");
    for (const job of jobs) {
      if (!(await editJob(job, ["--unpin"]))) throw new Error(`scheduled job ${job.id} kept its model`);
    }
    // Conversations already open hold a client for the model they started on,
    // and keep their provider's cache warm between turns.
    const [dashboard, gateway] = await Promise.all([bounceHermesDashboard(), restartHermesGatewayIfRunning()]);
    if (dashboard === "failed" || gateway === false) throw new Error("Hermes did not restart");
    await set(MODE_KEY, true);
    return dashboard === "pending"
      ? { warning: "Saved. The assistant is restarting to apply it and will be back in about a minute." }
      : {};
  } catch (err) {
    console.error("[local-only] the switch did not finish; putting the box back:", err);
    await putBack().catch(() => fs.rm(LAYER_DIR, { recursive: true, force: true }));
    // A lock an earlier switch-on left goes with it; anyone else's stays.
    await writeCloudAiLock({ locked: lock.pinned || (lock.locked && !saved), pinned: lock.pinned });
    throw new HermesLocalOnlyError(500, "Local-only mode could not be switched on, so the box keeps the AI it had. Try again in a moment.");
  }
}

export async function turnHermesLocalOnlyOff(): Promise<{ warning?: string }> {
  if ((await readCloudAiLock()).pinned) {
    throw new HermesLocalOnlyError(409, "Your organisation keeps this ClawBox in Local-only mode.", "cloud_ai_lock_pinned");
  }
  const lost = await putBack();
  await set(AI_CLOUD_LOCK_KEY, undefined);
  return lost > 0
    ? { warning: `${lost} scheduled job(s) could not get their own model back and use the restored one — set it again for those jobs.` }
    : {};
}
