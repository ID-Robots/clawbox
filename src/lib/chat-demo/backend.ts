"use client";

import { applyOps, blankDoc, type ClawdleDoc, type ClawdleOp } from "@/lib/clawdle/model";
import type { ReplySuggestion, ReplySuggestionEvent, ReplySuggestionSource } from "@/lib/chat-reply-suggestions";
import type { ChatTabRecord } from "@/lib/chat-tabs";
import { DEMO_MEDIA, demoPicture, demoVoiceClip } from "./media";
import type { DemoHarness } from "./protocol";

/**
 * A ClawBox that is not there.
 *
 * The demo runs the REAL chat components, so what it needs to fake is what they
 * talk to: the OpenClaw gateway's socket, Hermes' streamed turns, and the box's
 * own routes. This class answers all of them inside the page, in the shapes the
 * adapters read, from state a scene sets up. No request leaves the page: a route
 * nobody scripted answers 404 and is listed in `unanswered`.
 */

type Json = Record<string, unknown>;
type Respond = (body: unknown, init?: ResponseInit) => Response;

const json: Respond = (body, init) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" }, ...init });
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
let serial = 0;
export const demoId = (prefix: string) => `${prefix}-${(++serial).toString(36).padStart(4, "0")}`;

/** One transcript row, as the shared history reader and the gateway both can be told it. */
export interface DemoRow {
  role: "user" | "assistant" | "system";
  text: string;
  timestamp: number;
  runId?: string;
  reasoning?: string;
  toolCalls?: { name: string; detail?: string; status?: "ok" | "error" }[];
  model?: string;
  provider?: string;
  images?: string[];
  files?: string[];
  audio?: string[];
  variant?: string;
}

/** How a turn ends well. `media` lines are the harness' own `MEDIA:` directives. */
export interface DemoReply {
  text: string;
  media?: string[];
  reasoning?: string;
  toolCalls?: DemoRow["toolCalls"];
  model?: string;
  provider?: string;
}

export interface DemoFailure {
  message: string;
  detail?: Json;
  /** Hermes' own words for the same failure, where the gateway's do not fit it. */
  hermes?: string;
}

const BOX_KEYS = { openclaw: "agent:main:main", hermes: "desktop" } as const;

const CLAWAI = { id: "clawai", label: "ClawBox AI", model: "deepseek/deepseek-v4-flash", provider: "clawai", available: true, settingsSection: "ai", isLocal: false, thinkingLevels: ["off", "low", "medium", "high"] };
const CLAUDE = { id: "anthropic", label: "Anthropic Claude", model: "anthropic/claude-sonnet-5-5", provider: "anthropic", available: true, settingsSection: "ai", isLocal: false, thinkingLevels: ["off", "low", "medium", "high", "max"] };
const LOCAL = { id: "local", label: "Gemma 4 (on this box)", model: "llamacpp/gemma-4-e2b", provider: "llamacpp", available: true, settingsSection: "localAi", isLocal: true };

/** One turn the owner sent, and the ways the box can answer it. */
export class DemoTurn {
  ended = false;
  private said = "";
  constructor(
    readonly key: string,
    readonly text: string,
    readonly runId: string,
    private readonly box: DemoBox,
    /** Hermes only: the turn's event stream. */
    private readonly stream: ReadableStreamDefaultController<Uint8Array> | null,
  ) {}

