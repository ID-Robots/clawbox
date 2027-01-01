// The model call behind the chat's suggested replies, as an OpenClaw plugin
// (TASK-3847; src/lib/reply-suggestions-server.ts is its one caller).
//
// HARNESS FIRST. The core's own composer prediction (`chat.predict`) writes ONE
// reply with its own prompt and is off until the config says otherwise. A raw
// one-shot `agent` run (`modelRun`) drops a system prompt, so the instructions
// would share a message with the untrusted conversation, and it runs on after
// its caller hung up (both measured on 2026.12.6). `api.runtime.llm.complete`
// in the isolated mode is the seam for one call with a system prompt, no tools
// and no session, on whatever account the default agent uses — ClawBox AI, an
// own key or a sign-in.
//
// EXCEPT ON DEEPSEEK, the provider ClawBox AI is filed under. Its thinking is on
// unless the request says `thinking: disabled`, and that sentence is written by
// the provider plugin's stream wrapper, which the core runs for a chat and not
// for `llm.complete` (2026.12.6). There the level "off" goes out as
// `reasoning_effort: "off"`, which the service refuses (422), and no level at
// all means full thinking. So for that provider the same call is made through
// the SDK's prepared completion, which lets the caller finish the request.
//
// It takes the two texts and answers the model's. What may be asked, on which
// provider, and what of the answer may be shown is the box's to decide: a call
// whose model turns out to be on another provider than the box named is refused.

const PLUGIN_ID = "clawbox-reply-suggestions";
const MAX_CHARS = 24_000;
const MAX_TOKENS = 1_000;

const text = (value) => (typeof value === "string" && value.length <= MAX_CHARS ? value.trim() : "");

/** The prepared model of the config and agent it was made from: preparing holds resources until the gateway stops, so it is done once. */
let prepared = null;

/** Fails when the signal ends: at the deadline, or when the caller hung up. */
const ended = (signal) => new Promise((_, fail) => {
  const stop = () => fail(new Error("ended while preparing the model"));
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
});

async function completeOnDeepSeek({ cfg, agentId, instructions, input, signal }) {
  const sdk = await import("openclaw/plugin-sdk/simple-completion-runtime");
  if (prepared?.cfg !== cfg || prepared.agentId !== agentId) prepared = { cfg, agentId, model: sdk.prepareSimpleCompletionModelForAgent({ cfg, agentId }) };
  const mine = prepared;
  let ready = false;
  try {
    const { model, auth, error } = await Promise.race([mine.model, ended(signal)]);
    ready = true;
    if (error) throw new Error(error);
    const answer = await sdk.completeWithPreparedSimpleCompletionModel({
      model,
      auth,
      cfg,
      context: { systemPrompt: instructions, messages: [{ role: "user", content: input, timestamp: Date.now() }] },
      options: { maxTokens: MAX_TOKENS, signal, onPayload: (body) => { body.thinking = { type: "disabled" }; } },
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

const plugin = {
  id: PLUGIN_ID,
  name: "ClawBox reply suggestions",
  description: "One tool-free model call outside any conversation, for the suggested replies in the ClawBox chat.",
  register(api) {
    api.registerGatewayMethod("clawbox.replySuggestions", async ({ params, respond, client }) => {
      const instructions = text(params?.instructions);
      const input = text(params?.input);
      const agentId = text(params?.agentId);
      const timeoutMs = Math.min(Math.max(Math.trunc(Number(params?.timeoutMs)) || 0, 1_000), 30_000);
      if (!instructions || !input || !agentId) {
        respond(false, undefined, { code: "INVALID_REQUEST", message: "instructions, input and agentId are required" });
        return;
      }
      const ask = (reasoning) => api.runtime.llm.complete({
        systemPrompt: instructions,
        messages: [{ role: "user", content: input }],
        purpose: PLUGIN_ID,
        agentId,
        maxTokens: MAX_TOKENS,
        ...reasoning,
        // The box hangs up when the owner sends first: that stops the model too.
        ...(client?.connectionSignal ? { signal: client.connectionSignal } : {}),
        execution: { mode: "isolated-agent-runtime", timeoutMs },
      });
      try {
        const { resolveDefaultModelForAgent } = await import("openclaw/plugin-sdk/agent-runtime");
        const cfg = api.runtime.config.current();
        const { provider } = resolveDefaultModelForAgent({ cfg, agentId });
        if (provider !== String(params?.provider).trim().toLowerCase()) throw Object.assign(new Error(), { code: "PROVIDER_NOT_APPROVED" });
        const deadline = AbortSignal.timeout(timeoutMs);
        const result = provider === "deepseek"
          ? await completeOnDeepSeek({ cfg, agentId, instructions, input, signal: client?.connectionSignal ? AbortSignal.any([client.connectionSignal, deadline]) : deadline })
          // A model that cannot switch its thinking off refuses the level before any call is made.
          : await ask({ reasoning: "off" }).catch((err) => {
            if (err?.code === "LLM_ISOLATED_INPUT_REJECTED") return ask({});
            throw err;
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
