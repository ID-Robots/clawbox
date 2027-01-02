import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { createRequire } from "module";
import { describeChatFailure, describeFallbackReply, isAccountQuotaFailure, isPictureRefused, ownAssistantRefusal } from "@/lib/chat-error-text";
import { sanitizeErrorMessage } from "@/lib/safe-error-text";
import { translations } from "@/lib/translations";

// The exact two lines a customer saw in the transcript on .177, beta ff04cee,
// after a New chat reset landed on a turn that was already running. Kept
// verbatim rather than paraphrased: the point of this test is that THIS string
// never reaches a chat bubble again.
const TAKEOVER_RAW =
  "session file changed while embedded prompt lock was released: "
  + "/home/clawbox/.openclaw/agents/main/sessions/3b45304b-89ff-496c-a392-4e1719de0878.jsonl";
const FOLLOWUP_RAW =
  "⚠️ Agent failed before reply: " + TAKEOVER_RAW + ".\nLogs: openclaw logs --follow";

/** Everything the acceptance matrix's leak check looks for. */
function leaks(text: string): boolean {
  return /\/home\/clawbox/.test(text)
    || /\.jsonl/.test(text)
    || /\.openclaw\//.test(text)
    || /openclaw logs/.test(text)
    || /\bagent:[\w.-]+:/.test(text)
    || /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(text);
}

describe("the relay's word on a person's own assistant (TASK-4317)", () => {
  const relay = createRequire(import.meta.url)("../../../scripts/org-staff-policy.js") as {
    SETTING_UP_SENTENCE: string; EARLIER_CHAT_SENTENCE: string; personCommandRefusal(command: string): string;
  };
  const german = (key: string, params?: Record<string, string | number>) =>
    (translations.de[key as keyof typeof translations.de] ?? key).replace(/\{(\w+)\}/g, (whole, name: string) => String(params?.[name] ?? whole));

  it("is said in the chat's language, every sentence of it, and as it came without one", () => {
    const said: Array<[string, RegExp]> = [
      [relay.SETTING_UP_SENTENCE, /Assistent wird .* eingerichtet/],
      [relay.EARLIER_CHAT_SENTENCE, /frühere Unterhaltung/],
      [relay.personCommandRefusal("/config"), /^\/config ist .*\/help/],
      [relay.personCommandRefusal("!"), /^! ist /],
    ];
    for (const [raw, german_] of said) {
      expect(describeChatFailure(raw, undefined, { t: german } as never)).toMatch(german_);
      expect(ownAssistantRefusal(raw)).toBe(raw);
      expect(describeChatFailure(raw)).toBe(raw);
    }
    expect(ownAssistantRefusal("session not found")).toBeNull();
  });
});

