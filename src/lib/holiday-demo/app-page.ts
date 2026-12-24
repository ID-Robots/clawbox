"use client";

/**
 * What a finished app shows on the pretend box: one small page that works.
 * Ticks and the count need no script, so the page is the same in the desktop's
 * sandboxed frame as in a tab of its own.
 */

type Words = [en: string, bg: string];
const PAGES: Record<string, { name: Words; about: Words; items: Words[] }> = {
  "garden-planner": {
    name: ["Garden planner", "Градински планер"],
    about: ["What to water today", "Какво да се полее днес"],
    items: [["Tomatoes, bed 1", "Домати, леха 1"], ["Peppers, bed 2", "Чушки, леха 2"], ["Beans by the fence", "Боб до оградата"], ["Basil in the greenhouse", "Босилек в оранжерията"], ["The young apple tree", "Младата ябълка"]],
  },
  "plant-watch": {
    name: ["Plant Watch", "Plant Watch"], about: ["Thirsty today", "Жадни днес"],
    items: [["Monstera, living room", "Монстерата в хола"], ["Basil, kitchen", "Босилекът в кухнята"], ["Cactus: not before Sunday", "Кактусът: не преди неделя"]],
  },
  "pantry-list": {
    name: ["Pantry List", "Pantry List"], about: ["What is running out", "Какво свършва"],
    items: [["Flour, half a bag", "Брашно, половин пакет"], ["Coffee, two spoons", "Кафе, две лъжици"], ["Olive oil", "Зехтин"], ["Rice", "Ориз"]],
  },
  "plant-watch-club": {
    name: ["Plant Watch Club", "Plant Watch Club"],
    about: ["Whose turn it is to water", "Чий ред е за поливане"],
    items: [["Fern, in the hall", "Папратта в коридора"], ["Two orchids, at the window", "Двете орхидеи до прозореца"], ["Rubber plant, upstairs", "Фикусът горе"], ["Mint, in the kitchen", "Ментата в кухнята"]],
  },
};
const PLAIN = {
  name: null,
  about: ["A small list to begin with", "Малък списък за начало"] as Words,
  items: [["Open it from the desktop", "Отвори го от работния плот"], ["Tick something", "Отметни нещо"], ["Ask in the chat for a change", "Поискай промяна в чата"]] as Words[],
};

const safe = (text: string) => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export function appPageHtml(id: string, locale: string): string {
  const page = PAGES[id] ?? PLAIN;
  const say = ([en, bg]: Words) => safe(locale === "bg" ? bg : en);
  const name = page.name ? say(page.name) : safe(id.split("-").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" "));
  return `<!doctype html><html lang="${locale === "bg" ? "bg" : "en"}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title><style>
:root{color-scheme:light dark;--ground:#f3f7f1;--card:#fff;--ink:#16281c;--soft:#4d6354;--line:#dbe6da;--mark:#2f7d43}
@media(prefers-color-scheme:dark){:root{--ground:#0f1a13;--card:#18271d;--ink:#eaf4ec;--soft:#a9c0af;--line:#294032;--mark:#6fcf87}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:var(--ground);color:var(--ink);font:16px/1.45 system-ui,sans-serif;padding:32px clamp(18px,6vw,56px)}
main{max-width:560px;margin:0 auto}h1{margin:0;font-size:28px;letter-spacing:-.02em}p{margin:4px 0 22px;color:var(--soft)}
ul{list-style:none;margin:0;padding:0;border:1px solid var(--line);border-radius:16px;background:var(--card);overflow:hidden}li+li{border-top:1px solid var(--line)}
label{display:flex;align-items:center;gap:14px;min-height:52px;padding:10px 18px;cursor:pointer}input{width:22px;height:22px;flex:none;accent-color:var(--mark)}
label:has(:checked) span{color:var(--soft);text-decoration:line-through}
</style><main><h1>${name}</h1><p>${say(page.about)}</p><ul>${page.items.map((item) => `<li><label><input type="checkbox"><span>${say(item)}</span></label></li>`).join("")}</ul></main></html>`;
}

/** Where an app lives on a box: its own path there. */
export const appAddress = (id: string) => `/apps/${id}/`;

const made = new Map<string, string>();
/** What a frame sent to such a path shows here, where no app answers: the page above. Null for any other address. */
export function appPageAt(address: string, locale: string): string | null {
  const id = /^\/apps\/([\w-]+)\//.exec(new URL(address, location.origin).pathname)?.[1];
  if (!id) return null;
  if (!made.has(id)) made.set(id, URL.createObjectURL(new Blob([appPageHtml(id, locale)], { type: "text/html" })));
  return made.get(id)!;
}