  private frame(name: string, payload: Json): void {
    try {
      this.stream?.enqueue(new TextEncoder().encode(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`));
    } catch { /* the page stopped reading */ }
  }

  private agent(stream: string, data: Json): void {
    this.box.event("agent", { runId: this.runId, sessionKey: this.key, stream, data });
  }

  /** The answer so far, whole. */
  say(text: string): void {
    if (this.ended) return;
    if (this.box.harness === "hermes") this.frame("delta", { text: text.startsWith(this.said) ? text.slice(this.said.length) : text });
    else this.box.event("chat", { runId: this.runId, sessionKey: this.key, state: "delta", message: { role: "assistant", content: [{ type: "text", text }] } });
    this.said = text;
  }

  tool(phase: "start" | "result", id: string, name: string, detail?: string, ok = true): void {
    if (this.ended) return;
    if (this.box.harness === "hermes") this.frame("tool", { phase, id, name, ...(detail ? { detail } : {}), ...(phase === "result" ? { status: ok ? "ok" : "error" } : {}) });
    else this.agent("tool", { phase, toolCallId: id, name, args: detail ? { command: detail } : {}, ...(phase === "result" ? { isError: !ok } : {}) });
  }

  /** Hermes' spinner text. The gateway has none: the chat words its own. */
  status(text: string): void {
    if (this.box.harness === "hermes" && !this.ended) this.frame("status", { text });
  }

  compaction(phase: "start" | "end"): void {
    if (this.ended) return;
    if (this.box.harness === "hermes") this.frame("compaction", { phase });
    else this.agent("compaction", { phase });
  }

  clarify(payload: Json): void { this.frame("clarify", payload); }
  clarifyExpire(requestId: string): void { this.frame("clarifyExpire", { requestId }); }

  /** A run's lifecycle note (OpenClaw): a fallback, a retry, what failed. */
  lifecycle(data: Json, stream = "lifecycle"): void { if (this.box.harness === "openclaw") this.agent(stream, data); }

  finish(reply: DemoReply): void {
    if (this.ended) return;
    this.ended = true;
    const media = (reply.media ?? []).map((path) => `MEDIA:${path}`);
    const text = [reply.text, ...media].filter(Boolean).join("\n");
    this.box.record(this.key, { role: "assistant", text, timestamp: Date.now(), runId: this.runId, reasoning: reply.reasoning, toolCalls: reply.toolCalls, model: reply.model, provider: reply.provider });
    if (this.box.harness === "hermes") {
      this.frame("done", { text, sessionId: `demo-${this.key}`, reasoning: reply.reasoning ?? "", toolCalls: reply.toolCalls ?? [], ...(reply.model ? { model: reply.model } : {}), ...(reply.provider ? { provider: reply.provider } : {}) });
      this.close();
      return;
    }
    this.box.event("chat", { runId: this.runId, sessionKey: this.key, state: "final", message: { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() } });
  }

  fail(failure: DemoFailure): void {
    if (this.ended) return;
    this.ended = true;
    if (this.box.harness === "hermes") {
      this.frame("error", { error: failure.hermes ?? failure.message });
      this.close();
      return;
    }
    this.box.event("chat", { runId: this.runId, sessionKey: this.key, state: "error", errorMessage: failure.message, ...(failure.detail ? { errorDetail: failure.detail } : {}) });
  }

  /** Stop, from this page or another. */
  stop(): void {
    if (this.ended) return;
    this.ended = true;
    if (this.said) this.box.record(this.key, { role: "assistant", text: this.said, timestamp: Date.now(), runId: this.runId });
    if (this.box.harness === "hermes") {
      this.box.record(this.key, { role: "system", text: "Stopped.", variant: "stopped", timestamp: Date.now() });
      this.frame("stopped", {});
      this.close();
      return;
    }
    this.box.event("chat", { runId: this.runId, sessionKey: this.key, state: "aborted" });
  }

  private close(): void { try { this.stream?.close(); } catch { /* already gone */ } }
}

export class DemoBox {
  readonly mainKey: string;
  readonly transcripts = new Map<string, DemoRow[]>();
  readonly unanswered: string[] = [];
  readonly turns: DemoTurn[] = [];
  tabs: ChatTabRecord[] = [];
  /** `down`: nothing answers. `starting`: the gateway accepts and refuses. `refused`: it closes the door. */
  door: "open" | "down" | "starting" | "refused" = "open";
  /** How long the gateway takes to pick up, and to hand a conversation over. */
  openDelay = 120;
  /** The box's answer to a turn an Anthropic account refused. */
  swap: Json | null = null;
  /** The gateway's refusals, each to the next request of its kind. */
  refuse: { effort?: string; approval?: string; reset?: string; model?: string; picture?: string } = {};
  /** ClawBox AI signed in on this box. */
  linked = true;
  /** How far a trial box's own setup is. */
  trialClawai: "starting" | "ready" = "ready";
  historyDelay = 0;
  /** The next sends are refused as a gateway still starting. */
  sendRefusals = 0;
  /** The next transcript reads are refused as a box still busy; `Infinity` never answers. */
  historyRefusals = 0;
  trial = false;
  facts: Json = { hasClawaiToken: true, hermesSupportsImages: true, hermesHasVisionRoute: true, hermesStreamsTurns: true, hasClawaiImageRoute: true, hermesAgentDrawsImages: false, hermesSpeaksReplies: true, onboardingArmed: false };
  model: Json;
  hermesModels: Json;
  approvals: Json[] = [];
  questions: Json[] = [];
  progress: Json | null = null;
  runs: Json[] = [];
  teams: Json[] = [];
  starting: Json[] = [];
  mail: Json[] = [];
  mailOutcomes: Json[] = [];
  drafts = new Map<string, { draft: Json; state: string; answers?: Partial<Record<"send" | "keep" | "revise", { status: number; body: Json }>> }>();
  voice = { autoReply: false, autoPlayAll: false, engines: [{ id: "box", configured: true }, { id: "cloud", configured: true }] };
  spoken: { engine: "box" | "cloud"; delay: number; refuse?: string } = { engine: "box", delay: 1800 };
  heard: { text: string; delay: number; status: number; error?: string } = { text: "", delay: 1500, status: 200 };
  upload: { delay: number; refuse?: { status: number; body: Json } } = { delay: 500 };
  sessionTokens = 9_000;
  compact: { delay: number; ok: boolean } = { delay: 2500, ok: true };
  llamaReady = true;
  fallback: Json | null = null;
  canvas: ClawdleDoc | null = null;
  /** Told of every turn as it starts; a scene that takes it answers it. */
  onTurn: ((turn: DemoTurn) => void) | null = null;
  /** Told what the desktop around the chat would do. */
  onHost: ((text: string) => void) | null = null;
  /** Every chat on the page has a line of its own (a tab in its own window does), and hears every event. */
  private sockets = new Set<DemoSocket>();
  private canvasStreams = new Set<DemoEventSource>();

  constructor(readonly harness: DemoHarness) {
    this.mainKey = BOX_KEYS[harness];
    this.model = { activeOptionId: "clawai", activeModel: CLAWAI.model, activeSource: "primary", activeLabel: CLAWAI.label, options: [CLAWAI, CLAUDE, LOCAL], primary: { available: true, label: CLAWAI.label, model: CLAWAI.model }, local: { available: true, label: LOCAL.label, model: LOCAL.model, contextWindow: 32_768 } };
    this.hermesModels = { provider: "clawai", current: "deepseek-v4-flash", reasoning: "medium", providers: [{ id: "clawai", name: "ClawBox AI", authenticated: true }, { id: "anthropic", name: "Anthropic", authenticated: true }, { id: "clawlocal", name: "Local AI", authenticated: true }] };
  }

  private replyListeners = new Set<(event: ReplySuggestionEvent) => void>();
  /** Where a scene's suggested replies come from: the prop both chats take. */
  readonly replies: ReplySuggestionSource = { subscribe: (listener) => { this.replyListeners.add(listener); return () => { this.replyListeners.delete(listener); }; } };

  // ── What scenes do to it ──────────────────────────────────────────────────

  record(key: string, row: DemoRow): void {
    this.transcripts.set(key, [...(this.transcripts.get(key) ?? []), row]);
  }

  /** A conversation that was already there. */
  remember(rows: { role: DemoRow["role"]; text: string; [more: string]: unknown }[], key: string = this.mainKey, minutesAgo = 12): void {
    const from = Date.now() - minutesAgo * 60_000;
    rows.forEach((row, i) => this.record(key, { ...row, timestamp: from + i * 20_000 } as DemoRow));
  }

  suggest(suggestions: ReplySuggestion[], key: string = this.mainKey): void { for (const listener of this.replyListeners) listener({ sessionKey: key, suggestions }); }

  event(name: string, payload: unknown): void { for (const socket of this.sockets) socket.deliver({ type: "event", event: name, payload }); }

  /** A line that landed from somewhere else: the phone, Telegram, an automation. */
  arrive(row: Omit<DemoRow, "timestamp">, key: string = this.mainKey): void {
    this.record(key, { ...row, timestamp: Date.now() });
    this.event("session.message", { sessionKey: key, message: { role: row.role, content: row.text, timestamp: Date.now() } });
  }

  raiseApproval(presentation: Json, extra: Json = {}): string {
    const approval = { id: demoId("approval"), status: "pending", createdAtMs: Date.now(), expiresAtMs: Date.now() + 15 * 60_000, presentation: { allowedDecisions: ["allow-once", "allow-always", "deny"], ...presentation }, ...extra };
    this.approvals.push(approval);
    this.event("session.approval", { sessionKey: this.mainKey, phase: "pending", approval });
    return approval.id as string;
  }

  ask(questions: Json[]): string {
    const record = { id: demoId("question"), sessionKey: this.mainKey, status: "pending", questions, createdAtMs: Date.now(), expiresAtMs: Date.now() + 15 * 60_000 };
    this.questions.push(record);
    this.event("question.requested", record);
    return record.id;
  }

  /** The question is closed from somewhere else: withdrawn, or out of time. */
  closeQuestion(id: string, status: "cancelled" | "expired"): void {
    const question = this.questions.find((q) => q.id === id);
    if (!question) return;
    question.status = status;
    this.event("question.resolved", { ...question });
  }

  setProgress(card: { markdown?: string; steps: { step: string; status: string }[]; minutesOld?: number } | null): void {
    const revision = ((this.progress?.revision as number | undefined) ?? 0) + 1;
    this.progress = card && { sessionKey: this.mainKey, revision, updatedAt: Date.now() - (card.minutesOld ?? 0) * 60_000, markdown: card.markdown ?? "", steps: card.steps };
    this.event("progressCard.changed", { sessionKey: this.mainKey, revision });
  }

  /** The runs list moved: the desktop's own ring, which the cards listen for. */
  ringRuns(): void {
    window.dispatchEvent(new CustomEvent("clawbox:coding-run-started"));
    window.dispatchEvent(new CustomEvent("clawbox:coding-team-changed"));
  }

  draw(ops: ClawdleOp[], actor: "agent" | "owner" = "agent", clientId: string | null = null): unknown[] {
    const said: unknown[] = [];
    if (!this.canvas) return said;
    for (const op of ops) {
      const done = applyOps(this.canvas, [op]);
      if (!done.ok) continue;
      this.canvas = done.doc;
      const applied = done.applied[0];
      for (const stream of this.canvasStreams) stream.deliver("op", { rev: this.canvas.rev, op: applied, actor, clientId });
      said.push(applied);
    }
    return said;
  }

  /** The gateway goes away under an open chat. */
  drop(code = 1012, reason = "service restart"): void { for (const socket of [...this.sockets]) socket.drop(code, reason); }
  hungUp(socket: DemoSocket): void { this.sockets.delete(socket); }

  // ── The gateway's socket ──────────────────────────────────────────────────

  attach(socket: DemoSocket): void {
    this.sockets.add(socket);
    if (this.door === "refused") { setTimeout(() => socket.drop(1008, "Unauthorized: too many attempts, try again shortly"), 300); return; }
    if (this.door === "down") { setTimeout(() => socket.drop(1006, ""), 200); return; }
    setTimeout(() => {
      socket.open();
      setTimeout(() => socket.deliver({ type: "event", event: "connect.challenge", payload: { nonce: "demo", ts: Date.now() } }), 30);
    }, this.openDelay);
  }

  async rpc(socket: DemoSocket, id: string, method: string, params: Json): Promise<void> {
    const ok = (payload: unknown) => socket.deliver({ type: "res", id, ok: true, payload });
    const no = (error: Json) => socket.deliver({ type: "res", id, ok: false, error });
    const starting = { code: "UNAVAILABLE", retryable: true, message: "gateway starting", details: { reason: "startup-sidecars" } };
    await wait(20);
    switch (method) {
      case "connect":
        return this.door === "starting" ? no(starting) : ok({ snapshot: { sessionDefaults: { mainSessionKey: this.mainKey } } });
      case "chat.history": {
        if (this.historyRefusals > 0) { this.historyRefusals -= 1; await wait(250); return no(this.historyRefusals > 0 ? { code: "UNAVAILABLE", retryable: true, message: "chat history is rebuilding; retry shortly" } : { code: "INTERNAL", retryable: false, message: "chat history could not be read" }); }
        if (this.historyDelay > 0) await wait(this.historyDelay);
        const key = String(params.sessionKey ?? this.mainKey);
        return ok({ messages: this.gatewayRows(key), sessionInfo: { hasActiveRun: this.turns.some((t) => t.key === key && !t.ended) }, pendingInputs: [] });
      }
      case "chat.send": {
        if (this.sendRefusals > 0) { this.sendRefusals -= 1; return no(starting); }
        const text = String(params.message ?? "");
        ok({});
        return this.begin(String(params.sessionKey ?? this.mainKey), text, String(params.idempotencyKey ?? demoId("run")), null);
      }
      case "chat.abort": {
        ok({});
        return this.turns.filter((t) => t.key === params.sessionKey && !t.ended).forEach((t) => t.stop());
      }
      case "sessions.messages.subscribe": return ok({ approvalReplay: { sessionKey: params.key, updatedAtMs: Date.now(), approvals: this.approvals.filter((a) => a.status === "pending"), truncated: false } });
      case "question.list": return ok({ questions: this.questions.filter((q) => q.status === "pending") });
      case "approval.resolve": {
        await wait(450);
        if (this.refuse.approval) return no({ code: "NOT_FOUND", message: this.takeRefusal("approval") });
        const approval = this.approvals.find((a) => a.id === params.id);
        if (!approval) return no({ code: "NOT_FOUND", message: "unknown or expired approval id" });
        approval.status = params.decision === "deny" ? "denied" : "allowed";
        approval.decision = params.decision;
        return ok({ applied: true, approval });
      }
      case "question.resolve": {
        await wait(450);
        const question = this.questions.find((q) => q.id === params.id);
        if (!question) return no({ code: "NOT_FOUND", message: "This question is no longer open." });
        question.status = "answered";
        question.answers = params.answers;
        return ok({ id: question.id, status: "answered", answers: params.answers });
      }
      case "progressCard.get": return ok({ card: this.progress });
      case "progressCard.put": this.progress = null; return ok({ ok: true, card: null });
      case "progressCard.refresh": {
        ok({ status: "accepted", revision: this.progress?.revision ?? 0 });
        await wait(1600);
        if (this.progress) { this.progress = { ...this.progress, revision: (this.progress.revision as number) + 1, updatedAt: Date.now() }; this.event("progressCard.changed", { sessionKey: this.mainKey, revision: this.progress.revision }); }
        return;
      }
      case "sessions.describe": return ok({ session: { totalTokens: this.sessionTokens } });
      case "sessions.compact": {
        await wait(this.compact.delay);
        const before = this.sessionTokens;
        if (this.compact.ok) this.sessionTokens = 6_000;
        return ok(this.compact.ok ? { ok: true, compacted: true, result: { tokensBefore: before, tokensAfter: 6_000 } } : { ok: true, compacted: false });
      }
      case "sessions.patch": return this.refuse.effort && params.thinkingLevel ? no({ code: "INVALID_REQUEST", message: this.takeRefusal("effort") }) : ok({});
      case "sessions.reset": case "sessions.delete": if (this.refuse.reset) { await wait(400); return no({ code: "UNAVAILABLE", message: this.takeRefusal("reset") }); } this.transcripts.delete(String(params.key)); return ok({});
      case "commands.list": return ok({ commands: DEMO_COMMANDS });
      default: return ok({});
    }
  }

  /** The stored transcript, in the gateway's own shape. */
  private gatewayRows(key: string): Json[] {
    return (this.transcripts.get(key) ?? []).filter((row) => row.role !== "system").map((row) => ({
      role: row.role, timestamp: row.timestamp, content: [{ type: "text", text: row.text }], ...(row.runId ? { __openclaw: { runId: row.runId } } : {}),
    }));
  }

  private begin(key: string, text: string, runId: string, stream: ReadableStreamDefaultController<Uint8Array> | null): void {
    this.record(key, { role: "user", text, timestamp: Date.now() });
    const turn = new DemoTurn(key, text, runId, this, stream);
    this.turns.push(turn);
    this.onTurn?.(turn);
  }

  // ── The box's routes ──────────────────────────────────────────────────────

  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, window.location.href);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? safeParse(init.body) : {};
    const aborted = new Promise<never>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true }));
    aborted.catch(() => undefined);
    return Promise.race([this.answer(url, method, body, init), aborted]);
  }

  private async answer(url: URL, method: string, body: Json, init?: RequestInit): Promise<Response> {
    const path = url.pathname;
    await wait(15);
    switch (path) {
      case "/setup-api/users/me": return json({ username: "owner", isOwner: true, multiUser: false, openclawShared: false, orgMode: false, trial: this.trial });
      case "/setup-api/preferences": return json({ ui_language: document.documentElement.dataset.demoLocale ?? "en" });
      case "/setup-api/harness/active": return json({ active: this.harness, edition: this.harness, activeKnown: true });
      case "/setup-api/chat/capabilities": return json({ facts: this.facts });
      case "/setup-api/gateway/ws-config": return json({ token: "demo", wsUrl: "ws://demo.invalid/gateway" });
      case "/setup-api/kv": return url.searchParams.has("key") ? json({ key: url.searchParams.get("key"), value: null }) : json({});
      case "/setup-api/chat/spoken-history": return json({ items: [] });
      case "/setup-api/chat/tabs": {
        if (method === "POST") {
          for (const tab of (body.upsert as ChatTabRecord[] | undefined) ?? []) if (!this.tabs.some((t) => t.key === tab.key)) this.tabs.push(tab); else this.tabs = this.tabs.map((t) => (t.key === tab.key ? { ...t, ...tab } : t));
          const closed = ((body.close as unknown[] | undefined) ?? []).map((c) => (typeof c === "string" ? c : (c as { key?: string })?.key));
          this.tabs = this.tabs.filter((t) => !closed.includes(t.key));
        }
        return json({ tabs: this.tabs, active: null });
      }
      case "/setup-api/chat/model": {
        if (method === "POST" && this.refuse.model) { await wait(500); return json({ error: this.takeRefusal("model") }, { status: 409, headers: { "content-type": "application/json" } }); }
        if (method === "POST") {
          const option = (this.model.options as (typeof CLAWAI)[]).find((o) => o.model === body.model || o.provider === body.provider);
          if (option) this.model = { ...this.model, activeOptionId: option.id, activeModel: body.model ?? option.model, activeSource: option.isLocal ? "local" : "primary", activeLabel: option.label };
          await wait(500);
        }
        return json(this.model);
      }
      case "/setup-api/hermes/models": {
        const provider = url.searchParams.get("provider");
        return json(provider ? { provider, current: this.hermesModels.current, models: HERMES_MODELS[provider] ?? [], stale: false } : this.hermesModels);
      }
      case "/setup-api/ai-models/catalog": return json({ provider: url.searchParams.get("provider"), models: [{ id: "claude-opus-5-5", label: "Opus 5.5", hint: "Most capable" }, { id: "claude-sonnet-5-5", label: "Sonnet 5.5", hint: "Fast and strong" }, { id: "claude-haiku-5", label: "Haiku 5", hint: "Quickest" }], allowCustom: true, fallback: false });
      case "/setup-api/anthropic/failure": await wait(600); return json(this.swap ?? { handled: false });
      case "/setup-api/ai-models/model-fallback": await wait(700); return json(this.fallback ?? { handled: false });
      case "/setup-api/ai-models/status": return json({ connected: this.linked, provider: this.linked ? "clawai" : null, clawaiConfigured: this.linked });
      case "/setup-api/ai-models/usage": return json({ usage: null });
      case "/setup-api/portal/status": return json({ tunnel: { running: false } });
      case "/setup-api/tts": return json(this.voice);
      case "/setup-api/tts/warm": return json({ ok: true });
      case "/setup-api/tts/speak": {
        await wait(this.spoken.delay);
        if (this.spoken.refuse) return json({ code: this.spoken.refuse }, { status: 503, headers: { "content-type": "application/json" } });
        return new Response(demoVoiceClip(), { headers: { "content-type": "audio/wav", "X-ClawBox-Voice-Engine": this.spoken.engine } });
      }
      case "/setup-api/chat/transcribe": await wait(this.heard.delay); return json(this.heard.status === 200 ? { text: this.heard.text } : { ...(this.heard.error ? { error: this.heard.error } : {}) }, { status: this.heard.status, headers: { "content-type": "application/json" } });
      case "/setup-api/chat/attachments": return this.stage(init);
      case "/setup-api/chat/history": {
        if (method === "DELETE") { this.transcripts.delete(url.searchParams.get("sessionKey") ?? this.mainKey); return json({ ok: true }); }
        if (this.historyRefusals > 0) { this.historyRefusals -= 1; await wait(250); return json({ error: "busy", code: "UNAVAILABLE", retryable: true }, { status: 503, headers: { "content-type": "application/json" } }); }
        const key = url.searchParams.get("sessionKey") ?? this.mainKey;
        return json({ messages: (this.transcripts.get(key) ?? []).map(hermesRow), sessionId: `demo-${key}` });
      }
      case "/setup-api/hermes/chat": return this.hermesTurn(url, method, body, init);
      case "/setup-api/hermes/chat/clarify": await wait(400); this.onClarify?.(String(body.questionId ?? ""), String(body.answer ?? "")); return json({ ok: true });
      case "/setup-api/hermes/commands": return json({ available: true, commands: DEMO_COMMANDS.map((c) => ({ id: `/${c.name}`, usage: `/${c.name}`, description: c.description, acceptsArgs: c.acceptsArgs, source: "harness" })) });
      case "/setup-api/hermes/session-size": return json({ tokens: this.sessionTokens, window: 32_768, limit: 24_576 });
      case "/setup-api/hermes/compress": await wait(this.compact.delay); this.sessionTokens = 6_000; return json({ compressed: true, tokensBefore: 98_000, tokensAfter: 6_000 });
      case "/setup-api/chat/images": await wait(3500); this.record(String(body.sessionKey ?? this.mainKey), { role: "user", text: String(body.prompt ?? ""), timestamp: Date.now() }); if (!this.refuse.picture) this.record(String(body.sessionKey ?? this.mainKey), { role: "assistant", text: `MEDIA:${DEMO_MEDIA}/harbour.png`, timestamp: Date.now() + 1 }); if (this.refuse.picture) return json({ error: this.takeRefusal("picture") }, { status: 422, headers: { "content-type": "application/json" } }); return json({ media: [`/setup-api/chat/media?path=${encodeURIComponent(`${DEMO_MEDIA}/harbour.png`)}`] });
      case "/setup-api/llamacpp/status": return json({ running: this.llamaReady });
      case "/setup-api/coding-agent/runs": return json({ runs: this.runs, starting: this.starting });
      case "/setup-api/coding-agent/team": return json({ teams: this.teams });
      case "/setup-api/coding-agent/status": return json({ enabled: true, ready: true });
      case "/setup-api/coding-agent/pause": case "/setup-api/coding-agent/resume": {
        await wait(500);
        const run = this.runs.find((r) => r.id === body.runId);
        if (run) run.status = path.endsWith("pause") ? "paused" : "running";
        return json({ ok: true });
      }
      case "/setup-api/email/pending": return this.mailbox(method, body);
      case "/setup-api/email/messages": await wait(500); return json({ message: DEMO_MESSAGE });
      case "/setup-api/email/draft-approval/card": return this.draftCard(body);
      case "/setup-api/email/draft-approval/decide": return this.draftDecision(body);
      case "/setup-api/clawdle": return json({ canvases: this.canvas ? [{ id: this.canvas.id, title: this.canvas.title, presented: { surface: "chat", ts: this.canvasSince } }] : [] });
      case "/setup-api/chat/media": return new Response(null, { headers: { "content-length": "248311" } });
      case "/setup-api/trial": return json({ trial: this.trial, clawai: this.trialClawai });
    }
    if (this.canvas && method === "POST" && path === `/setup-api/clawdle/${this.canvas.id}/ops`) {
      const applied = this.draw(body.ops as ClawdleOp[], "owner", String(body.clientId ?? ""));
      return json({ rev: this.canvas.rev, applied, canUndo: false, canRedo: false });
    }
    if (this.canvas && path.startsWith(`/setup-api/clawdle/${this.canvas.id}`)) return json({ doc: this.canvas, canUndo: false, canRedo: false });
    this.unanswered.push(`${method} ${path}`);
    return json({ error: "not on the demo" }, { status: 404, headers: { "content-type": "application/json" } });
  }

  private takeRefusal(kind: keyof DemoBox["refuse"]): string { const said = this.refuse[kind] ?? ""; delete this.refuse[kind]; return said; }

  onClarify: ((questionId: string, answer: string) => void) | null = null;
  canvasSince = Date.now();

  private hermesTurn(url: URL, method: string, body: Json, init?: RequestInit): Response {
    const key = String(body.sessionKey ?? url.searchParams.get("sessionKey") ?? this.mainKey);
    const running = this.turns.filter((t) => t.key === key && !t.ended);
    if (method === "DELETE") { running.forEach((t) => t.stop()); return json({ ok: true }); }
    if (method === "GET") return new Response(null, { status: 204 });
    const files = [...((body.imagePaths as string[] | undefined) ?? []), ...((body.documentPaths as string[] | undefined) ?? [])];
    const text = [...files.map((f) => `[Attached file: ${f}]`), String(body.message ?? body.text ?? "")].filter(Boolean).join("\n");
    const stream = new ReadableStream<Uint8Array>({ start: (controller) => this.begin(key, text, demoId("run"), controller) });
    void init;
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  }

  private async stage(init?: RequestInit): Promise<Response> {
    const form = init?.body instanceof FormData ? init.body : new FormData();
    const file = form.get("file");
    const name = file instanceof File ? file.name : "file";
    await wait(this.upload.delay);
    if (this.upload.refuse) return json(this.upload.refuse.body, { status: this.upload.refuse.status, headers: { "content-type": "application/json" } });
    const relative = form.get("relativePath");
    return json({ path: `${DEMO_MEDIA}/${name}`, name, ...(typeof relative === "string" ? { root: `${DEMO_MEDIA}/${relative.split("/")[0]}` } : {}) });
  }

  private async mailbox(method: string, body: Json): Promise<Response> {
    if (method === "GET") return json({ pending: this.mail, outcomes: this.mailOutcomes });
    await wait(900);
    const ids = ((body.drafts as { id?: string }[] | undefined) ?? []).map((draft) => String(draft.id));
    const send = body.action === "approve_batch";
    this.mail = this.mail.filter((m) => !ids.includes(String(m.id)));
    return json({ ok: true, results: ids.map((id) => ({ id, ok: true, ...(send ? {} : { kind: "rejected" }) })), outcomes: ids.map((id) => ({ id, kind: send ? "sent" : "rejected", at: Date.now() })), pending: this.mail });
  }

  private async draftCard(body: Json): Promise<Response> {
    await wait(350);
    const entry = this.drafts.get(String(body.draftId));
    if (!entry) return json({ kind: "gone" }, { status: 410, headers: { "content-type": "application/json" } });
    if (body.reopen) entry.state = "open";
    return json({ state: entry.state, draft: entry.draft, token: `demo:${String(body.draftId)}`, ...(entry.state === "uncertain" ? { uncertainty: 1 } : {}) });
  }

  private async draftDecision(body: Json): Promise<Response> {
    await wait(900);
    const id = String(body.token).split(":")[1];
    const entry = this.drafts.get(id);
    const action = body.action as "send" | "keep" | "revise";
    const scripted = entry?.answers?.[action];
    if (scripted) return json(scripted.body, { status: scripted.status, headers: { "content-type": "application/json" } });
    const state = { send: "sent", keep: "kept", revise: "revised" }[action];
    if (entry) entry.state = state;
    return json({ state, recorded: true });
  }

  watchCanvas(stream: DemoEventSource): void {
    this.canvasStreams.add(stream);
    setTimeout(() => { if (this.canvas) stream.deliver("doc", { doc: this.canvas, canUndo: false, canRedo: false }); }, 40);
  }
  unwatchCanvas(stream: DemoEventSource): void { this.canvasStreams.delete(stream); }
  openCanvas(id: string, title: string): void { this.canvas = blankDoc(id, { title, width: 960, height: 420 }); this.canvasSince = Date.now(); }
}

function safeParse(text: string): Json {
  try { const value: unknown = JSON.parse(text); return value && typeof value === "object" ? (value as Json) : {}; } catch { return {}; }
}

/** A stored row as Hermes' transcript route answers it: directives already lifted. */
function hermesRow(row: DemoRow): Json {
  const media = [...row.text.matchAll(/^MEDIA:(.+)$/gm)].map((m) => m[1]);
  const ref = (path: string) => `/setup-api/chat/media?path=${encodeURIComponent(path)}`;
  const pictures = media.filter((m) => /\.(?:png|jpe?g|webp)$/.test(m)).map(ref);
  const files = media.filter((m) => !/\.(?:png|jpe?g|webp|wav|mp3)$/.test(m)).map(ref);
  const attached = [...row.text.matchAll(/^\[Attached file: ([^\]]+)\]$/gm)].map((m) => m[1]).filter((m) => /\.(?:png|jpe?g|webp)$/.test(m)).map(ref);
  return { ...row, text: row.text.replace(/^(?:MEDIA:.+|\[Attached file: [^\]]+\.(?:png|jpe?g|webp)\])$\n?/gm, "").replace(/^\[Attached file: (?:[^\]]*\/)?([^\]/]+)\]$/gm, "📎 $1").trim(), images: [...pictures, ...attached, ...(row.images ?? [])], ...(files.length ? { files } : {}) };
}

const DEMO_COMMANDS = [
  { name: "new", description: "Start a fresh conversation", acceptsArgs: true, scope: "text" },
  { name: "model", description: "Show or change the model this conversation uses", acceptsArgs: true, scope: "text", args: [{ name: "model" }] },
  { name: "compact", description: "Summarise the conversation so far to free up room", acceptsArgs: true, scope: "text" },
  { name: "status", description: "What the assistant is running, and on which model", acceptsArgs: false, scope: "text" },
  { name: "skills", description: "List the skills this assistant has", acceptsArgs: false, scope: "text" },
  { name: "help", description: "Every command, with what it does", acceptsArgs: false, scope: "text" },
];

const HERMES_MODELS: Record<string, Json[]> = {
  anthropic: [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }, { id: "claude-haiku-5" }],
  clawai: [{ id: "deepseek-v4-flash" }],
  clawlocal: [{ id: "gemma-4-e2b" }],
};

const DEMO_MESSAGE = {
  uid: 4471, from: { name: "Mara Lindqvist", address: "mara@northlight.example" }, to: [{ name: "", address: "owner@studio.example" }], cc: [],
  subject: "Venue options for the spring workshop", date: "Mon, 21 Dec 2026 16:12", unread: true, format: "html", blockedImages: 1, truncated: false,
  attachments: [{ filename: "floor-plan.pdf", size: 184_320, contentType: "application/pdf" }],
  body: [
    { type: "element", tag: "p", children: [{ type: "text", text: "Hi," }] },
    { type: "element", tag: "p", children: [{ type: "text", text: "Two rooms are still free on 14 March. The river room seats 40 and has the projector; the loft seats 28 but is half the price." }] },
    { type: "element", tag: "ul", children: [{ type: "element", tag: "li", children: [{ type: "text", text: "River room: 620 for the day, coffee included" }] }, { type: "element", tag: "li", children: [{ type: "text", text: "Loft: 310, bring your own" }] }] },
    { type: "element", tag: "p", children: [{ type: "text", text: "Could you tell me by Friday? I can hold both until then." }] },
    { type: "image", alt: "Northlight logo", src: null, remoteHost: "img.northlight.example" },
    { type: "element", tag: "p", children: [{ type: "text", text: "Mara" }] },
  ],
};

// ── The browser parts the chat uses ─────────────────────────────────────────

let box: DemoBox | null = null;

export class DemoSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = DemoSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  constructor(readonly url: string) { box?.attach(this); }
  open(): void { if (this.readyState !== DemoSocket.CONNECTING) return; this.readyState = DemoSocket.OPEN; this.onopen?.(new Event("open")); }
  deliver(data: unknown): void { if (this.readyState === DemoSocket.OPEN) this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) })); }
  send(raw: string): void {
    const frame = safeParse(raw);
    if (frame.type === "req") void box?.rpc(this, String(frame.id), String(frame.method), (frame.params as Json | undefined) ?? {});
  }
  drop(code: number, reason: string): void { if (this.readyState === DemoSocket.CLOSED) return; this.readyState = DemoSocket.CLOSED; box?.hungUp(this); this.onclose?.(new CloseEvent("close", { code, reason })); }
  close(): void { this.drop(1000, ""); }
}

export class DemoEventSource {
  readyState = 1;
  onopen: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  private heard = new Map<string, Set<(e: MessageEvent) => void>>();
  constructor(readonly url: string) { box?.watchCanvas(this); setTimeout(() => this.onopen?.(new Event("open")), 10); }
  addEventListener(name: string, cb: (e: MessageEvent) => void): void { this.heard.set(name, (this.heard.get(name) ?? new Set()).add(cb)); }
  removeEventListener(name: string, cb: (e: MessageEvent) => void): void { this.heard.get(name)?.delete(cb); }
  deliver(name: string, data: unknown): void { for (const cb of this.heard.get(name) ?? []) cb(new MessageEvent(name, { data: JSON.stringify(data) })); }
  close(): void { this.readyState = 2; box?.unwatchCanvas(this); }
}

class DemoRecorder {
  static isTypeSupported(): boolean { return true; }
  state = "inactive"; mimeType = "audio/webm";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  start(): void { this.state = "recording"; }
  stop(): void { if (this.state === "inactive") return; this.state = "inactive"; setTimeout(() => { this.ondataavailable?.({ data: new Blob(["demo"], { type: "audio/webm" }) }); this.onstop?.(); }, 20); }
}

/** Set by a scene: the owner's answer to the browser's own prompts. */
export const demoBrowser = { microphone: "granted" as "granted" | "denied" | "absent", autoplay: true };

function memoryStorage(): Storage {
  const kept = new Map<string, string>();
  return {
    get length() { return kept.size; },
    clear: () => kept.clear(),
    getItem: (key) => kept.get(key) ?? null,
    key: (i) => [...kept.keys()][i] ?? null,
    removeItem: (key) => { kept.delete(key); },
    setItem: (key, value) => { kept.set(key, String(value)); },
  };
}

/**
 * Stand the fake box in for the real one, in THIS document only — the stage is a
 * frame of its own. Before any chat component mounts: they read storage and open
 * sockets as they do.
 */
export function installDemoBox(next: DemoBox): void {
  box = next;
  const real = window.fetch.bind(window);
  const define = (name: string, value: unknown) => Object.defineProperty(window, name, { configurable: true, writable: true, value });
  define("localStorage", memoryStorage());
  define("WebSocket", DemoSocket);
  define("EventSource", DemoEventSource);
  define("MediaRecorder", DemoRecorder);
  define("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const address = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (/^(?:blob:|data:)/.test(address) || new URL(address, window.location.href).pathname.startsWith("/_next/")) return real(input, init);
    return next.fetch(input, init);
  });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    get: () => demoBrowser.microphone === "absent" ? undefined : {
      getUserMedia: async () => {
        await wait(500);
        if (demoBrowser.microphone === "denied") throw new DOMException("Permission denied", "NotAllowedError");
        return { getTracks: () => [{ stop: () => undefined }] };
      },
    },
  });
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function demoPlay(this: HTMLMediaElement) {
    return demoBrowser.autoplay ? play.call(this) : Promise.reject(new DOMException("play() needs a gesture", "NotAllowedError"));
  };
  // Pictures are asked for by the browser itself, past `fetch`: their address is
  // swapped for the drawing as the element is given it.
  const setAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function demoSetAttribute(this: Element, name: string, value: string) {
    setAttribute.call(this, name, name === "src" && this instanceof HTMLImageElement ? demoPicture(value) ?? value : value);
  };
  const picture = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  if (picture?.set) Object.defineProperty(HTMLImageElement.prototype, "src", { ...picture, set(this: HTMLImageElement, value: string) { picture.set?.call(this, demoPicture(String(value)) ?? value); } });
  Object.defineProperty(window, "isSecureContext", { configurable: true, get: () => demoBrowser.microphone !== "absent" });
  // What the desktop around the chat would do, said instead of done.
  const said: Record<string, string> = {
    "clawbox:open-terminal": "Terminal opens with this command at its prompt",
    "clawbox:open-app": "An app window opens beside the chat",
    "clawbox:open-settings-section": "Settings opens on this section",
    "clawbox:open-coding-run": "The run opens in the Coding Agent",
    "clawbox:open-coding-team": "The team opens in the Coding Agent",
  };
  for (const [name, text] of Object.entries(said)) window.addEventListener(name, () => next.onHost?.(text));
}
