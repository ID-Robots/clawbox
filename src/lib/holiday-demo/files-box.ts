"use client";

import { json, wait, type AppAsk, type AppBox } from "./app-boxes";
import { projectFiles } from "./coding-files";
import { sayIn } from "./coding-records";
import { heldFile, screenshotAnswers } from "./screenshot-box";

const KB = 1024;
const MB = 1024 ** 2;
const GB = 1024 ** 3;
const DAY = 86_400_000;
const FILES = "/setup-api/files";

interface Entry { name: string; type: "file" | "directory"; size: number | null; modified: string; /** What it says, where it is text. */ text?: string }

const TEXTS: Record<string, string> = {
  "notes.md": "# Notes\n\n- Water the lemon tree on Friday\n- Ask Mira for the soup recipe\n- The greenhouse lamp hums again\n\n## For the weekend\n\n1. Fix the gate\n2. Sort the photographs\n",
  "trip-ideas.txt": "Trips to think about\n\nThe lake in May, before it gets warm.\nThe old railway, two days, one night in the station house.\nThe coast in September, when it is quiet.\n",
  "greenhouse.py": "from time import sleep\n\nLIMIT = 27.5  # degrees\n\n\ndef too_warm(reading: float) -> bool:\n    \"\"\"Is it time to open the window?\"\"\"\n    return reading > LIMIT\n\n\nif __name__ == \"__main__\":\n    while True:\n        print(\"open\" if too_warm(28.1) else \"closed\")\n        sleep(60)\n",
  "sensors.json": "{\n  \"greenhouse\": { \"temperature\": 24.6, \"humidity\": 61 },\n  \"cellar\": { \"temperature\": 11.2, \"humidity\": 74 }\n}\n",
  "readings.csv": "time,greenhouse,cellar\n08:00,19.4,11.1\n12:00,24.6,11.2\n16:00,26.1,11.3\n",
  "flatbread.md": "# Flatbread\n\n500 g flour, 300 ml water, salt, a spoon of oil.\n\nRest it for an hour. Two minutes a side on a hot pan.\n",
  "deploy.sh": "#!/bin/sh\nset -eu\ncp -r site/* /srv/garden/\necho \"done\"\n",
};

/** A project as the Coding Agent shows it, so both windows hold the same folder. */
function projectTree(folder: string, locale: string, doc: (name: string, size: number) => Entry, dir: (name: string) => Entry): Record<string, Entry[]> {
  const top = `Projects/${folder}`, made: Record<string, Entry[]> = { [top]: [] };
  for (const [path, text] of Object.entries(projectFiles(sayIn(locale))[folder] ?? {})) {
    const steps = path.split("/"), name = steps.pop()!;
    let at = top;
    for (const step of steps) { if (!made[`${at}/${step}`]) { made[at].push(dir(step)); made[`${at}/${step}`] = []; } at = `${at}/${step}`; }
    made[at].push({ ...doc(name, text.length), size: text.length, text });
  }
  return made;
}

