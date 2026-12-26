// The spend-cap gate's logic, apart from the OpenClaw plugin API so the tests
// (src/tests/unit/spend-cap-plugin.test.ts) can drive it directly. See index.mjs.

import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";

/** How long one answer of the box stands for the same agent and model: a tool loop asks once per few seconds, not per call. */
export const ANSWER_TTL_MS = 5_000;
/** The box gets this long to answer; past it the call goes (the hook's own budget is 10 s, and a timeout there FAILS the call). */
export const ASK_TIMEOUT_MS = 4_000;

/** Where ClawBox keeps the caps (src/lib/agent-spend-caps-server.ts). */
export function capsFilePath(env = process.env) {
  return join(env.CLAWBOX_ROOT || "/home/clawbox/clawbox", "data", "agent-spend-caps.json");
}

/** Does the caps file give `agentId` of `runtime` any cap? */
export function agentHasCap(file, runtime, agentId) {
  const caps = file?.runtimes?.[runtime]?.[agentId];
  if (!caps || typeof caps !== "object") return false;
  return ["dailyUsd", "monthlyUsd", "dailyCredits", "monthlyCredits"].some((f) => typeof caps[f] === "number" && caps[f] > 0);
}

/**
 * The caps file, re-read only when it changes on disk. Missing or unreadable is no caps.
 * @returns {() => any}
 */
export function createCapsReader(file = capsFilePath()) {
  /** @type {{ key: string, value: any }} */
  let seen = { key: "", value: null };
  return () => {
    // One open file for both the look and the read, so what is read is the
    // file that was looked at even when the box rewrites it in between.
    let fd;
    try {
      fd = openSync(file, "r");
    } catch {
      seen = { key: "", value: null };
      return null;
    }
    try {
      const st = fstatSync(fd);
      const key = `${st.ino}:${st.mtimeMs}:${st.size}`;
      if (key !== seen.key) {
        let value = null;
        try {
          value = JSON.parse(readFileSync(fd, "utf8"));
        } catch {
          value = null;
        }
        seen = { key, value };
      }
      return seen.value;
    } catch {
      seen = { key: "", value: null };
      return null;
    } finally {
      closeSync(fd);
    }
  };
}

/** What a bearer may be made of: it goes into a header, so no CR/LF (src/lib/mcp-token.ts mints hex). */
const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,512}$/;

/** The MCP bearer the box's /setup-api accepts, read the way the other ClawBox plugins read it; "" when there is none. */
export function readBearer(env = process.env) {
  const fromEnv = (env.CLAWBOX_MCP_TOKEN || "").trim();
  if (TOKEN_RE.test(fromEnv)) return fromEnv;
  try {
    const token = readFileSync(join(env.CLAWBOX_ROOT || "/home/clawbox/clawbox", "data", ".mcp-token"), "utf8").trim();
    return TOKEN_RE.test(token) ? token : "";
  } catch {
    return "";
  }
}

/** Ask the box's gate (POST /setup-api/ai-models/spend-caps/gate). */
export async function askBox(body, env = process.env) {
  const token = readBearer(env);
  if (!token) throw new Error("no MCP bearer on this box");
  const res = await fetch(`${env.CLAWBOX_API_BASE || "http://127.0.0.1:80"}/setup-api/ai-models/spend-caps/gate`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`gate answered ${res.status}`);
  return res.json();
}

/**
 * The gate: `check(agentId, provider, model)` answers `{ allowed, reason? }`.
 * An agent the caps file does not cap is allowed at once, without asking the
 * box. Anything that fails — no box, no answer in time, a malformed one —
 * lets the call go: a spend that cannot be read is never a reason to stop an
 * agent.
 * @param {{ runtime?: string, readCaps?: () => any, ask?: (body: Record<string, string>) => Promise<any>, now?: () => number, ttlMs?: number }} [opts]
 */
export function createGate({ runtime = "openclaw", readCaps = createCapsReader(), ask = askBox, now = () => Date.now(), ttlMs = ANSWER_TTL_MS } = {}) {
  const answers = new Map();
  return {
    async check(agentId, provider, model) {
      if (!agentId || !provider) return { allowed: true };
      if (!agentHasCap(readCaps(), runtime, agentId)) return { allowed: true };
      const key = `${agentId}\u0000${provider}\u0000${model ?? ""}`;
      const hit = answers.get(key);
      if (hit && now() - hit.at < ttlMs) return hit.answer;
      let answer = { allowed: true };
      try {
        // The runtime whose caps said "ask": the box decides with that runtime's caps and spend.
        const body = await ask({ runtime, agentId, provider, ...(model ? { model } : {}) });
        if (body && body.allowed === false && typeof body.reason === "string" && body.reason.trim()) {
          answer = { allowed: false, reason: body.reason.trim() };
        }
      } catch {
        answer = { allowed: true };
      }
      answers.set(key, { at: now(), answer });
      return answer;
    },
  };
}

