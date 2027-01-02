"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// The chat socket of a signed-in ClawBox user who is NOT the owner.
//
// Every ClawBox user gets the owner's desktop except the main chat: each has
// their own conversation and never sees the owner's (src/lib/chat-scope.ts).
// The owner's browser talks to the OpenClaw gateway straight through
// production-server.js's upgrade pipe, holding the gateway's shared operator
// token — which the gateway treats as full operator access whatever scopes a
// caller declares (docs/gateway/operator-scopes.md, "Shared-secret auth", in
// the pinned core). A user's browser is never given that token: anyone who
// held it could read every session on the box, and the token works from any
// local account's shell too.
//
// So for a user, this server ends the browser's socket HERE and speaks to the
// gateway on their behalf:
//
//   * The handshake is the relay's own. The browser's `connect` is answered
//     with the gateway's hello, but the gateway is asked with THIS server's
//     token and its own device identity (an Ed25519 key in data/, paired once
//     like the browser's — loopback, so the gateway auto-approves it). The
//     hello goes back with the user's own main key in
//     `snapshot.sessionDefaults.mainSessionKey`, which is the one field the
//     chat reads from it; nothing else of the snapshot, and never the device
//     token the gateway mints for the relay.
//   * Every request names the session it acts on, and only the user's own
//     keys pass (chat.send, chat.history, sessions.reset/patch/delete, the
//     message subscription, the progress card and its refresh and clear —
//     a clear only, never a write). The few the chat sends with no
//     key (the slash-command catalogue, answering an approval or a question
//     the user was shown) pass as they are; everything else is refused with
//     the gateway's own error frame shape, so the chat reports it like any
//     other refusal.
//   * A live voice call (`talk.client.create`, `.transcript`, `.close`,
//     TASK-4077) is a request on the user's own session like any other, under
//     the same RELAY_SCOPES (`operator.write` is enough for all three), so the
//     work it asks for runs with the rights of the user's typed messages. Only
//     what the call page sends is passed on, never a voice session id to take
//     over; the id the gateway answers with belongs to this socket, and only
//     it may write to that call, close it or hear its `talk.event`s. What is
//     asked in it counts toward the user's chat limits like a typed message
//     (`admitAsked`). A member of staff has no calls.
//   * An agent role's agent (`clawbox-role-<id>`, TASK-3711) is the owner's
//     alone: a key on it, or a request that names it, is refused.
//   * A user's socket declares RELAY_SCOPES, never `operator.admin` — unless
//     the owner made that user an ADMIN (`admin` on their record, TASK-3981;
//     Settings → System → Users). An admin's socket also declares
//     `operator.admin`, so OpenClaw runs their turns with the owner's
//     authority: their assistant has the owner-only tools. That is ALL it
//     changes. The method list, the ownership check of every key and the
//     event filter below are the same for an admin, so the owner's and other
//     users' sessions, the config and the pairing requests stay refused here.
//     Never `operator.pairing`, never a member of staff.
//   * `sessions.reset` (the chat's "new chat" button) needs `operator.admin`
//     from any caller that declares scopes, so a user's own socket cannot do
//     it. Once the key has passed the same ownership check, the relay
//     runs that one reset on a short-lived socket of its own that declares
//     admin, sends nothing else on it, and closes it. The browser's socket
//     keeps its scopes; the user can reset only their own sessions.
//   * A TYPED `/new` or `/reset` is that same reset. The chat sends it as the
//     text of a `chat.send`, and the core answers a caller without
//     `operator.admin` "You are not authorized to reset this session" — so a
//     user could never start a fresh conversation by typing the command the
//     catalogue offers them. The relay reads the command off the message
//     (`typedResetCommand`), runs the reset as above — the key and the reason
//     only — and then finishes the turn the way the core would: a bare command
//     is answered with the core's own notice ("New session started."), and
//     text after the command (`/new hello`) goes out as an ordinary
//     `chat.send` on the USER's socket, into the fresh session. Nothing the
//     user typed reaches the admin socket.
//   * Every event the gateway broadcasts is dropped unless it names one of the
//     user's sessions, so the owner's turns never stream into a user's window.
//
// This is a wire filter, not a sandbox: the assistant runs as the box's own
// account for everyone, and its tools reach what that account reaches. What
// it guarantees is that a user's chat, its history and its live stream are
// theirs, and that the owner's are not on the wire to them. What their
// assistant may reach is the next two parts' business.
//
// ON A HOME BOX everybody who is neither the owner nor an admin talks to an
// agent of their own, `clawbox-person-<name>` (TASK-4317): the owner's agent
// has the owner's memory in its prompt and a shell on the box's account, which
// no tool rule takes out of a chat on it. `staffAgent` in the state is that
// agent, and `person` says it is a person's, not staff's:
//
//   * the hello names their main key on it, and a turn, a reset, a card refresh
//     or a call starts only on it, and only while it and its guard are ready
//     (`staffReady`); until then it is refused, never sent to the owner's agent;
//   * what they said before, on the owner's agent, stays theirs to read, to stop
//     and to delete (`personRequest`) — nothing new starts there;
//   * the commands of `personOpenclaw.slashCommands` are all they may send.
//
// ON AN ORGANISATION BOX (org_mode, src/lib/org-mode.ts) a member of staff's
// conversations live on THEIR OWN agent, `clawbox-staff-<name>`
// (src/lib/org-staff-agents.ts): its own workspace and memory, and the tool
// allow-list of config/org-staff-policy.json enforced by the gateway itself.
// The relay is what holds them to it (`staffAgent` in the state):
//
//   * the hello names `agent:clawbox-staff-<name>:clawbox-user-<name>`, and
//     only keys on that agent pass — never their old key on the owner's agent;
//   * a turn goes out only while that agent is configured with the staff
//     policy (`staffReady`), so a missing or widened entry fails closed rather
//     than running with the core's defaults;
//   * `/new` and `/reasoning` are the only commands they may send, and no
//     inline directive (`/model x` mid-sentence) reaches the gateway; the
//     catalogue they are shown is cut to those two;
//   * a session patch carries only the thinking and reasoning levels and a
//     label — never a model, a tool override or an elevated level;
//   * a `chat.send` carries only the fields ClawBox's chat sends.
//
// The owner turning the switch, or a user's admin mark, while the socket is
// open closes it (`stillCurrent`), so the next hello has the right agent and
// the right scopes.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { agentIdOfKey, noteCallSecret, openclawUserMainKey, userMayUseKey } = require("./chat-scope.js");
const { historyClaims, replyMediaPaths } = require("./chat-reply-media.js");
const { chatLimitSentence } = require("./user-limits.js");
const {
  EARLIER_CHAT_SENTENCE,
  SETTING_UP_SENTENCE,
  STAFF_GUARD_MARKER,
  STAFF_GUARD_PLUGIN_ID,
  isPersonAgentId,
  isPersonCatalogueCommand,
  isStaffCatalogueCommand,
  personAgentId,
  personCommandRefusal,
  personMessageVerdict,
  staffAgentId,
  staffAgentConfigured,
  staffCommandRefusal,
  staffGuardEnabled,
  staffGuardFingerprint,
  staffMessageVerdict,
} = require("./org-staff-policy.js");

