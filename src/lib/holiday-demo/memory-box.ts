"use client";

import { json, wait, type AppAsk, type AppBox } from "./app-boxes";

/** The pretend box's answers for Memory Shard: what it knows, the passes that read more, and a search over a few made-up papers. */
const MIN = 60_000, HOUR = 60 * MIN, MB = 1024 * 1024;
const HOME = "/home/clawbox";
const FOLDER = "/setup-api/clawkeep/memory";

/** The folders of the pretend Files, which the picker walks. */
const INSIDE: Record<string, string[]> = {
  "": ["Desktop", "Documents", "Downloads", "Music", "Pictures", "Projects", "Recordings", "Screenshots"],
  Documents: ["Invoices", "Recipes"], Pictures: ["Summer"], Projects: ["garden-planner", "old-experiments"],
};
const HOLDS: Record<string, number> = { "": 1340, Documents: 612, "Documents/Invoices": 240, "Documents/Recipes": 38, Projects: 418, "Projects/garden-planner": 96, Downloads: 21, Pictures: 4, Music: 2 };

interface Passage { path: string; title?: string; source?: string; words: string; snippet: string }
const PASSAGES: readonly Passage[] = [
  { path: "Documents/lease.pdf", words: "lease deposit rent landlord договор депозит наем", snippet: "The deposit of 1,200 is returned within 14 days after the flat is handed over, less any damage that both sides have written down." },
  { path: "Documents/lease.pdf", words: "lease notice end leave договор предизвестие", snippet: "Either side may end the lease with two months' notice in writing. Notice given after the 5th counts from the next month." },
  { path: "Documents/Invoices/invoice-018.pdf", words: "invoice tiles bathroom floor paid фактура плочки баня", snippet: "Tiles for the bathroom floor, 14 m². Total 412.80. Paid on 6 June by bank transfer." },
  { path: "Documents/Recipes/flatbread.md", words: "recipe flatbread flour bread oven рецепта хляб питка брашно", snippet: "500 g flour, 300 ml water, salt, a spoon of oil. Rest it for an hour. Two minutes a side on a hot pan." },
  { path: "Documents/trip-ideas.txt", words: "trip lake railway coast travel holiday пътуване езеро море", snippet: "The old railway, two days, one night in the station house. The coast in September, when it is quiet." },
  { path: "Projects/garden-planner/config.yaml", words: "garden greenhouse water plants градина оранжерия поливане", snippet: "Greenhouse: water at 07:00 when the soil is under 30%. Open the window above 27.5 degrees." },
  { path: "people/mira.md", title: "Mira", source: "prime-radiant", words: "mira soup birthday мира супа рожден", snippet: "Asked twice for the soup recipe. Her birthday is on 11 March; she likes the station house." },
];