function tree(locale: string): Record<string, Entry[]> {
  const now = Date.now();
  const at = (days: number) => new Date(now - days * DAY - 3 * 3_600_000).toISOString();
  const dir = (name: string, days = 3): Entry => ({ name, type: "directory", size: null, modified: at(days) });
  const doc = (name: string, size: number, days = 1): Entry => ({ name, type: "file", size: TEXTS[name]?.length ?? size, modified: at(days), text: TEXTS[name] });
  return {
    "": [
      dir("Desktop"), dir("Documents", 1), dir("Downloads", 0), dir("Pictures", 6), dir("Music", 20), dir("Projects", 1), dir("Recordings", 0), dir("Screenshots", 0),
      doc("budget-2027.xlsx", 48 * KB), doc("kitchen-plan.pdf", 1.2 * MB, 4), doc("notes.md", 0, 0), doc("garden.jpg", 3.9 * MB, 9),
      doc("walkthrough.mp4", 38 * MB, 12), doc("morning-mix.mp3", 7.4 * MB, 30), doc("photos-spring.zip", 214 * MB, 40),
      doc("letter.docx", 32 * KB, 2), doc("greenhouse.py", 0, 0), doc("sensors.json", 0, 0), doc("readings.csv", 0, 1),
      dir(".config", 90), dir(".cache", 0), doc(".profile", 807, 200),
    ],
    Documents: [
      dir("Invoices"), dir("Recipes", 14), doc("trip-ideas.txt", 0), doc("lease.pdf", 402 * KB, 60),
      doc("Everything we agreed with the neighbours about the fence, the shared driveway and the old pear tree (final, signed).pdf", 880 * KB, 21),
    ],
    "Documents/Invoices": Array.from({ length: 24 }, (_, i) => doc(`invoice-${String(i + 1).padStart(3, "0")}.pdf`, (80 + i) * KB, 24 - i)),
    "Documents/Recipes": [doc("flatbread.md", 0, 14), doc("soup.txt", 1.4 * KB, 40)],
    Downloads: [doc("map-tiles.tar", 44 * MB, 0), doc("wallpaper.png", 2.4 * MB, 0), doc("installer.bin", 91 * MB, 3)],
    Pictures: [dir("Summer", 160), doc("harbour.jpg", 4.1 * MB, 6), doc("logo-draft.svg", 9 * KB, 7)],
    // A long folder, to see that it stays quick and readable.
    "Pictures/Summer": Array.from({ length: 480 }, (_, i) => doc(`IMG_${4100 + i}.jpg`, (2.1 + (i % 17) / 10) * MB, 160 - Math.floor(i / 30))),
    Music: [doc("evening.flac", 28 * MB, 80)],
    Projects: [dir("garden-planner", 1), dir("old-experiments", 300)],
    ...projectTree("garden-planner", locale, doc, dir),
    "Projects/old-experiments": [],
    Desktop: [], Screenshots: [], Recordings: [],
    ".config": [doc("settings.ini", 210, 90)], ".cache": [],
  };
}

/** A picture of its own, so what opens in Clawdle is a real one. */
async function picture(): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = 960; canvas.height = 640;
  const c = canvas.getContext("2d")!;
  const paint = (colour: string, draw: () => void) => { c.fillStyle = colour; c.beginPath(); draw(); c.fill(); };
  paint("#bfe0f2", () => c.rect(0, 0, 960, 640));
  paint("#ffd25e", () => c.arc(780, 140, 66, 0, 7));
  paint("#5fa777", () => c.ellipse(260, 640, 520, 240, 0, 0, 7));
  paint("#2f7a55", () => c.ellipse(760, 680, 480, 200, 0, 0, 7));
  return new Promise((done) => canvas.toBlob((blob) => done(blob ?? new Blob()), "image/png"));
}

