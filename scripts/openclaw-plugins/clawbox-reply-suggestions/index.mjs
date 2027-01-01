// The model call behind the chat's suggested replies, as an OpenClaw plugin
// (TASK-3847; src/lib/reply-suggestions-server.ts is its one caller).
//
// HARNESS FIRST. The core's own composer prediction (`chat.predict`) writes ONE
// reply with its own prompt and is off until the config says otherwise. A raw
// one-shot `agent` run (`modelRun`) drops a system prompt, so the instructions
// would share a message with the untrusted conversation, and it runs on after
// its caller hung up (both measured on 2026.12.6). `api.runtime.llm.complete`
// picks its credential by itself after it was called, and tries the owner's
// fallback models, other accounts, when the first one is at its limit
// (2026.12.22). So the call is made through the SDK's prepared completion, the
// one `llm.complete` makes itself for a model the core runs: a system prompt, no
// tools, no session, and the credential in hand before anything is sent.
//
// WHOSE CONVERSATION. An answer goes only to the account that wrote it, and a
// provider's name does not say which that is: ClawBox AI and an own DeepSeek key
// are both "deepseek". No hook and no transcript row of the core names the
// account of a run, so this plugin notes a mark of it for each run:
//
//   reply_dispatch    awaited before the core picks the run's credential, with
//                     the very config the run gets
//   model_call_ended  after each model call the core made itself
//
// Every mark of a run has to be the same one, and so has the mark of the very
// credential the call was prepared with. A provider with more than one account
// set up has no mark: the core may pick either. Nor has a run of a sign-in's own
// program (Claude Code, Codex): it reads its login by itself. No mark, no call.
// NOT SEEN: an account changed and changed back between two marks of one answer.
// With the owner's switch off no run is marked, so a message waits for nothing.
//
// It takes the two texts and answers the model's. What may be asked, on which
// provider, and what of the answer may be shown is the box's to decide: a call
// whose model turns out to be on another provider than the box named is refused.

import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PLUGIN_ID = "clawbox-reply-suggestions";
const MAX_CHARS = 24_000;
const MAX_TOKENS = 1_000;

const text = (value) => (typeof value === "string" && value.length <= MAX_CHARS ? value.trim() : "");

/** The newest runs only: suggestions are asked for the newest answer of a chat. */
const MAX_RUNS = 200;
/** The owner's message waits for the first mark of its run, so never long. */
const MARK_TIMEOUT_MS = 2_000;

/** The owner's switch, read as src/lib/reply-suggestions-server.ts reads it. */
function switchedOn() {
  try {
    const store = JSON.parse(readFileSync(join(process.env.CLAWBOX_ROOT || "/home/clawbox/clawbox", "data", "config.json"), "utf8"));
    return ["1", "true", "on"].includes(String(store["pref:ui_chat_suggestions"] ?? "").toLowerCase());
  } catch {
    return false;
  }
}

let agentSdk;
const loadAgentSdk = () => (agentSdk ??= import("openclaw/plugin-sdk/agent-runtime"));

/** Of this process alone: without it a mark says nothing about the key behind it. */
const markKey = randomBytes(32);
/** Run id -> a promise of its account's mark, and whether the core's own model call ended well last. */
const runs = new Map();

/** An account, which is a key at the address the config gives its provider, as a mark that holds nothing of it. */
function markOf({ cfg, agentId, provider, key }) {
  const entry = Object.entries(cfg.models?.providers ?? {}).filter(([id]) => id.trim().toLowerCase() === provider);
  return createHmac("sha256", markKey).update(JSON.stringify([agentId, provider, entry, key])).digest("hex");
}

