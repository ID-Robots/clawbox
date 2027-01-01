/**
 * The assistant's first line in a call: a new one, or one that goes on after a
 * pause. None of them can be answered with a bare "yes". What is said next goes
 * to the assistant as an ordinary turn of the chat, and a "yes" meant for "can
 * you hear me?" would answer whatever the chat had asked last.
 */

type Line = readonly [key: string, english: string];

const NEW: readonly Line[] = [
  ["call.greet.new1", "Hi{name}! I'm listening."],
  ["call.greet.new2", "Hello{name}! What can I do for you?"],
  ["call.greet.new3", "I'm here{name}. Go ahead."],
];
const BACK: readonly Line[] = [
  ["call.greet.back1", "I'm back{name}. Go ahead."],
  ["call.greet.back2", "Here I am again{name}. I'm listening."],
  ["call.greet.back3", "We're connected again{name}. Let's go on."],
];

/** Kept in the browser, so that a reload does not bring the same words again. */
const LAST_KEY = "clawbox-call-greeting";
const last = { new: -1, back: -1 };

function next(kind: keyof typeof last, count: number): number {
  let before = last[kind];
  try { before = Number(localStorage.getItem(`${LAST_KEY}-${kind}`) ?? before); } catch { /* a browser that keeps nothing: this page remembers */ }
  const now = Number.isInteger(before) && before >= 0 ? (before + 1) % count : 0;
  last[kind] = now;
  try { localStorage.setItem(`${LAST_KEY}-${kind}`, String(now)); } catch { /* as above */ }
  return now;
}

/** In the language `tr` speaks, other words than the time before. `name`: what the owner is called, if the box was told. */
export function callGreeting(tr: (key: string, english: string, params?: Record<string, string>) => string, resumed: boolean, name?: string): string {
  const lines = resumed ? BACK : NEW;
  const [key, english] = lines[next(resumed ? "back" : "new", lines.length)];
  return tr(key, english, { name: name ? tr("call.greet.name", ", {name}", { name }) : "" });
}
