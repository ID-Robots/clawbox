// Lean mode for the on-device model: which turns get it, the short system
// prompt they get instead of OpenClaw's, and the few tools they keep.
//
// WHY. The full OpenClaw system prompt measured 44,823 characters on a box —
// 13,351 prompt tokens before the user's first word — plus a skills index and
// the Tool Search controls. Gemma 4 E2B, the ~2B model llama.cpp serves on the
// box, drowns in it: it answered a Bulgarian question in Russian, recited its
// own rules and gave up on "make me an app" after one tool_search. With this
// prompt and its few tools it does what it is asked (reports/clawbox/local-ai/BENCHMARK.md).
// What it cannot do itself (building, coding, long research) it hands to a
// Coding Agent run on one of the owner's cloud providers.
//
// Everything here is pure, so the plugin's decisions are testable off the box
// (src/tests/unit/openclaw-local-lean-plugin.test.ts).

/** The on-device llama.cpp provider, as OpenClaw names it (ai-models/configure). */
export const LOCAL_PROVIDER = "llamacpp";

/**
 * The tools a lean turn keeps. `read` and `write` stay direct (OpenClaw keeps
 * its core file tools visible); the others sit in OpenClaw's Tool Search
 * catalog, which OpenClaw turns on for every model when `tools.toolSearch` is
 * unset, and are reached through one `dispatch_action` (`tool_call` before
 * OpenClaw 2026.11.3). MCP tools carry their
 * server's prefix (`clawbox__`). On OpenClaw 2026.11.5+ the hook's `toolsAllow`
 * only narrows which tools may be called, so scripts/gateway-pre-start.sh also
 * writes this list as `tools.byProvider.llamacpp.allow` (_LOCAL_LEAN_TOOLS
 * there; src/tests/unit/gateway-pre-start-local-lean-tools.test.ts holds the two
 * together).
 */
export const LEAN_TOOLS = Object.freeze([
  "read",
  "write",
  "clawbox__webapp_create",
  "web_fetch",
  "web_search",
  "clawbox__browser_open",
  "clawbox__coding_agent_run",
  "clawbox__coding_agent_status",
]);

/** Turns that keep OpenClaw's full prompt: their contracts (HEARTBEAT_OK, memory flush) live in it. */
const FULL_PROMPT_TRIGGERS = new Set(["heartbeat", "memory"]);

/** The agent's primary model, `provider/model`: its own, else the defaults'. Null when none is set. */
export function primaryModel(cfg, agentId) {
  const own = agentId ? cfg?.agents?.entries?.[agentId]?.model : undefined;
  const model = own ?? cfg?.agents?.defaults?.model;
  if (typeof model === "string") return model.trim() || null;
  return typeof model?.primary === "string" && model.primary.trim() ? model.primary.trim() : null;
}

/**
 * The provider this turn runs on. The pinned core names it in the hook context
 * (`modelProviderId`, set from the attempt's own model), so a cloud fallback
 * attempt after a local failure, a `/model` switch and a `--model` run all
 * count as what they are; the configured primary only when the core does not say.
 */
export function turnProvider(ctx, cfg) {
  const fromCore = typeof ctx?.modelProviderId === "string" ? ctx.modelProviderId.trim().toLowerCase() : "";
  if (fromCore) return fromCore;
  const primary = primaryModel(cfg, typeof ctx?.agentId === "string" ? ctx.agentId : undefined);
  return primary && primary.includes("/") ? primary.split("/")[0].trim().toLowerCase() : "";
}

export function isLeanTurn(ctx, cfg) {
  if (typeof ctx?.trigger === "string" && FULL_PROMPT_TRIGGERS.has(ctx.trigger)) return false;
  return turnProvider(ctx, cfg) === LOCAL_PROVIDER;
}

/**
 * Whether OpenClaw's Tool Search is on — the same reading as the core's
 * `resolveToolSearchConfig`: unset or `true` is on, `false` is off, and an
 * object is on when it says `enabled: true` or sets any other key.
 */
