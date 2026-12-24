import type { DemoBox, DemoTurn } from "@/lib/chat-demo/backend";
import type { DemoScene, Director } from "@/lib/chat-demo/director";
import type { ReplyBook, ReplyPage } from "@/lib/chat-demo/reply-books";
import { turnPage } from "@/lib/chat-demo/scenes";
import { BOOKS, DRAFTS, type TalkLanguage } from "./books";
import { codingReply } from "./coding-talk";

/**
 * The free conversation of the demo desktop: what is typed or pressed is looked
 * up in the books, and what they do not hold is answered as what it is, a demo.
 * No model is behind any of it.
 */

/** Where a conversation can start, and what a visitor's own words are taken for. */
const THEMES: { start: string; when: RegExp; intro?: Record<TalkLanguage, string> }[] = [
  { start: "hello.mail", when: /mail|inbox|имейл|поща|писма/ },
  { start: "launch.start", when: /market|launch|\bposts?\b|campaign|newsletter|advert|promot|\bads?\b|\bsell|sale|social|маркет|реклам|кампани|публикаци|пост(?:а|ове|ът)?(?![а-я])|бюлетин|прода|пускан|промоц/, intro: { en: "Let us take one example for the demo: 40 new harbour mugs, on sale from Friday.", bg: "За демото да вземем един пример: 40 нови чаши „Пристанище“, в продажба от петък." } },
  { start: "table.start", when: /\btable|restaurant|dinner|reserv|\bbook\b|ресторант|маса|вечеря|резерв|хапн/, intro: { en: "For the demo I take Saturday evening, four people.", bg: "За демото вземам събота вечер, за четирима." } },
  { start: "app.start", when: /\bapps?\b|\bbuild|website|program|\btools?\b|приложени|апликаци|сайт|програм|инструмент/, intro: { en: "Let us take one example for the demo: an app that remembers who borrowed your tools.", bg: "За демото да вземем един пример: приложение, което помни кой ти е взел инструментите." } },
  { start: "hello.health", when: /health|\bstatus|backup|\bdisk|temperatur|storage|наред ли|състояни|бекъп|архив|диск|температур/ },
  { start: "today.start", when: /today|\bday\b|calendar|schedul|remind|birthday|gift|present|tomorrow|днес|утре|календар|график|подарък|рожден|напомн|задач|среща/ },
  { start: "printer.start", when: /printer/ },
  { start: "basil.start", when: /basil|\bplants?\b/ },
  { start: "hello.can", when: /what can you|can you do|\bhelp|who are you|^(?:hello|hi|hey)\b|какво можеш|помощ|помогни|кой си|^(?:здравей|здрасти|привет|добр)/ },
];
const THANKS = /^(?:thank|thanks|thx|благодар|мерси)/;
const YES = /^(?:yes|yep|ok|okay|sure|go ahead|да|добре|ок|давай|става)(?![а-яa-z])/;
const NO = /^(?:no|nope|не|недей)(?![а-яa-z])/;
const STARTERS = ["launch.start", "app.start", "table.start", "today.start"];

const WORDS: Record<TalkLanguage, { thanks: string; unknown: string }> = {
  en: { thanks: "You are welcome.", unknown: "This is a demo: my answers are scripted, and I have none for that. No model or account is behind me.\n\nThese I can really talk about:" },
  bg: { thanks: "Моля.", unknown: "Това е демо: отговорите ми са написани предварително и за това нямам. Зад мен няма модел, нито акаунт.\n\nЗа тези неща обаче можем да си говорим:" },
};

/** Where one conversation stands. */
export interface TalkState { language: TalkLanguage; theme: string | null; offered: string[]; seen: Set<string>; last: string | null }
export const newTalk = (language: TalkLanguage = "en"): TalkState => ({ language, theme: null, offered: [], seen: new Set(), last: null });

export interface TalkAnswer { language: TalkLanguage; id: string | null; page: ReplyPage }

const stems = (text: string) => new Set((text.toLowerCase().match(/[\p{L}\d]+/gu) ?? []).filter((w) => w.length > 3 || /\d/.test(w)).map((w) => w.slice(0, 5)));

/** The page whose words the text shares most of; nothing on a single shared word. */
function nearest(book: ReplyBook, ids: string[], text: string): string | undefined {
  const said = stems(text);
  let best: string | undefined, most = 0;
  for (const id of ids) {
    const words = stems(`${book[id].label} ${book[id].send}`);
    const shared = [...words].filter((w) => said.has(w)).length;
    const score = shared >= 2 || (shared === 1 && said.size <= 2) ? shared + shared / words.size : 0;
    if (score > most) [best, most] = [id, score];
  }
  return best;
}