/** The client the relay connects as: the same identity the browser's chat uses. */
const RELAY_CLIENT = Object.freeze({ id: "openclaw-control-ui", mode: "webchat", platform: "linux", version: "clawbox-user-relay" });
/** Never `operator.admin` (an admin's socket has RESET_SCOPES) or `operator.pairing`: nothing a user's chat sends needs either. */
const RELAY_SCOPES = Object.freeze(["operator.read", "operator.write", "operator.approvals", "operator.questions"]);
/** The scopes of the one-shot socket that runs a user's `sessions.reset`, and of an admin's own socket. */
const RESET_SCOPES = Object.freeze([...RELAY_SCOPES, "operator.admin"]);
const RESET_TIMEOUT_MS = 15_000;
/** How often an open socket asks whether it is still the right one (`stillCurrent`), a frame or none. */
const CURRENT_RECHECK_MS = 2_000;
const PROTOCOL = 4;

/** Requests that act on one session, and the param that names it. The key is required. */
const KEYED_METHODS = Object.freeze({
  "chat.send": "sessionKey",
  "chat.abort": "sessionKey",
  "chat.history": "sessionKey",
  "progressCard.get": "sessionKey",
  "progressCard.put": "sessionKey",
  "progressCard.refresh": "sessionKey",
  "sessions.reset": "key",
  "sessions.patch": "key",
  "sessions.delete": "key",
  "sessions.messages.subscribe": "key",
  "sessions.messages.unsubscribe": "key",
  "talk.client.create": "sessionKey",
  "talk.client.transcript": "sessionKey",
  "talk.client.close": "sessionKey",
});

/** What a call is set up with beside its session and voice: the constants of src/lib/call/engine.ts and its live engine. */
const LIVE_CALL = Object.freeze({
  provider: "openai",
  model: "gpt-live-1.1-codex",
  mode: "realtime",
  transport: "webrtc",
  brain: "agent-consult",
  capabilities: Object.freeze(["voice-transcript"]),
});

/** What the page sends about a call that is up. */
const CALL_FIELDS = Object.freeze(["sessionKey", "voiceSessionId", "entryId", "role", "text", "timestamp"]);

/** How the gateway names a run it starts by itself for what was asked in a live call. */
const CALL_RUN_PREFIX = "talk-realtime-consult-";

/**
 * Requests the chat sends without a session key. `approval.resolve` and
 * `question.resolve` name an id the user could only have learnt from an event
 * this relay let through (both ids are random); `question.list` answers every
 * pending question on the box, so its answer is cut to the user's below.
 */
const KEYLESS_METHODS = new Set(["commands.list", "approval.resolve", "question.resolve", "question.list"]);

/** Events that name the session they are about, and where. */
const KEYED_EVENTS = Object.freeze({
  agent: ["sessionKey"],
  chat: ["sessionKey"],
  "session.message": ["sessionKey"],
  "progressCard.changed": ["sessionKey"],
  "session.approval": ["sessionKey", "sourceSessionKey"],
  "question.requested": ["sessionKey"],
});

/** The agents ClawBox's agent roles become (ROLE_AGENT_PREFIX in src/lib/agent-roles.ts, TASK-3711): the owner's alone. */
const ROLE_AGENT_PREFIX = "clawbox-role-";

/** Does `agentId` name an agent role's agent? */
function isRoleAgent(agentId) {
  return typeof agentId === "string" && agentId.trim().toLowerCase().startsWith(ROLE_AGENT_PREFIX);
}

/** The refusal the chat sees for a request this relay will not pass: the gateway's own `res` shape. */
function refusalFrame(id, message) {
  return {
    type: "res",
    id,
    ok: false,
    error: { code: "FORBIDDEN", message },
  };
}

/** A turn past the user's chat limit (scripts/user-limits.js): the same shape, its own code and the wait. */
function chatLimitFrame(id, verdict) {
  return {
    type: "res",
    id,
    ok: false,
    error: { code: "RATE_LIMITED", message: chatLimitSentence(verdict), retryAfterMs: verdict.retryAfterSeconds * 1000 },
  };
}

/**
 * The core's `/new` and `/reset`, as its command parser reads the start of a
 * message (`normalizeCommandBody`, then `/^\/(new|reset)(?:\s|$)/i` in
 * commands-reset.ts of the pinned core): the bare word, the word and a
 * message after white space (a new line included), or its `/new: message`
 * colon form.
 */
const RESET_COMMAND_RE = /^\/(new|reset)(?:\s*:|(?=\s)|$)/i;
/** `/reset soft …`: the core's in-place reset that keeps the transcript. */
const SOFT_RESET_RE = /^soft(?:\s|$)/i;

/**
 * A chat message that is a typed `/new` or `/reset`: `{ action, tail }` — the
 * command, and the message that followed it ("" for the bare command) — or
 * null for anything else. The CommonJS copy of `typedResetCommand` in
 * src/lib/chat-slash-commands.ts (which the Hermes chat reads the command
 * with); src/tests/unit/chat-slash-commands.test.ts runs one table through both.
 *
 * `/reset soft` is "anything else": the gateway's `sessions.reset` is the hard
 * reset, so running it for a soft one would archive a transcript the user
 * asked to keep. It travels as it is and the core answers it.
 */
function typedResetCommand(message) {
  if (typeof message !== "string") return null;
  const text = message.trim();
  const match = RESET_COMMAND_RE.exec(text);
  if (!match) return null;
  const action = match[1].toLowerCase();
  const tail = text.slice(match[0].length).trim();
  if (action === "reset" && SOFT_RESET_RE.test(tail)) return null;
  return { action, tail };
}

/**
 * What the chat is told once a bare typed `/new` or `/reset` has reset the
 * session: the frames the core itself answers that command with — the
 * `chat.send` acknowledged under its run, then that run's final, the core's
 * own status notice. So the chat shows what the owner's chat shows.
 */
function resetNoticeFrames(id, { runId, sessionKey, action }) {
  const text = action === "reset" ? "✅ Session reset." : "✅ New session started.";
  return [
    { type: "res", id, ok: true, payload: { runId, status: "started" } },
    {
      type: "event",
      event: "chat",
      payload: {
        runId,
        sessionKey,
        seq: 1,
        state: "final",
        message: {
          role: "assistant",
          content: [{ type: "text", text, openclawStatusNotice: true }],
          timestamp: Date.now(),
          stopReason: "stop",
          idempotencyKey: runId,
        },
      },
    },
  ];
}

/**
 * The per-connection state: who the socket belongs to, what is in flight.
 * `gatewayMainKey` arrives with the hello; until then the user's main is
 * derived from `main`, which the hello then corrects.
 */
