/**
 * A Coding Agent decision button's tap inside the two harnesses.
 *
 * Three copies of one shape — `looksLikeDecisionTap` on the device
 * (src/lib/coding-decision-notify.ts), the OpenClaw hook's copy
 * (decision-commands.mjs), the Hermes handler's `looks_like_decision_tap`
 * (decision_commands.py) — must agree, or a tap one edition hands to ClawBox
 * reaches the model on the other. Then what each hook does with a match: it
 * hands the presser to ClawBox, and it FAILS CLOSED — a tap in the button's
 * namespace is never a message for the model.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import {
  DECISION_BUTTON_PREFIX,
  decisionButtonData,
  looksLikeDecisionTap,
  parseDecisionTap,
} from "@/lib/coding-decision-notify";
import { parseUpdateChatCommand } from "@/lib/update-notice";
import {
  DECISION_BUTTON_PREFIX as OPENCLAW_PREFIX,
  OTHER_CHANNEL_TEXT,
  UNAVAILABLE_TEXT,
  looksLikeDecisionTap as openclawLooksLikeDecisionTap,
  onDecisionTap,
} from "../../../scripts/openclaw-plugins/clawbox-email-directives/decision-commands.mjs";
import { onInboundBeforeDispatch } from "../../../scripts/openclaw-plugins/clawbox-email-directives/index.mjs";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REPO = path.resolve(__dirname, "../../..");
const PLUGINS_ROOT = path.join(REPO, "scripts/hermes-plugins");
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
const py3 = hasPython3 ? describe : describe.skip;

function py<T>(body: string, input: unknown = null): T {
  const program = [
    "import json, sys",
    "sys.path.insert(0, sys.argv[1])",
    "stdin = json.loads(sys.stdin.read() or 'null')",
    body,
  ].join("\n");
  return JSON.parse(execFileSync("python3", ["-c", program, PLUGINS_ROOT], { input: JSON.stringify(input), encoding: "utf-8" }));
}

const BOM = String.fromCharCode(0xfeff);
/** U+3000: whitespace to both trims. U+001C and U+0085 below are whitespace to Python's alone. */
const IDEOGRAPHIC_SPACE = String.fromCharCode(0x3000);
const ID = "dec-abcd1234";
/** An entry's tap secret, as newDecisionTapSecret draws one: 24 base64url characters. */
const SECRET = "AbCdEfGhIjKlMnOp_-0123Yz";
const SAMPLES = [
  `clawbox-decision:${ID}:0`, `callback_data: clawbox-decision:${ID}:1`, ` clawbox-decision:${ID}:5 `,
  `${BOM}clawbox-decision:${ID}:0`, `clawbox-decision:${ID}:0\n`, `clawbox-decision:${ID}:0${IDEOGRAPHIC_SPACE}`,
  "clawbox-decision:", "clawbox-decision:../../etc", "callback_data: clawbox-decision:dec-ZZZ:x",
  `clawbox-decision:${ID}:0 and more`, `please clawbox-decision:${ID}:0`, `Clawbox-decision:${ID}:0`,
  `callback_data:clawbox-decision:${ID}:0`, `clawbox-decision:${"x".repeat(65)}`, `clawbox-decision:${ID}:é`,
  `\u001cclawbox-decision:${ID}:0`, `clawbox-decision:${ID}:0\u0085`,
  "clawbox-update", "callback_data: clawbox-update", "/update", "send AB2CD", "", "merge it",
];