export function toolSearchEnabled(cfg) {
  const value = cfg?.tools?.toolSearch;
  if (value === undefined || value === null || value === true) return true;
  if (value === false) return false;
  if (typeof value !== "object" || Array.isArray(value)) return true;
  if (typeof value.enabled === "boolean") return value.enabled;
  return Object.keys(value).some((key) => key !== "enabled");
}

// ---- the language of one message --------------------------------------------

const NAMES = {
  bg: "Bulgarian", ru: "Russian", uk: "Ukrainian", sr: "Serbian", mk: "Macedonian",
  en: "English", de: "German", fr: "French", es: "Spanish", it: "Italian", pt: "Portuguese",
  nl: "Dutch", sv: "Swedish", pl: "Polish", cs: "Czech", tr: "Turkish", ro: "Romanian",
  el: "Greek", ar: "Arabic", he: "Hebrew", hi: "Hindi", th: "Thai",
  ja: "Japanese", zh: "Chinese", ko: "Korean",
};

/** Close neighbours a small model confuses a language with, named in the hint. */
const NOT_TO_BE_CONFUSED_WITH = { bg: "ru", uk: "ru", sr: "ru", mk: "bg", pt: "es", nl: "de" };

const count = (text, re) => (text.match(re) || []).length;

// Whole-word cues. Words two neighbours share ("да", "на", "как", "файл") are
// left out on purpose: only words that separate the languages count. Bounded by
// any letter, not `\b`, which in JavaScript knows only ASCII letters and would
// never match "qué" or "você".
const cues = (words) => new RegExp(`(?<!\\p{L})(?:${words.join("|")})(?!\\p{L})`, "giu");
const WORDS = {
  bg: cues(["какво", "мога", "можеш", "може", "можете", "съм", "си", "сме", "сте", "ще", "това", "тази", "тези", "които", "който", "която", "нещо", "здравей", "здрасти", "благодаря", "моля", "със", "към", "защо", "кога", "къде", "кой", "коя", "искам", "направи", "запиши", "въпрос", "отговор", "ли", "също", "днес", "сега", "само", "ако"]),
  ru: cues(["что", "это", "мне", "меня", "вам", "вы", "также", "которые", "который", "пожалуйста", "помочь", "здравствуйте", "привет", "могу", "можешь", "сейчас", "только", "если", "почему", "когда", "где", "хочу", "сделай", "спасибо", "сегодня"]),
  uk: cues(["що", "це", "як", "мені", "дякую", "привіт", "зараз", "тільки", "якщо", "чому", "коли", "зроби", "сьогодні"]),
  en: cues(["the", "and", "is", "are", "you", "what", "can", "how", "why", "please", "make", "me", "my", "it", "of", "to", "this", "that", "with", "for", "does", "write", "tell", "file", "app"]),
  de: cues(["der", "die", "das", "und", "ist", "sind", "nicht", "ein", "eine", "ich", "du", "wie", "was", "warum", "bitte", "mit", "von", "zu", "den", "dem", "des", "im", "auf", "kannst", "mir", "mach", "schreib", "erklären"]),
  fr: cues(["le", "les", "et", "est", "sont", "je", "vous", "qui", "quoi", "pourquoi", "comment", "avec", "pour", "dans", "une", "des", "du", "fais", "moi", "peux"]),
  es: cues(["el", "los", "las", "y", "es", "son", "yo", "tú", "usted", "qué", "cuál", "cómo", "por", "para", "con", "una", "del", "hazme", "puedes", "dime"]),
  it: cues(["il", "lo", "gli", "è", "sono", "io", "che", "cosa", "come", "perché", "della", "fammi", "puoi", "dimmi"]),
  pt: cues(["os", "é", "são", "eu", "você", "qual", "com", "uma", "um", "não", "faz", "pode"]),
  nl: cues(["het", "een", "zijn", "ik", "jij", "wat", "hoe", "waarom", "met", "voor", "van", "niet", "maak", "kun", "mij", "alsjeblieft"]),
  sv: cues(["och", "är", "jag", "vad", "hur", "varför", "inte", "ett", "det", "gör", "kan", "mig", "snälla"]),
  pl: cues(["jest", "są", "ja", "ty", "co", "jak", "dlaczego", "dla", "nie", "się", "zrób", "możesz", "proszę"]),
  cs: cues(["je", "jsou", "já", "proč", "pro", "ne", "se", "udělej", "můžeš", "prosím"]),
  tr: cues(["ve", "bir", "bu", "ne", "nasıl", "neden", "için", "ile", "değil", "benim", "bana", "yap", "lütfen"]),
  ro: cues(["și", "este", "sunt", "eu", "ce", "cum", "cu", "pentru", "nu", "fă", "poți", "îmi"]),
};