function createRelayState(username, options = {}) {
  const staffAgent = typeof options.staffAgent === "string" && options.staffAgent ? options.staffAgent.toLowerCase() : null;
  return {
    username,
    // The user's own agent's id — staff's on an organisation box, a person's on a home box — or null (an admin).
    staffAgent,
    person: isPersonAgentId(staffAgent),
    // Whether that agent is configured with its policy right now.
    staffReady: typeof options.staffReady === "function" ? options.staffReady : () => false,
    // The owner's chat limits for this user (scripts/user-limits.js): asked
    // once per turn the user starts, with `peek` for a new call; null counts nothing.
    admitChat: typeof options.admitChat === "function" ? options.admitChat : null,
    connectId: null,
    connected: false,
    challenge: null,
    pending: new Map(),
    questions: new Set(),
    // sessionKey → when this socket last sent a turn on it (TASK-2516: the
    // files a reply names are a member's only if written during their turn).
    turnStarts: new Map(),
    // Live calls: the session of each one being set up, by request id, and of
    // each this socket set up, by the gateway's voice session id.
    callsAsked: new Map(),
    calls: new Map(),
  };
}

/**
 * May this connection use the session behind `key`? The user's own key, and
 * for a member of staff only on their own agent. What a person may still do in
 * an earlier conversation of theirs is `personRequest`'s to say.
 */
function mayUseKey(state, key) {
  if (!userMayUseKey(state.username, key)) return false;
  return !state.staffAgent || state.person || agentIdOfKey(key.trim()) === state.staffAgent;
}

/**
 * May a run in this conversation ask the user something? Not in a person's
 * earlier one: the answer, or an approval, would carry on a run of the owner's agent.
 */
function mayAnswerIn(state, key) {
  return mayUseKey(state, key) && (!state.person || agentIdOfKey(key.trim()) === state.staffAgent);
}

/** Requests that start a turn, or the conversation anew. */
const TURN_METHODS = new Set(["chat.send", "sessions.reset", "progressCard.refresh", "talk.client.create"]);

/** The fields of a member of staff's `chat.send` that travel: what ClawBox's chat sends, nothing that routes, binds tools or claims system input. */
const STAFF_CHAT_SEND_FIELDS = Object.freeze(["sessionKey", "message", "idempotencyKey", "attachments", "thinking", "timeoutMs"]);

/** The session settings a member of staff may change: the thinking and reasoning levels (`/reasoning`), and a label. */
const STAFF_PATCH_FIELDS = Object.freeze(["thinkingLevel", "reasoningLevel", "label", "autoLabel"]);

/**
 * A member of staff's request, narrowed: `{ params }` to pass on, or
 * `{ refuse }` with the sentence they read. Called after the key check.
 */
function staffRequest(state, method, params) {
  if (method.startsWith("talk.")) return { refuse: `"${method}" is not available to this ClawBox user's chat.` };
  if (params.agentId !== undefined && (typeof params.agentId !== "string" || params.agentId.toLowerCase() !== state.staffAgent)) {
    return { refuse: "That assistant belongs to someone else on this ClawBox." };
  }
  if (method === "chat.send") {
    const verdict = staffMessageVerdict(params.message, { inline: true });
    if (!verdict.ok) return { refuse: staffCommandRefusal(verdict.command) };
    if (!state.staffReady()) return { refuse: SETTING_UP_SENTENCE };
    const out = { deliver: false };
    for (const field of STAFF_CHAT_SEND_FIELDS) if (params[field] !== undefined) out[field] = params[field];
    return { params: out };
  }
  if (method === "sessions.patch") {
    const out = { key: params.key };
    let changes = 0;
    for (const field of STAFF_PATCH_FIELDS) {
      if (params[field] !== undefined) {
        out[field] = params[field];
        changes += 1;
      }
    }
    // The chat sends the ClawBox AI model beside the level to repair old
    // session pins; that half is the administrator's and is dropped. A patch
    // that was ONLY a model (or a tool override, an elevated level…) is refused.
    if (changes === 0) return { refuse: "This setting is chosen by your administrator on this organisation's ClawBox." };
    return { params: out };
  }
  if (method === "commands.list") {
    return { params: { ...params, agentId: state.staffAgent } };
  }
  return { params };
}

/** The same two for a person on a home box: also what a voice call sends, and the model. */
const PERSON_CHAT_SEND_FIELDS = Object.freeze([...STAFF_CHAT_SEND_FIELDS, "queueMode", "workContext"]);
const PERSON_PATCH_FIELDS = Object.freeze([...STAFF_PATCH_FIELDS, "model"]);

/** `staffRequest` for a person on a home box. `params[keyParam]` is a key of theirs, on whichever agent. */
function personRequest(state, method, params, keyParam) {
  const agent = keyParam ? agentIdOfKey(params[keyParam].trim()) : state.staffAgent;
  if (params.agentId !== undefined && (typeof params.agentId !== "string" || params.agentId.toLowerCase() !== agent)) {
    return { refuse: "That assistant belongs to someone else on this ClawBox." };
  }
  if (TURN_METHODS.has(method)) {
    if (agent !== state.staffAgent) return { refuse: EARLIER_CHAT_SENTENCE };
    const verdict = method === "chat.send" ? personMessageVerdict(params.message) : { ok: true };
    if (!verdict.ok) return { refuse: personCommandRefusal(verdict.command) };
    if (!state.staffReady()) return { refuse: SETTING_UP_SENTENCE };
  }
  if (method === "commands.list") return { params: { ...params, agentId: state.staffAgent } };
  if (method === "question.resolve" && !state.questions.has(params.id)) return { refuse: EARLIER_CHAT_SENTENCE };
  if (method === "sessions.messages.subscribe" && agent !== state.staffAgent) {
    const { includeApprovals: _, ...read } = params;
    return { params: read };
  }
  if (method !== "chat.send" && method !== "sessions.patch") return { params };
  const out = method === "chat.send" ? { deliver: false } : { key: params.key };
  for (const field of method === "chat.send" ? PERSON_CHAT_SEND_FIELDS : PERSON_PATCH_FIELDS) if (params[field] !== undefined) out[field] = params[field];
  return { params: out };
}

/**
 * What the users' chats sent lately, by conversation: the idempotency keys
 * counted against a user's limits, the ones whose typed reset was run, and the
 * typed resets running now. A chat whose connection dropped sends the message
 * it heard nothing about again under the same key, on a new socket (TASK-3965):
 * it is the same message, counted once, and its /new must not clear what the
 * conversation holds by then. A reset forgets the counted keys, as the gateway
 * does, and so does a deleted conversation. And of its live calls: the verdict
 * on each run, and the halves of questions still `unpaired` (`admitAsked`).
 */
const MAX_SENT_CONVERSATIONS = 200;
const MAX_SENT_KEYS = 100;
/** The line and the run of one question come within seconds of each other; one left alone longer pays for no later question. */
const PAIR_MS = 60_000;
const sentLately = new Map();