/** The mark of the account the agent's model runs on now; null when that is not exactly one. `session` is waited for last, so that nothing is read later for it. */
async function accountMark({ cfg, agentId, session }) {
  const read = async () => {
    const sdk = await loadAgentSdk();
    const { provider } = sdk.resolveDefaultModelForAgent({ cfg, agentId });
    const agentDir = sdk.resolveAgentDir(cfg, agentId);
    const store = await sdk.ensureAuthProfileStoreAsync(agentDir, { config: cfg, allowKeychainPrompt: false });
    // `secretSentinels`: a key kept by reference as the prepared call holds it too.
    const keyOf = async (from) => (await sdk.resolveApiKeyForProvider({ provider, cfg, agentDir, store, secretSentinels: true, ...from })).apiKey;
    const profiles = sdk.listProfilesForProvider(store, provider);
    const keys = await Promise.all(profiles.map((profileId) => keyOf({ profileId, lockedProfile: true })));
    // The key of the config or the environment, which the core falls back to.
    keys.push(await keyOf({ allowAuthProfileFallback: false }).catch((err) => {
      if (err?.code === "missing-provider-auth" && keys.length) return keys[0];
      throw err;
    }));
    if (!keys[0] || new Set(keys).size !== 1) return null;
    // A chat pinned to a person's own account, which the agent's list does not have.
    const pinned = (await session)?.authProfileOverride;
    if (pinned && !profiles.includes(pinned)) return null;
    return markOf({ cfg, agentId, provider, key: keys[0] });
  };
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, MARK_TIMEOUT_MS, null); });
  return Promise.race([read().catch(() => null), late]).finally(() => clearTimeout(timer));
}

/** The prepared model of the config, agent and account it was made from: preparing holds resources until the gateway stops, so it is done once. */
let prepared = null;

/** Fails when the signal ends: at the deadline, or when the caller hung up. */
const ended = (signal) => new Promise((_, fail) => {
  const stop = () => fail(new Error("ended before the model was asked"));
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
});

async function complete({ cfg, agentId, provider, mark, instructions, input, signal, options }) {
  const sdk = await import("openclaw/plugin-sdk/simple-completion-runtime");
  if (prepared?.cfg !== cfg || prepared.agentId !== agentId || prepared.mark !== mark) prepared = { cfg, agentId, mark, model: sdk.prepareSimpleCompletionModelForAgent({ cfg, agentId }) };
  const mine = prepared;
  let ready = false;
  try {
    const { model, auth, error } = await Promise.race([mine.model, ended(signal)]);
    if (error) throw new Error(error);
    // This credential is the one that is sent, whatever the account is by now.
    if (markOf({ cfg, agentId, provider, key: auth.apiKey }) !== mark) throw notProven();
    ready = true;
    const answer = await sdk.completeWithPreparedSimpleCompletionModel({
      model,
      auth,
      cfg,
      context: { systemPrompt: instructions, messages: [{ role: "user", content: input, timestamp: Date.now() }] },
      options: { maxTokens: MAX_TOKENS, signal, ...options },
    });
    if (answer.stopReason !== "stop" && answer.stopReason !== "length") throw new Error(answer.errorMessage);
    const said = answer.content.filter((part) => part.type === "text").map((part) => part.text).join("");
    return { text: said, provider: answer.provider, model: answer.model, usage: answer.usage };
  } catch (err) {
    // One that was never ready may never be: the next call makes its own.
    if ((!signal.aborted || !ready) && prepared === mine) prepared = null;
    throw err;
  }
}

const refusal = (code) => Object.assign(new Error(), { code });
const notProven = () => refusal("ACCOUNT_NOT_PROVEN");

