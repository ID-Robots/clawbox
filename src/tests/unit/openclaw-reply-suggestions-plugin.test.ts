/** The gateway method behind the chat's suggested replies (TASK-3847), as the core would load it. */
import { describe, expect, it, vi } from "vitest";
import plugin from "../../../scripts/openclaw-plugins/clawbox-reply-suggestions/index.mjs";
import manifest from "../../../scripts/openclaw-plugins/clawbox-reply-suggestions/openclaw.plugin.json";
import { SUGGESTION_INSTRUCTIONS } from "@/lib/reply-suggestions";

function load(complete: (request: Record<string, unknown>) => Promise<unknown>) {
  const methods = new Map<string, (o: Record<string, unknown>) => Promise<void>>();
  plugin.register({ registerGatewayMethod: (name: string, handler: never) => methods.set(name, handler), runtime: { llm: { complete } } } as never);
  return async (params: unknown, client?: unknown) => {
    const respond = vi.fn();
    await methods.get("clawbox.replySuggestions")!({ params, respond, client });
    return respond.mock.calls[0];
  };
}
const params = { instructions: SUGGESTION_INSTRUCTIONS, input: "[]", timeoutMs: 8_000 };

describe("clawbox-reply-suggestions", () => {
  it("registers under its manifest's id and makes one isolated call that dies with its caller", async () => {
    expect(plugin.id).toBe(manifest.id);
    const complete = vi.fn<(request: Record<string, unknown>) => Promise<unknown>>(async () => ({ text: "[]" }));
    const signal = new AbortController().signal;
    expect((await load(complete)(params, { connectionSignal: signal }))[0]).toBe(true);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0][0]).toMatchObject({ systemPrompt: SUGGESTION_INSTRUCTIONS, messages: [{ role: "user", content: "[]" }], signal, execution: { mode: "isolated-agent-runtime", timeoutMs: 8_000 } });
  });

  it("asks again without the thinking level only when the model refused it", async () => {
    const refuse = vi.fn(async (request: Record<string, unknown>) => {
      if ("reasoning" in request) throw Object.assign(new Error("level"), { code: "LLM_ISOLATED_INPUT_REJECTED" });
      return { text: "[]" };
    });
    expect((await load(refuse)(params))[0]).toBe(true);
    const fail = vi.fn(async () => { throw Object.assign(new Error("secret detail"), { code: "LLM_COMPLETION_FAILED" }); });
    expect(await load(fail)(params)).toEqual([false, undefined, { code: "UNAVAILABLE", message: "LLM_COMPLETION_FAILED" }]);
    expect(fail).toHaveBeenCalledTimes(1);
  });

  it("refuses an empty or oversized request without a call", async () => {
    const complete = vi.fn();
    for (const bad of [undefined, {}, { ...params, input: "" }, { ...params, input: "x".repeat(24_001) }]) expect((await load(complete)(bad))[0]).toBe(false);
    expect(complete).not.toHaveBeenCalled();
  });
});