/** Up to three places to go on from, the ones not visited first. */
function starters(state: TalkState): string[] {
  const elsewhere = STARTERS.filter((id) => id.split(".")[0] !== state.theme);
  return [...elsewhere.filter((id) => !state.seen.has(id)), ...elsewhere.filter((id) => state.seen.has(id))].slice(0, 3);
}

/** What the demo says to `text`, and where that leaves the conversation. Pure, but for `state`. */
export function reply(state: TalkState, text: string): TalkAnswer {
  const words = text.replace(/^\[Attached file:.*\]$/gm, "").trim();
  if (/[а-я]/i.test(words)) state.language = "bg";
  else if (/[a-z]{2}/i.test(words)) state.language = "en";
  const { language } = state;
  const book = BOOKS[language];
  const low = words.toLowerCase();
  const ids = Object.keys(book);
  const open = state.offered.filter((id) => id in book);

  let id = ids.find((key) => book[key].send === words) ?? ids.find((key) => book[key].label.toLowerCase() === low);
  let intro: string | undefined;
  if (!id && THANKS.test(low)) return { language, id: null, page: { label: "", send: words, reply: WORDS[language].thanks, next: [] } };
  if (!id && YES.test(low)) id = open[0];
  if (!id && NO.test(low)) id = open.find((key) => key.endsWith(".noThanks"));
  // What is on screen first, then the rest of the theme.
  if (!id) id = nearest(book, open, words) ?? nearest(book, ids.filter((key) => state.theme !== null && key.startsWith(`${state.theme}.`) && !key.endsWith(".start")), words);
  if (!id) {
    const theme = THEMES.find((entry) => entry.start in book && entry.when.test(low));
    // Asked what the app should do, whatever is said is an answer; the demo has one app to show.
    const start = state.last === "hello.app" ? "app.start" : theme?.start;
    if (start) { id = start; intro = THEMES.find((entry) => entry.start === start)?.intro?.[language]; }
  }

  state.last = id ?? null;
  if (!id) {
    const next = starters(state);
    state.offered = next;
    return { language, id: null, page: { label: "", send: words, reply: WORDS[language].unknown, next } };
  }
  state.theme = id.split(".")[0];
  state.seen.add(id);
  const page = book[id];
  // The end of a theme is not the end of the conversation.
  const next = page.next.length ? page.next : starters(state);
  state.offered = next;
  return { language, id, page: { ...page, reply: intro ? `${intro}\n\n${page.reply}` : page.reply, next } };
}

/** The free chat's first screen: nothing in it yet, as on a new box. */
export const FREE: DemoScene = { id: "free", title: "Free chat", note: "", events: [], steps: [] };

export function layOut(box: DemoBox): void {
  for (const draft of DRAFTS) if (!box.drafts.has(draft.id)) box.drafts.set(draft.id, { state: "open", draft });
}

/** Answers every turn no scene has taken. One state per conversation: each tab goes its own way. */
export function talker(language: TalkLanguage): (stage: Director, turn: DemoTurn) => Promise<void> {
  const states = new Map<string, TalkState>();
  return async (stage, turn) => {
    const state = states.get(turn.key) ?? newTalk(language);
    states.set(turn.key, state);
    // What the Coding Agent's own cards send is a task for it, not talk.
    const coding = codingReply(turn.text, language);
    if (coding) { await turnPage(stage, turn, BOOKS[language], { label: "", send: turn.text, reply: coding.reply, tools: coding.tools, next: [] }); return; }
    const { language: spoken, page } = reply(state, turn.text);
    await turnPage(stage, turn, BOOKS[spoken], page);
    if (page.builds) void build(stage).catch(() => undefined);
  };
}

/** The run a "build it" started goes through its steps and ends, so its card does not stand still. */
async function build(stage: Director): Promise<void> {
  const { box } = stage;
  const id = box.runs[0]?.id;
  for (;;) {
    await stage.sleep(4500);
    const run = box.runs.find((r) => r.id === id);
    if (!run || run.status !== "running") { if (run?.status === "paused") continue; return; }
    const todos = run.todos as { content: string; status: string }[];
    const at = todos.findIndex((step) => step.status === "in_progress");
    const done = at === todos.length - 1;
    const next = { ...run, tokensUsed: (run.tokensUsed as number) + 23_700, todos: todos.map((step, i) => ({ ...step, status: i <= at ? "completed" : i === at + 1 ? "in_progress" : "pending" })), ...(done ? { status: "completed", completedAt: Date.now() } : {}) };
    box.runs = box.runs.map((r) => (r.id === id ? next : r));
    box.ringRuns();
    if (done) return;
  }
}