describe("the shape, in three languages", () => {
  it("names the same prefix everywhere", () => {
    expect(OPENCLAW_PREFIX).toBe(DECISION_BUTTON_PREFIX);
    expect(DECISION_BUTTON_PREFIX).toBe("clawbox-decision:");
  });

  it("OpenClaw's hook matches exactly what the device claims", () => {
    for (const s of SAMPLES) expect(openclawLooksLikeDecisionTap(s), JSON.stringify(s)).toBe(looksLikeDecisionTap(s));
  });

  it("a button the box sends parses back to its entry and choice, and is in the namespace on both sides", () => {
    for (const index of [0, 1, 5]) {
      const data = decisionButtonData(ID, index, SECRET);
      expect(parseDecisionTap(data)).toEqual({ id: ID, index, secret: SECRET });
      expect(parseDecisionTap(`callback_data: ${data}`)).toEqual({ id: ID, index, secret: SECRET });
      expect(looksLikeDecisionTap(data)).toBe(true);
      expect(Buffer.byteLength(data)).toBeLessThan(64);
    }
    // Claimed is wider than valid: a tap that does not parse is still never the model's.
    expect(looksLikeDecisionTap("clawbox-decision:../../etc")).toBe(true);
    expect(parseDecisionTap("clawbox-decision:../../etc")).toBeNull();
    // A tap without the entry's secret — the shape before it, or one a caller
    // made up — is claimed and names nothing.
    expect(looksLikeDecisionTap(`clawbox-decision:${ID}:1`)).toBe(true);
    expect(parseDecisionTap(`clawbox-decision:${ID}:1`)).toBeNull();
  });

  it("is clear of every prefix either harness routes itself, and of the Update button", () => {
    const data = decisionButtonData(ID, 0, SECRET);
    for (const own of ["tga1:", "tgcmd:", "tgcb1:", "mdl1~", "/", "mp:", "cp:", "ea:", "update_prompt:"]) {
      expect(data.startsWith(own), own).toBe(false);
      expect(looksLikeDecisionTap(`${own}x`), own).toBe(false);
    }
    expect(parseUpdateChatCommand(data)).toBeNull();
    expect(parseUpdateChatCommand(`callback_data: ${data}`)).toBeNull();
    expect(looksLikeDecisionTap("clawbox-update")).toBe(false);
  });

  py3("Hermes", () => {
    it("Hermes' handler matches exactly what the device claims", () => {
      const verdicts = py<boolean[]>(
        "from clawbox_email_directives import decision_commands as d\n"
          + "print(json.dumps([d.looks_like_decision_tap(s) for s in stdin]))",
        SAMPLES,
      );
      expect(verdicts).toEqual(SAMPLES.map((s) => looksLikeDecisionTap(s)));
    });

    it("names the same prefix, and its handler's scope takes the box's buttons and none of Hermes' own", () => {
      const out = py<{ prefix: string; matches: boolean[] }>(
        "import re\nfrom clawbox_email_directives import decision_commands as d\n"
          + "print(json.dumps({'prefix': d.DECISION_BUTTON_PREFIX, 'matches': [re.match(d.CALLBACK_PATTERN, s) is not None for s in stdin]}))",
        [decisionButtonData(ID, 0, SECRET), decisionButtonData(ID, 5, SECRET), "mp:openai", "cp:x", "ea:1", "update_prompt:y", "clawbox-update"],
      );
      expect(out).toEqual({ prefix: DECISION_BUTTON_PREFIX, matches: [true, true, false, false, false, false, false] });
    });
  });
});