/** Tools whose model is always a cloud one, and tools that look at a picture with the model their call names. */
const CLOUD_AI_TOOLS = new Set(["image_generate", "video_generate", "music_generate", "x_search"]);
const PICTURE_TOOLS = new Set(["view_image", "image", "pdf"]);

/**
 * What keeps the box to its own AI (TASK-4000): its Local-only "mode", the
 * "lock" without it, or null. Both are read as gateway-pre-start.sh reads them:
 * a store that is there and cannot be read is locked.
 */
function localOnly(env) {
  try {
    const store = JSON.parse(readFileSync(join(env.CLAWBOX_ROOT || "/home/clawbox/clawbox", "data", "config.json"), "utf8"));
    if (!store || typeof store !== "object" || Array.isArray(store)) return "lock";
    if (store.local_only_mode === true) return "mode";
    return [true, "pinned"].includes(store.ai_cloud_lock) ? "lock" : null;
  } catch (err) {
    return err?.code === "ENOENT" ? null : "lock";
  }
}

/** How a refusal starts. Only the mode has a switch to send the owner to. */
const WHY = { mode: "Local-only mode is on", lock: "This ClawBox is locked to its own AI" };

/** The answer to a voice note or picture no engine of the box's could read. */
const UNREAD_MEDIA_REPLIES = {
  Audio: (by) => `${WHY[by]}, and this box could not write out your voice note itself. `
    + "Install voice input (Whisper) in Settings → Local AI, or send the message as text.",
  Image: (by) => `${WHY[by]}, and the model on this box could not look at your picture. `
    + `Describe it in words${by === "mode" ? ", or turn the mode off in Settings → Local AI" : ""}.`,
};

/**
 * That answer for this turn, or null. The core marks such an attachment with a
 * line of its own ("[Audio attachment not analyzed: …]"), which the small model
 * on the box answers with anything at all.
 */
export function localOnlyMediaReply(body, env = process.env) {
  const kind = /^\[(Audio|Image) attachment (?:not|could not be) analyzed/m.exec(typeof body === "string" ? body : "")?.[1];
  const by = kind && localOnly(env);
  return by ? UNREAD_MEDIA_REPLIES[kind](by) : null;
}

const LOCAL_NETS = new BlockList();
for (const [net, bits] of [["10.0.0.0", 8], ["127.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["169.254.0.0", 16], ["100.64.0.0", 10]]) LOCAL_NETS.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::1", 128], ["fe80::", 10], ["fc00::", 7]]) LOCAL_NETS.addSubnet(net, bits, "ipv6");

/** `_clawbox_url_is_local` of gateway-pre-start.sh; keep the two in step. */
function urlIsLocal(url) {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    const family = isIP(host);
    return family ? LOCAL_NETS.check(host, `ipv${family}`) : /^[a-z0-9-]+$|\.(localhost|local|lan|internal|home\.arpa)$/.test(host);
  } catch {
    return false;
  }
}

/** `_clawbox_model_is_local` there: by the provider's name, and by the address the config gives the model, else the provider. */
function modelIsLocal(ref, cfg) {
  const [id] = ref.split("/", 1);
  if (!["llamacpp", "ollama", "clawlocal", "clawext"].includes(id) || id === ref) return false;
  const entry = cfg?.models?.providers?.[id];
  const row = Array.isArray(entry?.models) ? entry.models.find((model) => model?.id === ref.slice(id.length + 1)) : null;
  const url = row?.baseUrl || entry?.baseUrl;
  return !url || urlIsLocal(url);
}

/**
 * Local-only mode's refusal of one tool call, or null (TASK-4000) — the words of the Hermes plugin's.
 * @param {any} [cfg] the gateway config in force
 */
export function localOnlyRefusal(toolName, params, env = process.env, cfg = null) {
  const model = PICTURE_TOOLS.has(toolName) && typeof params?.model === "string" ? params.model.trim() : "";
  if (!CLOUD_AI_TOOLS.has(toolName) && (!model || modelIsLocal(model, cfg))) return null;
  const by = localOnly(env);
  if (!by) return null;
  return `${WHY[by]}, and this needs a cloud AI model. `
    + (by === "mode" ? "Tell the user it is not available until they turn the mode off in Settings → Local AI." : "Tell the user it is not available here.");
}

/** `provider/model` of the agent's primary model in openclaw.json (its own, else the defaults'). */
export function primaryModelRef(cfg, agentId) {
  const pick = (model) => (typeof model === "string" ? model : typeof model?.primary === "string" ? model.primary : "");
  const list = Array.isArray(cfg?.agents?.list) ? cfg.agents.list : [];
  const own = list.find((a) => a && typeof a === "object" && a.id === agentId);
  const ref = pick(own?.model) || pick(cfg?.agents?.defaults?.model);
  const slash = ref.indexOf("/");
  return slash > 0 ? { provider: ref.slice(0, slash), model: ref.slice(slash + 1) } : null;
}