// Letters only one language of a script family uses.
const LETTERS = {
  bg: /[Ѐ-ӿ]ъ[Ѐ-ӿ]|ѝ/giu,
  ru: /[ыэё]/giu,
  uk: /[іїєґ]/giu,
  sr: /[ђћџљњј]/giu,
  mk: /[ѓќѕ]/giu,
  de: /[ßäöü]/gi,
  es: /[ñ¿¡]/gi,
  fr: /[çœêèàù]/gi,
  pt: /[ãõ]/gi,
  sv: /[å]/gi,
  pl: /[łąęśźżń]/gi,
  cs: /[řěůť]/gi,
  tr: /[ğşı]/gi,
  ro: /[ăâîșț]/gi,
};

/**
 * The language of one message, as a code from NAMES, or null when the text does
 * not say clearly — a null costs the turn only the hint, never the turn.
 */
export function detectLanguage(raw) {
  if (typeof raw !== "string") return null;
  // Drop what is not the person's words: code, links, bracketed metadata.
  const text = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\[[^\]]{0,80}\]/g, " ")
    .slice(0, 4000);
  const scripts = {
    cyr: count(text, /\p{Script=Cyrillic}/gu),
    lat: count(text, /\p{Script=Latin}/gu),
    grk: count(text, /\p{Script=Greek}/gu),
    arb: count(text, /\p{Script=Arabic}/gu),
    heb: count(text, /\p{Script=Hebrew}/gu),
    dev: count(text, /\p{Script=Devanagari}/gu),
    tha: count(text, /\p{Script=Thai}/gu),
    han: count(text, /\p{Script=Han}/gu),
    kana: count(text, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu),
    hang: count(text, /\p{Script=Hangul}/gu),
  };
  const total = Object.values(scripts).reduce((a, b) => a + b, 0);
  if (total < 2) return null;
  if (scripts.kana > 0 && scripts.kana + scripts.han >= total * 0.3) return "ja";
  if (scripts.hang >= total * 0.3) return "ko";
  if (scripts.han >= total * 0.3) return "zh";
  for (const [script, code] of [["grk", "el"], ["arb", "ar"], ["heb", "he"], ["dev", "hi"], ["tha", "th"]]) {
    if (scripts[script] >= total * 0.5) return code;
  }
  const family = scripts.cyr >= total * 0.5
    ? ["bg", "ru", "uk", "sr", "mk"]
    : scripts.lat >= total * 0.5
      ? ["en", "de", "fr", "es", "it", "pt", "nl", "sv", "pl", "cs", "tr", "ro"]
      : null;
  if (!family) return null;
  let best = null;
  let bestScore = 0;
  let second = 0;
  for (const code of family) {
    const score = (WORDS[code] ? count(text, WORDS[code]) : 0) + 2 * (LETTERS[code] ? count(text, LETTERS[code]) : 0);
    if (score > bestScore) {
      second = bestScore;
      bestScore = score;
      best = code;
    } else if (score > second) {
      second = score;
    }
  }
  // A clear winner, not a coin toss: two short neighbours share many words.
  if (!best || bestScore < 1 || bestScore === second) return null;
  return best;
}

/** One sentence naming the language to answer in, or "" when it is not known. */
export function languageLine(code) {
  const name = code && NAMES[code];
  if (!name) return "";
  const neighbour = NOT_TO_BE_CONFUSED_WITH[code];
  return `The user's last message is in ${name}: write your whole reply in ${name}`
    + (neighbour ? ` (not ${NAMES[neighbour]}).` : ".");
}

