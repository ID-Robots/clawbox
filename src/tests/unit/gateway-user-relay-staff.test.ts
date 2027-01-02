import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";
import { personAgentEntry, staffAgentEntry } from "@/lib/org-staff-agents";

// A member of staff's chat socket on an organisation box
// (scripts/gateway-user-relay.js with `staffAgent`, TASK-2444): their turns go
// only to their OWN agent, `clawbox-staff-<name>`, only while that agent is
// configured with the staff policy; /new and /reasoning are the only commands
// they may send and no inline directive reaches the gateway; a session patch
// carries no model or tool override, and a turn no routing or tool fields.

const requireCjs = createRequire(import.meta.url);
const { STAFF_GUARD_MARKER, staffGuardFingerprint } = requireCjs("../../../scripts/org-staff-policy.js") as {
  STAFF_GUARD_MARKER: string;
  staffGuardFingerprint(dir: string): string;
};
const relay = requireCjs("../../../scripts/gateway-user-relay.js") as {
  createRelayState(username: string, options?: { staffAgent?: string | null; staffReady?: () => boolean }): Record<string, unknown> & { connectId: string | null; connected: boolean };
  filterClientFrame(state: unknown, frame: unknown): {
    toGateway?: Record<string, unknown>;
    toClient?: Record<string, unknown>;
    reset?: { id: string; params: Record<string, unknown>; chat?: { send?: Record<string, unknown>; notice?: Record<string, unknown> } };
  };
  filterGatewayFrame(state: unknown, frame: unknown): { toClient?: Record<string, unknown> };
  userHello(state: unknown, payload: unknown): Record<string, unknown>;
  staffReadyReader(configPath: string, agentId: string): () => boolean;
  ownAgentId(config: { orgMode: boolean; admins: Set<string> }, username: string): string | null;
};

const STAFF = "clawbox-staff-alice";
const MAIN = `agent:${STAFF}:clawbox-user-alice`;
const TAB = `agent:${STAFF}:clawbox-utab-0123456789ab-alice`;
const OLD_MAIN = "agent:main:clawbox-user-alice";

function member(ready = true) {
  const state = relay.createRelayState("alice", { staffAgent: STAFF, staffReady: () => ready });
  state.connectId = "c1";
  state.connected = true;
  return state;
}

const send = (message: string, extra: Record<string, unknown> = {}) => ({
  type: "req", id: "s1", method: "chat.send",
  params: { sessionKey: MAIN, message, idempotencyKey: "k1", ...extra },
});

function refused(out: ReturnType<typeof relay.filterClientFrame>): string {
  expect(out.toGateway).toBeUndefined();
  const error = (out.toClient as { ok: boolean; error: { code: string; message: string } }).error;
  expect((out.toClient as { ok: boolean }).ok).toBe(false);
  expect(error.code).toBe("FORBIDDEN");
  return error.message;
}