const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export function memoryBox({ state, person, harness }: AppAsk): AppBox {
  const own = harness === "hermes"; // the index is ClawBox's own, and this page can search it
  const mayNot = person === "member" || person === "staff";
  const attention = state === "attention", fresh = state === "new";
  let enabled = !fresh, setupComplete = !fresh;
  let folders = fresh ? [] : [`${HOME}/Documents`, `${HOME}/Projects/garden-planner`];
  let source: "local" | "cloud" = "local";
  let recorded = !fresh;
  let localModel = "qwen3-embedding-0.6b";
  const here = new Set(fresh ? [] : ["qwen3-embedding-0.6b"]);
  let files = fresh ? 0 : 1204, waiting = attention ? 38 : fresh ? 0 : 6;
  let mismatched = attention;
  let ram = false;
  let schedule = { enabled: !fresh, frequency: "daily", timeOfDay: "03:00", weekday: 0 };
  let run: Record<string, unknown> & { status: string; startedAtMs: number } = fresh
    ? { status: "idle", mode: "", trigger: "", startedAtMs: 0, finishedAtMs: 0, durationMs: 0, error: "" }
    : { status: "succeeded", mode: "incremental", trigger: "schedule", startedAtMs: Date.now() - 10 * MIN - 42_000, finishedAtMs: Date.now() - 10 * MIN, durationMs: 42_000, error: "" };
  /** A pass that is going: how many files, how long, and what it knows afterwards. */
  let pass: { total: number; ms: number; after: number } | null = null;

  const plan = () => ({ required: true, satisfied: person !== "member" && person !== "staff", plan: "flash" });
  const should = () => 146 + folders.reduce((sum, folder) => sum + (HOLDS[folder.slice(HOME.length + 1)] ?? 12), 0) + 350;
  const settle = () => {
    if (!pass) return;
    const age = Date.now() - run.startedAtMs;
    if (age >= pass.ms) {
      run = { ...run, status: "succeeded", finishedAtMs: run.startedAtMs + pass.ms, durationMs: pass.ms, progress: undefined };
      files = pass.after; waiting = 0;
      if (run.mode === "full") mismatched = false;
      pass = null;
    } else {
      // The scan is still walking at first: no numbers yet, as on a real box.
      const share = Math.max(0, (age - 1_600) / (pass.ms - 1_600));
      run = { ...run, progress: share > 0 ? { filesDone: Math.floor(pass.total * share), filesTotal: pass.total, chunks: Math.floor(files * 7.4) } : null };
    }
  };
  const start = (mode: string) => {
    const after = should();
    const full = mode === "full" || files === 0;
    pass = { total: full ? after : Math.max(6, Math.abs(after - files) + waiting), ms: full ? 16_000 : 9_000, after };
    run = { status: "running", mode: full ? "full" : "incremental", trigger: "manual", startedAtMs: Date.now(), finishedAtMs: 0, durationMs: 0, error: "", progress: null };
  };
  const nextRun = () => {
    if (!schedule.enabled || !enabled) return 0;
    const [h, m] = schedule.timeOfDay.split(":").map(Number);
    const at = new Date(); at.setHours(h, m, 0, 0);
    while (at.getTime() <= Date.now() || (schedule.frequency === "weekly" && at.getDay() !== schedule.weekday)) at.setDate(at.getDate() + 1);
    return at.getTime();
  };
  const status = () => {
    settle();
    const trouble = mismatched && !pass;
    return {
      available: true, agentId: "main", provider: source === "cloud" ? "clawbox-ai" : "clawbox-local", model: source === "cloud" ? "clawbox-embed" : localModel, requestedProvider: "",
      location: enabled || files ? source : "disabled", health: trouble ? "degraded" : "healthy", semanticAvailable: !trouble,
      indexIdentity: trouble ? "mismatched" : files ? "valid" : "unknown", indexIdentityCode: "", fingerprint: files ? "a1b2c3d4e5f6" : "",
      enabled, setupComplete, planGate: plan(), sourceCount: folders.length + 1, files, chunks: Math.floor(files * 7.4), vectors: Math.floor(files * 7.4), pendingFiles: waiting, failedItems: attention ? 3 : 0, dirty: waiting > 0,
      indexBytes: Math.floor(files * 0.031 * MB), error: trouble ? "The index does not match the configured embedding model. Run a full reindex." : "", errorCode: trouble ? "index_identity_mismatched" : "", run, schedule, nextRunAtMs: nextRun(),
    };
  };
  const model = (id: string, label: string, bytes: number, over: object = {}) => ({ id, label, dimensions: 1024, active: source === "local" && localModel === id, installed: here.has(id), bytes, quant: "Q8_0", available: true, reason: null, detail: null, ...over });
  const provider = () => ({
    source, recorded, cloudSupported: true, cloudAvailable: person !== "trial", cloudReason: person === "trial" ? "plan" : null, localInstalled: here.has(localModel), localModel,
    localModels: [model("qwen3-embedding-0.6b", "Qwen3-Embedding 0.6B", 639 * MB), model("qwen3-embedding-4b", "Qwen3-Embedding 4B", 2_500 * MB, { quant: "Q4_K_M", dimensions: 2560, available: false, reason: "jetson" })],
  });
  /** The download, told line by line as the box tells it. */
  const download = (id: string) => {
    const text = new TextEncoder();
    return new Response(new ReadableStream({
      async start(say) {
        const line = (body: object) => say.enqueue(text.encode(`${JSON.stringify(body)}\n`));
        line({ status: "Starting…" });
        for (let percent = 4; percent <= 100; percent += 12) { await wait(420); line({ status: `Downloading ${Math.min(percent, 100)}%` }); }
        here.add(id);
        line({ success: true }); say.close();
      },
    }), { headers: { "content-type": "application/x-ndjson" } });
  };
  const ramSays = () => ({ on: ram, bytes: Math.floor(files * 0.031 * MB), availableBytes: 3.1 * 1024 * MB, stopped: attention && !ram ? { reason: "too_big", bytes: 1.9 * 1024 * MB, availableBytes: 3.1 * 1024 * MB, at: new Date(Date.now() - 6 * HOUR).toISOString() } : null });

  return async ({ method, url, body }) => {
    const { pathname: path, searchParams: ask } = url;
    if (path === "/setup-api/coding-agent/browse") {
      await wait(180);
      const dir = (ask.get("dir") ?? HOME).replace(/\/+$/, "");
      const rel = dir === HOME ? "" : dir.startsWith(`${HOME}/`) ? dir.slice(HOME.length + 1) : null;
      if (rel === null) return json({ error: "Folder not found." }, 404);
      return json({ root: HOME, path: dir, parent: rel ? dir.slice(0, dir.lastIndexOf("/")) : null, entries: (INSIDE[rel] ?? []).map((name) => ({ name, path: `${dir}/${name}` })) });
    }
    if (path === "/setup-api/embed/status") return json({ installed: here.has(localModel), localOffered: true, running: false });
    if (path === "/setup-api/embed/install") return download(typeof body.model === "string" ? body.model : localModel);
    if (path !== FOLDER && !path.startsWith(`${FOLDER}/`)) return null;
    await wait(method === "GET" ? 160 : 480);
    if (state === "trouble" && path !== `${FOLDER}/search`) return json({ error: "Memory status is unavailable." }, 503);
    if (mayNot && method !== "GET") return json({ error: "Only the owner can change this.", kind: "owner_only" }, 403);
    switch (path.slice(FOLDER.length)) {
      case "": return json(status());
      case "/index": {
        settle();
        if (!enabled) return json({ error: "Memory Shard is switched off.", kind: "disabled" }, 409);
        if (pass) return json({ error: "Indexing is already running." }, 409);
        // OpenClaw reads what is new by itself; only the whole reading is started by hand there.
        if (!own && body.mode !== "full" && waiting === 0 && should() === files) return json({ error: "The assistant indexes by itself.", kind: "gateway_indexes" }, 409);
        start(typeof body.mode === "string" ? body.mode : "incremental");
        return json({ accepted: true, run, status: status() });
      }
      case "/schedule": schedule = { ...schedule, ...(body as typeof schedule) }; return json({ schedule, nextRunAtMs: nextRun() });
      case "/enable": if (typeof body.enabled === "boolean") enabled = body.enabled; if (body.setupComplete === true) setupComplete = true; return json({ enabled, setupComplete, planGate: plan() });
      case "/reset": enabled = false; setupComplete = false; schedule = { enabled: false, frequency: "daily", timeOfDay: "03:00", weekday: 0 }; return json({ enabled, setupComplete });
      case "/ram": if (method !== "GET") ram = body.on === true; return json(ramSays());
      case "/provider":
        if (method === "GET") return json(provider());
        source = body.source === "cloud" ? "cloud" : "local"; recorded = true;
        if (typeof body.localModel === "string") localModel = body.localModel;
        return json(provider());
      case "/sources": {
        const dir = typeof body.path === "string" ? body.path : "";
        if (method === "POST" && !folders.includes(dir)) { folders = [...folders, dir]; waiting += HOLDS[dir.slice(HOME.length + 1)] ?? 12; }
        if (method === "DELETE") folders = folders.filter((one) => one !== dir);
        return json({ paths: folders });
      }
      case "/search": {
        if (!own) return json({ error: "This box's memory index belongs to OpenClaw; ClawBox does not search it.", code: "edition" }, 409);
        if (!enabled) return json({ error: "Memory Shard is switched off on this box.", code: "disabled", kind: "disabled" }, 409);
        const q = (ask.get("q") ?? "").trim().toLowerCase();
        if (!q) return json({ error: "What should it search for?", code: "no_query" }, 400);
        await wait(700);
        if (state === "trouble") return json({ error: "The memory index could not be searched right now.", code: "search_failed" }, 503);
        const words = q.split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 2);
        const read = folders.map(base);
        const results = PASSAGES.filter((one) => one.source || read.some((name) => one.path.startsWith(`${name}/`) || (name === "garden-planner" && one.path.includes("garden-planner"))))
          .map((one) => ({ ...one, words: undefined, score: words.filter((word) => `${one.words} ${one.snippet} ${one.path}`.toLowerCase().includes(word)).length / Math.max(1, words.length) }))
          .filter((one) => one.score > 0).sort((a, b) => b.score - a.score).slice(0, Number(ask.get("limit")) || 5)
          .map((one) => ({ ...one, path: one.path.replace(/^Projects\/garden-planner/, "garden-planner") }));
        return json({ results });
      }
    }
    return null;
  };
}