describe("OpenClaw — before_dispatch", () => {
  const savedToken = process.env.CLAWBOX_MCP_TOKEN;
  afterEach(() => {
    vi.unstubAllGlobals();
    if (savedToken === undefined) delete process.env.CLAWBOX_MCP_TOKEN;
    else process.env.CLAWBOX_MCP_TOKEN = savedToken;
  });

  function answering(status: number, body: unknown) {
    const calls: { url: string; body: unknown; auth: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)), auth: String((init.headers as Record<string, string>).authorization) });
      return new Response(JSON.stringify(body), { status });
    }));
    return calls;
  }

  const TAP = `callback_data: clawbox-decision:${ID}:0:${SECRET}`;

  it("asks nothing about ordinary conversation", async () => {
    const calls = answering(200, { handled: true });
    expect(await onDecisionTap({ content: "merge it" }, { senderId: "6001", channelId: "telegram" })).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("hands ClawBox the tap with the presser, the surface, the harness and whether it was a group, and claims it", async () => {
    process.env.CLAWBOX_MCP_TOKEN = "t".repeat(32);
    const calls = answering(200, { handled: true, outcome: "answer" });
    expect(await onDecisionTap({ content: TAP, isGroup: false }, { senderId: "6001", channelId: "telegram" })).toEqual({ handled: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://127.0.0.1:80/setup-api/coding-agent/decisions/chat-answer");
    expect(calls[0].auth).toBe(`Bearer ${"t".repeat(32)}`);
    expect(calls[0].body).toEqual({ senderId: "6001", text: TAP, channel: "telegram", harness: "openclaw", isGroup: false });
  });

  it("fails CLOSED: unreachable, refused, unclaimed, no bearer or no sender — a word to the owner, never the model", async () => {
    process.env.CLAWBOX_MCP_TOKEN = "t".repeat(32);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("connect ECONNREFUSED"); }));
    expect(await onDecisionTap({ content: TAP }, { senderId: "6001", channelId: "telegram" })).toEqual({ handled: true, text: UNAVAILABLE_TEXT });
    answering(500, {});
    expect(await onDecisionTap({ content: TAP }, { senderId: "6001", channelId: "telegram" })).toEqual({ handled: true, text: UNAVAILABLE_TEXT });
    answering(200, { handled: false });
    expect(await onDecisionTap({ content: TAP }, { senderId: "6001", channelId: "telegram" })).toEqual({ handled: true, text: UNAVAILABLE_TEXT });
    expect(await onDecisionTap({ content: TAP }, { channelId: "telegram" })).toEqual({ handled: true, text: UNAVAILABLE_TEXT });
  });

  it("claims the namespace on another channel too, and asks nothing there", async () => {
    const calls = answering(200, { handled: true });
    expect(await onDecisionTap({ content: TAP }, { senderId: "6001", channelId: "whatsapp" })).toEqual({ handled: true, text: OTHER_CHANNEL_TEXT });
    expect(calls).toHaveLength(0);
  });

  it("sits in the plugin's one before_dispatch between /update and the emailed-draft reply", async () => {
    process.env.CLAWBOX_MCP_TOKEN = "t".repeat(32);
    const calls = answering(200, { handled: true });
    await onInboundBeforeDispatch({ content: "/update" }, { senderId: "6001", channelId: "telegram" });
    await onInboundBeforeDispatch({ content: TAP }, { senderId: "6001", channelId: "telegram" });
    await onInboundBeforeDispatch({ content: "send AB2CD" }, { senderId: "6001", channelId: "telegram" });
    expect(await onInboundBeforeDispatch({ content: "good morning" }, { senderId: "6001", channelId: "telegram" })).toBeUndefined();
    expect(calls.map((c) => c.url)).toEqual([
      "http://127.0.0.1:80/setup-api/update/chat-command",
      "http://127.0.0.1:80/setup-api/coding-agent/decisions/chat-answer",
      "http://127.0.0.1:80/setup-api/email/chat-reply",
    ]);
  });
});