describe("a member of staff's conversations live on their own agent", () => {
  it("the hello names their main key on their own agent, whatever the gateway's main is", () => {
    const hello = relay.userHello(member(), { type: "hello-ok", snapshot: { sessionDefaults: { mainSessionKey: "agent:main:main" } } });
    expect((hello.snapshot as { sessionDefaults: { mainSessionKey: string } }).sessionDefaults.mainSessionKey).toBe(MAIN);
  });

  it("passes their keys on their own agent and refuses their old key on the owner's agent", () => {
    expect(relay.filterClientFrame(member(), { type: "req", id: "h", method: "chat.history", params: { sessionKey: TAB } }).toGateway).toBeDefined();
    expect(refused(relay.filterClientFrame(member(), { type: "req", id: "h", method: "chat.history", params: { sessionKey: OLD_MAIN } }))).toMatch(/someone else/);
    expect(refused(relay.filterClientFrame(member(), send("hi", { sessionKey: OLD_MAIN })))).toMatch(/someone else/);
    expect(refused(relay.filterClientFrame(member(), send("hi", { sessionKey: "agent:clawbox-staff-bob:clawbox-user-alice" })))).toMatch(/someone else/);
  });

  it("refuses a request that names another agent", () => {
    expect(refused(relay.filterClientFrame(member(), send("hi", { agentId: "main" })))).toMatch(/someone else/);
    expect(refused(relay.filterClientFrame(member(), { type: "req", id: "l", method: "commands.list", params: { agentId: "main" } }))).toMatch(/someone else/);
  });

  it("passes only events about their sessions on their own agent", () => {
    const event = (sessionKey: string) => ({ type: "event", event: "chat", payload: { sessionKey, state: "delta" } });
    expect(relay.filterGatewayFrame(member(), event(MAIN)).toClient).toBeDefined();
    expect(relay.filterGatewayFrame(member(), event(OLD_MAIN)).toClient).toBeUndefined();
    expect(relay.filterGatewayFrame(member(), event("agent:main:main")).toClient).toBeUndefined();
  });

  it("keeps an Admin of a home box exactly as before (no agent of their own)", () => {
    const state = relay.createRelayState("alice");
    state.connectId = "c1";
    state.connected = true;
    const frame = { type: "req", id: "s", method: "chat.send", params: { sessionKey: OLD_MAIN, message: "/model gpt-5", idempotencyKey: "k" } };
    expect(relay.filterClientFrame(state, frame)).toEqual({ toGateway: frame });
  });
});

describe("a member of staff's turn", () => {
  it("goes out with only the fields ClawBox's chat sends, never delivered to a channel", () => {
    const out = relay.filterClientFrame(member(), send("What is in this file?", {
      deliver: true, toolBindings: [{ tool: "exec" }], originatingChannel: "telegram", suppressCommandInterpretation: true,
      systemInputProvenance: { kind: "system" }, queueMode: "steer", workContext: { cwd: "/" }, intent: { kind: "goal" },
      expectedToolOverrides: { allow: ["exec"] }, thinking: "low",
    }));
    expect(out.toGateway).toEqual({
      type: "req", id: "s1", method: "chat.send",
      params: { deliver: false, sessionKey: MAIN, message: "What is in this file?", idempotencyKey: "k1", thinking: "low" },
    });
  });

  it("is refused while their agent is not configured with the staff policy", () => {
    expect(refused(relay.filterClientFrame(member(false), send("hello")))).toMatch(/being set up/);
  });

  it.each([
    ["/model openai/gpt-5", "/model"],
    ["/config set tools.profile full", "/config"],
    ["/restart", "/restart"],
    ["/bash ls", "/bash"],
    ["! ls", "!"],
    ["/think high", "/think"],
    ["/new gpt-5", "/new <model>"],
    ["please use /model gpt-5 for this", "/model"],
    ["/learn from this chat", "/learn"],
  ])("refuses %j", (message, command) => {
    expect(refused(relay.filterClientFrame(member(), send(message)))).toContain(command);
  });

  it.each(["/reasoning", "/reasoning on", "Read /srv/shared/q3.pdf and sum column B"])("passes %j", (message) => {
    expect(relay.filterClientFrame(member(), send(message)).toGateway).toBeDefined();
  });

  it("still sends the chat's own reset through the relay's admin reset, for their own key only", () => {
    const out = relay.filterClientFrame(member(), { type: "req", id: "r", method: "sessions.reset", params: { key: MAIN, reason: "new" } });
    expect(out.reset).toEqual({ id: "r", params: { key: MAIN, reason: "new" } });
    expect(relay.filterClientFrame(member(), { type: "req", id: "r", method: "sessions.reset", params: { key: OLD_MAIN } }).reset).toBeUndefined();
  });
});

