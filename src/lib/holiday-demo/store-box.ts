"use client";

import type { ApiApp } from "@/components/store/model";
import type { HermesSkill, HermesSkillDetail, InstalledHermesSkill } from "@/lib/hermes-skills";
import { appAddress } from "./app-page";
import { json, wait, type AppAsk, type AppBox, type AppCall } from "./app-boxes";
import { askedOf, facetsOf, type Listed } from "./store-lists";

const DAY = 86_400_000;
const KINDS: [id: string, name: string][] = [["productivity", "Productivity"], ["smart-home", "Smart Home"], ["media", "Music and Media"], ["communication", "Communication"], ["finance", "Money"], ["health", "Health"], ["travel", "Travel"], ["education", "Learning"], ["developer-tools", "Developer Tools"], ["weather", "Weather"]];

/** Invented skills: name, category, whose, downloads, and what it does. A `*` is Hermes' or the Store's own, a `+` is a plugin. */
const SKILLS: readonly [name: string, category: string, owner: string, downloads: number, about: string, mark?: string][] = [
  ["Inbox Tidy", "communication", "northbay", 48210, "Reads new email, sorts it into Now, Later and Never, and writes the answers for you to look over. Nothing is sent until you say so.", "*"],
  ["Lamp Keeper", "smart-home", "hearthside", 39104, "Turns lamps, blinds and heating on and off by room or by time of day, and tells you what was left on when you go out."],
  ["Kitchen Radio", "media", "tonewell", 35020, "Plays music and radio in any room that has a speaker. Say an artist, a mood or a station."],
  ["Family Calendar", "productivity", "northbay", 33711, "Keeps one calendar for the whole house: puts things in it, moves them, and reminds each person about their own.", "*"],
  ["Letter Helper", "productivity", "quillwork", 28400, "Writes and corrects letters, forms and complaints in the tone you ask for, in twelve languages."],
  ["Look It Up", "education", "openpages", 27350, "Searches the web, opens the pages that answer, and gives you a short summary with links to where it was said.", "*"],
  ["Night Trains", "travel", "platform9", 19006, "Finds trains and night trains, watches the ones you booked, and says when one is late."],
  ["Bill Minder", "finance", "smallbooks", 17822, "Finds bills in your email, writes down how much and by when, and reminds you two days before."],
  ["Morning Weather", "weather", "clearsky", 16940, "One sentence at breakfast: what to wear and whether to take the umbrella."],
  ["Recipe Box", "productivity", "pantryshelf", 15210, "Saves recipes from pages and photographs, scales them for the people at the table and makes the shopping list."],
  ["Photo Sorter", "media", "darkroom", 14480, "Puts photographs in folders by day, place and person, and finds the ones that are nearly the same."],
  ["Walk With Me", "health", "goodstride", 12034, "Counts walks from your phone and suggests the next one when the day has been a long one of sitting."],
  ["Voice Channel", "communication", "hallway", 11950, "Lets you talk to the assistant in a voice room with your friends. Needs an address of your own.", "+"],
  ["Long Memory", "developer-tools", "deepshelf", 10311, "Keeps what the assistant learns about you between conversations, in one file you can read.", "+"],
  ["Garden Diary", "smart-home", "greenhand", 9240, "Writes down what was planted and watered, and asks the weather before it reminds you."],
  ["Spelling Bee", "education", "openpages", 8803, "Ten words a day, chosen from the ones you got wrong yesterday."],
  ["Home Assistant", "smart-home", "hearthside", 8120, "Talks to a Home Assistant you already have: every light, switch and sensor in it, by name."],
  ["Parcel Watch", "travel", "doorstep", 7711, "Follows parcels from the emails that announce them and says on which day somebody has to be at home."],
  ["Meeting Notes", "productivity", "quillwork", 7090, "Turns a recording into what was decided, who does it and by when."],
  ["Report Printer", "developer-tools", "smallbooks", 6120, "Makes a tidy PDF from a table, with your name and a page number at the bottom."],
  ["A Very Long Name For A Skill That Checks Every Page Of Every Contract Before Anybody Signs It", "finance", "the-association-of-careful-readers-of-small-print", 312, "Reads contracts and marks what is unusual in them, page by page, with the paragraph it stands in. It is not legal advice and says so on every page it writes, in the language the contract is written in, together with the da"],
];
const MORE = ["Reader", "Planner", "Watcher", "Counter", "Finder", "Teacher", "Keeper", "Writer", "Player", "Guide", "Diary", "Timer"];
const ABOUT = ["Birds", "Bus", "Chess", "Coffee", "Comics", "Football", "Museum", "Phrase Book", "Podcast", "Poetry", "Puzzle", "Rent", "Sleep", "Stamp", "Star", "Tax", "Tea", "Theatre", "Tide", "Wine"];
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 60);
const LIST: (ApiApp & { checked: boolean; executesCode: boolean })[] = [
  { slug: "plant-watch-club", name: "Plant Watch Club", summary: "Everybody's plants in one place, with whose turn it is to water them. Built on a ClawBox and shared by its maker.", category: "clawbox-apps", rating: 0, installs: "", source: "clawbox", kind: "webapp", developer: "greenhand", version: "1.2.0", checked: true, executesCode: true },
  ...SKILLS.map(([name, category, developer, downloads, summary, mark], i) => ({ slug: slug(name), name, summary, category, developer, downloads, rating: 0, installs: `${Math.floor(downloads / 100) * 100}+`, version: `1.${i % 7}.${i % 4}`, url: `https://clawhub.ai/${developer}/${slug(name)}`, tags: [category, ...summary.toLowerCase().split(/\W+/).filter((w) => w.length > 6).slice(0, 3)], checked: true, executesCode: i % 4 === 1, ...(mark === "*" ? { channel: "official" } : {}), ...(mark === "+" ? { kind: "plugin", ref: `@${developer}/${slug(name)}` } : { kind: "skill" }) })),
  ...ABOUT.flatMap((what, i) => MORE.map((who, j) => ({ slug: slug(`${what} ${who}`), name: `${what} ${who}`, summary: `A small ${who.toLowerCase()} for everything about ${what.toLowerCase()}. Ask it anything and it answers in a sentence or two.`, category: KINDS[(i + j) % KINDS.length][0], developer: `maker${(i * 12 + j) % 37}`, downloads: 5200 - (i * 12 + j) * 21, rating: 0, installs: "100+", version: "1.0.0", url: `https://clawhub.ai/maker${(i * 12 + j) % 37}/${slug(`${what} ${who}`)}`, tags: [what.toLowerCase()], kind: "skill", checked: (i + j) % 5 !== 0, executesCode: false }))),
];
const PAGE = 60;