function sentIn(sessionKey) {
  let sent = sentLately.get(sessionKey);
  if (!sent) {
    // The oldest goes, but never one whose reset still runs: its page may yet ask for it again.
    const spent = sentLately.size >= MAX_SENT_CONVERSATIONS && [...sentLately].find(([, old]) => old.running.size === 0);
    if (spent) sentLately.delete(spent[0]);
    sent = { counted: new Set(), resets: new Set(), running: new Map(), callRuns: new Map(), unpaired: [] };
    sentLately.set(sessionKey, sent);
  }
  return sent;
}

/** Remember `key`, the oldest forgotten first. */
function remember(keys, key) {
  if (keys.size >= MAX_SENT_KEYS) keys.delete(keys.values().next().value);
  keys.add(key);
}

/** The key a `chat.send` goes by, "" without one — and for one too long to remember whole, which is then a new message each time. */
function sendKeyOf(params) {
  const key = params?.idempotencyKey;
  return typeof key === "string" && key.length <= 128 ? key : "";
}

/** A user's conversation was reset by the message sent under `sendKey`, if one was; `counted` when words followed the command. */
function noteReset(sessionKey, sendKey, counted) {
  const sent = sentIn(sessionKey);
  sent.counted.clear();
  if (!sendKey) return;
  if (counted) sent.counted.add(`reset ${sendKey}`);
  remember(sent.resets, sendKey);
}

/**
 * A question of a live call, counted like a typed message: the refusal past the
 * limit, else null. It is seen twice, in either order: as the finished `line`
 * the page files, and, when the voice hands it to the assistant, as the `run`
 * the gateway starts for it, which no request of the page's asks for. So one is
 * not counted when it completes a counted one of the other kind, each of which
 * is completed once. What the voice answers by itself, or adds to a run that is
 * going, has a line alone; a page that files nothing is held to the limit by its
 * runs.
 */
function admitAsked(state, sent, kind) {
  const now = Date.now();
  sent.unpaired = sent.unpaired.filter((half) => now - half.at < PAIR_MS);
  // Those waiting are all of one kind: one of the other completes the oldest.
  if (sent.unpaired.length > 0 && sent.unpaired[0].kind !== kind) {
    sent.unpaired.shift();
    return null;
  }
  const verdict = state.admitChat();
  if (verdict && verdict.ok === false) {
    sent.unpaired = [];
    return verdict;
  }
  if (sent.unpaired.length >= MAX_SENT_KEYS) sent.unpaired.shift();
  sent.unpaired.push({ kind, at: now });
  return null;
}

/**
 * The gateway has started a run for a question past the limit: it is stopped,
 * this socket's calls in the conversation are closed, and their page is told
 * why in the words a typed message is refused with. Null for any other frame.
 */
function overLimitCallRun(state, frame) {
  const payload = isRecord(frame.payload) ? frame.payload : {};
  const { runId, sessionKey } = payload;
  if (!state.admitChat || frame.event !== "agent" || typeof runId !== "string" || !runId.startsWith(CALL_RUN_PREFIX)) return null;
  if (payload.stream !== "lifecycle" || payload.data?.phase !== "start") return null;
  // One verdict a run, whichever of the user's sockets hears of it first.
  const sent = sentIn(sessionKey);
  if (!sent.callRuns.has(runId)) {
    if (sent.callRuns.size >= MAX_SENT_KEYS) sent.callRuns.delete(sent.callRuns.keys().next().value);
    sent.callRuns.set(runId, admitAsked(state, sent, "run"));
  }
  const verdict = sent.callRuns.get(runId);
  if (!verdict) return null;
  const request = (method, params) => ({ type: "req", id: `relay-${crypto.randomUUID()}`, method, params });
  const toGateway = [request("chat.abort", { sessionKey, runId })];
  const toClient = [];
  for (const [voiceSessionId, key] of state.calls) {
    if (key !== sessionKey) continue;
    toGateway.push(request("talk.client.close", { sessionKey, voiceSessionId }));
    for (const talkEvent of [{ type: "session.error", payload: { message: chatLimitSentence(verdict) } }, { type: "session.closed", payload: {} }]) {
      toClient.push({ type: "event", event: "talk.event", payload: { voiceSessionId, talkEvent } });
    }
  }
  return { toGateway, toClient };
}

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * What to do with one frame from the browser, once the handshake is done:
 * `{ toGateway }` to pass it on, `{ toClient }` to answer it here, `{ reset }`
 * to run a reset of the user's own session on the relay's admin socket,
 * `{ notice }` to answer a bare typed reset that was run already, or `{}` to
 * drop it.
 *
 * A `reset` that came from a typed command carries `chat`, what follows the
 * reset once it has succeeded: `{ send }`, the message after the command as an
 * ordinary `chat.send` for the user's own socket, or `{ notice }`, the bare
 * command's answer (`resetNoticeFrames`).
 */
