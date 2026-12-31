/**
 * A box for the tests of Settings → Connections: a data folder of its own with
 * real sessions (the owner's and another person's) and the assistant's real
 * bearer, a stand-in for the service on loopback, and the assistant's real
 * tools asking the real routes over HTTP. Everything the routes and the tools
 * answer and everything they log is kept, so a test can look for a secret in it.
 */
import crypto from "crypto";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { expect, vi } from "vitest";

import type { Connected } from "../../../mcp/lib/context";

const SESSION_SECRET = "test-session-secret-0123456789abcdef";
const BEARER = "test-assistant-bearer-0123456789abcdef0123456789abcdef";
export const ALICE = { username: "alice", createdAt: "2026-09-27T10:00:00.000Z", sv: "a1b2c3d4e5f60718" };
export const ORIGIN = "http://127.0.0.1";
/** Every token and secret of these tests starts like this. */
export const SECRET = "hush-";

export interface Asked { method: string; path: string; query: URLSearchParams; headers: http.IncomingHttpHeaders; body: string }
/** What the stand-in answers: a JSON body, or a whole answer. */
export type Answer = Record<string, unknown> | { status: number; json?: unknown; text?: string | Buffer; headers?: Record<string, string> };

type Handler = (req: Request) => Response | Promise<Response>;

/** An HTTP server on loopback that hands each whole request to `reply`. */
async function listen(reply: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void | Promise<void>) {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => { void reply(req, Buffer.concat(chunks).toString(), res); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

export async function connectionsBox(env: Record<string, string>, originVar: string) {
  // Every module reads its data folder when it loads.
  vi.resetModules();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-connections-test-"));
  fs.mkdirSync(path.join(root, "data"));
  fs.writeFileSync(path.join(root, "data", ".session-secret"), SESSION_SECRET, { mode: 0o600 });
  fs.writeFileSync(path.join(root, "data", ".mcp-token"), BEARER, { mode: 0o600 });
  const people = (users: unknown[], more: Record<string, unknown> = {}) => fs.writeFileSync(
    path.join(root, "data", "config.json"),
    JSON.stringify({ password_configured: true, setup_complete: true, session_generation: 0, clawbox_users: users, ...more }),
  );
  people([ALICE]);

  const asked: Asked[] = [];
  const answers = new Map<string, (request: Asked) => Answer | Promise<Answer>>();
  const service = await listen(async (req, body, res) => {
    const url = new URL(req.url ?? "/", ORIGIN);
    const request: Asked = { method: req.method ?? "", path: decodeURIComponent(url.pathname), query: url.searchParams, headers: req.headers, body };
    asked.push(request);
    const answer = (await answers.get(request.path)?.(request)) ?? { status: 404, json: { error: { code: "itemNotFound" } } };
    const whole = typeof answer.status === "number" ? answer as Extract<Answer, { status: number }> : { status: 200, json: answer };
    res.writeHead(whole.status, { "Content-Type": "application/json", ...whole.headers }).end(whole.text ?? JSON.stringify(whole.json ?? {}));
  });
  /** The box's own API, for the assistant's tools. */
  const routes: Record<string, Handler> = {};
  const api = await listen(async (req, body, res) => {
    const handler = routes[new URL(req.url ?? "/", ORIGIN).pathname];
    const answer = handler
      ? await handler(new Request(`${ORIGIN}${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, ...(body ? { body } : {}) }))
      : new Response("{}", { status: 404 });
    res.writeHead(answer.status, { "Content-Type": "application/json" }).end(await answer.text());
  });

  vi.stubEnv("CLAWBOX_ROOT", root);
  vi.stubEnv("CLAWBOX_USER", "clawbox");
  vi.stubEnv("SESSION_SECRET", "");
  vi.stubEnv("CLAWBOX_TEST_MODE", "");
  vi.stubEnv("CLAWBOX_MCP_TOKEN", BEARER);
  vi.stubEnv("CLAWBOX_API_BASE", api.origin);
  for (const [name, value] of Object.entries({ ...env, [originVar]: service.origin })) vi.stubEnv(name, value);

  const said: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => { said.push(parts.map((part) => (part instanceof Error ? `${part.stack}` : JSON.stringify(part))).join(" ")); });
  }

  const cookie = (claims: Record<string, unknown>) => {
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600, gen: 0, ...claims })).toString("base64url");
    return `clawbox_session=${payload}.${crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("hex")}`;
  };
  const who = { owner: { cookie: cookie({}) }, alice: { cookie: cookie({ u: "alice", sv: ALICE.sv }) }, nobody: {}, assistant: { authorization: `Bearer ${BEARER}` } };
  type Who = keyof typeof who;

  async function ask(handler: Handler, by: Who, body?: unknown, headers: Record<string, string> = { origin: ORIGIN }, at = "/setup-api/x") {
    const res = await handler(new Request(`${ORIGIN}${at}`, {
      headers: { host: "127.0.0.1", ...who[by], ...headers }, redirect: "manual",
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    }));
    const text = await res.text();
    said.push(text, JSON.stringify([...res.headers]));
    return { status: res.status, text, body: (text.startsWith("{") ? JSON.parse(text) : {}) as Record<string, unknown> };
  }

  /** Call one of the assistant's tools as the agent does, with the services in `connected` connected. */
  async function tool(edition: "openclaw" | "hermes", connected: Connected, name: string, args: Record<string, unknown>) {
    const [{ captureRegistrar }, { registerConnectionTools }] = await Promise.all([import("./mcp-registrar"), import("../../../mcp/tools/connections")]);
    const tools = captureRegistrar(edition);
    registerConnectionTools(tools.reg, connected);
    const outcome = await tools.call(name, args);
    said.push(JSON.stringify(outcome));
    return outcome;
  }

  return {
    root, origin: service.origin, asked, answers, routes, said, people, ask, tool,
    /** A conversation as OpenClaw's plugin names it (`signedConversation`). */
    named: (key: string) => `${crypto.createHmac("sha256", BEARER).update(`call_end ${key}`).digest("hex")} ${key}`,
    file: (name: string) => path.join(root, "data", name),
    kept: (name: string) => JSON.parse(fs.readFileSync(path.join(root, "data", name), "utf-8")) as Record<string, unknown>,
    mode: (name: string) => fs.statSync(path.join(root, "data", name)).mode & 0o777,
    /** What of this service is on the box's disk, temporary files included. */
    files: (service: string) => fs.readdirSync(path.join(root, "data")).filter((name) => name.startsWith(service)),
    asksFor: (path: string) => asked.filter((request) => request.path === path),
    async close() {
      await Promise.all([service.close(), api.close()]);
      fs.rmSync(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
      // Nothing that was answered or logged in the whole test held a token or a secret.
      expect(said.join("\n")).not.toContain(SECRET);
    },
  };
}
export type ConnectionsBox = Awaited<ReturnType<typeof connectionsBox>>;