/** The skills that are on the pretend box when it is opened, for the desktop's own list of icons. */
export const ON_THE_BOX = {
  installed_apps: ["inbox-tidy", "lamp-keeper", "night-trains"],
  installed_meta: Object.fromEntries(["inbox-tidy", "lamp-keeper", "night-trains"].map((id) => { const app = LIST.find((one) => one.slug === id)!; return [id, { name: app.name, color: { "inbox-tidy": "#8b5cf6", "lamp-keeper": "#0d9488", "night-trains": "#2563eb" }[id]!, iconUrl: "", developer: app.developer }]; })),
};

function openclawStore({ state }: AppAsk): AppBox {
  const off = new Set(["night-trains"]);
  const needs: Record<string, { env: string[]; bins: string[] }> = { "inbox-tidy": { env: ["MAIL_ADDRESS", "MAIL_APP_PASSWORD"], bins: [] }, "report-printer": { env: ["COMPANY_NAME"], bins: ["pandoc"] } };
  const tried = new Set<string>();
  return async ({ url, body }) => {
    const ask = url.searchParams;
    switch (url.pathname) {
      case "/setup-api/apps/store": {
        await wait(500);
        if (state === "trouble") return json({ error: "Store unreachable" }, 502);
        const one = ask.get("slug");
        if (one) {
          const app = LIST.find((a) => a.slug === one);
          return app ? json({ ...app, ownerHandle: app.source ? null : app.developer, featured: app.channel === "official", installsAllTime: app.downloads, updatedAt: new Date(Date.now() - 12 * DAY).toISOString().slice(0, 10) }) : json({ error: "Not found" }, 404);
        }
        const kind = ask.get("kind"); const category = ask.get("category"); const q = (ask.get("q") ?? "").toLowerCase();
        const scope = LIST.filter((a) => (ask.get("scope") === "all" || a.checked) && (kind === "plugin" ? a.kind === "plugin" : kind === "skill" ? a.kind !== "plugin" && !a.source : true));
        const found = scope.filter((a) => (!category || a.category === category) && (!q || `${a.name} ${a.summary} ${a.tags?.join(" ")}`.toLowerCase().includes(q)));
        const from = Number(ask.get("cursor") ?? 0);
        return json({ total: found.length, kind: kind ?? "all", categories: KINDS.map(([id, name]) => ({ id, name, count: scope.filter((a) => a.category === id).length })), apps: found.slice(from, from + PAGE), nextCursor: from + PAGE < found.length ? String(from + PAGE) : null });
      }
      case "/setup-api/apps/install": {
        const id = String(body.appId ?? "");
        await wait(2600);
        // Two people offer this one; the second try, with the name of one of them, goes through.
        if (id === "photo-sorter") return json({ ok: false, code: "ambiguous", matches: [{ ownerHandle: "darkroom", ref: "@darkroom/photo-sorter" }, { ownerHandle: "albumworks", ref: "@albumworks/photo-sorter" }] }, 409);
        if (state === "attention" && !tried.has(id)) { tried.add(id); return json({ ok: false, code: "rate_limited", retryable: true }, 429); }
        if (body.source === "clawbox") return json({ ok: true, registered: true, webappUrl: appAddress(id) });
        if (id === "voice-channel") return json({ ok: true, enabled: false, detail: "It is installed but switched off until it has an address of your own. Set it with: openclaw config set plugins.voice-channel.url" });
        return json({ ok: true, clawhub: { success: true }, enabled: true });
      }
      case "/setup-api/apps/uninstall": await wait(700); return json({ ok: true, skillRemoved: true });
      case "/setup-api/apps/settings":
        await wait(700);
        if (state === "trouble") return json({ error: "openclaw.json is locked" }, 500);
        if (body.settings && typeof body.settings === "object" && "_setEnabled" in body.settings) { if (body.settings._setEnabled) off.delete(String(body.appId)); else off.add(String(body.appId)); return json({ ok: true }); }
        return json({ ok: true, configWritten: body.appId !== "report-printer" });
      case "/setup-api/apps/skill-info": {
        await wait(500);
        const id = ask.get("appId") ?? "";
        if (state === "trouble") return json({ code: "skills_unavailable" }, 503);
        if (state === "attention" && id === "night-trains") return json({ code: "not_installed" }, 404);
        const app = LIST.find((a) => a.slug === id);
        const need = needs[id] ?? { env: [], bins: [] };
        return json({ name: app?.name ?? id, description: app?.summary ?? "", emoji: null, eligible: true, primaryEnv: null, requiredEnv: need.env, requiredBins: need.bins, requiredConfig: [], enabled: !off.has(id) });
      }
      default: return null;
    }
  };
}