function filterClientFrame(state, frame) {
  if (!isRecord(frame) || frame.type !== "req" || typeof frame.id !== "string" || typeof frame.method !== "string") {
    return {};
  }
  const { id, method } = frame;
  if (method === "connect") {
    return { toClient: refusalFrame(id, "This connection is already open.") };
  }
  const params = isRecord(frame.params) ? frame.params : {};
  const keyParam = KEYED_METHODS[method];
  // An agent role is the owner's alone, as the chat offers it: no user's
  // chat reaches one, by a key on its agent (read case-blind, as the user's
  // own keys are) or by naming it.
  const roleKey = keyParam && typeof params[keyParam] === "string" && isRoleAgent(agentIdOfKey(params[keyParam].trim().toLowerCase()));
  if (roleKey || (params.agentId !== undefined && (typeof params.agentId !== "string" || isRoleAgent(params.agentId)))) {
    return { toClient: refusalFrame(id, "Agent roles are only for the owner of this ClawBox.") };
  }
  let forwarded = frame;
  if (state.staffAgent && (keyParam || KEYLESS_METHODS.has(method))) {
    if (keyParam && !mayUseKey(state, params[keyParam])) {
      return { toClient: refusalFrame(id, "That conversation belongs to someone else on this ClawBox.") };
    }
    const narrowed = state.person ? personRequest(state, method, params, keyParam) : staffRequest(state, method, params);
    if (narrowed.refuse) return { toClient: refusalFrame(id, narrowed.refuse) };
    forwarded = { type: "req", id, method, params: narrowed.params };
  }
  if (keyParam) {
    if (!mayUseKey(state, params[keyParam])) {
      return { toClient: refusalFrame(id, "That conversation belongs to someone else on this ClawBox.") };
    }
    const sendKey = sendKeyOf(params);
    if (method === "chat.send" && state.admitChat) {
      // Counted against the owner's chat limits for this user, and refused
      // here — before the model is asked — past them. A bare /new or /reset
      // starts no turn of the model's and is never counted.
      const typed = typedResetCommand(params.message);
      const { counted } = sentIn(params.sessionKey);
      // Its reset makes the gateway forget the key, so a typed one is counted apart from a message under the same key.
      const countKey = sendKey && `${typed ? "reset" : "message"} ${sendKey}`;
      if ((!typed || typed.tail) && !(countKey && counted.has(countKey))) {
        const verdict = state.admitChat();
        if (verdict && verdict.ok === false) return { toClient: chatLimitFrame(id, verdict) };
        if (countKey) remember(counted, countKey);
      }
    }
    if (method === "sessions.delete") sentIn(params.key).counted.clear();
    if (method === "sessions.reset") {
      // Only the key and the reason travel: nothing else of the browser's frame
      // reaches a socket that holds operator.admin.
      const resetParams = { key: params.key };
      if (typeof params.reason === "string") resetParams.reason = params.reason.slice(0, 32);
      return { reset: { id, params: resetParams } };
    }
    if (method === "chat.send") {
      // A typed /new or /reset — for a member of staff already judged above,
      // so only their bare /new arrives here, and for a person, with its tail. The same reset, of the same
      // key that just passed the ownership check; the admin socket is given
      // the key and the command's name and nothing else of the message.
      const typed = typedResetCommand(params.message);
      if (typed) {
        const resetParams = { key: params.sessionKey, reason: typed.action };
        if (typed.tail) {
          // The message after the command: what `forwarded` would have sent,
          // without the command, for the user's own socket once the reset is done.
          const send = { type: "req", id, method, params: { ...forwarded.params, message: typed.tail } };
          if (sendKey && sentIn(params.sessionKey).resets.has(sendKey)) {
            state.pending.set(id, method);
            return { toGateway: send };
          }
          return { reset: { id, params: resetParams, chat: { send } } };
        }
        const runId = typeof params.idempotencyKey === "string" && params.idempotencyKey ? params.idempotencyKey.slice(0, 128) : crypto.randomUUID();
        const notice = { runId, sessionKey: params.sessionKey, action: typed.action };
        if (sendKey && sentIn(params.sessionKey).resets.has(sendKey)) return { notice: { id, ...notice } };
        return { reset: { id, params: resetParams, chat: { notice } } };
      }
    }
    if (method === "progressCard.put") {
      // The chat's only write to the card is the trash: a clear of the user's
      // own card, checked against the revision they saw. A note or a plan
      // never travels — what the card says is the agent's to write — and
      // neither does a clear without the revision, which could erase a newer card.
      if (!Number.isInteger(params.expectedRevision) || params.expectedRevision < 1) {
        return { toClient: refusalFrame(id, "A progress card is cleared only against the revision on screen.") };
      }
      state.pending.set(id, method);
      return { toGateway: { type: "req", id, method, params: { sessionKey: params.sessionKey, expectedRevision: params.expectedRevision } } };
    }
    if (method === "progressCard.refresh") {
      // Just the session and the retry key: the refresh carries no prompt of the caller's.
      const refreshParams = { sessionKey: params.sessionKey, idempotencyKey: typeof params.idempotencyKey === "string" ? params.idempotencyKey.slice(0, 128) : "" };
      state.pending.set(id, method);
      return { toGateway: { type: "req", id, method, params: refreshParams } };
    }
    if (method === "talk.client.create") {
      const verdict = state.admitChat?.({ peek: true });
      if (verdict && verdict.ok === false) return { toClient: chatLimitFrame(id, verdict) };
      const callParams = { sessionKey: params.sessionKey, ...LIVE_CALL };
      if (typeof params.voice === "string" && /^[a-z]{1,32}$/.test(params.voice)) callParams.voice = params.voice;
      state.pending.set(id, method);
      state.callsAsked.set(id, params.sessionKey);
      return { toGateway: { type: "req", id, method, params: callParams } };
    }
    if (method === "talk.client.transcript" || method === "talk.client.close") {
      if (state.calls.get(params.voiceSessionId) !== params.sessionKey) {
        return { toClient: refusalFrame(id, "That call belongs to someone else on this ClawBox.") };
      }
      if (method === "talk.client.transcript" && state.admitChat && params.role === "user" && typeof params.text === "string" && params.text.trim()) {
        // Filed again under the same entry it is the same line, as for the gateway.
        const sent = sentIn(params.sessionKey);
        const lineKey = typeof params.entryId === "string" && params.entryId.length <= 128 ? `call ${params.voiceSessionId} ${params.entryId}` : "";
        if (!lineKey || !sent.counted.has(lineKey)) {
          const verdict = admitAsked(state, sent, "line");
          if (verdict) return { toClient: chatLimitFrame(id, verdict) };
          if (lineKey) remember(sent.counted, lineKey);
        }
      }
      const callParams = {};
      for (const field of CALL_FIELDS) if (params[field] !== undefined) callParams[field] = params[field];
      state.pending.set(id, method);
      return { toGateway: { type: "req", id, method, params: callParams } };
    }
  } else if (!KEYLESS_METHODS.has(method)) {
    return { toClient: refusalFrame(id, `"${method}" is not available to this ClawBox user's chat.`) };
  }
  state.pending.set(id, method);
  if (method === "chat.send" && typeof params.sessionKey === "string") {
    // Bounded: a socket that sends on many sessions keeps the latest few.
    if (state.turnStarts.size >= 64) state.turnStarts.delete(state.turnStarts.keys().next().value);
    state.turnStarts.set(params.sessionKey, Date.now());
  }
  return { toGateway: forwarded };
}

/**
 * The files the gateway frame's assistant replies name, for a member of staff
 * only (TASK-2516; scripts/chat-reply-media.js decides what may be recorded):
 * `[{ paths, since, until }]`. A `chat` event's final message (the turn this
 * socket started, or "recent" when it opened mid-turn), a `session.message`
 * of the assistant's, and every assistant message of a `chat.history` answer
 * (each turn's own times — a reply that finished while the member's browser
 * was closed is recorded when their chat loads it). Called BEFORE the frame
 * is filtered, so the request a response answers is still known; only frames
 * about the member's own keys count.
 */
function replyMediaClaims(state, frame) {
  if (!state.staffAgent || !isRecord(frame)) return [];
  if (frame.type === "res" && typeof frame.id === "string") {
    if (!frame.ok || state.pending.get(frame.id) !== "chat.history" || !isRecord(frame.payload)) return [];
    const key = frame.payload.sessionKey;
    if (key !== undefined && !mayUseKey(state, key)) return [];
    return historyClaims(frame.payload.messages);
  }
  if (frame.type !== "event" || (frame.event !== "chat" && frame.event !== "session.message")) return [];
  const payload = isRecord(frame.payload) ? frame.payload : {};
  if (!mayUseKey(state, payload.sessionKey)) return [];
  if (frame.event === "chat" && payload.state !== "final") return [];
  const paths = replyMediaPaths(payload.message);
  if (paths.length === 0) return [];
  return [{ paths, since: state.turnStarts.get(payload.sessionKey) ?? null, until: Date.now() }];
}

/** A `commands.list` answer cut to what a member of staff may send, /new and /reasoning, or to a person's list. */
function staffCommands(state, payload) {
  if (!isRecord(payload) || !Array.isArray(payload.commands)) return { commands: [] };
  const mine = state.person ? isPersonCatalogueCommand : isStaffCatalogueCommand;
  return { ...payload, commands: payload.commands.filter((c) => isRecord(c) && mine(c.name)) };
}