py3("Hermes — the decision buttons' callback handler", () => {
  const FAKE = [
    "import json, urllib.request, urllib.error, asyncio",
    "import clawbox_email_directives as p",
    "import clawbox_email_directives.approvals as approvals",
    "import clawbox_email_directives.decision_commands as d",
    "approvals.CLAWBOX_ROOT = '/nonexistent'",
    "approvals._cached_token = 't' * 32",
    "approvals.API_BASE = 'http://127.0.0.1:80'",
    "calls = []",
    "def fake_urlopen(req, timeout=None):",
    "    calls.append({'url': req.full_url, 'body': json.loads(req.data.decode())})",
    "    if stdin.get('fail') == 'refused': raise OSError('refused')",
    "    class R:",
    "        status = 200",
    "        def read(self): return json.dumps(stdin.get('answer', {'handled': True})).encode()",
    "        def __enter__(self): return self",
    "        def __exit__(self, *a): return False",
    "    return R()",
    "urllib.request.urlopen = fake_urlopen",
  ].join("\n");

  function tap(opts: { fail?: string; chatType?: string; data?: string; answer?: unknown } = {}) {
    return py<{ calls: { url: string; body: Record<string, unknown> }[]; answered: number; cleared: number }>(
      [
        FAKE,
        "class User: id = 7001",
        "class Chat: id = 7001; type = stdin['chatType']",
        "class Msg: chat = Chat()",
        "class Q:",
        "    data = stdin['data']; from_user = User(); message = Msg(); answered = 0; cleared = 0",
        "    async def answer(self, *a, **k): Q.answered += 1",
        "    async def edit_message_reply_markup(self, reply_markup=None): Q.cleared += 1",
        "class Upd: callback_query = Q()",
        "asyncio.run(d.on_decision_button(Upd(), None))",
        "print(json.dumps({'calls': calls, 'answered': Q.answered, 'cleared': Q.cleared}))",
      ].join("\n"),
      { fail: opts.fail, answer: opts.answer, chatType: opts.chatType ?? "private", data: opts.data ?? decisionButtonData(ID, 1, SECRET) },
    );
  }

  it("a tap is acknowledged, handed to ClawBox as the presser's, and its buttons retired", () => {
    const out = tap();
    expect(out.answered).toBe(1);
    expect(out.calls).toHaveLength(1);
    expect(out.calls[0].url).toBe("http://127.0.0.1:80/setup-api/coding-agent/decisions/chat-answer");
    expect(out.calls[0].body).toEqual({
      senderId: "7001", chatId: "7001", isGroup: false, text: decisionButtonData(ID, 1, SECRET), channel: "telegram", harness: "hermes",
    });
    expect(out.cleared).toBe(1);
  });

  it("says when it came from a group", () => {
    expect(tap({ chatType: "supergroup" }).calls[0].body.isGroup).toBe(true);
  });

  it("keeps the buttons when ClawBox could not be asked or did not take it, so the owner can tap again", () => {
    for (const out of [tap({ fail: "refused" }), tap({ answer: { handled: false } })]) {
      expect(out.answered).toBe(1);
      expect(out.cleared).toBe(0);
    }
  });

  it("ignores callback data outside the namespace", () => {
    for (const data of ["mp:openai", "clawbox-update"]) {
      const out = tap({ data });
      expect(out.calls).toHaveLength(0);
      expect(out.answered).toBe(0);
    }
  });

  it("registers its own handler beside the Update button's, scoped to the namespace", () => {
    const out = py<{ hooks: string[]; patterns: string[] }>(
      [
        FAKE,
        "import sys, types",
        "ext = types.ModuleType('telegram.ext')",
        "class CallbackQueryHandler:",
        "    def __init__(self, cb, pattern=None): self.cb = cb; self.pattern = pattern",
        "ext.CallbackQueryHandler = CallbackQueryHandler",
        "sys.modules['telegram'] = types.ModuleType('telegram'); sys.modules['telegram.ext'] = ext",
        "class Ctx:",
        "    def __init__(self): self.hooks = []; self.factories = []",
        "    def register_hook(self, name, cb): self.hooks.append(name)",
        "    def register_telegram_handler(self, f): self.factories.append(f)",
        "ctx = Ctx(); p.register(ctx)",
        "class App:",
        "    def __init__(self): self.handlers = []",
        "    def add_handler(self, h): self.handlers.append(h)",
        "app = App()",
        "for f in ctx.factories: f(app, None)",
        "print(json.dumps({'hooks': ctx.hooks, 'patterns': [h.pattern for h in app.handlers]}))",
      ].join("\n"),
      {},
    );
    expect(out).toEqual({ hooks: ["transform_llm_output", "pre_gateway_dispatch", "pre_approval_request", "post_approval_response"], patterns: ["^clawbox-update$", "^clawbox-decision:"] });
  });
});