describe("describeChatFailure", () => {
  it("does not answer a requested model's failure with the reload note a fallback attempt carried", () => {
    const shown = describeChatFailure("All models failed (2): anthropic/claude-opus-5-5: No API key found for provider \"anthropic\" (auth) | deepseek/deepseek-v4-flash: Error: Skills discovery was retired before publication");
    expect(shown).not.toMatch(/reloading its settings/);
  });

  it("tells a turn OpenClaw 2026.11.3 lost to a settings reload to send it again, and leaks nothing", () => {
    const raw = "Error: Skills discovery was retired before publication";
    const shown = describeChatFailure(raw);
    expect(shown).toMatch(/reloading its settings/);
    expect(shown).toMatch(/Send it again/);
    expect(leaks(shown)).toBe(false);
    expect(shown).not.toContain("Skills discovery");
  });

  it("never renders the session-takeover error a customer actually saw", () => {
    for (const raw of [TAKEOVER_RAW, FOLLOWUP_RAW]) {
      const shown = describeChatFailure(raw);
      expect(leaks(shown)).toBe(false);
      expect(shown).not.toContain("embedded prompt lock");
    }
  });

  it("offers both recoveries: retry for the collision, New chat for the wedge", () => {
    // TASK-512: a session on .177 wedged so that EVERY turn died with this
    // error for ten hours — one tab, one gateway, nothing "open somewhere
    // else" — and the only cure was New chat, which nothing on screen named.
    // So the line must offer the retry (cures a real one-off collision) AND
    // the New chat escape hatch (cures the wedge).
    const shown = describeChatFailure(TAKEOVER_RAW);
    expect(shown).toMatch(/send it again/i);
    expect(shown).toMatch(/new chat/i);
  });

  it("does not assert an unchecked cause as established fact", () => {
    // The box has not checked for another tab and, in the wedged case, there
    // is none — the cause is internal. Presenting a guess as the diagnosis
    // sent the owner hunting a phantom window while the real recovery sat one
    // click away. Causes may be OFFERED ("that can happen when…"), never
    // STATED ("this chat was…" / "the conversation changed outside…").
    const shown = describeChatFailure(TAKEOVER_RAW);
    expect(shown).not.toMatch(/was open somewhere else/i);
    expect(shown).not.toMatch(/changed outside/i);
    expect(shown).toMatch(/can happen/i);
  });

  it("says the same thing for the followup wording", () => {
    expect(describeChatFailure(FOLLOWUP_RAW)).toBe(describeChatFailure(TAKEOVER_RAW));
  });

  it("keeps a message that is genuinely useful to the customer", () => {
    // Replacing this with the generic line would throw away the one thing that
    // tells them what to change.
    expect(describeChatFailure("Request exceeds the size limit"))
      .toBe("Error: Request exceeds the size limit");
  });

  it("falls back rather than going silent", () => {
    // A turn that just stops with no bubble is worse than a vague one: the
    // customer cannot tell whether the box is thinking or dead.
    for (const raw of [undefined, null, "", "   ", 42, {}]) {
      const shown = describeChatFailure(raw);
      expect(shown.length).toBeGreaterThan(0);
      expect(shown).toMatch(/send it again/i);
    }
  });

  it("maps an Anthropic 429 to a calm, actionable rate-limit sentence", () => {
    // TASK: an Anthropic 429 reached the owner as "The agent run failed before
    // producing a reply." — a generic dead-end. The gateway had already worded
    // the real cause ("API rate limit reached. Please try again later.");
    // reason=rate_limit / a bare 429 carry the same signal. Whichever wording
    // reaches us, the customer must be told it is a rate limit, that the box is
    // fine, and what to do — wait, or switch provider in Settings.
    for (const raw of [
      "API rate limit reached. Please try again later.",
      "rate_limit",
      "429 Error",
      "Error: 429 Too Many Requests",
    ]) {
      const shown = describeChatFailure(raw);
      expect(shown).toMatch(/rate[ -]?limit/i);
      expect(shown).toMatch(/settings/i);
      // Says the box itself is not broken.
      expect(shown).toMatch(/nothing is (wrong|broken)|not broken|is fine/i);
      // A rate limit is transient — never the generic "log has the details".
      expect(shown).not.toMatch(/stayed in this box's log/i);
    }
  });

  it("does not leak anything unsafe on the rate-limit path", () => {
    // The rate-limit sentence is authored by us, but the matcher must not let a
    // rate-limit-shaped string smuggle a path/UUID/CLI line onto the screen.
    const shown = describeChatFailure(
      "429 rate limit on run 3b45304b-89ff-496c-a392-4e1719de0878; "
      + "see /home/clawbox/.openclaw/logs; Logs: openclaw logs --follow",
    );
    expect(leaks(shown)).toBe(false);
    expect(shown).toMatch(/rate[ -]?limit/i);
  });

  it("does not misfire on ordinary text that merely mentions limits", () => {
    // "Request exceeds the size limit" is a size limit, not a rate limit — it
    // must keep its own useful passthrough, not get swallowed by the new case.
    expect(describeChatFailure("Request exceeds the size limit"))
      .toBe("Error: Request exceeds the size limit");
  });

  it("drops anything that carries an internal handle, whatever the wording", () => {
    for (const raw of [
      "run 3b45304b-89ff-496c-a392-4e1719de0878 failed",
      "lane task error: lane=session:agent:main:main",
      "could not write /home/clawbox/.openclaw/media/x.png",
      "Logs: openclaw logs --follow",
      "POST https://clawbox.com/api/ai returned 500",
      "Bearer claw_abc123 rejected",
    ]) {
      const shown = describeChatFailure(raw);
      expect(leaks(shown)).toBe(false);
      expect(shown).not.toContain("claw_");
      expect(shown).not.toContain("https://");
    }
  });
});

describe("sanitizeErrorMessage — handles added for TASK-440", () => {
  it("rejects a bare internal handle with no path attached", () => {
    // The UUID reached the transcript alongside a path this time. It would have
    // reached it alone had the message been worded slightly differently.
    expect(sanitizeErrorMessage("run 3b45304b-89ff-496c-a392-4e1719de0878 failed")).toBeNull();
    expect(sanitizeErrorMessage("lane=session:agent:main:main timed out")).toBeNull();
  });

  it("rejects an instruction to open a terminal", () => {
    expect(sanitizeErrorMessage("Logs: openclaw logs --follow")).toBeNull();
    expect(sanitizeErrorMessage("run openclaw doctor to repair")).toBeNull();
  });

  it("still passes plain operational text", () => {
    expect(sanitizeErrorMessage("Request exceeds the size limit")).toBe("Request exceeds the size limit");
    expect(sanitizeErrorMessage("The model is busy, try again")).toBe("The model is busy, try again");
  });
});

describe("describeChatFailure, a text that already says Error:", () => {
  it("says it once", () => {
    expect(describeChatFailure("Error: The request was not taken")).toBe("Error: The request was not taken");
    expect(describeChatFailure("Error: Error: The request was not taken")).toBe("Error: The request was not taken");
  });
});

describe("describeChatFailure — a refused ClawBox AI credential", () => {
  // TASK-419. The whole customer-visible failure in one line: the box showed a
  // healthy paid badge and then answered a message with
  //   "Error: HTTP 403: Invalid token"
  //   "Error: Agent failed before reply: HTTP 403: Invalid token. Logs: openclaw logs --follow"
  // Nothing there is wrong, and nothing there is usable. The remedy is a
  // screen this customer already has open.
  it("names the reconnect screen instead of relaying the status line", () => {
    for (const raw of [
      "HTTP 403: Invalid token",
      "Agent failed before reply: HTTP 403: Invalid token",
      "HTTP 401: missing_token",
      "401 Unauthorized",
    ]) {
      const text = describeChatFailure(raw);
      expect(text).toMatch(/Settings/);
      expect(text).toMatch(/Settings, under AI/);
      expect(text).not.toContain("403");
      expect(text).not.toContain("401");
      expect(text).not.toMatch(/openclaw/i);
    }
  });

  it("leaves a 403 that is not about the credential alone", () => {
    // Both reach this function through the Hermes adapter, and both used to
    // fall to the calm generic line. Turning them into "your sign-in is dead"
    // would send a customer to re-link a paid account over a web page.
    for (const raw of [
      "tool browser_open failed: 403 Forbidden (https://news.example.com)",
      "web_fetch: the site returned 403 Forbidden",
      "HTTP 403 — Just a moment…",
    ]) {
      expect(describeChatFailure(raw)).not.toMatch(/Settings/);
    }
  });

  it("leaves an unrelated failure alone", () => {
    // Narrow on purpose: "limit" and "token" are ordinary words in this
    // codebase's error strings, and a greedy match would swallow a message
    // whose remedy is different.
    expect(describeChatFailure("Request exceeds the size limit")).toBe(
      "Error: Request exceeds the size limit",
    );
    expect(describeChatFailure("context window exceeded: 403000 tokens")).not.toMatch(/Settings/);
  });
});

/**
 * A turn the gateway could not even ask the provider about: its auth store
 * holds no usable sign-in for the model the chat is set to (2026-10-10, a
 * Claude sign-in the store never received). The strings are the three shapes
 * one such run put on the wire — the failover detail, the first `chat` error
 * frame (cut at 240 characters by the gateway) and the second one, sent when
 * dispatch completes — with only the home directory changed.
 */
describe("describeChatFailure — a provider this box has no sign-in for", () => {
  const RAW =
    'No API key found for provider "anthropic". Auth store: /home/clawbox/.openclaw/state/openclaw.sqlite'
    + " (agentDir: /home/clawbox/.openclaw/agents/main/agent). Configure an API key"
    + " (openclaw models auth paste-api-key --provider anthropic; add --agent <id> for a non-default agent)"
    + " or copy only portable static auth profiles from the main agentDir.";
  const FRAME1 = `${(RAW + " | missing-provider-auth").slice(0, 240)}...`;
  const FRAME2 =
    "⚠️ Agent failed before reply: " + RAW + " | missing-provider-auth.\nTo view logs, run `openclaw logs --follow` in a terminal.";

  const GENERIC = "That message did not go through. Send it again — the details stayed in this box's log.";
  const NAMED = (provider: string) =>
    `That message did not go through — this box has no working sign-in for ${provider}, the provider this chat is set to.`
    + ` Connect ${provider} again in Settings, under AI, or pick another model in the header, then send it again.`;
  const UNNAMED =
    "That message did not go through — this box has no working sign-in for the provider this chat is set to."
    + " Connect it again in Settings, under AI, or pick another model in the header, then send it again.";

  it("says what is wrong and where to fix it, for every shape the failure arrives in", () => {
    for (const raw of [RAW, FRAME1, FRAME2]) {
      const shown = [
        describeChatFailure(raw),
        describeChatFailure(raw, {}),
        describeChatFailure(raw, { reason: "auth", model: "anthropic/claude-opus-5-5", detail: RAW }),
      ];
      // One failure, one sentence — whatever the frame happened to carry.
      expect(new Set(shown).size).toBe(1);
      const text = shown[0];
      expect(text).toBe(NAMED("Anthropic"));
      expect(text).toMatch(/Settings/);
      expect(text).toMatch(/Settings, under AI/);
      expect(text).toMatch(/header/);
      expect(leaks(text)).toBe(false);
      expect(text).not.toMatch(/openclaw|sqlite|paste-api-key|missing-provider-auth|agentDir/i);
      // Not the refused-credential sentence: the gateway tags this `auth`, but
      // nobody refused anything — the provider was never asked.
      expect(text).not.toMatch(/not accepting this box's sign-in/);
      // And not the line the owner actually read, which could never work.
      expect(text).not.toBe(GENERIC);
    }
  });

  it("names no provider when the gateway named none", () => {
    expect(describeChatFailure("LLM request failed. | missing-provider-auth")).toBe(UNNAMED);
    expect(describeChatFailure("⚠️ Missing API key for the selected provider on the gateway. Configure provider auth, then try again.")).toBe(UNNAMED);
  });

  it("falls back to the provider the run named, then to the model's", () => {
    expect(describeChatFailure("missing-provider-auth", { provider: "openai", model: "anthropic/claude-opus-5-5" })).toBe(NAMED("OpenAI"));
    expect(describeChatFailure("missing-provider-auth", { model: "anthropic/claude-opus-5-5" })).toBe(NAMED("Anthropic"));
    // The id in the wording wins over both: it is the store that was looked in.
    expect(describeChatFailure(RAW, { provider: "openai", model: "google/gemini-3" })).toBe(NAMED("Anthropic"));
  });

  it("reads the gateway's user copy of the same failure, and labels an id it has no name for", () => {
    expect(describeChatFailure('⚠️ Missing API key for provider "openai". Configure the gateway auth for that provider, then try again.'))
      .toBe(NAMED("OpenAI"));
    expect(describeChatFailure('No API key found for provider "litellm".')).toBe(NAMED("Litellm"));
  });

  it("never echoes an id that is not a plain provider id", () => {
    const longId = "a".repeat(200);
    for (const raw of [
      'No API key found for provider "../../etc/passwd".',
      'No API key found for provider "/home/clawbox/.ssh/id_ed25519".',
      'No API key found for provider "open ai <script>".',
      `No API key found for provider "${longId}".`,
    ]) {
      const text = describeChatFailure(raw);
      // Still this failure — just with nobody named.
      expect(text).toBe(UNNAMED);
      expect(text).not.toMatch(/passwd|id_ed25519|script|aaaa/);
    }
  });

  it("is not a rate limit because a folder on the box has 429 in its name", () => {
    const raw = RAW.replaceAll("/home/clawbox/.openclaw", "/home/clawbox/box-429/.openclaw");
    expect(describeChatFailure(raw)).toBe(NAMED("Anthropic"));
    expect(describeChatFailure("LLM request failed.", { reason: "auth", detail: raw })).toBe(NAMED("Anthropic"));
  });

  it("leaves a sign-in the provider really refused on its own sentence", () => {
    const refused = "That message did not go through — the AI provider is not accepting this box's sign-in any more. Reconnect it in Settings, under AI, and send it again.";
    expect(describeChatFailure("HTTP 401: invalid_api_key", { reason: "auth", provider: "anthropic" })).toBe(refused);
    expect(describeChatFailure("The agent run failed before producing a reply.", { reason: "auth", provider: "anthropic" })).toBe(refused);
  });

  it("says so under a reply the fallback wrote, instead of blaming the provider", () => {
    const note = describeFallbackReply({
      reason: "auth",
      model: "anthropic/claude-opus-5-5",
      detail: RAW,
      servedModel: "deepseek/deepseek-v4-flash",
    });
    expect(note).toBe(
      "This reply came from deepseek-v4-flash, not claude-opus-5-5: this box has no working sign-in for Anthropic."
      + " Connect Anthropic again in Settings, under AI, to get claude-opus-5-5 back.",
    );
    expect(note).not.toMatch(/did not accept/);
    expect(leaks(note ?? "")).toBe(false);
  });

  // A chain of models: the gateway's summary names every attempt, and the
  // last step's detail is the LAST fallback's. The frames are a live 2026.9.4
  // gateway's for a box whose picked model (ClawBox AI's, on its `deepseek`
  // wire id) hit its weekly allowance and whose fallback list — hand-edited —
  // ends on a Claude model with no sign-in. The missing sign-in outranked the
  // allowance and named Anthropic as "the provider this chat is set to".
  describe("when it is a later fallback that has no sign-in", () => {
    const SUMMARY = (firstAttempt: string) =>
      `All models failed (2): deepseek/deepseek-v4-flash: ${firstAttempt} (rate_limit) | anthropic/claude-opus-5-5:`
      + " Couldn't sign in to anthropic. Your saved login looks expired or no longer works. Run `openclaw models auth log...";
    const LAST_STEP = {
      provider: "deepseek",
      model: "anthropic/claude-opus-5-5",
      reason: "auth",
      detail: "Couldn't sign in to anthropic. Your saved login looks expired or no longer works. Run `openclaw models auth login"
        + ' --provider anthropic` or `openclaw configure`. (No API key found for provider "anthropic". Auth store:'
        + " /home/clawbox/.openclaw/agents/main/agent/openclaw-agent.sqlite (agentDir: /home/clawbox/.openclaw/…",
    };

    it("says what stopped the model the chat is set to: its allowance", () => {
      const text = describeChatFailure(SUMMARY("429 Weekly token allowance used up."), LAST_STEP);
      expect(text).toMatch(/this week's ClawBox AI chat allowance is used up/);
      expect(text).not.toMatch(/no working sign-in/);
      expect(text).not.toMatch(/Anthropic/);
      expect(leaks(text)).toBe(false);
    });

    it("…or its rate limit", () => {
      const text = describeChatFailure(SUMMARY("429 Too many requests."), LAST_STEP);
      expect(text).toMatch(/rate-limiting this box right now/);
      expect(text).not.toMatch(/no working sign-in/);
      expect(text).not.toMatch(/Anthropic/);
    });

    // The run's second `chat` error frame: the same summary inside the
    // gateway's wrapper, with no context beside it. It is the only frame left
    // when the page reloaded between the two or the ledger no longer holds
    // the run, and the fallback's tag rides along at its end.
    it("reads the first attempt out of the gateway's wrapped summary too", () => {
      const wrapped = (firstAttempt: string) =>
        `⚠️ Agent failed before reply: ${SUMMARY(firstAttempt)} | missing-provider-auth.`
        + "\nTo view logs, run `openclaw logs --follow` in a terminal.";
      for (const raw of [wrapped("429 Too many requests."), `Error: ${wrapped("429 Too many requests.")}`]) {
        for (const text of [describeChatFailure(raw), describeChatFailure(raw, LAST_STEP)]) {
          expect(text).toMatch(/rate-limiting this box right now/);
          expect(text).not.toMatch(/no working sign-in/);
          expect(text).not.toMatch(/Anthropic/);
          expect(leaks(text)).toBe(false);
        }
      }
      const allowance = describeChatFailure(wrapped("429 Weekly token allowance used up."), LAST_STEP);
      expect(allowance).toMatch(/this week's ClawBox AI chat allowance is used up/);
      expect(allowance).not.toMatch(/no working sign-in/);

      // Wrapped or not, the model the chat is set to is still the one asked.
      const first = 'anthropic/claude-opus-5-5: No API key found for provider "anthropic". (auth) | deepseek/deepseek-v4-flash: 429 Weekly token allowance used up. (rate_limit)';
      expect(describeChatFailure(`⚠️ Agent failed before reply: All models failed (2): ${first}\nTo view logs, run \`openclaw logs --follow\` in a terminal.`))
        .toBe(NAMED("Anthropic"));
    });

    it("still says the sign-in is missing when the model the chat is set to is the one without it", () => {
      // A constructed line: on the wire the gateway's 240-character cut usually
      // ends the first attempt before the quoted id, and the rule then has
      // nothing to read. Where the id does arrive, the first attempt is asked.
      const first ='anthropic/claude-opus-5-5: No API key found for provider "anthropic". (auth) | deepseek/deepseek-v4-flash: 429 Weekly token allowance used up. (rate_limit)';
      expect(describeChatFailure(`All models failed (2): ${first}`, { reason: "rate_limit", model: "deepseek/deepseek-v4-flash", detail: "429 Weekly token allowance used up." }))
        .toBe(NAMED("Anthropic"));
    });

    it("reads a chain of ONE, and any line that is no summary, off everything the run said — as before", () => {
      // One candidate has no "first of several" to prefer: the detail is its own.
      expect(describeChatFailure("All models failed (1): anthropic/claude-opus-5-5: LLM request failed.", { reason: "auth", detail: RAW }))
        .toBe(NAMED("Anthropic"));
      expect(describeChatFailure("The agent run failed before producing a reply.", { reason: "auth", detail: RAW })).toBe(NAMED("Anthropic"));
    });
  });

  // The provider id is lifted out of error text and looked up in a table. A
  // plain object answers `constructor` with Object's own function, which was
  // printed into the box's sentence as its source text.
  it("never prints a prototype member's source where a provider's name goes", () => {
    const shown = [
      describeChatFailure('Missing API key for provider "constructor"'),
      describeChatFailure("The agent run failed before producing a reply.", { provider: "anthropic", reason: "auth", detail: 'HTTP 400: upstream said: No API key found for provider "constructor".' }),
      // The structured path, which reached the same lookup before any id came out of free text.
      describeChatFailure("The agent run failed before producing a reply.", { provider: "constructor", reason: "format", detail: "HTTP 400: bad request" }),
      describeFallbackReply({ reason: "auth", provider: "anthropic", model: "claude-opus-5-5", servedModel: "deepseek/deepseek-v4-flash", detail: 'No API key found for provider "constructor".' }) ?? "",
    ];
    for (const text of shown) {
      expect(text).not.toMatch(/native code|function\b|\[object/);
      expect(leaks(text)).toBe(false);
    }
    // Named like any id the table has no label for.
    expect(shown[0]).toBe(NAMED("Constructor"));
    expect(shown[1]).toBe(NAMED("Constructor"));
    expect(shown[3]).toContain("no working sign-in for Constructor");
  });
});

/**
 * A ClawBox AI allowance refusal. It also arrives as a 429, and the generic
 * "wait a minute and send it again" is the wrong advice for a window that
 * frees up days from now — so the turn names WHICH allowance is spent and
 * WHEN it frees up, in the owner's language and clock.
 */
describe("describeChatFailure — a spent ClawBox AI allowance", () => {
  // Later the same day, read in UTC so the clock is the same on every machine.
  const RESET = "2026-09-17T10:30:00.000Z";
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-09-17T09:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const envelope = (code: string, message: string, resetAt: string | null = RESET) =>
    `429 ${JSON.stringify({ error: { message, type: "usage_limit", code, ...(resetAt ? { resetAt } : {}) } })}`;
  const en = (key: string, params?: Record<string, string | number>) => {
    let str = translations.en[key] ?? key;
    for (const [k, v] of Object.entries(params ?? {})) str = str.replaceAll(`{${k}}`, String(v));
    return str;
  };

  it("names the weekly chat allowance and when it frees up", () => {
    const shown = describeChatFailure(envelope("weekly_limit_exceeded", "Weekly token allowance used up."), undefined, { t: en, locale: "en", timeZone: "UTC" });
    expect(shown).toContain("this week's ClawBox AI chat allowance is used up");
    expect(shown).toContain("It frees up at 10:30.");
    expect(shown).toContain("Settings, under AI");
    // Not the generic throttling sentence it would otherwise fall to.
    expect(shown).not.toContain("rate-limiting");
  });

  it("tells a burst refusal apart from a spent week", () => {
    const shown = describeChatFailure(envelope("burst_limit_exceeded", "Short-term burst limit reached"), undefined, { t: en, locale: "en", timeZone: "UTC" });
    expect(shown).toContain("5-hour burst limit is reached");
    expect(shown).toContain("Your weekly allowance still has room");
  });

  it("names the memory indexing allowance", () => {
    const shown = describeChatFailure(envelope("embeddings_weekly_limit_exceeded", "Memory indexing allowance used up."), undefined, { t: en, locale: "en", timeZone: "UTC" });
    expect(shown).toContain("memory indexing allowance is used up");
  });

  it("promises no hour the refusal did not carry", () => {
    const shown = describeChatFailure(envelope("weekly_limit_exceeded", "out", null), undefined, { t: en, locale: "en", timeZone: "UTC" });
    expect(shown).toContain("It frees up as older usage leaves the rolling window.");
    expect(shown).not.toMatch(/\d{2}:\d{2}/);
  });

  it("speaks the owner's language when the chat hands in its translator", () => {
    const de = (key: string, params?: Record<string, string | number>) => {
      let str = translations.de[key] ?? key;
      for (const [k, v] of Object.entries(params ?? {})) str = str.replaceAll(`{${k}}`, String(v));
      return str;
    };
    const shown = describeChatFailure(envelope("weekly_limit_exceeded", "Weekly token allowance used up."), undefined, { t: de, locale: "de", timeZone: "UTC" });
    expect(shown).toContain(translations.de["chat.allowanceWeekly"]);
    expect(shown).toContain("Es wird um 10:30 frei.");
  });

  it("falls back to English with no translator, or one that does not know the key", () => {
    const raw = envelope("weekly_limit_exceeded", "Weekly token allowance used up.");
    expect(describeChatFailure(raw)).toContain("this week's ClawBox AI chat allowance is used up");
    expect(describeChatFailure(raw, undefined, { t: (key) => key, locale: "en" })).toContain("this week's ClawBox AI chat allowance is used up");
  });

  it("keeps an ordinary rate limit on its own sentence", () => {
    expect(describeChatFailure("API rate limit reached. Please try again later.", undefined, { t: en, locale: "en", timeZone: "UTC" })).toContain("rate-limiting");
  });
});

describe("the provider's own words, scrubbed with the repo's one inventory", () => {
  // The pre-scrub used to be a regex of its own (`claw_`/`sk-` and nothing
  // else), a third copy of "what may not reach a person" beside
  // incident-sanitize.ts and safe-error-text.ts. It now calls
  // `redactCredentialShapes`, so every shape THAT module knows is taken out of
  // a bubble too — and a shape added there reaches this path with no second
  // edit. `sanitizeErrorMessage` is still the wall behind it: an unstripped
  // `claw_`/`sk-`/`Bearer ` rejects the whole message to GENERIC.
  const detailWith = (body: string) =>
    describeChatFailure("The agent run failed before producing a reply.", {
      reason: "format",
      provider: "openai",
      model: "openai/gpt-5.5",
      detail: `HTTP 400: ${JSON.stringify({ error: { message: body } })}`,
    });

  it("keeps the sentence and drops the credential, for shapes only the wider inventory knew", () => {
    for (const [body, secret] of [
      ["Incorrect API key provided: ghp_abcdefghijklmnopqrst", "ghp_"],
      ["Token github_pat_11ABCDEFG0aaaaaaaaaaaa was refused", "github_pat_"],
      ["Bad credential xoxb-1111111111-abcdefghijkl", "xoxb-"],
    ] as const) {
      const shown = detailWith(body);
      expect(shown).not.toContain(secret);
      // The refusal is still explained, not swallowed into the generic line.
      expect(shown).toMatch(/gpt-5\.5/);
    }
  });

  it("keeps the mark that says the quoted sentence was cut, where the cut falls inside a quoted value", () => {
    const shown = detailWith(`Login refused for {"password": "${"word ".repeat(80)}"} on the proxy`);
    expect(shown).not.toMatch(/word word/);
    expect(shown).toMatch(/"…”/);
  });

  it("takes a quoted value under a credential name out of the quoted sentence", () => {
    const shown = detailWith('Login refused for {"password": "correct horse battery staple"} on the proxy');
    expect(shown).not.toMatch(/correct|horse|battery|staple/);
    expect(shown).toMatch(/gpt-5\.5/);
  });

  it("still falls back to its own sentence where the provider's words are refused whole", () => {
    // The whole-message check reads the sentence before the quoted-value pass.
    expect(detailWith('Key check failed: api_key: "see /srv/keys/api.txt" for org acme')).not.toMatch(/acme|api\.txt/);
  });

  it("strips a bearer token whole and keeps what the provider said around it", () => {
    // The inventory takes the entire `Bearer sk-…` shape out BEFORE the
    // whole-message reject list runs, so this never reaches GENERIC: the
    // provider's one remaining word is quoted and the refusal is still
    // explained. Pinned to the exact sentence, so a redaction regression that
    // let some other text through could not pass on "no key fragment" alone.
    expect(detailWith("Bearer sk-abcdefghijklmnop rejected")).toBe(
      "That message did not go through — OpenAI rejected the request for gpt-5.5: “rejected”. Pick another model in the header, or send it again.",
    );
  });
});

describe("a provider echoing the key it refused, masked", () => {
  // Verbatim from OpenAI through the gateway on a box (2026-09-17). Two things
  // have to happen to it: the masked key goes, and the developer-facing URL
  // sentence goes — and the ORDER matters, because the shared inventory's
  // token alphabet includes `.` and so eats the full stop the URL rule cuts at.
  const DETAIL =
    "unexpected status 401 Unauthorized: Incorrect API key provided: claw_08d*************************765e."
    + " You can find your API key at https://platform.openai.com/account/api-keys.,"
    + " url: https://api.openai.com/v1/responses, cf-ray: a3c7c040e8e4bc1a-SOF,"
    + " request id: req_000000000000000000000000";

  it("keeps the provider's sentence and nothing else", () => {
    // Through the fallback note, which is where this detail actually reaches a
    // person: `describeChatFailure` answers a 401 with the reconnect sentence
    // before the provider's own words are ever quoted.
    const shown = describeFallbackReply({
      reason: "auth",
      provider: "openai",
      model: "openai/gpt-6-astra",
      servedModel: "deepseek/deepseek-v4-flash",
      detail: DETAIL,
    }) ?? "";
    expect(shown).toContain("Incorrect API key provided");
    expect(shown).not.toContain("claw_");
    expect(shown).not.toContain("*");
    expect(shown).not.toMatch(/https?:\/\//);
    expect(shown).not.toContain("cf-ray");
    expect(shown).not.toContain("req_");
  });
});

// TASK-1602: the proxy's weekly refusal is a 429 `usage_limit` with a resetAt,
// and the gateway can word it as a bare rate limit.
describe("ClawBox AI usage_limit refusals (TASK-1602)", () => {
  const RESET = "2026-10-20T09:30:00Z";
  const window = (over: boolean, resetAt: string | null = RESET) => ({
    used: over ? 100 : 10, limit: 100, percentUsed: over ? 100 : 10, isOverLimit: over, resetAt, unavailable: false,
  });
  const usage = (weeklyOver: boolean, burstOver = false) => ({
    shape: "weekly" as const, plan: "pro" as const, tierDisplayName: "Pro",
    weekly: window(weeklyOver), burst: window(burstOver), meters: {}, credits: null, billingInterval: null,
    legacy: { percentUsed: 0, resetIn: null, isOverLimit: false, tier: null, tierDisplayName: null, buckets: null },
  });
  const words = (u: ReturnType<typeof usage> | null) => ({ t: (k: string) => k, locale: "en", timeZone: "UTC", clawaiUsage: u });

  it("names a usage_limit envelope with no window code, with its reset time and the packs link", () => {
    const raw = `HTTP 429: {"error":{"type":"usage_limit","message":"Usage limit reached","resetAt":"${RESET}"}}`;
    const text = describeChatFailure(raw, undefined, words(null));
    expect(text).toMatch(/a ClawBox AI usage limit is reached/);
    expect(text).toMatch(/09:30/);
    expect(text).toMatch(/extra-usage pack: https:\/\/clawbox\.com\/portal\/credits/);
    expect(text).not.toMatch(/Wait a minute/);
  });

  it("offers the packs link for a weekly refusal", () => {
    const raw = `{"error":{"type":"usage_limit","code":"weekly_limit_exceeded","resetAt":"${RESET}"}}`;
    expect(describeChatFailure(raw)).toMatch(/chat allowance is used up.*extra-usage pack/);
  });

  it("does not promise packs for a burst refusal", () => {
    const raw = `{"error":{"type":"usage_limit","code":"burst_limit_exceeded","resetAt":"${RESET}"}}`;
    expect(describeChatFailure(raw)).not.toMatch(/extra-usage pack/);
  });

  it("explains a bare rate limit from the usage data when the weekly pool is spent", () => {
    const text = describeChatFailure("API rate limit reached. Please try again later.", undefined, words(usage(true)));
    expect(text).toMatch(/this week's ClawBox AI chat allowance is used up/);
    expect(text).toMatch(/09:30/);
  });

  it("names the burst limit, not the week, when only the short-term limit is spent", () => {
    const text = describeChatFailure("rate limited", undefined, words(usage(false, true)));
    expect(text).toMatch(/5-hour burst limit is reached/);
  });

  it("keeps the ordinary rate-limit sentence when no ClawBox AI window is spent", () => {
    expect(describeChatFailure("rate limited", undefined, words(usage(false)))).toMatch(/rate-limiting this box/);
  });

  it("keeps the ordinary rate-limit sentence when the turn was another provider's", () => {
    const text = describeChatFailure("rate limited", { provider: "anthropic", reason: "rate_limit" }, words(usage(true)));
    expect(text).toMatch(/rate-limiting this box/);
  });
});

// The weekly and 5-hour windows of the owner's own subscription are 429s too,
// and "wait a minute" is wrong for hours or days (the first wording captured
// on a box, core 2026.12.6).
describe("describeChatFailure — a spent weekly or 5-hour limit of a provider account", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-25T09:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const words = { t: (key: string) => key, locale: "en", timeZone: "UTC" };
  const opus = { provider: "anthropic", model: "claude-opus-4-8", reason: "rate_limit" };
  const gpt = { provider: "openai", model: "openai/gpt-5.5", reason: "rate_limit" };

  it.each([
    ["⚠️ You've hit your weekly limit · resets Dec 29, 10am", opus, "claude-opus-4-8 has reached its weekly limit with Anthropic. It frees up at Tue 10:00."],
    ["⚠️ 5-hour limit reached ∙ resets 3pm", opus, "claude-opus-4-8 has reached its 5-hour limit with Anthropic. It frees up at 15:00."],
    ["You have hit your ChatGPT usage limit (plus plan). Try again in ~95 min.", gpt, "gpt-5.5 has reached its usage limit with OpenAI. It frees up at 10:35."],
    [`429 {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_at":${Date.parse("2026-12-25T11:00:00Z") / 1000}}}`, gpt, "gpt-5.5 has reached its usage limit with OpenAI. It frees up at 11:00."],
  ])("names the model and the reset time: %s", (raw, context, says) => {
    expect(describeChatFailure(raw, context, words))
      .toBe(`That message did not go through — ${says} To carry on now, pick another model in the chat header, or another provider in Settings, under AI.`);
  });

  it("reads the provider's words off the detail when the gateway says only 'short break'", () => {
    const text = describeChatFailure("⚠️ The AI service needs a short break. Please try again in a few minutes.", { ...opus, detail: "429 You've hit your weekly limit" }, words);
    expect(text).toContain("claude-opus-4-8 has reached its weekly limit with Anthropic. To carry on now");
  });

  it("leaves out a reset that has already passed", () => {
    expect(describeChatFailure('429 {"error":{"type":"usage_limit_reached","resets_at":1700000000}}', gpt, words))
      .toBe("That message did not go through — gpt-5.5 has reached its usage limit with OpenAI. To carry on now, pick another model in the chat header, or another provider in Settings, under AI.");
  });

  it("keeps a per-minute throttle on the ordinary sentence", () => {
    for (const raw of ["429 This request would exceed your account's rate limit.", "You've hit your rate limit", "API rate limit reached", "429 Usage limit reached for requests per minute."]) {
      expect(describeChatFailure(raw, opus, words)).toMatch(/rate-limiting this box right now/);
    }
  });
});

// A 429 that states the account's limit as ZERO is not a throttle (xAI,
// 2026-10: "Requests per Minute (actual/limit): 0/0" on grok-4.6, while Grok
// 4.7 on the same account answered). "Wait a minute" cannot work there; the
// owner is told the model is not available on this account and what does work.
describe("describeChatFailure — a zero rate limit", () => {
  const ZERO = "429 Too many requests for team T and model grok-4.6. Your team's rate limit is — Requests per Minute (actual/limit): 0/0.";
  const context = { provider: "xai", model: "xai/grok-4.6", reason: "rate_limit" };

  it("names the model, the account and both remedies instead of the throttle sentence", () => {
    const text = describeChatFailure("⚠️ API rate limit reached.", { ...context, detail: `HTTP 429: ${ZERO}` });
    expect(text).toBe(
      "That message did not go through — grok-4.6 is not available on this xAI account: its rate limit is 0,"
      + " so there is no API credit or quota for it yet. Pick another model in the header, or add credit at"
      + " console.x.ai, then send it again.",
    );
    expect(text).not.toMatch(/rate-limiting this box/);
  });

  it("is said in the owner's language", () => {
    const t = (key: string, params?: Record<string, string | number>) => {
      let out = translations.de[key] ?? key;
      for (const [k, v] of Object.entries(params ?? {})) out = out.replaceAll(`{${k}}`, String(v));
      return out;
    };
    const text = describeChatFailure(ZERO, context, { t, locale: "de" });
    expect(text).toContain("grok-4.6 ist für dieses xAI-Konto nicht verfügbar");
    expect(text).toContain("console.x.ai");
  });

  it("keeps an ordinary 429 on the normal rate-limit sentence", () => {
    const text = describeChatFailure("429 Too many requests. Requests per Minute (actual/limit): 61/60.", context);
    expect(text).toMatch(/rate-limiting this box right now/);
  });

  // The test box's owner saw this sentence in red. No quota on their own
  // account is a fact about the account, not a fault: the chat draws it calm.
  it("is drawn as a calm notice — and only this sentence, not the throttle, allowance or sign-in ones", () => {
    expect(isAccountQuotaFailure("⚠️ API rate limit reached.", { ...context, detail: `HTTP 429: ${ZERO}` })).toBe(true);
    expect(isAccountQuotaFailure(ZERO, context)).toBe(true);
    expect(isAccountQuotaFailure("429 Too many requests. Requests per Minute (actual/limit): 61/60.", context)).toBe(false);
    expect(isAccountQuotaFailure("No API key found for provider \"xai\". Auth store: /x. limit: 0", context)).toBe(false);
    expect(isAccountQuotaFailure("", undefined)).toBe(false);
    expect(isAccountQuotaFailure(undefined, undefined)).toBe(false);
  });
});

describe("a turn refused because of the picture on it (TASK-2261)", () => {
  it.each([
    "400 Failed to deserialize the JSON body into the target type: messages[0]: unknown variant `image_url`, expected `text`",
    "Model does not support images",
    "No image model configured",
    "HTTP 400: image input is not supported for this model",
    "This model does not support vision",
  ])("says what to do instead of relaying %j", (raw) => {
    expect(isPictureRefused(raw)).toBe(true);
    const text = describeChatFailure(raw);
    expect(text).toMatch(/cannot look at pictures right now/);
    expect(text).toMatch(/without the picture/);
    expect(text).not.toContain("image_url");
  });

  it("reads OpenClaw's markdown-escaped rendering of the same error", () => {
    const stored = "LLM request rejected: Failed to deserialize the JSON body into the target type\\: messages\\[0\\]\\: unknown variant \\`image\\_url\\`, expected \\`text\\`";
    expect(isPictureRefused(stored)).toBe(true);
    expect(describeChatFailure(stored)).toMatch(/cannot look at pictures right now/);
  });

  it("reads the provider's detail line too", () => {
    expect(describeChatFailure("LLM request failed", { detail: "unknown variant `image_url`" } as never))
      .toMatch(/cannot look at pictures right now/);
  });

  it("does not claim a picture where the failure has nothing to do with one", () => {
    expect(isPictureRefused("Request exceeds the size limit")).toBe(false);
    expect(isPictureRefused("image generation is not available on this plan")).toBe(false);
    expect(isPictureRefused("image generation is not supported by this provider")).toBe(false);
    expect(isPictureRefused("This model does not support image generation")).toBe(false);
    expect(isPictureRefused("Provider does not support image generation.")).toBe(false);
  });
});

// TASK-3485: the Codex plugin refuses a model its Codex is too old for, and its
// remedy is an `npm i -g` that fails with EACCES on a box.
describe("a model that needs a newer Codex (TASK-3485)", () => {
  // The core's own line, as `@openclaw/codex` 2026.12.6 words it.
  const CORE = 'gpt-6.3-astra needs a newer Codex than 0.174.0. Update your global Codex with "npm i -g @openai/codex", then restart the Gateway. Or choose another model.';

  it("points at a ClawBox update, never at npm", () => {
    const text = describeChatFailure(CORE);
    expect(text).toBe(
      "That message did not go through — gpt-6.3-astra needs a newer Codex than this box runs. A ClawBox update brings it: update the box in Settings, under Updates, then send it again. Or pick another model in the header.",
    );
    expect(text).not.toMatch(/npm|@openai\/codex|restart the Gateway|0\.174\.0/);
  });

  it("reads it in the gateway's framing, its detail line and a chain the picked model led", () => {
    for (const shown of [
      describeChatFailure(`Error: ⚠️ Agent failed before reply: ${CORE}`),
      describeChatFailure("LLM request failed", { provider: "openai", model: "openai/gpt-6.3-astra", detail: CORE }),
      describeChatFailure(`All models failed (2): openai/gpt-6.3-astra: ${CORE} | deepseek/deepseek-v4-flash: rate limit reached`),
    ]) {
      expect(shown).toMatch(/^That message did not go through — gpt-6\.3-astra needs a newer Codex/);
      expect(shown).toMatch(/Settings, under Updates/);
      expect(shown).not.toContain("npm");
    }
  });

  it("names the chat's model when the line names none", () => {
    const text = describeChatFailure("needs a newer Codex than 0.174.0. Update your global Codex", { model: "openai/gpt-6.3-astra" });
    expect(text).toMatch(/— gpt-6\.3-astra needs a newer Codex/);
  });

  it("never echoes a credential-shaped or handle-shaped label from the line", () => {
    for (const label of ["sk-exampleSecret", "123e4567-e89b-12d3-a456-426614174000"]) {
      const text = describeChatFailure(`${label} needs a newer Codex than 0.174.0`);
      expect(text).not.toContain(label);
      expect(text).toBe(
        "That message did not go through — the current model needs a newer Codex than this box runs. A ClawBox update brings it: update the box in Settings, under Updates, then send it again. Or pick another model in the header.",
      );
    }
  });

  it("drops an overlong label rather than showing its tail", () => {
    const label = `sk-${"A".repeat(120)}`;
    const text = describeChatFailure(`${label} needs a newer Codex than 0.174.0`);
    expect(text).not.toContain("AAAA");
    expect(text).toMatch(/— the current model needs a newer Codex/);
  });

  it("leaves a chain alone when only a fallback said it", () => {
    const text = describeChatFailure(`All models failed (2): anthropic/claude-opus-5-5: rate limit reached | openai/gpt-6.3-astra: ${CORE}`);
    expect(text).not.toMatch(/newer Codex/);
  });

  it("says the same under a reply a fallback wrote", () => {
    const shown = describeFallbackReply({
      provider: "openai",
      model: "openai/gpt-6.3-astra",
      servedModel: "deepseek/deepseek-v4-flash",
      detail: CORE,
    });
    expect(shown).toBe(
      "This reply came from deepseek-v4-flash, not gpt-6.3-astra: gpt-6.3-astra needs a newer Codex than this box runs. A ClawBox update brings it: update the box in Settings, under Updates, to get gpt-6.3-astra back.",
    );
  });
});

describe("a box too short of memory to start a CLI live session (TASK-3583)", () => {
  // The core's own line (OpenClaw 2026.12.6, cli-live-session-registry), failover reason `overloaded`.
  const CORE = "Host memory is too low for another CLI live session.";

  it("says the box is short of memory, what holds it and what to do — not the provider's trouble", () => {
    for (const shown of [
      describeChatFailure(CORE),
      describeChatFailure("LLM request failed", { reason: "overloaded", provider: "anthropic", model: "anthropic/claude-opus-5", detail: CORE }),
      describeChatFailure("agent run failed", { reason: "overloaded", provider: "openai", detail: "cli_live_session_host_memory" }),
    ]) {
      expect(shown).toMatch(/^That message did not go through — this box is short of free memory/);
      expect(shown).toContain("local AI model");
      expect(shown).toContain("Settings → AI → AI on this box");
      expect(shown).not.toMatch(/having trouble|Nothing is broken|Anthropic|OpenAI/);
    }
  });

  it("is the picked model's own refusal, not a fallback's (TASK-3583)", () => {
    // The picked model short of memory, a fallback then rate-limited: the memory is why.
    expect(describeChatFailure(`All models failed (2): anthropic/claude-opus-5: ${CORE} | deepseek/deepseek-v4-flash: 429 rate limit reached`))
      .toMatch(/^That message did not go through — this box is short of free memory/);
    // The picked model overloaded, a fallback CLI short of memory: the provider's trouble.
    expect(describeChatFailure(`All models failed (2): openai/gpt-5.5: HTTP 529: Overloaded | anthropic/claude-opus-5: ${CORE}`))
      .not.toMatch(/short of free memory/);
  });

  it("still reads a provider's own overload as the provider's", () => {
    expect(describeChatFailure("LLM request failed", { reason: "overloaded", provider: "anthropic", detail: "HTTP 529: Overloaded" }))
      .toMatch(/Anthropic is having trouble right now/);
  });

  it("explains a fallback reply the same way", () => {
    const shown = describeFallbackReply({ reason: "overloaded", provider: "anthropic", model: "anthropic/claude-opus-5", detail: CORE, servedModel: "deepseek/deepseek-v4-flash" });
    expect(shown).toMatch(/^This reply came from deepseek-v4-flash, not claude-opus-5: this box was short of free memory/);
    expect(shown).toContain("Settings → AI → AI on this box");
    expect(shown).not.toContain("comes back on its own");
  });
});