/** The pending questions of a `question.list` answer, cut to this user's sessions. */
function userQuestions(state, payload) {
  if (!isRecord(payload) || !Array.isArray(payload.questions)) return { questions: [] };
  const questions = payload.questions.filter((q) => isRecord(q) && mayAnswerIn(state, q.sessionKey));
  for (const q of questions) if (typeof q.id === "string") state.questions.add(q.id);
  return { ...payload, questions };
}

/** A call the gateway set up: its id is this socket's from now on, and its secret this conversation's. */
function noteCall(state, frame) {
  const sessionKey = state.callsAsked.get(frame.id);
  state.callsAsked.delete(frame.id);
  const { voiceSessionId, clientSecret } = isRecord(frame.payload) ? frame.payload : {};
  if (!frame.ok || typeof voiceSessionId !== "string" || !voiceSessionId) return;
  // Bounded, as the turns are: a socket keeps the latest few.
  if (state.calls.size >= 64) state.calls.delete(state.calls.keys().next().value);
  state.calls.set(voiceSessionId, sessionKey);
  if (typeof clientSecret === "string" && clientSecret) noteCallSecret(clientSecret, sessionKey);
}

/**
 * The hello as a user's chat is given it: the gateway's protocol, server,
 * features and policy, and a snapshot that carries ONLY the session defaults —
 * with the user's own main key. Of `auth` only the names of the granted scopes,
 * which the page reads and nothing here decides by: the rest of it, the device
 * token first, is the relay's credential, not the browser's.
 */
function userHello(state, payload) {
  const hello = isRecord(payload) ? payload : {};
  const snapshot = isRecord(hello.snapshot) ? hello.snapshot : {};
  const defaults = isRecord(snapshot.sessionDefaults) ? snapshot.sessionDefaults : {};
  const gatewayMain = typeof defaults.mainSessionKey === "string" && defaults.mainSessionKey.trim()
    ? defaults.mainSessionKey
    : "main";
  const out = {};
  for (const field of ["type", "protocol", "server", "features", "policy"]) {
    if (field in hello) out[field] = hello[field];
  }
  if (isRecord(hello.auth) && Array.isArray(hello.auth.scopes)) {
    out.auth = { scopes: hello.auth.scopes.filter((scope) => RESET_SCOPES.includes(scope)) };
  }
  out.snapshot = {
    sessionDefaults: {
      ...defaults,
      // A member of staff's main, and a person's, is on their own agent, whatever the gateway's is.
      mainSessionKey: openclawUserMainKey(state.staffAgent ? `agent:${state.staffAgent}:main` : gatewayMain, state.username),
    },
  };
  return out;
}

/** What to do with one frame from the gateway: `{ toClient }`, `{}` to drop it, or `{ overLimit }` with what goes each way instead. */
function filterGatewayFrame(state, frame) {
  if (!isRecord(frame)) return {};
  if (frame.type === "res" && typeof frame.id === "string") {
    if (frame.id === state.connectId) {
      if (frame.ok) {
        state.connected = true;
        return { toClient: { ...frame, payload: userHello(state, frame.payload) } };
      }
      return { toClient: frame };
    }
    const method = state.pending.get(frame.id);
    if (!method) return {};
    state.pending.delete(frame.id);
    if (method === "question.list" && frame.ok) {
      return { toClient: { ...frame, payload: userQuestions(state, frame.payload) } };
    }
    if (method === "commands.list" && frame.ok && state.staffAgent) {
      return { toClient: { ...frame, payload: staffCommands(state, frame.payload) } };
    }
    if (method === "talk.client.create") noteCall(state, frame);
    return { toClient: frame };
  }
  // A type test, written as a refusal: harness-contract reads `.event === "<literal>"`
  // as an event name, so the positive form would claim an event called "string".
  if (frame.type !== "event" || typeof frame.event !== "string") return {};
  if (frame.event === "connect.challenge") return { toClient: frame };
  const payload = isRecord(frame.payload) ? frame.payload : {};
  if (frame.event === "question.resolved") {
    // `{id, status, answers}` and no key: the id is the filter.
    return typeof payload.id === "string" && state.questions.has(payload.id) ? { toClient: frame } : {};
  }
  if (frame.event === "talk.event") return state.calls.has(payload.voiceSessionId) ? { toClient: frame } : {};
  const fields = KEYED_EVENTS[frame.event];
  if (!fields) return {};
  const mayUse = frame.event === "question.requested" || frame.event === "session.approval" ? mayAnswerIn : mayUseKey;
  const mine = fields.some((field) => mayUse(state, payload[field]));
  if (!mine) return {};
  const overLimit = overLimitCallRun(state, frame);
  if (overLimit) return { overLimit };
  if (frame.event === "question.requested" && typeof payload.id === "string") state.questions.add(payload.id);
  return { toClient: frame };
}

// ── The relay's device identity ─────────────────────────────────────────────

/** OpenClaw's normalizeDeviceMetadataForAuth: trim, ASCII-lowercase. */
function normalizeMetadata(value) {
  return typeof value === "string" ? value.trim().replace(/[A-Z]/g, (c) => c.toLowerCase()) : "";
}

/**
 * The relay's Ed25519 identity, minted once into a 0600 file and kept: the
 * gateway pairs the PUBLIC key, so a new key would be a new device.
 */
function loadOrCreateRelayIdentity(file) {
  try {
    const stored = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (typeof stored?.d === "string" && typeof stored?.x === "string") {
      const privateKey = crypto.createPrivateKey({ key: { kty: "OKP", crv: "Ed25519", d: stored.d, x: stored.x }, format: "jwk" });
      return { privateKey, publicKey: stored.x };
    }
  } catch {
    /* mint a fresh one below */
  }
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ d: jwk.d, x: jwk.x }), { mode: 0o600 });
  } catch {
    // Kept for this process only; the next start pairs again (auto-approved on loopback).
  }
  return { privateKey, publicKey: jwk.x };
}

/**
 * The `device` block for the relay's connect — OpenClaw's v3 device-auth
 * payload, exactly as src/lib/gateway-device-identity.ts signs it for the
 * browser — or null when the gateway sent no challenge to sign.
 */
function relayDeviceParams(identity, { nonce, ts, token, scopes }) {
  if (typeof nonce !== "string" || !nonce || typeof ts !== "number" || !Number.isFinite(ts)) return null;
  const deviceId = crypto.createHash("sha256").update(Buffer.from(identity.publicKey, "base64url")).digest("hex");
  const payload = [
    "v3",
    deviceId,
    RELAY_CLIENT.id,
    RELAY_CLIENT.mode,
    "operator",
    scopes.join(","),
    String(ts),
    token,
    nonce,
    normalizeMetadata(RELAY_CLIENT.platform),
    normalizeMetadata(undefined),
  ].join("|");
  const signature = crypto.sign(null, Buffer.from(payload, "utf-8"), identity.privateKey).toString("base64url");
  return { id: deviceId, publicKey: identity.publicKey, signature, signedAt: ts, nonce };
}

