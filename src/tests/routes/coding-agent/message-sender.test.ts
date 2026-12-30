/**
 * Who told a run something (TASK-4135), through the real route and record: the
 * caller's session decides it, and the assistant's model and effort come from
 * the note its runtime leaves for the call (here the OpenClaw plugin itself).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import plugin from "../../../../scripts/openclaw-plugins/clawbox-local-lean/index.mjs";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import { saveEnv } from "@/tests/helpers/env";

// The first import of the real run library is slow on a busy box.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
const RUN_ID = "run-k3x9q2ab";
const TEXT = "Keep the header";

let session: SessionFixture;
let restore: () => void;
let POST: (req: Request) => Promise<Response>;
let lib: typeof import("@/lib/coding-agent");
let ensureMcpRunTokenFile: () => string;

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN");
  process.env.CLAWBOX_MCP_TOKEN = TOKEN;
  session = installSessionFixture();
  // Paused: a message waits on its record, and nothing is started for it.
  fs.writeFileSync(path.join(session.root, "data", "coding-agent-runs.json"), JSON.stringify([{
    id: RUN_ID, projectId: null, directory: session.root, task: "Build it", source: "agent", status: "paused", startedAt: 1, completedAt: null,
    summary: null, error: null, sessionId: "sess-1", resumable: true, filesTouched: [], progress: [],
  }]));
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
  ({ ensureMcpRunTokenFile } = await import("@/lib/mcp-token"));
  POST = (await import("@/app/setup-api/coding-agent/message/route")).POST;
});
afterEach(() => { session.cleanup(); restore(); });

const send = async (as: "assistant" | "person" | "run", body: Record<string, unknown> = {}) => {
  const headers: Record<string, string> = { "Content-Type": "application/json", host: "localhost", ...(as === "person" ? { Cookie: session.cookie } : { Authorization: `Bearer ${as === "run" ? fs.readFileSync(ensureMcpRunTokenFile(), "utf8") : TOKEN}` }) };
  const res = await POST(new Request("http://localhost/setup-api/coding-agent/message", { method: "POST", headers, body: JSON.stringify({ runId: RUN_ID, text: TEXT, ...body }) }));
  expect(res.status).toBe(200);
  const kept = JSON.parse(fs.readFileSync(path.join(session.root, "data", "coding-agent-runs.json"), "utf-8"));
  const onDisk = (Array.isArray(kept) ? kept : kept.runs)[0].messages.at(-1);
  expect(lib.getRun(RUN_ID)!.messages.at(-1)).toEqual(onDisk);
  return onDisk;
};

/** The parameters of the assistant's call as OpenClaw hands them on, on a turn of this model in a conversation of this level, after these messages. */
async function called(params: Record<string, unknown>, thinkingLevel = "xhigh", said: string[] = []) {
  const on: Record<string, (event: unknown, ctx: unknown) => Promise<{ params: Record<string, unknown> } | undefined>> = {};
  plugin.register({
    on: (name: string, fn: (typeof on)[string]) => { on[name] = fn; },
    config: {},
    runtime: { agent: {
      normalizeThinkingLevel: (level: unknown) => level, resolveThinkingDefault: () => "medium", resolveThinkingPolicy: () => ({ levels: ["off", "medium", "xhigh"].map((id) => ({ id })) }),
      session: { getSessionEntryAsync: async () => ({ thinkingLevel }) },
    } },
  });
  const ctx = { runId: "r1", agentId: "main", sessionKey: "agent:main:main", modelProviderId: "anthropic", modelId: "claude-opus-5-6" };
  for (const content of said) await on.message_received({ content }, ctx);
  await on.before_prompt_build({ prompt: "hi" }, ctx);
  return (await on.before_tool_call({ toolName: "clawbox__coding_run_message", params }, ctx))!.params;
}

describe("the sender of a message to a run", () => {
  it("is the assistant for its tool, with the model and effort its runtime gave", async () => {
    const { turn_note: turnNote } = await called({ run_id: RUN_ID, text: TEXT });
    expect(await send("assistant", { turnNote })).toMatchObject({ text: TEXT, from: "assistant", model: "claude-opus-5-6", effort: "xhigh" });
  });

  it("is the person for one signed in, also where the body claims to be the assistant", async () => {
    const { turn_note: turnNote } = await called({ run_id: RUN_ID, text: TEXT });
    const kept = await send("person", { from: "assistant", fromAssistant: true, sender: "assistant", model: "claude-opus-5-6", effort: "max", turnNote });
    expect(kept.from).toBe("person");
    expect(kept).not.toHaveProperty("model");
    expect(kept).not.toHaveProperty("effort");
  });

  it("is not the assistant for a coding run's own token", async () => {
    expect(await send("run")).not.toHaveProperty("from");
  });

  it("ignores a model or effort the assistant wrote into the call", async () => {
    const params = await called({ run_id: RUN_ID, text: TEXT, model: "gpt-9", effort: "max", turn_note: "8899aabbccddeeff" });
    expect(params.turn_note).not.toBe("8899aabbccddeeff");
    expect(await send("assistant", { model: "gpt-9", effort: "max", turnNote: params.turn_note })).toMatchObject({ from: "assistant", model: "claude-opus-5-6", effort: "xhigh" });
    // With no note of its runtime's, or one it made up, neither is known.
    for (const turnNote of [undefined, "8899aabbccddeeff"]) {
      const kept = await send("assistant", { from: "person", model: "gpt-9", effort: "max", turnNote });
      expect(kept.from).toBe("assistant");
      expect(kept).not.toHaveProperty("model");
      expect(kept).not.toHaveProperty("effort");
    }
  });

  it("leaves an effort out that is not the one in force, and keeps the model", async () => {
    const { turn_note: turnNote } = await called({ run_id: RUN_ID, text: TEXT }, "max");
    const kept = await send("assistant", { turnNote });
    expect(kept).toMatchObject({ from: "assistant", model: "claude-opus-5-6" });
    expect(kept).not.toHaveProperty("effort");
    // A message may carry a level of its own; the next one is back at the conversation's.
    const one = await called({ run_id: RUN_ID, text: TEXT }, "xhigh", ["/think:medium tell it"]);
    expect(await send("assistant", { turnNote: one.turn_note })).not.toHaveProperty("effort");
    const next = await called({ run_id: RUN_ID, text: TEXT }, "xhigh", ["/think:medium tell it", "see /tmp/think"]);
    expect(await send("assistant", { turnNote: next.turn_note })).toMatchObject({ effort: "xhigh" });
  });
});