const parent = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The pretend box's answers for Files: a small home folder that is kept in memory and can be changed. */
export function filesBox({ state, person, locale, ...rest }: AppAsk): AppBox {
  const member = person === "member" || person === "staff";
  let files = tree(locale);
  if (state === "new") files = { "": [...files[""].filter((e) => ["Desktop", "Documents", "Downloads"].includes(e.name))], Desktop: [], Documents: [], Downloads: [] };
  if (member) {
    // Somebody on the team sees their own home and the shared folder, never the owner's.
    const mine = tree(locale);
    const own = ["Documents", "Downloads", "Desktop"];
    files = { "": ["Home", "Shared"].map((name) => ({ name, type: "directory", size: null, modified: mine[""][0].modified })), Home: mine[""].filter((e) => own.includes(e.name) || e.name === "notes.md"), Shared: [...mine.Projects, ...mine["Documents/Recipes"]] };
    for (const name of own) files[`Home/${name}`] = name === "Documents" ? mine["Documents/Recipes"] : [];
    for (const [path, list] of Object.entries(mine)) if (path.startsWith("Projects/garden-planner")) files[path.replace("Projects/", "Shared/")] = list;
    files["Shared/old-experiments"] = [];
  }
  const free = () => (state === "attention" ? 640 * MB : 412 * GB);
  const tickets = new Map<string, string>();
  const find = (path: string) => files[parent(path)]?.find((e) => e.name === base(path));
  const inside = (path: string) => Object.entries(files).filter(([dir]) => dir === path || dir.startsWith(`${path}/`));
  const weigh = (paths: string[]) => {
    const all = paths.flatMap((path) => (files[path] ? inside(path).flatMap(([, list]) => list) : [find(path)]).filter((e): e is Entry => !!e && e.type === "file"));
    return { entries: all.length, files: all.length, bytes: all.reduce((sum, e) => sum + (e.size ?? 0), 0), tooMany: false, limit: 100_000 };
  };
  const take = (path: string) => { files[parent(path)] = (files[parent(path)] ?? []).filter((e) => e.name !== base(path)); };
  const carry = (from: string, to: string) => { for (const [dir, list] of inside(from)) { delete files[dir]; files[to + dir.slice(from.length)] = list; } };
  const stamp = () => new Date().toISOString();
  const kept = (path: string) => path.startsWith(".config") || path === ".cache";
  const freeName = (dir: string, name: string) => {
    const dot = name.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    for (let n = 2; ; n++) if (!files[dir].some((e) => e.name === `${stem} (${n})${ext}`)) return `${stem} (${n})${ext}`;
  };

  const pictures = screenshotAnswers(files, { state, person, locale, ...rest });

  return async (call) => {
    const { method, url, body, raw } = call;
    const taken = await pictures(call);
    if (taken) return taken;
    const { pathname, searchParams: ask } = url;
    if (pathname !== FILES && !pathname.startsWith(`${FILES}/`)) return null;
    await wait(method === "GET" ? 160 : 420);
    // The box that does not answer: its own folders open, Documents and what is written do not.
    const stuck = state === "trouble";

    if (pathname === FILES) {
      const dir = (ask.get("dir") ?? "").replace(/^\/+|\/+$/g, "");
      if (method === "GET" && ask.get("zip")) return new Response(new Blob(["PK"]), { headers: { "content-type": "application/zip" } });
      if (stuck && (method !== "GET" || dir === "Documents")) return method === "GET" ? json({ error: "Failed to read directory" }, 500) : json({ error: "Permission denied" }, 403);
      if (!files[dir]) return json({ error: "Directory not found" }, 404);
      const search = ask.get("search")?.trim().toLowerCase();
      if (method === "GET" && search) {
        await wait(500);
        const hidden = ask.get("hidden") === "1";
        const hits = (dir ? inside(dir) : Object.entries(files)).filter(([at]) => hidden || !/(^|\/)\./.test(at)).flatMap(([at, list]) => list.filter((e) => e.name.toLowerCase().includes(search) && (hidden || !e.name.startsWith("."))).map((e) => ({ ...e, text: undefined, path: at ? `${at}/${e.name}` : e.name })));
        return json({ files: hits.slice(0, 200), search, truncated: hits.length > 200, stoppedBy: hits.length > 200 ? "matches" : null });
      }
      if (method === "GET") return json({ files: files[dir].map((e) => ({ ...e, text: undefined })), availableSpace: free(), ...(member ? { view: "member" } : {}) });
      if (member && dir === "") return json({ error: "Choose Home or Shared first", code: "virtual_root" }, 400);
      if (method === "PUT") {
        const name = ask.get("name") ?? "file";
        const size = raw instanceof Blob ? raw.size : typeof raw === "string" ? raw.length : 0;
        const text = typeof raw === "string" ? raw : raw instanceof Blob && size < 2 * MB && /^text\/|json|^$/.test(raw.type) ? await raw.text() : undefined;
        await wait(Math.min(2400, 300 + size / 40_000));
        files[dir] = [...files[dir].filter((e) => e.name !== name), { name, type: "file", size, modified: stamp(), text }];
        return json({ ok: true, name });
      }
      // A place named by its full path (a found document, a setting) as Files names it.
      if (body.action === "resolve") {
        const rel = String(body.filePath ?? "").replace(/^\/home\/clawbox\/?/, "");
        return files[rel] || find(rel) ? json({ relPath: rel }) : json({ error: "Not found" }, 404);
      }
      if (body.action === "mkdir") {
        const name = String(body.name ?? "");
        if (files[dir].some((e) => e.name === name)) return json({ error: "Already exists" }, 409);
        files[dir] = [...files[dir], { name, type: "directory", size: null, modified: stamp() }];
        files[dir ? `${dir}/${name}` : name] = [];
        return json({ ok: true });
      }
      const paths = Array.isArray(body.paths) ? body.paths.map(String) : [];
      if (body.action === "zip") {
        const ticket = `demo-${tickets.size + 1}`;
        const name = `${dir ? base(dir) : "files"}-selection.zip`;
        tickets.set(ticket, name);
        return json({ name, ...weigh(paths), ticket });
      }
      if (body.action === "move") {
        const taken = paths.filter((path) => files[dir].some((e) => e.name === base(path)));
        if (taken.length > 0 && body.conflict !== "rename" && body.conflict !== "skip") return json({ error: "Already exists", code: "conflict", conflicts: taken.map((path) => ({ path, name: base(path) })) }, 409);
        const moved: string[] = [], skipped: string[] = [], failed: object[] = [];
        for (const path of paths) {
          const entry = find(path);
          if (kept(path)) { failed.push({ path, code: "protected_container", error: "This folder holds the box's own state" }); continue; }
          if (!entry) { failed.push({ path, code: "not_found", error: "Not found" }); continue; }
          const clash = taken.includes(path);
          if (clash && body.conflict === "skip") { skipped.push(path); continue; }
          const name = clash ? freeName(dir, entry.name) : entry.name;
          take(path);
          files[dir] = [...files[dir], { ...entry, name }];
          if (entry.type === "directory") carry(path, dir ? `${dir}/${name}` : name);
          moved.push(path);
        }
        return json({ moved, skipped, failed });
      }
      return json({ error: "Unknown action" }, 400);
    }

    const path = decodeURIComponent(pathname.slice(FILES.length + 1));
    const entry = find(path);
    if (!entry) return json({ error: "Not found" }, 404);
    if (method === "GET") {
      if (ask.get("zip")) return json({ name: `${entry.name}.zip`, ...weigh([path]) });
      const own = await heldFile(path);
      if (own) return new Response(own, { headers: { "content-type": own.type } });
      if (/\.(png|jpe?g|webp|gif)$/i.test(entry.name)) return new Response(await picture(), { headers: { "content-type": "image/png" } });
      if (entry.name === "installer.bin" || entry.name.endsWith(".xlsx") || entry.name.endsWith(".docx")) return new Response(new Uint8Array([80, 75, 3, 4, 0, 0, 0, 0]), { headers: { "content-type": "application/octet-stream" } });
      return new Response(entry.text ?? `This is ${entry.name}.\n`, { headers: { "content-type": "text/plain" } });
    }
    if (stuck) return json({ error: "Permission denied" }, 403);
    if (kept(path)) return json({ error: "This folder holds the box's own state and cannot be moved or deleted here", code: "protected_container" }, 400);
    if (method === "DELETE") { take(path); for (const [dir] of inside(path)) delete files[dir]; return json({ ok: true }); }
    const next = String(body.newName ?? entry.name);
    const here = parent(path);
    if (next !== entry.name && files[here].some((e) => e.name === next)) return json({ error: "Already exists" }, 409);
    files[here] = files[here].map((e) => (e === entry ? { ...e, name: next } : e));
    if (entry.type === "directory") carry(path, here ? `${here}/${next}` : next);
    return json({ ok: true });
  };
}