/** The relay's own connect request, under the id the browser's connect used. */
function buildRelayConnect(state, clientFrame, { token, identity, scopes: wanted = RELAY_SCOPES }) {
  const clientParams = isRecord(clientFrame.params) ? clientFrame.params : {};
  const scopes = [...wanted];
  const challenge = isRecord(state.challenge) ? state.challenge : {};
  const device = identity ? relayDeviceParams(identity, { nonce: challenge.nonce, ts: challenge.ts, token, scopes }) : null;
  return {
    type: "req",
    id: clientFrame.id,
    method: "connect",
    params: {
      minProtocol: PROTOCOL,
      maxProtocol: PROTOCOL,
      client: {
        id: RELAY_CLIENT.id,
        version: RELAY_CLIENT.version,
        platform: RELAY_CLIENT.platform,
        mode: RELAY_CLIENT.mode,
        instanceId: crypto.randomUUID(),
      },
      role: "operator",
      scopes,
      caps: ["tool-events"],
      auth: { token },
      ...(typeof clientParams.locale === "string" ? { locale: clientParams.locale.slice(0, 32) } : {}),
      ...(device ? { device } : {}),
    },
  };
}

/** Is `username` an admin by production-server.js's config read? Never on an organisation box, whose users are staff. */
function isChatAdmin({ orgMode, admins }, username) {
  return orgMode === false && admins.has(username);
}

/**
 * The agent a user's chat runs on: staff's own on an organisation box, the
 * person's own on a home box. Null for one the owner marked Admin, whose chat
 * has the owner's authority and stays on the owner's agent — and for a name no
 * agent can have, who gets no chat.
 */
function ownAgentId(config, username) {
  if (config.orgMode) return staffAgentId(username);
  return isChatAdmin(config, username) ? null : personAgentId(username);
}

// ── The token ───────────────────────────────────────────────────────────────

/** gateway.auth.token from openclaw.json, as src/lib/gateway-proxy.ts's getGatewayToken reads it. */
function readGatewayToken(configPath) {
  try {
    const token = JSON.parse(fs.readFileSync(configPath, "utf-8"))?.gateway?.auth?.token;
    return typeof token === "string" && token && !/^\$\{.+\}$/.test(token) ? token : "";
  } catch {
    return "";
  }
}

// ── A user's reset ──────────────────────────────────────────────────────────

/**
 * Run one `sessions.reset` on a socket of the relay's own that declares
 * `operator.admin`, and resolve with the gateway's `res` under the browser's
 * request id. The caller has already checked that the key is the user's.
 * Never rejects: a failure is a refusal frame the chat reports as usual.
 */
function runAdminReset({ id, params, connectUpstream, token, identity, timeoutMs = RESET_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let ws;
    let settled = false;
    let timer;
    const state = createRelayState("");
    const connectId = `reset-connect-${crypto.randomUUID()}`;
    const resetId = `reset-${crypto.randomUUID()}`;
    const finish = (frame) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws?.close(); } catch { /* gone */ }
      resolve(frame);
    };
    const fail = () => finish(refusalFrame(id, "The conversation could not be reset. Try again."));
    timer = setTimeout(fail, timeoutMs);
    try {
      ws = connectUpstream();
    } catch {
      fail();
      return;
    }
    ws.on("message", (raw, isBinary) => {
      if (isBinary) return;
      let frame;
      try { frame = JSON.parse(String(raw)); } catch { return; }
      if (!isRecord(frame)) return;
      if (frame.type === "event" && frame.event === "connect.challenge") {
        state.challenge = isRecord(frame.payload) ? frame.payload : null;
        ws.send(JSON.stringify(buildRelayConnect(state, { id: connectId }, { token, identity, scopes: RESET_SCOPES })));
        return;
      }
      if (frame.type !== "res") return;
      if (frame.id === connectId) {
        if (!frame.ok) { fail(); return; }
        ws.send(JSON.stringify({ type: "req", id: resetId, method: "sessions.reset", params }));
        return;
      }
      if (frame.id === resetId) finish({ ...frame, id });
    });
    ws.on("error", fail);
    ws.on("close", fail);
  });
}

// ── One connection ──────────────────────────────────────────────────────────

/** A close code the browser will accept, for one the gateway sent. */
function safeCloseCode(code) {
  return Number.isInteger(code) && ((code >= 3000 && code <= 4999) || [1000, 1001, 1008, 1011].includes(code)) ? code : 1011;
}

const MAX_QUEUED_FRAMES = 64;

// The relay drops the gateway's ticks, so a quiet chat carries no traffic and
// a tunnel in front of the box closes it after about two minutes.
const CLIENT_PING_MS = 30_000;

/**
 * Relay one user's chat socket. `clientWs` is the browser's socket (already
 * upgraded), `connectUpstream()` opens the gateway's.
 */