const plugin = {
  id: PLUGIN_ID,
  name: "ClawBox reply suggestions",
  description: "One tool-free model call outside any conversation, for the suggested replies in the ClawBox chat.",
  register(api) {
    api.on("reply_dispatch", async (event, ctx) => {
      const agentId = /^agent:([^:]+):/.exec(event.sessionKey ?? "")?.[1];
      if (!event.runId || !agentId || !switchedOn()) return;
      const first = accountMark({ cfg: ctx.cfg, agentId }).then((mark) => ({ mark, ended: false }));
      // A message sent again under its id is the same run.
      const before = runs.get(event.runId);
      runs.set(event.runId, before ? Promise.all([before, first]).then(([was, is]) => (was.mark === is.mark ? is : { mark: null })) : first);
      if (runs.size > MAX_RUNS) runs.delete(runs.keys().next().value);
      await first;
    }, { eligibleDispatchKinds: ["agent"] });
    api.on("model_call_ended", (event, ctx) => {
      const before = runs.get(event.runId);
      if (!before) return;
      // Switched off during the answer: nothing is read for it, and it has no mark any more.
      if (!switchedOn()) {
        runs.delete(event.runId);
        return;
      }
      const now = (async () => {
        const { agentId, sessionKey } = ctx;
        // The account is read at once: it may change while the session is looked up.
        const cfg = api.runtime.config.current();
        const session = api.runtime.agent.session.getSessionEntryAsync({ agentId, sessionKey });
        session.catch(() => {});
        return accountMark({ cfg, agentId, session });
      })().catch(() => null);
      runs.set(event.runId, Promise.all([before, now]).then(([was, mark]) => (was.mark === mark ? { mark, ended: event.outcome === "completed" } : { mark: null })));
    });
    api.registerGatewayMethod("clawbox.replySuggestions", async ({ params, respond, client }) => {
      const instructions = text(params?.instructions);
      const input = text(params?.input);
      const agentId = text(params?.agentId);
      const timeoutMs = Math.min(Math.max(Math.trunc(Number(params?.timeoutMs)) || 0, 1_000), 30_000);
      if (!instructions || !input || !agentId) {
        respond(false, undefined, { code: "INVALID_REQUEST", message: "instructions, input and agentId are required" });
        return;
      }
      try {
        // Before the checks: the box waits no longer than this for all of it.
        const deadline = AbortSignal.timeout(timeoutMs);
        // The box hangs up when the owner sends first: that stops the model too.
        const signal = client?.connectionSignal ? AbortSignal.any([client.connectionSignal, deadline]) : deadline;
        const { resolveDefaultModelForAgent } = await loadAgentSdk();
        const cfg = api.runtime.config.current();
        const { provider, model } = resolveDefaultModelForAgent({ cfg, agentId });
        if (provider !== String(params?.provider).trim().toLowerCase()) throw refusal("PROVIDER_NOT_APPROVED");
        const run = await Promise.race([runs.get(text(params?.runId)), ended(signal)]);
        const mark = run?.ended && params?.answeredBy === provider ? run.mark : null;
        if (!mark || (await Promise.race([accountMark({ cfg, agentId }), ended(signal)])) !== mark) throw notProven();
        if (signal.aborted) throw new Error("ended during the checks");
        const result = await complete({
          cfg,
          agentId,
          provider,
          mark,
          instructions,
          input,
          signal,
          // Thinking off. On DeepSeek only this sentence does it, and the core's own
          // wrapper writes it for a chat alone: there the level "off" goes out as
          // `reasoning_effort: "off"`, which the service refuses (422), and no level
          // means full thinking (2026.12.6). Another model is told the level, if it has one.
          options: provider === "deepseek"
            ? { onPayload: (body) => { body.thinking = { type: "disabled" }; } }
            : api.runtime.agent.resolveThinkingPolicy({ provider, model }).levels.some(({ id }) => id === "off") ? { reasoning: "off" } : {},
        });
        respond(true, { text: result.text, provider: result.provider, model: result.model, usage: result.usage });
      } catch (err) {
        respond(false, undefined, { code: "UNAVAILABLE", message: String(err?.code ?? "LLM_COMPLETION_FAILED") });
      }
      // The box's own connection has this scope, and an ordinary operator does not:
      // the switch, the local-only lock and the spending cap are asked by the box.
    }, { scope: "operator.admin" });
  },
};

export default plugin;
