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
// It takes the two texts and answers the model's. What may be asked, on which
// model, and what of the answer may be shown is the box's to decide.

const PLUGIN_ID = "clawbox-reply-suggestions";
const MAX_CHARS = 24_000;

const text = (value) => (typeof value === "string" && value.length <= MAX_CHARS ? value.trim() : "");

const plugin = {
  id: PLUGIN_ID,
  name: "ClawBox reply suggestions",
  description: "One tool-free model call outside any conversation, for the suggested replies in the ClawBox chat.",
  register(api) {
    api.registerGatewayMethod("clawbox.replySuggestions", async ({ params, respond, client }) => {
      const instructions = text(params?.instructions);
      const input = text(params?.input);
      const timeoutMs = Math.min(Math.max(Math.trunc(Number(params?.timeoutMs)) || 0, 1_000), 30_000);
      if (!instructions || !input) {
        respond(false, undefined, { code: "INVALID_REQUEST", message: "instructions and input are required" });
        return;
      }
      const ask = (reasoning) => api.runtime.llm.complete({
        systemPrompt: instructions,
        messages: [{ role: "user", content: input }],
        purpose: PLUGIN_ID,
        maxTokens: 1_000,
        ...reasoning,
        // The box hangs up when the owner sends first: that stops the model too.
        ...(client?.connectionSignal ? { signal: client.connectionSignal } : {}),
        execution: { mode: "isolated-agent-runtime", timeoutMs },
      });
      try {
        // A model that cannot switch its thinking off refuses the level before any call is made.
        const result = await ask({ reasoning: "off" }).catch((err) => {
          if (err?.code === "LLM_ISOLATED_INPUT_REJECTED") return ask({});
          throw err;
        });
        respond(true, { text: result.text, provider: result.provider, model: result.model, usage: result.usage });
      } catch (err) {
        respond(false, undefined, { code: "UNAVAILABLE", message: String(err?.code ?? "LLM_COMPLETION_FAILED") });
      }
    }, { scope: "operator.write" });
  },
};

export default plugin;