function relayUserChat({ clientWs, username, connectUpstream, token, identity, staffAgent = null, admin = false, staffReady, admitChat = null, stillCurrent = () => true, recheckMs = CURRENT_RECHECK_MS, onReplyMedia = null, log = () => {} }) {
  const WebSocket = require("ws");
  const state = createRelayState(username, { staffAgent, staffReady, admitChat });
  const queued = [];
  let upstream;
  let pingTimer;
  let closed = false;
  let recheck;
  // One admin reset socket per browser connection at a time: a burst of
  // /new frames must not open a burst of admin sockets on the gateway.
  let resetInFlight = false;

  const sendClient = (frame) => {
    if (clientWs.readyState === WebSocket.OPEN) clientWs.send(JSON.stringify(frame));
  };
  const sendGateway = (frame) => {
    if (upstream && upstream.readyState === WebSocket.OPEN) upstream.send(JSON.stringify(frame));
  };
  const closeBoth = (code, reason) => {
    if (closed) return;
    closed = true;
    clearInterval(pingTimer);
    clearInterval(recheck);
    try { clientWs.close(safeCloseCode(code), typeof reason === "string" ? reason.slice(0, 120) : undefined); } catch { /* gone */ }
    try { upstream?.close(); } catch { /* gone */ }
  };

  if (!token) {
    // No gateway credential on this box (not set up yet, or a SecretRef the
    // web server cannot resolve): the chat reports a closed connection.
    log("no gateway token; closing the user's chat socket");
    closeBoth(1011, "The assistant is not reachable yet.");
    return;
  }

  // The owner turned the organisation switch or this user's admin mark since
  // this socket opened: the hello it was given names the wrong agent, or its
  // scopes are the wrong ones. Closed, the chat reconnects and is handed the
  // right ones. Asked before every frame, and on a timer for a quiet socket.
  const closeIfStale = () => {
    if (stillCurrent()) return false;
    log("the organisation switch, the user's admin mark or their session moved; closing their chat socket");
    closeBoth(1001, "This ClawBox's settings changed. Reconnecting.");
    return true;
  };

  const handleClient = (raw) => {
    let frame;
    try { frame = JSON.parse(String(raw)); } catch { return; }
    if (closeIfStale()) return;
    if (!state.connectId) {
      if (!isRecord(frame) || frame.type !== "req" || frame.method !== "connect" || typeof frame.id !== "string") return;
      state.connectId = frame.id;
      sendGateway(buildRelayConnect(state, frame, { token, identity, scopes: admin === true && !staffAgent ? RESET_SCOPES : RELAY_SCOPES }));
      return;
    }
    if (!state.connected) return;
    const out = filterClientFrame(state, frame);
    if (out.toClient) sendClient(out.toClient);
    if (out.toGateway) sendGateway(out.toGateway);
    if (out.notice) for (const answer of resetNoticeFrames(out.notice.id, out.notice)) sendClient(answer);
    if (out.reset) {
      if (resetInFlight) {
        sendClient(refusalFrame(out.reset.id, "A reset is already running. Try again in a moment."));
        return;
      }
      resetInFlight = true;
      const { id, params, chat } = out.reset;
      const sendKey = chat ? sendKeyOf(frame.params) : "";
      const { running } = sentIn(params.key);
      // The same command, sent again on this socket while the reset it started
      // on the dropped one still runs, waits for that one.
      const reset = running.get(sendKey) ?? runAdminReset({ id, params, connectUpstream, token, identity }).then((res) => {
        running.delete(sendKey);
        if (res.ok) noteReset(params.key, sendKey, !!chat?.send);
        return res;
      });
      if (sendKey) running.set(sendKey, reset);
      reset
        .then((res) => {
          if (closed) return;
          // A `sessions.reset` is answered with the gateway's own answer. So is
          // a typed command whose reset failed: the chat reports the send as
          // failed, and nothing of the message goes out to a session that was
          // not reset.
          if (!chat || !res.ok) {
            sendClient({ ...res, id });
            return;
          }
          if (chat.send) {
            // A new turn, started after the reset's wait: judged again now.
            if (closeIfStale()) return;
            state.pending.set(id, "chat.send");
            sendGateway(chat.send);
            return;
          }
          for (const frame of resetNoticeFrames(id, chat.notice)) sendClient(frame);
        })
        .finally(() => {
          resetInFlight = false;
        });
    }
  };

  clientWs.on("message", (raw, isBinary) => {
    if (isBinary) return;
    if (!upstream || upstream.readyState !== WebSocket.OPEN) {
      if (queued.length < MAX_QUEUED_FRAMES) queued.push(raw);
      return;
    }
    handleClient(raw);
  });
  clientWs.on("close", () => closeBoth(1000));
  clientWs.on("error", () => closeBoth(1011));

  upstream = connectUpstream();
  // Both timers start only once the gateway is dialled, so a failed dial leaves none.
  recheck = setInterval(closeIfStale, recheckMs);
  recheck.unref();
  // Keep-alive only: a missing pong never ends the chat.
  pingTimer = setInterval(() => {
    if (clientWs.readyState === WebSocket.OPEN) clientWs.ping();
  }, CLIENT_PING_MS);
  pingTimer.unref();
  upstream.on("open", () => {
    for (const raw of queued.splice(0)) handleClient(raw);
  });
  upstream.on("message", (raw, isBinary) => {
    if (isBinary) return;
    let frame;
    try { frame = JSON.parse(String(raw)); } catch { return; }
    if (isRecord(frame) && frame.type === "event" && frame.event === "connect.challenge") {
      state.challenge = isRecord(frame.payload) ? frame.payload : null;
    }
    // Recorded before the browser sees the reply, so the download card the
    // reply draws is already the member's when it asks for the file.
    if (typeof onReplyMedia === "function") {
      for (const claim of replyMediaClaims(state, frame)) {
        try {
          onReplyMedia(claim);
        } catch (err) {
          log(`could not record a reply's files: ${err && err.message ? err.message : err}`);
        }
      }
    }
    const out = filterGatewayFrame(state, frame);
    if (out.toClient) sendClient(out.toClient);
    if (out.overLimit) {
      out.overLimit.toGateway.forEach(sendGateway);
      out.overLimit.toClient.forEach(sendClient);
    }
  });
  upstream.on("close", (code, reason) => closeBoth(code, reason ? String(reason) : undefined));
  upstream.on("error", (err) => {
    log(`gateway socket error: ${err && err.message ? err.message : err}`);
    closeBoth(1011);
  });
}

// ── A user's own agent ───────────────────────────────────────────────

/**
 * `staffReady` for production-server.js: is `agentId` configured with the
 * staff policy in openclaw.json right now, AND is the staff guard installed
 * and enabled beside it (its file tools reach past the member's folder
 * without it)? Re-read when the file changes (its mtime), so a roster the
 * owner's switch just wrote is seen on the next turn; an unreadable file is
 * "not ready". A person's agent (home box) asks for its own lists, and for a
 * guard that passed gateway-pre-start.sh's check and is still that very copy
 * (`staffGuardFingerprint`): one with a file missing or broken does not load,
 * or cannot judge, and one an older ClawBox installed has no opinion on a
 * person's calls. `checkout`, recorded beside it, is the folder it keeps shut.
 */
function staffReadyReader(configPath, agentId) {
  const guard = path.join(path.dirname(configPath), "extensions", STAFF_GUARD_PLUGIN_ID, "index.mjs");
  let seen = null;
  let ready = false;
  return () => {
    try {
      // ONE descriptor for the stat and the read, so the mtime remembered is
      // the mtime of the bytes judged (no check-then-use race on the path).
      const fd = fs.openSync(configPath, "r");
      try {
        const mtimeMs = fs.fstatSync(fd).mtimeMs;
        if (seen !== mtimeMs) {
          const config = JSON.parse(fs.readFileSync(fd, "utf-8"));
          seen = mtimeMs;
          ready = staffAgentConfigured(config, agentId) && staffGuardEnabled(config);
        }
      } finally {
        fs.closeSync(fd);
      }
      if (!ready) return false;
      // The guard's own entry point, opened rather than looked for.
      fs.closeSync(fs.openSync(guard, "r"));
      if (!isPersonAgentId(agentId)) return true;
      const dir = path.dirname(guard);
      return fs.readFileSync(path.join(dir, STAFF_GUARD_MARKER), "utf-8") === staffGuardFingerprint(dir)
        && typeof JSON.parse(fs.readFileSync(path.join(dir, "clawbox-paths.json"), "utf-8")).checkout === "string";
    } catch {
      seen = null;
      return false;
    }
  };
}

module.exports = {
  RELAY_SCOPES,
  RESET_SCOPES,
  runAdminReset,
  KEYED_METHODS,
  KEYLESS_METHODS,
  createRelayState,
  typedResetCommand,
  resetNoticeFrames,
  filterClientFrame,
  filterGatewayFrame,
  replyMediaClaims,
  userHello,
  buildRelayConnect,
  isChatAdmin,
  ownAgentId,
  relayDeviceParams,
  loadOrCreateRelayIdentity,
  readGatewayToken,
  relayUserChat,
  staffReadyReader,
};
