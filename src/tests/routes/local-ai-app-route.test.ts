/**
 * @vitest-environment node
 *
 * `/setup-api/local-ai/apps/v1/*` (TASK-3509, src/lib/local-ai-app-route.ts):
 * the box's local model for its apps, each with its own key. Pinned: no key,
 * an unknown key, the shared OpenClaw token and a revoked key are refused
 * before anything is asked; only a model on this device answers, so the
 * External engine and a cloud model name are refused; the engine is asked with
 * the box's own credential, never the app's; and each forwarded request and
 * the tokens of its answer are counted under the app.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";

const SHARED_TOKEN = "e".repeat(64);
const CHAT_URL = "http://127.0.0.1:3000/setup-api/local-ai/llamacpp/v1/chat/completions";

const state = vi.hoisted(() => ({ engine: null as unknown, owner: true }));
vi.mock("@/lib/local-engine", () => ({ resolveLocalEngine: async () => state.engine }));
vi.mock("@/lib/route-auth", () => ({
  requireSession: async (_req: Request, opts: { ownerOnly?: boolean } = {}) =>
    opts.ownerOnly && !state.owner ? new Response(JSON.stringify({ code: "owner_only" }), { status: 403 }) : null,
}));

const LLAMA = {
  kind: "llamacpp",
  model: "gemma4-e2b",
  modelRef: "llamacpp/gemma4-e2b",
  chatUrl: CHAT_URL,
  authorization: `Bearer ${SHARED_TOKEN}`,
  contextTokens: 32_768,
  maxOutputTokens: 4_096,
  parallel: 1,
  imageInput: false,
};

type Route = typeof import("@/app/setup-api/local-ai/apps/v1/[...path]/route");
let route: Route;
let keys: typeof import("@/lib/local-ai-app-keys");
let base: string;
let restore: () => void;
let calls: { url: string; init: RequestInit }[];
let answer: () => Response;

const ctx = (...segments: string[]) => ({ params: Promise.resolve({ path: segments }) });

function chat(body: unknown, auth?: string, extra: Record<string, string> = {}) {
  return new Request("http://box.local/setup-api/local-ai/apps/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}), ...extra },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function usageOf(app: string) {
  return (await keys.listAppKeys()).find((r) => r.app === app)?.usage;
}

function expectAppHeaders(res: Response) {
  expect(res.headers.get("access-control-allow-origin")).toBe("*");
  expect(res.headers.get("cache-control")).toBe("no-store");
}

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_ROOT", "LOCAL_AI_TOKEN");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "app-route-"));
  process.env.CLAWBOX_ROOT = base;
  process.env.LOCAL_AI_TOKEN = SHARED_TOKEN;
  state.engine = LLAMA;
  state.owner = true;
  calls = [];
  answer = () =>
    new Response(
      JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "Hi" } }], usage: { prompt_tokens: 7, completion_tokens: 5 } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return answer();
  }));
  vi.resetModules();
  keys = await import("@/lib/local-ai-app-keys");
  route = await import("@/app/setup-api/local-ai/apps/v1/[...path]/route");
});

afterEach(() => {
  vi.unstubAllGlobals();
  restore();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("who may call", () => {
  it("answers a preflight for any origin, naming Authorization", async () => {
    const res = await route.OPTIONS(new Request("http://box.local/x", { method: "OPTIONS", headers: { origin: "null" } }), ctx("chat", "completions"));
    expect(res.status).toBe(204);
    expectAppHeaders(res);
    expect(res.headers.get("access-control-allow-headers")).toMatch(/Authorization/);
    expect(res.headers.get("access-control-allow-methods")).toMatch(/POST/);
  });

  it("refuses no key, an unknown key, the shared OpenClaw token and the local coding token, in OpenAI's shape", async () => {
    await keys.issueAppKey("notes");
    const { localCodingToken } = await import("@/lib/local-anthropic-route");
    const cases: [string | undefined, string][] = [
      [undefined, "missing_api_key"],
      [`Bearer clawbox-app-${"0".repeat(64)}`, "invalid_api_key"],
      [`Bearer ${SHARED_TOKEN}`, "invalid_api_key"],
      [`Bearer ${localCodingToken()}`, "invalid_api_key"],
    ];
    for (const [auth, code] of cases) {
      const res = await route.POST(chat({ messages: [] }, auth), ctx("chat", "completions"));
      expect(res.status).toBe(401);
      expectAppHeaders(res);
      const body = await res.json();
      expect(body).toEqual({ error: { message: expect.any(String), type: "invalid_request_error", code } });
    }
    expect(calls).toHaveLength(0);
    expect((await usageOf("notes"))?.requests).toBe(0);
  });

  it("refuses a revoked key, and counts nothing for it", async () => {
    const key = await keys.issueAppKey("notes");
    const ok = await route.POST(chat({ messages: [] }, `Bearer ${key}`), ctx("chat", "completions"));
    expect(ok.status).toBe(200);
    await ok.text();
    await keys.revokeAppKey("notes");

    const res = await route.POST(chat({ messages: [] }, `Bearer ${key}`), ctx("chat", "completions"));
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe("revoked_api_key");
    const models = await route.GET(new Request("http://box.local/x", { headers: { authorization: `Bearer ${key}` } }), ctx("models"));
    expect(models.status).toBe(401);
    expect(calls).toHaveLength(1);
    expect((await usageOf("notes"))?.requests).toBe(1);
  });

  it("answers anything but GET models and POST chat/completions 404", async () => {
    const key = await keys.issueAppKey("notes");
    const auth = { authorization: `Bearer ${key}` };
    for (const res of [
      await route.POST(chat({}, `Bearer ${key}`), ctx("embeddings")),
      await route.GET(new Request("http://box.local/x", { headers: auth }), ctx("chat", "completions")),
      await route.DELETE(new Request("http://box.local/x", { method: "DELETE", headers: auth }), ctx("models")),
    ]) {
      expect(res.status).toBe(404);
      expectAppHeaders(res);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("local models only", () => {
  it("says Local AI is off when no engine is set up, and refuses the External engine", async () => {
    const key = await keys.issueAppKey("notes");
    state.engine = null;
    let res = await route.POST(chat({ messages: [] }, `Bearer ${key}`), ctx("chat", "completions"));
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("local_ai_off");

    state.engine = { ...LLAMA, kind: "clawext", model: "qwen3", modelRef: "clawext/qwen3", chatUrl: "https://engine.example/v1/chat/completions", authorization: "Bearer owner-secret" };
    res = await route.POST(chat({ messages: [] }, `Bearer ${key}`), ctx("chat", "completions"));
    expect(res.status).toBe(503);
    expectAppHeaders(res);
    expect((await res.json()).error.code).toBe("not_local");
    expect(calls).toHaveLength(0);
  });

  it.each(["gpt-4o", "clawai/claude-sonnet", "anthropic/claude-opus-4", "ollama/llama3"])("refuses the model name %s before anything is asked", async (model) => {
    const key = await keys.issueAppKey("notes");
    const res = await route.POST(chat({ model, messages: [] }, `Bearer ${key}`), ctx("chat", "completions"));
    expect(res.status).toBe(400);
    expectAppHeaders(res);
    expect((await res.json()).error).toMatchObject({ type: "invalid_request_error", code: "model_not_local" });
    expect(calls).toHaveLength(0);
    expect((await usageOf("notes"))?.requests).toBe(0);
  });

  it.each([undefined, "local", "gemma4-e2b", "llamacpp/gemma4-e2b"])("asks the engine's own model for %s, with the box's credential and never the app's", async (model) => {
    const key = await keys.issueAppKey("notes");
    const res = await route.POST(chat({ ...(model ? { model } : {}), messages: [{ role: "user", content: "Hello" }] }, `Bearer ${key}`), ctx("chat", "completions"));
    expect(res.status).toBe(200);
    await res.text();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(CHAT_URL);
    expect(calls[0].init.redirect).toBe("manual");
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${SHARED_TOKEN}`);
    expect(JSON.stringify(calls[0].init)).not.toContain(key!);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ model: "gemma4-e2b", messages: [{ role: "user", content: "Hello" }] });
  });

  it("lists the engine's one model", async () => {
    const key = await keys.issueAppKey("notes");
    const res = await route.GET(new Request("http://box.local/x", { headers: { authorization: `Bearer ${key}` } }), ctx("models"));
    expect(res.status).toBe(200);
    expectAppHeaders(res);
    expect(await res.json()).toEqual({ object: "list", data: [{ id: "gemma4-e2b", object: "model", created: 0, owned_by: "llamacpp" }] });
    expect(calls).toHaveLength(0);
  });

  it("refuses a body over the cap", async () => {
    const key = await keys.issueAppKey("notes");
    const res = await route.POST(chat("{}", `Bearer ${key}`, { "content-length": String(64 * 1024 * 1024) }), ctx("chat", "completions"));
    expect(res.status).toBe(413);
    expect(calls).toHaveLength(0);
  });
});

describe("usage", () => {
  it("counts each forwarded request and the tokens a whole answer reports", async () => {
    const key = await keys.issueAppKey("notes");
    for (let i = 0; i < 2; i++) {
      const res = await route.POST(chat({ messages: [] }, `Bearer ${key}`), ctx("chat", "completions"));
      expectAppHeaders(res);
      expect((await res.json()).choices[0].message.content).toBe("Hi");
    }
    expect(await usageOf("notes")).toMatchObject({ requests: 2, promptTokens: 14, completionTokens: 10, lastUsedAt: expect.any(String) });
  });

  it("passes a stream through as it came and counts the usage its last chunk carries", async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
      'data: {"choices":[{"delta":{}, "finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":3}}\n\n',
      "data: [DONE]\n\n",
    ];
    answer = () => new Response(new ReadableStream({
      start(c) {
        for (const part of sse) c.enqueue(new TextEncoder().encode(part));
        c.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });
    const key = await keys.issueAppKey("notes");
    const res = await route.POST(chat({ stream: true, messages: [] }, `Bearer ${key}`), ctx("chat", "completions"));
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expectAppHeaders(res);
    expect(await res.text()).toBe(sse.join(""));
    expect(await usageOf("notes")).toMatchObject({ requests: 1, promptTokens: 9, completionTokens: 3 });
  });

  it("asks a streamed answer for its usage, keeping the app's own stream options, and leaves a whole answer as sent", async () => {
    const key = await keys.issueAppKey("notes");
    for (const body of [
      { stream: true, messages: [] },
      { stream: true, stream_options: { include_usage: false, continuous_usage_stats: true }, messages: [] },
      { stream: false, messages: [] },
    ]) {
      await (await route.POST(chat(body, `Bearer ${key}`), ctx("chat", "completions"))).text();
    }
    const sent = calls.map((c) => JSON.parse(String(c.init.body)));
    expect(sent[0].stream_options).toEqual({ include_usage: true });
    expect(sent[1].stream_options).toEqual({ include_usage: true, continuous_usage_stats: true });
    expect(sent[2]).not.toHaveProperty("stream_options");
  });

  it("counts a forwarded request whose answer is an error, with no tokens", async () => {
    answer = () => new Response(JSON.stringify({ error: "Failed to start llamacpp" }), { status: 502, headers: { "content-type": "application/json" } });
    const key = await keys.issueAppKey("notes");
    const res = await route.POST(chat({ messages: [] }, `Bearer ${key}`), ctx("chat", "completions"));
    expect(res.status).toBe(502);
    expectAppHeaders(res);
    await res.text();
    expect(await usageOf("notes")).toMatchObject({ requests: 1, promptTokens: 0, completionTokens: 0 });
  });
});

describe("the owner's routes", () => {
  type KeysRoute = typeof import("@/app/setup-api/local-ai/app-keys/route");
  type IssueRoute = typeof import("@/app/setup-api/local-ai/app-keys/issue/route");
  let list: KeysRoute;
  let issue: IssueRoute;

  const post = (url: string, body: unknown, origin = "http://box.local") =>
    new Request(url, { method: "POST", headers: { "content-type": "application/json", host: "box.local", origin }, body: JSON.stringify(body) });

  beforeEach(async () => {
    const app = path.join(base, "data", "webapps", "notes");
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, "meta.json"), JSON.stringify({ name: "Notes" }));
    list = await import("@/app/setup-api/local-ai/app-keys/route");
    issue = await import("@/app/setup-api/local-ai/app-keys/issue/route");
  });

  it("hands a deployed web app its key, lists it by name without the key, and revokes it for good", async () => {
    const res = await issue.POST(post("http://box.local/setup-api/local-ai/app-keys/issue", { app: "notes" }));
    expect(res.status).toBe(200);
    const { key, baseUrl } = await res.json();
    expect(baseUrl).toBe("/setup-api/local-ai/apps/v1");
    expect(await keys.verifyAppKey(key)).toMatchObject({ ok: true, record: { app: "notes" } });

    const listed = await list.GET(new Request("http://box.local/setup-api/local-ai/app-keys"));
    const text = await listed.text();
    expect(JSON.parse(text).apps).toEqual([expect.objectContaining({ app: "notes", name: "Notes", revokedAt: null, usage: expect.any(Object) })]);
    expect(text).not.toContain(key);
    expect(text).not.toContain("keyHash");

    // A non-owner, and another site, cannot revoke.
    state.owner = false;
    expect((await list.POST(post("http://box.local/setup-api/local-ai/app-keys", { action: "revoke", app: "notes" }))).status).toBe(403);
    state.owner = true;
    expect((await list.POST(post("http://box.local/setup-api/local-ai/app-keys", { action: "revoke", app: "notes" }, "http://evil.example"))).status).toBe(403);
    expect(await keys.verifyAppKey(key)).toMatchObject({ ok: true });

    const revoked = await list.POST(post("http://box.local/setup-api/local-ai/app-keys", { action: "revoke", app: "notes" }));
    expect(revoked.status).toBe(200);
    const again = await issue.POST(post("http://box.local/setup-api/local-ai/app-keys/issue", { app: "notes" }));
    expect(again.status).toBe(409);
    expect((await again.json()).code).toBe("revoked");
    const call = await route.POST(chat({ messages: [] }, `Bearer ${key}`), ctx("chat", "completions"));
    expect(call.status).toBe(401);
  });

  it("makes no key for an app that is not on the box", async () => {
    const res = await issue.POST(post("http://box.local/setup-api/local-ai/app-keys/issue", { app: "ghost" }));
    expect(res.status).toBe(404);
    expect(await keys.listAppKeys()).toEqual([]);
  });
});