const HERMES: (HermesSkill & Listed)[] = LIST.filter((a) => !a.source && a.kind !== "plugin").map((a, i) => {
  const trust = a.channel === "official" ? "official" : i % 6 === 0 ? "trusted" : "community";
  const source = trust === "official" ? "official" : ["clawhub", "github", "skills.sh"][i % 3];
  return { id: `${source === "skills.sh" ? "skills-sh" : source}/${a.developer}/${a.slug}`, name: a.name, description: a.summary, source, trust, category: i % 3 === 0 ? a.category : undefined, tags: a.tags, ...(source === "github" ? { provider: a.developer } : {}), popular: a.downloads ?? 0 };
});
const CAME: [id: string, name: string, category: string, about: string][] = [
  ["pdf", "PDF", "documents", "Reads, joins, splits and fills in PDF files."], ["spreadsheets", "Spreadsheets", "documents", "Opens tables, adds up columns and draws charts from them."], ["calendar", "Calendar", "productivity", "Reads and writes the calendars the box is connected to."],
  ["web-research", "Web Research", "research", "Looks things up on the web and says where it found them."], ["reminders", "Reminders", "productivity", "Reminds you at a time or a place."], ["translate", "Translate", "language", "Translates between more than forty languages."],
  ["git-helper", "Git Helper", "development", "Works with code repositories."], ["screen-shortcuts", "Screen Shortcuts", "desktop", "Shortcuts for a Mac desktop."],
];
const PAGES = `## What it does\n\nIt works in three steps and tells you about each one.\n\n1. It **looks** at what is new since the last time.\n2. It **sorts** it into three piles: now, later and never.\n3. It **writes** what it suggests and waits for you.\n\n## How to ask\n\n- "What came in this morning?"\n- "Answer the school and say we will be there."\n- "Be quiet about newsletters until Monday."\n\n## What it keeps\n\nA short list of who is important to you, in one file on this box. Ask "who is on your list?" to read it.\n\n## When something goes wrong\n\nIt says what it could not do and leaves everything as it was. See [the maker's page](https://example.com/help) for more.\n\n${"It never deletes anything by itself. If you want something gone, it asks first and shows you what it is about to do, with the name and the date, so that you can say no. ".repeat(6)}`;