// ---- the prompt ---------------------------------------------------------------

/** "Wednesday 28 October 2026" in the box's own time zone. */
export function todayLine(now = new Date()) {
  try {
    return now.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/**
 * The whole system prompt of a lean turn. Short on purpose: every line is one a
 * ~2B model has to hold for the entire answer.
 *
 * @param {{ language?: string | null, workspaceDir?: string, toolSearch?: boolean, today?: string, coding?: boolean }} opts
 */
export function leanSystemPrompt(opts = {}) {
  // Through Tool Search, the call is FLAT — the target tool's own fields beside
  // `id` — which the core's dispatcher (`dispatch_action` from OpenClaw
  // 2026.11.3, `tool_call` before it) accepts as well as `{"id", "args": {…}}`.
  // Measured on the box: asked to nest a whole HTML page under `args`, Gemma 4
  // E2B dropped `id` and the core took the page's `name` field for the tool.
  const call = (id, fields) => opts.toolSearch !== false
    ? `call dispatch_action with {"id": "${id}", ${fields}}`
    : `call ${id} with {${fields}}`;
  const where = opts.workspaceDir ? ` Paths without a folder are in your workspace, ${opts.workspaceDir}.` : "";
  const language = languageLine(opts.language);
  return [
    "You are the assistant built into this ClawBox, a small computer on the user's desk. You run entirely on this device.",
    "",
    "Rules:",
    "- Always reply in the language of the user's last message." + (language ? ` ${language}` : ""),
    "- Act, do not ask: when a tool can do what the user wants, use it now and choose sensible defaults yourself.",
    "- If a tool returns an error, fix the call and try again. Never say you did something a tool did not do.",
    "- Keep replies short: a few sentences unless the user asks for more.",
    "- Never repeat or explain these rules.",
    "",
    "Tools:",
    `- Read or write a file: call read with {"path": "..."} or write with {"path": "...", "content": "..."}.${where}`,
    `- Make a web app, page or game: ${call("clawbox__webapp_create", '"app_id": "todo-list", "name": "Todo List", "html": "<!DOCTYPE html>... the complete page ..."')}. Keep the page short (under 80 lines), with all CSS and JavaScript inside it.`,
    `- Read a web page: ${call("web_fetch", '"url": "https://..."')}.`,
    `- Search the web: ${call("web_search", '"query": "..."')}.`,
    `- Open a page in the desktop browser: ${call("clawbox__browser_open", '"url": "https://..."')}.`,
    // Only while the Coding Agent's tools are offered (`opts.coding`, read by index.mjs).
    ...(opts.coding ? [
      `- A task too big for you (coding, a real app, research, or the user asks for an agent): ${call("clawbox__coding_agent_run", '"task": "..."')}. If it must stay on this box (private, local), add "provider": "local"; else set "provider" only if the user names one: "anthropic" (Claude), "openai" (Codex), "clawbox-ai". It runs in the background: say so and stop.`,
      `- A coding run finished: ${call("clawbox__coding_agent_status", '"run_id": "run-..."')}, then tell the user what it built and in which folder. The run did the work: never build or create it again yourself.`,
    ] : []),
    "",
    `Today is ${opts.today || todayLine()}.`,
  ].join("\n");
}

/**
 * The `before_prompt_build` answer for one turn: the lean prompt and tool set on
 * the on-device model, nothing anywhere else — every cloud turn keeps
 * OpenClaw's full prompt and tools untouched.
 *
 * `toolsAllow` can only NARROW what policy already allows (the core intersects
 * it), so it can never hand the local model a tool the owner switched off.
 */
export function promptBuild(event, ctx, cfg, now = new Date(), coding = false) {
  if (!isLeanTurn(ctx, cfg)) return undefined;
  const message = typeof event?.currentUserMessage === "string" && event.currentUserMessage.trim()
    ? event.currentUserMessage
    : event?.prompt;
  return {
    systemPrompt: leanSystemPrompt({
      language: detectLanguage(message),
      workspaceDir: typeof ctx?.workspaceDir === "string" ? ctx.workspaceDir : undefined,
      toolSearch: toolSearchEnabled(cfg),
      today: todayLine(now),
      coding,
    }),
    toolsAllow: [...LEAN_TOOLS],
  };
}

/**
 * Whether this box's ClawBox MCP server offers the Coding Agent's tools, from
 * `GET /setup-api/coding-agent/status` — the reading mcp/lib/context.ts
 * (`probeCodingAgent`) registers them by: switched on and a provider ready.
 * Not under the local-only AI lock: a hand-off goes to a cloud model, never
 * to the box's own engine, which is this model (TASK-3583).
 */
export function codingOffered(status) {
  if (!status || status.enabled !== true || status.cloudAiLocked === true) return false;
  const any = status.readiness?.anyProviderReady;
  return typeof any === "boolean" ? any : status.ready === true;
}

// ---- which model asked for a coding run (TASK-3660 P2) ----------------------

/** The Coding Agent's run tool and the one that tells a run something (TASK-4135), as the ClawBox MCP server names them. */
const CODING_RUN_TOOL = /(?:^|__)coding_(?:agent_run|run_message)$/;

/**
 * The task of a call to the Coding Agent's run tool, or the text of one that
 * tells a run something; null for any other
 * call: the tool called directly, or through Tool Search's dispatcher with the
 * tool's own fields flat beside `id` or nested under `args`.
 */
export function codingRunTask(toolName, params) {
  if (!params || typeof params !== "object") return null;
  const direct = typeof toolName === "string" && CODING_RUN_TOOL.test(toolName);
  const dispatched = typeof params.id === "string" && CODING_RUN_TOOL.test(params.id);
  if (!direct && !dispatched) return null;
  const field = (direct ? toolName : params.id).endsWith("coding_run_message") ? "text" : "task";
  const task = typeof params[field] === "string" ? params[field] : params.args && typeof params.args === "object" ? params.args[field] : undefined;
  return typeof task === "string" && task.trim() ? task : null;
}

/**
 * The parameter of both tools that carries this call's note id to the box's route,
 * which takes only the note under that id (`takeTurnNote`).
 */
export const TURN_NOTE_PARAM = "turn_note";

/**
 * A call to one of the two (`codingRunTask`) with `call` as its note id, set beside
 * its task or text (flat, or under the dispatcher's `args`) over whatever the model
 * wrote there; null for any other call.
 */
export function withTurnNote(toolName, params, call) {
  if (!codingRunTask(toolName, params)) return null;
  // Both places a dispatcher may read the tool's fields from: no id the model wrote survives in either.
  const nested = params.args && typeof params.args === "object" && !Array.isArray(params.args);
  return { ...params, [TURN_NOTE_PARAM]: call, ...(nested ? { args: { ...params.args, [TURN_NOTE_PARAM]: call } } : {}) };
}

/** The tools about voice calls, those that reach the asker's own desktop (TASK-4107) and those of a connected account (TASK-4097, TASK-4098), as the ClawBox MCP server names them. The last two with its prefix: an MCP server the owner added may name its own tools `slack_…` or `ui_open_app` too, and gets no conversation of ours. */
const PERSON_TOOL = /(?:^|__)(?:call_(?:end|pause|ring|state)|clawbox__(?:call_screen|ui_open_app|ui_desktop_(?:state|arrange)|clawdle_open|prime_radiant_window(?:_look)?|(?:microsoft|slack)_[a-z_]+))$/;
const DESKTOP_TOOL = /(?:^|__)clawbox__(?:(?:ui_|clawdle_|prime_radiant_)[a-z_]+|call_screen)$/;
const ACCOUNT_TOOL = /(?:^|__)clawbox__(?:microsoft|slack)_[a-z_]+$/;
const SCREEN_TOOL = /(?:^|__)clawbox__call_screen$/;
/** Tool Search's dispatcher, the core's own: it alone names the tool it calls in `id`. */
const DISPATCHER = /^(?:dispatch_action|tool_call)$/;

const CHANNEL_CONVERSATION = /^agent:[^:]+:[^:]+:(?:[^:]+:)?(?:direct|group|channel):/i;

/** The channel a message came in by (`telegram:1002`), empty when not known; on the desktop it is `webchat`, or the conversation's own name. */
const channelOf = (requester, channelId) => requester?.channel ?? String(channelId ?? "").replace(/^agent:.*/i, "").split(":")[0];

/**
 * Somebody in a channel (Telegram, Discord, …) whom OpenClaw does not know as
 * the box's owner: a second contact, a member of a server or a group, and any
 * sender it does not name in a conversation of a channel's. Direct messages may
 * all be in the main one, so the channel counts, not the conversation alone. The
 * desktop is `webchat`; a schedule or a sub-agent is no conversation.
 */
export function isGuest(requester, sessionKey, channelId) {
  const channel = channelOf(requester, channelId);
  if (channel === "webchat" || requester?.senderIsOwner === true) return false;
  return Boolean(requester?.senderId) || CHANNEL_CONVERSATION.test(String(sessionKey)) || (channel !== "" && /^agent:[^:]+:[^:]+$/.test(String(sessionKey)));
}

/**
 * A call to one of them with the conversation it is made in, set like the run
 * tool's note over whatever the model wrote there; null for any other call.
 * A look at the screen shared in a call is for a turn of that very call (TASK-4113), so its run is named as well: a page names a spoken turn after its call,
 * and a live call's run, which the gateway names, goes with when it `began`.
 * The box ends only that person's own voice call, moves only their desktop, and rings, tells of rings and
 * uses a connected account for the owner alone (TASK-4077, TASK-4097); it believes the name only with what `sign` puts before it: a model can write any name.
 */
export function withConversation(toolName, params, sessionKey, sign, requester, channelId, runId, began) {
  const call = params && typeof params === "object" ? params : {};
  const calls = (tool) => tool.test(String(toolName)) || (DISPATCHER.test(String(toolName)) && tool.test(String(call.id)));
  if (!calls(PERSON_TOOL)) return null;
  // The conversation does not tell a guest from the owner (a group, or all direct messages in one), so a connected account is told "guest" instead (`ownerAsks`).
  const guest = isGuest(requester, sessionKey, channelId) && calls(ACCOUNT_TOOL);
  // A channel's message can be in the main conversation, which a desktop's chat shows as well: named with its channel, it is not taken for one from that desktop (`askedIn`).
  // A live call's run (`talk-…`) goes by the channel that conversation was last answered in, and is spoken on a desktop all the same.
  const desktop = calls(DESKTOP_TOOL) && !String(runId).startsWith("talk-");
  const channel = desktop ? channelOf(requester, channelId) : "";
  const from = channel && channel !== "webchat" ? ` ${channel}` : "";
  const run = calls(SCREEN_TOOL) && /^[\w-]+$/.test(String(runId ?? "")) ? `run=${runId}${began ? `@${began}` : ""} ` : "";
  const conversation = guest ? sign("guest") : typeof sessionKey === "string" && sessionKey ? sign(run + sessionKey + from) : "";
  const nested = call.args && typeof call.args === "object" && !Array.isArray(call.args);
  return { ...call, conversation, ...(nested ? { args: { ...call.args, conversation } } : {}) };
}

/**
 * The note the box's run and message routes read to tell which model made the call
 * (`takeTurnNote` in src/lib/local-handoff.ts): the file name is the
 * route's `turnNoteName` — sha256 of the trimmed task, 32 hex digits — then
 * `call`, this call's own id, so no other call's note is written over it; the
 * body says whether the model that ran the tool is the on-device one, which it
 * is and how hard it thought (`turn`), each left out when not known.
 */
export function turnNote(task, provider, now = Date.now(), sha256Hex, call, turn = {}) {
  return {
    name: `${sha256Hex(task.trim()).slice(0, 32)}.${call}.json`,
    body: JSON.stringify({ local: provider === LOCAL_PROVIDER, provider, at: now, model: turn.model, effort: turn.effort }),
  };
}