// TASK-2520: /new is one of the two commands a member of staff may send, and
// the core refuses it as a chat message from a socket without operator.admin.
// The relay runs it as the reset of their OWN agent's session; what the staff
// policy refuses stays refused, before any reset.
it("a member of staff has no voice calls, on their own agent either (TASK-4077)", () => {
  for (const method of ["talk.client.create", "talk.client.transcript", "talk.client.close"]) {
    expect(refused(relay.filterClientFrame(member(), { type: "req", id: "t", method, params: { sessionKey: MAIN, voiceSessionId: "vs-1" } }))).toMatch(/not available/);
  }
});

describe("a member of staff's typed /new", () => {
  it.each([MAIN, TAB])("is run as a reset of their own session on their own agent (%s)", (sessionKey) => {
    const out = relay.filterClientFrame(member(), send(" /new ", { sessionKey, deliver: true, toolBindings: [{ tool: "exec" }] }));
    expect(out).toEqual({
      reset: { id: "s1", params: { key: sessionKey, reason: "new" }, chat: { notice: { runId: "k1", sessionKey, action: "new" } } },
    });
  });

  it("is refused on their old key on the owner's agent, and on another member's agent", () => {
    for (const sessionKey of [OLD_MAIN, "agent:clawbox-staff-bob:clawbox-user-alice", "agent:main:main"]) {
      const out = relay.filterClientFrame(member(), send("/new", { sessionKey }));
      expect(out.reset).toBeUndefined();
      expect(refused(out)).toMatch(/someone else/);
    }
  });

  it.each([
    ["/new gpt-5", "/new <model>"],
    ["/new: gpt-5", "/new <model>"],
    ["/new hello there", "/new <model>"],
    ["/reset", "/reset"],
    ["/reset hello", "/reset"],
    ["/reset soft", "/reset"],
  ])("still refuses %j, and resets nothing for it", (message, command) => {
    const out = relay.filterClientFrame(member(), send(message));
    expect(out.reset).toBeUndefined();
    expect(refused(out)).toContain(command);
  });

  it("is refused, and resets nothing, while their agent is not configured with the staff policy", () => {
    const out = relay.filterClientFrame(member(false), send("/new"));
    expect(out.reset).toBeUndefined();
    expect(refused(out)).toMatch(/being set up/);
  });

  it("is refused when the request names another agent", () => {
    const out = relay.filterClientFrame(member(), send("/new", { agentId: "main" }));
    expect(out.reset).toBeUndefined();
    expect(refused(out)).toMatch(/someone else/);
  });
});

describe("a member of staff's session settings", () => {
  it("carry the thinking level and drop the model the chat sends beside it", () => {
    const out = relay.filterClientFrame(member(), { type: "req", id: "p", method: "sessions.patch", params: { key: MAIN, thinkingLevel: "high", model: "clawai/pro" } });
    expect(out.toGateway).toEqual({ type: "req", id: "p", method: "sessions.patch", params: { key: MAIN, thinkingLevel: "high" } });
  });

  it.each([
    [{ model: "openai/gpt-5" }],
    [{ toolOverrides: { allow: ["exec"] } }],
    [{ elevatedLevel: "full" }],
    [{ fastMode: true, contextWindow: 1_000_000 }],
  ])("refuse %j on its own", (patch) => {
    expect(refused(relay.filterClientFrame(member(), { type: "req", id: "p", method: "sessions.patch", params: { key: MAIN, ...patch } }))).toMatch(/administrator/);
  });
});

describe("the command catalogue a member of staff is shown", () => {
  it("is asked of their own agent and cut to /new and /reasoning", () => {
    const state = member();
    const out = relay.filterClientFrame(state, { type: "req", id: "l", method: "commands.list", params: { scope: "text", includeArgs: true } });
    expect(out.toGateway).toEqual({ type: "req", id: "l", method: "commands.list", params: { scope: "text", includeArgs: true, agentId: STAFF } });
    const answer = relay.filterGatewayFrame(state, {
      type: "res", id: "l", ok: true,
      payload: { commands: [{ name: "new" }, { name: "model" }, { name: "reasoning" }, { name: "config" }, { name: "restart" }, { name: "bash" }] },
    });
    expect((answer.toClient as { payload: { commands: Array<{ name: string }> } }).payload.commands.map((c) => c.name)).toEqual(["new", "reasoning"]);
  });
});