function hermesStore({ state }: AppAsk): AppBox {
  const at = (days: number) => new Date(Date.now() - days * DAY).toISOString();
  const hub = (skill: HermesSkill, days: number, more: Partial<InstalledHermesSkill> = {}): InstalledHermesSkill => ({ id: skill.id.split("/").pop()!, name: skill.name, category: skill.category ?? "other", description: skill.description, source: skill.source!, trust: skill.trust, identifier: skill.id, origin: "hub", scanVerdict: "safe", scanFindingCount: 0, installedAt: at(days), fileCount: 6, bytes: 48_200, enabled: true, tags: skill.tags, ...more });
  let mine: InstalledHermesSkill[] = [
    ...(state === "new" ? [] : [hub(HERMES[0], 12), hub(HERMES[6], 40, { enabled: false }), hub(HERMES[7], 3, { scanVerdict: "caution", scanFindingCount: 2 }), { id: "grandma-recipes", name: "Grandma's Recipes", category: "other", description: "Your assistant wrote this one itself, from the recipes you read to it in November.", source: "local", origin: "local", enabled: true, fileCount: 2 } as InstalledHermesSkill]),
    ...CAME.map(([id, name, category, description]): InstalledHermesSkill => ({ id, name, category, description, source: "builtin", trust: "builtin", origin: "builtin", enabled: true, fileCount: 4, ...(id === "screen-shortcuts" ? { platforms: ["macos"], incompatible: true } : {}) })),
  ];
  const keys = new Set<string>();
  let asked = 0;
  const detail = (id: string, docs: boolean): HermesSkillDetail | null => {
    const own = mine.find((s) => s.id === id || s.identifier === id);
    const listed = HERMES.find((s) => s.id === (own?.identifier ?? id));
    const from = own ?? listed;
    if (!from) return null;
    const flagged = own?.scanVerdict === "caution";
    const body = own || docs ? PAGES : undefined;
    return {
      id, name: from.name, description: from.description, source: from.source, trust: from.trust, provider: listed?.provider, category: from.category, tags: from.tags, version: "1.4.2", author: listed?.id.split("/")[1] ?? "Hermes", license: "MIT", ...(own?.platforms ? { platforms: own.platforms, incompatible: own.incompatible } : {}),
      relatedSkills: ["pdf", "calendar"].filter((name) => name !== id),
      requirements: from.name === "Inbox Tidy" ? { commands: [{ name: "python3", present: true }, { name: "mbsync", present: own ? false : null }], envVars: ["MAIL_APP_PASSWORD"], dependencies: ["imapclient"], credentialFiles: [], setupHelp: "Make an app password in your mail account and paste it here. Your ordinary password does not work.", setupHelpUrl: "https://example.com/app-password", secrets: [{ label: "The app password of your mail", envVar: "MAIL_APP_PASSWORD", providerUrl: "https://example.com/app-password" }] } : undefined,
      provenance: { sourceUrl: `https://github.com/${id}`, sourceUrlVerified: from.trust !== "community", repoUrl: `https://github.com/${listed?.id.split("/")[1] ?? "hermes"}/skills`, installCommand: `hermes skills install ${listed?.id ?? id}` },
      ...(own?.scanVerdict ? { security: { verdict: own.scanVerdict, scannerVersion: "hermes-guard 2.1", scannedAt: own.installedAt, contentHashShort: "9f1c04ab", findings: flagged ? [{ patternId: "net.fetch", severity: "medium", category: "network", file: "scripts/fetch.py", line: 12, description: "It asks an address on the internet for the list of trains." }, { patternId: "fs.write", severity: "low", category: "filesystem", file: "SKILL.md", line: 48, description: "It writes one file in its own folder." }] : [] } } : {}),
      ...(own ? { install: { origin: own.origin, installedAt: own.installedAt, fileCount: own.fileCount, bytes: own.bytes, supportDirs: ["scripts"], installPath: `~/.hermes/skills/${own.id}` } } : {}),
      body, bodySource: own ? "disk" : body ? "cli-preview" : "none", bodyTruncated: !own, needsRemoteDocs: !own && !docs,
      headings: body ? ["What it does", "How to ask", "What it keeps", "When something goes wrong"].map((text) => ({ level: 2 as const, text, slug: slug(text) })) : undefined,
    };
  };
  return async ({ method, url, body }: AppCall) => {
    const ask = url.searchParams;
    switch (url.pathname) {
      case "/setup-api/hermes/skills/browse": {
        await wait(600);
        if (state === "trouble") return json({ error: "hermes timed out", code: "cli_timeout" }, 504);
        // A box on its first day builds the list first; the third look has it.
        if (state === "new" && asked++ < 2) return json({ skills: [], page: 1, pageSize: 24, total: 0, totalPages: 0, hasMore: false, facets: { sources: [], providers: [], trust: [], categories: [] }, categoryCoverage: 0, facetScope: "loaded", catalog: { origin: "warming" }, degraded: false });
        const found = askedOf(HERMES, ask);
        const page = Number(ask.get("page") ?? 1);
        return json({ skills: found.slice((page - 1) * 24, page * 24), page, pageSize: 24, total: found.length, totalPages: Math.ceil(found.length / 24), hasMore: page * 24 < found.length, ...facetsOf(HERMES, ask), facetScope: "catalog", catalog: { origin: "index", skillCount: HERMES.length, fetchedAt: at(state === "attention" ? 41 : 1), stale: state === "attention" }, degraded: false });
      }
      case "/setup-api/hermes/skills/installed": {
        await wait(400);
        if (state === "trouble") return json({ error: "Could not read the skills" }, 500);
        const count = (origin: string) => mine.filter((s) => s.origin === origin).length;
        return json({ skills: mine, counts: { total: mine.length, builtin: count("builtin"), hub: count("hub"), local: count("local"), incompatible: 1 }, categories: [] });
      }
      case "/setup-api/hermes/skills/inspect": {
        const docs = ask.get("docs") === "1";
        await wait(docs ? 3200 : 350);
        const found = detail(ask.get("id") ?? "", docs);
        return found ? json({ skill: found }) : json({ error: "No such skill", code: "not_found" }, 404);
      }
      case "/setup-api/hermes/skills/install": {
        await wait(2600);
        const skill = HERMES.find((s) => s.id === body.id);
        if (!skill) return json({ error: "Unknown skill", code: "unresolved" }, 404);
        if (state === "attention") return json({ error: "GitHub allowance used up", code: "rate_limited" }, 429);
        // One skill the check stops at, so the question that follows can be seen.
        const flagged = skill.name === "Bill Minder" || skill.name === "Kitchen Radio";
        if (flagged && !body.confirmDangerous) return json({ code: "dangerous_skill", warning: { id: skill.id, name: skill.name, source: skill.source, trust: skill.trust, verdict: "caution", scannerVersion: "hermes-guard 2.1", capabilities: [{ id: "shell", count: 1, locations: ["scripts/run.sh:4"] }, { id: "network", count: 2, locations: ["scripts/fetch.py:12"] }, { id: "other", count: 1, locations: [] }], severityCounts: { critical: 0, high: 1, medium: 2, low: 0, info: 1 }, findings: [{ patternId: "sh.exec", severity: "high", category: "shell", file: "scripts/run.sh", line: 4, description: "It starts another program on the box." }, { patternId: "net.fetch", severity: "medium", category: "network", file: "scripts/fetch.py", line: 12, description: "It sends a request to an address on the internet." }], requiresConfirmation: true } }, 409);
        mine = [hub(skill, 0, flagged ? { scanVerdict: "caution", scanFindingCount: 3 } : {}), ...mine.filter((s) => s.identifier !== skill.id)];
        return json({ ok: true });
      }
      case "/setup-api/hermes/skills/uninstall": {
        await wait(900);
        mine = mine.filter((s) => s.id !== body.id);
        return json({ ok: true });
      }
      case "/setup-api/hermes/skills/secrets": {
        await wait(500);
        if (method === "POST") { if (state === "attention") return json({ error: "read-only" }, 500); if (body.value) keys.add(String(body.key)); else keys.delete(String(body.key)); return json({ ok: true }); }
        return json({ secrets: Object.fromEntries((ask.get("keys") ?? "").split(",").map((key) => [key, keys.has(key)])) });
      }
      default: return null;
    }
  };
}

/** The pretend box's answers for the App Store, Hermes skills and an installed app's settings. */
export function storeBox(ask: AppAsk): AppBox {
  return ask.harness === "hermes" ? hermesStore(ask) : openclawStore(ask);
}