describe("staffReadyReader", () => {
  it("answers from openclaw.json and follows it as it changes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-staff-"));
    const file = path.join(dir, "openclaw.json");
    const ready = relay.staffReadyReader(file, STAFF);
    expect(ready()).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ agents: { entries: { main: {} } } }));
    expect(ready()).toBe(false);
    const roster = { agents: { entries: { main: {}, [STAFF]: staffAgentEntry(dir, "alice") } } };
    fs.writeFileSync(file, JSON.stringify(roster));
    // A new mtime, even on a fast filesystem.
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(file, later, later);
    // The agent is there, but not the staff guard: not ready.
    expect(ready()).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ ...roster, plugins: { entries: { "clawbox-staff-guard": { enabled: true } } } }));
    fs.utimesSync(file, new Date(Date.now() + 7_000), new Date(Date.now() + 7_000));
    expect(ready()).toBe(false); // enabled, but its files are not installed
    fs.mkdirSync(path.join(dir, "extensions", "clawbox-staff-guard"), { recursive: true });
    fs.writeFileSync(path.join(dir, "extensions", "clawbox-staff-guard", "index.mjs"), "export default {}\n");
    expect(ready()).toBe(true);
    fs.writeFileSync(file, "{ not json");
    fs.utimesSync(file, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
    expect(ready()).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// On a home box everybody who is neither the owner nor an Admin talks to an
// agent of their own too, `clawbox-person-<name>` (TASK-4317): the owner's
// agent has the owner's memory in its prompt and a shell on the box's account.
describe("a person's chat on a home box (TASK-4317)", () => {
  const PERSON = "clawbox-person-alice";
  const NEW_MAIN = `agent:${PERSON}:clawbox-user-alice`;
  const NEW_TAB = `agent:${PERSON}:clawbox-utab-0123456789ab-alice`;
  const OLD_TAB = "agent:main:clawbox-utab-0123456789ab-alice";
  const person = (ready = true) => {
    const state = relay.createRelayState("alice", { staffAgent: PERSON, staffReady: () => ready });
    state.connectId = "c1";
    state.connected = true;
    return state;
  };
  const turn = (message: string, extra: Record<string, unknown> = {}) => send(message, { sessionKey: NEW_MAIN, ...extra });
  const request = (method: string, params: Record<string, unknown>) => ({ type: "req", id: "r", method, params });
  const nothingSent = (out: ReturnType<typeof relay.filterClientFrame>) => {
    expect(out.reset).toBeUndefined();
    return refused(out);
  };

  it("runs on their own agent: the hello, a turn, a reset and a typed /new", () => {
    const hello = relay.userHello(person(), { type: "hello-ok", snapshot: { sessionDefaults: { mainSessionKey: "agent:main:main" } } });
    expect((hello.snapshot as { sessionDefaults: { mainSessionKey: string } }).sessionDefaults.mainSessionKey).toBe(NEW_MAIN);
    for (const sessionKey of [NEW_MAIN, NEW_TAB]) {
      expect(relay.filterClientFrame(person(), turn("hello", { sessionKey })).toGateway).toMatchObject({ method: "chat.send", params: { sessionKey, message: "hello" } });
      expect(relay.filterClientFrame(person(), request("sessions.reset", { key: sessionKey, reason: "new" })).reset).toEqual({ id: "r", params: { key: sessionKey, reason: "new" } });
      expect(relay.filterClientFrame(person(), turn("/new", { sessionKey })).reset).toMatchObject({ params: { key: sessionKey, reason: "new" } });
      expect(relay.filterClientFrame(person(), turn("/new hello", { sessionKey })).reset).toMatchObject({ params: { key: sessionKey }, chat: { send: { params: { sessionKey, message: "hello" } } } });
    }
  });

  it.each([OLD_MAIN, OLD_TAB, "agent:clawbox-staff-alice:clawbox-user-alice", "AGENT:Main:clawbox-user-alice"])("starts nothing in their earlier conversation %s", (old) => {
    for (const frame of [
      turn("hello", { sessionKey: old }), turn("/new", { sessionKey: old }), turn("/new hello", { sessionKey: old }),
      request("sessions.reset", { key: old }), request("progressCard.refresh", { sessionKey: old, idempotencyKey: "k" }), request("talk.client.create", { sessionKey: old }),
    ]) expect(nothingSent(relay.filterClientFrame(person(), frame))).toMatch(/earlier conversation/);
  });

  it("still reads an earlier conversation of theirs, and nobody else's", () => {
    const state = person();
    for (const method of ["chat.history", "sessions.messages.subscribe", "sessions.delete", "chat.abort"]) {
      const key = method.startsWith("sessions.") ? "key" : "sessionKey";
      expect(relay.filterClientFrame(state, request(method, { [key]: OLD_TAB })).toGateway, method).toBeDefined();
      for (const other of ["agent:main:main", "agent:main:clawbox-user-bob", "agent:clawbox-person-bob:clawbox-user-bob"]) {
        expect(nothingSent(relay.filterClientFrame(state, request(method, { [key]: other }))), method).toMatch(/someone else/);
      }
    }
    expect(relay.filterGatewayFrame(state, { type: "event", event: "chat", payload: { sessionKey: "agent:main:main" } }).toClient).toBeUndefined();
    expect(relay.filterGatewayFrame(state, { type: "event", event: "chat", payload: { sessionKey: NEW_MAIN } }).toClient).toBeDefined();
  });

  it("is asked nothing by a run that still goes on in an earlier conversation: an answer would carry it on", () => {
    const state = person();
    const event = (name: string, payload: object) => relay.filterGatewayFrame(state, { type: "event", event: name, payload }).toClient;
    for (const name of ["question.requested", "session.approval"]) {
      expect(event(name, { id: "q-old", sessionKey: OLD_TAB }), name).toBeUndefined();
      expect(event(name, { id: "q-new", sessionKey: NEW_MAIN }), name).toBeDefined();
    }
    relay.filterClientFrame(state, { type: "req", id: "list", method: "question.list", params: {} });
    const listed = relay.filterGatewayFrame(state, { type: "res", id: "list", ok: true, payload: { questions: [{ id: "q-old", sessionKey: OLD_TAB }, { id: "q-new", sessionKey: NEW_MAIN }] } });
    expect(listed.toClient).toMatchObject({ payload: { questions: [{ id: "q-new" }] } });
    expect(nothingSent(relay.filterClientFrame(state, request("question.resolve", { id: "q-old", answers: {} })))).toMatch(/earlier conversation/);
    // Nor is the gateway asked for the approvals still open there.
    const subscribe = (key: string) => relay.filterClientFrame(state, request("sessions.messages.subscribe", { key, includeApprovals: true })).toGateway;
    expect(subscribe(OLD_TAB)).toMatchObject({ params: { key: OLD_TAB } });
    expect(JSON.stringify(subscribe(OLD_TAB))).not.toContain("includeApprovals");
    expect(subscribe(NEW_MAIN)).toMatchObject({ params: { key: NEW_MAIN, includeApprovals: true } });
    expect(relay.filterClientFrame(state, request("question.resolve", { id: "q-new", answers: {} })).toGateway).toBeDefined();
  });

  it("is refused, and nothing is forwarded, until their agent and the guard are ready", () => {
    for (const frame of [
      turn("hello"), turn("/new"), turn("/new hello"), request("sessions.reset", { key: NEW_MAIN }),
      request("talk.client.create", { sessionKey: NEW_MAIN }), request("progressCard.refresh", { sessionKey: NEW_MAIN, idempotencyKey: "k" }),
    ]) expect(nothingSent(relay.filterClientFrame(person(false), frame))).toMatch(/being set up/);
  });

  it("may name no other agent", () => {
    expect(nothingSent(relay.filterClientFrame(person(), turn("hi", { agentId: "main" })))).toMatch(/someone else/);
    expect(nothingSent(relay.filterClientFrame(person(), request("commands.list", { agentId: "main" })))).toMatch(/someone else/);
    expect(relay.filterClientFrame(person(), request("commands.list", {})).toGateway).toMatchObject({ params: { agentId: PERSON } });
  });

  it.each(["/config show", "/acp spawn codex", "/subagents spawn x", "/codex resume", "/mcp", "/elevated full", "/bash ls", "! ls", "/new /config show", "/new: !ls", "/reset /acp spawn codex"])("refuses %j", (message) => {
    expect(nothingSent(relay.filterClientFrame(person(), turn(message)))).toMatch(/is not available in your chat/);
  });

  it.each(["/model openai/gpt-5", "/think high", "/status", "/compact", "what does /config do?", "/home/me/a.txt: read it"])("passes %j", (message) => {
    expect(relay.filterClientFrame(person(), turn(message)).toGateway).toBeDefined();
  });

  it("sends only what ClawBox's chat sends, a voice call's words included", () => {
    const workContext = { page: "voice call", detail: "spoken" };
    expect(relay.filterClientFrame(person(), turn("hi", { queueMode: "followup", workContext, toolBindings: [{ tool: "exec" }], cwd: "/" })).toGateway).toEqual({
      type: "req", id: "s1", method: "chat.send",
      params: { deliver: false, sessionKey: NEW_MAIN, message: "hi", idempotencyKey: "k1", queueMode: "followup", workContext },
    });
    expect(relay.filterClientFrame(person(), request("sessions.patch", { key: NEW_MAIN, thinkingLevel: "high", model: "clawai/pro", execHost: "node" })).toGateway)
      .toEqual({ type: "req", id: "r", method: "sessions.patch", params: { key: NEW_MAIN, thinkingLevel: "high", model: "clawai/pro" } });
    expect(relay.filterClientFrame(person(), request("talk.client.create", { sessionKey: NEW_MAIN })).toGateway).toMatchObject({ params: { sessionKey: NEW_MAIN } });
  });

  it("is theirs unless the owner marked them Admin, who keeps the owner's agent; staff keep their own", () => {
    const admins = new Set(["alice"]);
    expect(relay.ownAgentId({ orgMode: false, admins: new Set() }, "alice")).toBe(PERSON);
    expect(relay.ownAgentId({ orgMode: false, admins }, "alice")).toBeNull();
    expect(relay.ownAgentId({ orgMode: true, admins }, "alice")).toBe(STAFF);
    expect(relay.ownAgentId({ orgMode: false, admins: new Set() }, "not a name")).toBeNull();
    // An Admin's socket, as today: the gateway's own agent, and its keys.
    const admin = relay.createRelayState("alice");
    const hello = relay.userHello(admin, { snapshot: { sessionDefaults: { mainSessionKey: "agent:main:main" } } });
    expect((hello.snapshot as { sessionDefaults: { mainSessionKey: string } }).sessionDefaults.mainSessionKey).toBe(OLD_MAIN);
    const frame = send("/config show", { sessionKey: OLD_MAIN });
    expect(relay.filterClientFrame(admin, frame)).toEqual({ toGateway: frame });
  });

  /** The guard as gateway-pre-start.sh leaves it: ClawBox's files, the table beside them, and the marker of the copy that passed its check. */
  const installGuard = (dir: string) => {
    const guard = path.join(dir, "extensions", "clawbox-staff-guard");
    fs.cpSync(path.resolve("scripts/openclaw-plugins/clawbox-staff-guard"), guard, { recursive: true });
    fs.copyFileSync(path.resolve("config/org-staff-policy.json"), path.join(guard, "org-staff-policy.json"));
    fs.writeFileSync(path.join(guard, STAFF_GUARD_MARKER), staffGuardFingerprint(guard));
    return guard;
  };

  it("is ready only with their agent's own lists and a guard that knows where ClawBox keeps its data", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-person-"));
    const file = path.join(dir, "openclaw.json");
    const guard = installGuard(dir);
    const write = (entry: unknown) => fs.writeFileSync(file, JSON.stringify({ agents: { entries: { main: {}, [PERSON]: entry } }, plugins: { entries: { "clawbox-staff-guard": { enabled: true } } } }));
    const ready = () => relay.staffReadyReader(file, PERSON)();
    const entry = personAgentEntry(dir, "alice") as { tools: { allow: string[]; deny: string[] } };
    write(entry);
    // The guard an older ClawBox installed knows no person's agent, and records no checkout.
    expect(ready()).toBe(false);
    fs.writeFileSync(path.join(guard, "clawbox-paths.json"), JSON.stringify({ mediaOwners: "/x" }));
    expect(ready()).toBe(false);
    fs.writeFileSync(path.join(guard, "clawbox-paths.json"), JSON.stringify({ mediaOwners: "/x", checkout: "/y" }));
    expect(ready()).toBe(true);
    write({ ...entry, tools: { ...entry.tools, allow: [...entry.tools.allow, "exec"] } });
    expect(ready()).toBe(false);
    write({ ...entry, tools: { ...entry.tools, allow: [...entry.tools.allow, "clawbox__vault_list"] } });
    expect(ready()).toBe(false);
    write({ ...entry, tools: { ...entry.tools, deny: [] } });
    expect(ready()).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe("while the installed guard is not the one that passed its check", () => {
    let dir: string;
    let guard: string;
    let reply: () => ReturnType<typeof relay.filterClientFrame>;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-guard-"));
      guard = installGuard(dir);
      fs.writeFileSync(path.join(guard, "clawbox-paths.json"), JSON.stringify({ mediaOwners: "/x", checkout: "/y" }));
      const file = path.join(dir, "openclaw.json");
      fs.writeFileSync(file, JSON.stringify({ agents: { entries: { main: {}, [PERSON]: personAgentEntry(dir, "alice") } }, plugins: { entries: { "clawbox-staff-guard": { enabled: true } } } }));
      const ready = relay.staffReadyReader(file, PERSON);
      reply = () => relay.filterClientFrame(person(ready()), turn("hello"));
      expect(reply().toGateway).toMatchObject({ method: "chat.send" });
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it.each([
      ["its rules are missing", "staff-guard.mjs", null],
      ["its rules are broken", "staff-guard.mjs", "export const broken = (;\n"],
      ["its entry point is missing", "index.mjs", null],
      ["its manifest is missing", "openclaw.plugin.json", null],
      ["its table is missing", "org-staff-policy.json", null],
      ["its table is empty", "org-staff-policy.json", "{}"],
      ["its table cannot be read", "org-staff-policy.json", "{ not json"],
      ["no check was recorded", STAFF_GUARD_MARKER, null],
      ["the check was another copy's", STAFF_GUARD_MARKER, "0".repeat(64)],
      ["the record is empty", STAFF_GUARD_MARKER, ""],
    ])("is refused, and nothing is forwarded: %s", (_, name, content) => {
      if (content === null) fs.rmSync(path.join(guard, name));
      else fs.writeFileSync(path.join(guard, name), content);
      expect(nothingSent(reply())).toMatch(/being set up/);
    });
  });
});
