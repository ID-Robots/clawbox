"use client";

import { json, wait, type AppAsk, type AppBox } from "./app-boxes";
import { LEAVES, PEOPLE, type Leaf } from "./prime-radiant-pages";
import { leafBg } from "./prime-radiant-bg";

/** The pretend box's answers for Prime Radiant: a wiki that can be read, searched, corrected, added to and tidied up, and remembers what was done to it. */
const HERE = "/setup-api/prime-radiant";
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const HOME = "/home/clawbox";
const iso = (at: number) => new Date(at).toISOString();
const sha = (seed: number | string) => { let n = typeof seed === "number" ? seed : [...seed].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) >>> 0, 7); let out = ""; while (out.length < 40) { n = (n * 1103515245 + 12345) >>> 0; out += n.toString(16).padStart(8, "0"); } return out.slice(0, 40); };
const NONE = { codeProject: 0, excludedFolder: 0, boilerplate: 0, temp: 0, machineText: 0, tooLarge: 0, unsupported: 0, verified: 0 };
const SIZES: Record<string, number> = { "": 214, Documents: 86, "Documents/Invoices": 41, "Documents/Recipes": 17, Projects: 23, "Projects/garden-planner": 9, "Projects/old-experiments": 14, Downloads: 6, Desktop: 2, Pictures: 0, "Pictures/Summer": 0, Music: 0, Recordings: 0, Screenshots: 0 };
const NAMES = ["lease-2027.pdf", "invoice-041.pdf", "invoice-042.pdf", "workshop-hours.docx", "greenhouse-notes.md", "station-house-letter.pdf", "soup.md", "warranty.pdf", "orders-december.csv.txt", "neighbours.md", "insurance-2027.pdf", "seed-list.odt"];
const no = (code: string, status: number, error = "This could not be done.") => json({ error, code }, status);

interface Item { id: string; kind: string; claimId: string | null; claimText?: string | null; pages: string[]; candidates: { text: string; page: string | null; claimId?: string; evidence: object[] }[]; evidence: object[]; status: "open" | "later" | "resolved"; createdAt: string; resolvedAt: string | null; resolution: Record<string, unknown> | null; runId: string | null }
interface Job { id: string; kind: string; status: string; phase: string; folders: string[]; total: number; done: number; failed: number; skipped: number; duplicates: number; pages: number; deadLetter: number; queued: number; createdAt: string; finishedAt: string | null; error: string | null; skips: typeof NONE; [more: string]: unknown }
interface Change { sha: string; subject: string; at: string; author: string; path: string; diff: string; verified?: { by: string; via?: string }; noUndo?: "verification" }

export function primeRadiantBox({ state, person, locale }: AppAsk): AppBox {
  const fresh = state === "new", attention = state === "attention";
  const mayNot = person === "member" || person === "staff";
  const born = Date.now();
  const bg = locale === "bg";

  let made = !fresh;
  let pages: Leaf[] = fresh ? [] : LEAVES.map((one) => bg ? leafBg(one) : { ...one, facts: one.facts.map((f) => ({ ...f })) });
  const at = (one: Leaf) => born - one.days * DAY;
  const find = (path: string) => pages.find((one) => one.path === path);
  const named = (path: string) => pages.filter((one) => one.links.includes(path) && one.path !== path).map((one) => one.path);
  const both = (one: Leaf) => [...new Set([...one.links.filter(find), ...named(one.path)])];
  const factId = (one: Leaf, slug: string) => `${one.domain}/${one.path.split("/").pop()!.replace(".md", "")}/${slug}`;

  const changes: Change[] = [];
  const say = (path: string, subject: string, diff: string, when = Date.now(), over: Partial<Change> = {}) => { const made = { sha: sha(`${path}${subject}${when}`), subject, at: iso(when), author: "Prime Radiant", path, diff, ...over }; changes.unshift(made); return made; };
  const history = (one: Leaf): Change[] => {
    const own = changes.filter((c) => c.path === one.path);
    const first = at(one);
    const confirmed = one.facts.filter((f) => f.by).map((f, i): Change => ({ sha: sha(`${one.path}v${i}`), subject: `verify: ${factId(one, f.slug)}`, at: iso(first - (2 + i) * DAY), author: "Prime Radiant", path: one.path, diff: ` ## Key facts\n-- ${f.text} (supported)\n+- ${f.text} (confirmed)`, verified: f.by, noUndo: "verification" }));
    const linked: Change = { sha: sha(`${one.path}l`), subject: "connect: links, entities and hubs (1-40 of 134)", at: iso(first), author: "Prime Radiant", path: one.path, diff: ` ## Related\n${one.links.map((l) => `+- [[${l.replace(".md", "")}]]`).join("\n") || " (none)"}` };
    const written: Change = { sha: sha(`${one.path}w`), subject: `ingest: ${one.sources[0]?.split("/").pop() ?? one.title}`, at: iso(first - 9 * DAY), author: "Prime Radiant", path: one.path, diff: `+# ${one.title}\n+\n+${one.about}\n+\n+## Key facts\n${one.facts.map((f) => `+- ${f.text}`).join("\n")}` };
    return [...own, linked, ...confirmed, written];
  };

  const ask = (id: string, over: Partial<Item>): Item => ({ id, kind: "contradiction", claimId: null, pages: [], candidates: [], evidence: [], status: "open", createdAt: iso(born - 7 * HOUR), resolvedAt: null, resolution: null, runId: "run-000000000001", ...over });
  let items: Item[] = fresh ? [] : [
    ...(attention ? [
      ask("rev-000000000001", {
        claimId: "home/lease/pets", claimText: "One small pet is allowed.", pages: ["contracts/lease.md"],
        candidates: [
          { text: "One small pet is allowed.", page: "contracts/lease.md", claimId: "home/lease/pets", evidence: [{ kind: "source", source: "Documents/lease.pdf" }] },
          { text: "No animals may be kept in the flat.", page: "places/flat.md", claimId: "home/flat/animals", evidence: [{ kind: "source", source: "Documents/house-rules.pdf" }] },
        ], evidence: [{ kind: "judge", verdict: "contradiction", note: "The lease allows one small pet, the house rules allow none." }],
      }),
      ask("rev-000000000002", {
        claimId: "garden/greenhouse/window", claimText: "The window opens above 27.5 °C.", pages: ["projects/greenhouse.md"], createdAt: iso(born - 2 * DAY),
        candidates: [
          { text: "The window opens above 27.5 °C.", page: "projects/greenhouse.md", claimId: "garden/greenhouse/window", evidence: [{ kind: "source", source: "Projects/garden-planner/config.yaml" }] },
          { text: "The window opens above 25 °C.", page: "howto/water-the-greenhouse.md", claimId: "garden/water/window", evidence: [{ kind: "source", source: "Projects/garden-planner/README.md" }] },
        ], evidence: [{ kind: "judge", verdict: "contradiction", note: "Two temperatures are written for the same window." }],
      }),
      ask("rev-000000000003", {
        kind: "verified-touch", claimId: "home/insurance/price", claimText: "It costs 96 a year.", pages: ["contracts/insurance.md"], createdAt: iso(born - 9 * HOUR),
        candidates: [{ text: "It costs 104 a year.", page: "contracts/insurance.md", claimId: "home/insurance/price", evidence: [{ kind: "document-says", source: "Documents/insurance.pdf" }] }],
        evidence: [{ kind: "source-changed", note: "Its document Documents/insurance.pdf changed." }],
      }),
    ] : []),
    ask("rev-000000000004", { status: "later", claimId: "travel/station-house/price", claimText: "A night costs 44 for two.", pages: ["places/station-house.md"], createdAt: iso(born - 12 * DAY), candidates: [{ text: "A night costs 44 for two.", page: "places/station-house.md", claimId: "travel/station-house/price", evidence: [{ kind: "source", source: "Documents/trip-ideas.txt" }] }], evidence: [{ kind: "judge", verdict: "unsure", note: "The note does not say which year the price is from." }] }),
    ask("rev-000000000005", { status: "resolved", claimId: "home/bathroom/warranty", claimText: "The work is under warranty for two years.", pages: ["projects/bathroom.md"], createdAt: iso(born - 20 * DAY), resolvedAt: iso(born - 19 * DAY), resolution: { action: "pick", text: "The work is under warranty for two years.", by: "owner", via: "assistant" } }),
  ];

  type Finding = { rule: string; severity: "error" | "warning"; path: string; message: string; blocksCommit: boolean; details?: Record<string, unknown>; split?: { children: { title: string; path: string }[] } };
  const findings = (): Finding[] => fresh ? [] : [
    ...(attention ? [{ rule: "secret-pattern", severity: "error" as const, path: "work/workshop.md", message: "The page holds what looks like a password.", blocksCommit: true }] : []),
    { rule: "orphan", severity: "warning", path: "notes/things-to-ask.md", message: "No page links to this one.", blocksCommit: false },
    { rule: "stale-after-passed", severity: "warning", path: "metrics/power.md", message: "The page was due to be checked again.", blocksCommit: false },
    ...(attention ? [{ rule: "page-too-long", severity: "warning" as const, path: "contracts/lease.md", message: "The page is longer than 4,000 characters.", blocksCommit: false, split: { children: [{ title: "The lease: money", path: "contracts/lease-money.md" }, { title: "The lease: notice and handing over", path: "contracts/lease-notice.md" }] } }] : []),
  ];

  const night = (id: string, daysAgo: number, status: string, over: object = {}) => ({ id, kind: "nightly", branch: null, status, trigger: "schedule", startedAt: iso(born - daysAgo * DAY - 5 * HOUR), finishedAt: iso(born - daysAgo * DAY - 5 * HOUR + 7 * MIN), usdEstimate: 0.12, summary: { ingest: { jobId: `job-night-${daysAgo}` } }, ...over });
  type Night = Omit<ReturnType<typeof night>, "branch" | "finishedAt"> & { branch: string | null; finishedAt: string | null };
  let nights: Night[] = fresh ? [] : [
    ...(attention ? [night("run-000000000001", 0, "held", { branch: "dream/last-night", summary: { held: ["verified"], ingest: { jobId: "job-night-0" } } })] : [night("run-000000000001", 0, "merged")]),
    night("run-000000000002", 1, "merged"), night("run-000000000003", 2, "nothing"), night("run-000000000004", 3, "merged"), ...(attention ? [night("run-000000000005", 4, "failed")] : []),
  ];
  let working: { id: string; until: number } | null = null;
  const dawn = () => { if (working && Date.now() >= working.until) { nights = nights.map((one) => one.id === working!.id ? { ...one, status: "merged", finishedAt: iso(working!.until) } : one); working = null; } };

  let settings = {
    ingest: { exclude: [".git", "node_modules", "target", "dist", "__pycache__", "*.bak"], skipCodeProjects: true, parallel: 8, folders: fresh ? [] as string[] : [`${HOME}/Documents`] },
    costRates: {}, nightly: { enabled: true, time: "03:00" }, contradictions: { enabled: true },
    domains: fresh ? [] : Object.entries(PEOPLE).map(([name, owner]) => ({ name, owner })),
    golden: { enabled: true, maxQuestions: 50 }, verification: { perOwner: 5, outbound: false, languages: [] },
    search: { indexLimitMb: 160 }, structure: { enabled: true, company: "Linden & Oak", enrichTop: 20, modelFallback: 5 },
    model: { provider: "auto", anthropicModel: "claude-sonnet-5-6" }, inMemory: { pages: false, pageBodies: false, searchVectors: false },
  };
  const DEFAULTS = structuredClone({ ...settings, ingest: { ...settings.ingest, folders: [] }, domains: [] });
  const nextRun = () => { if (!settings.nightly.enabled) return null; const [h, m] = settings.nightly.time.split(":").map(Number); const then = new Date(); then.setHours(h, m, 0, 0); if (then.getTime() <= Date.now()) then.setDate(then.getDate() + 1); return then.toISOString(); };
  const settingsSay = () => json({
    settings, defaults: DEFAULTS, nightly: { nextRunAt: nextRun() }, rates: {}, anthropic: { keySaved: false },
    limits: { ingestParallel: { min: 1, max: 32 }, ingestFolders: 20, domains: 100, goldenMaxQuestions: { min: 1, max: 500 }, dailyPerOwner: { min: 1, max: 20 }, searchIndexLimitMb: { min: 32, max: 4096 }, claudeModels: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"], structureCompany: 80 },
    memory: { pages: settings.inMemory.pages ? pages.length * 9_200 : 0, pageBodies: settings.inMemory.pageBodies ? pages.length * 21_000 : 0, searchVectors: 0 },
  });

  const asked = (n: number, question: string, expected: string, page: string | null, domain: keyof typeof PEOPLE) => ({ id: `gq-${String(n).padStart(12, "0")}`, question, expected, owner: PEOPLE[domain] as string, domain: domain as string, claimId: null as string | null, page, createdAt: iso(born - 40 * DAY), updatedAt: iso(born - 40 * DAY) });
  let golden = fresh ? [] : [
    asked(1, "When does the lease end?", "31 August 2027", "contracts/lease.md", "home"),
    asked(2, "How much is the deposit for the flat?", "1,200", "contracts/lease.md", "home"),
    asked(3, "When does the greenhouse water itself?", "At 07:00, if the soil is under 30%", "projects/greenhouse.md", "garden"),
    asked(4, "Which batch are the bathroom tiles?", "7-114", "suppliers/tile-yard.md", "home"),
    asked(5, "What does a night in the station house cost?", "52 for two", "places/station-house.md", "travel"),
  ];
  let judged = 6;
  const verdicts = () => Object.fromEntries(golden.filter((_, i) => i < judged).map((one, i) => [one.id, one.id.endsWith("5") ? { verdict: "wrong", why: "The wiki says 44.", at: iso(born - 5 * HOUR) } : attention && i === 2 ? { verdict: "stale", why: "The page is due to be checked again.", at: iso(born - 5 * HOUR) } : { verdict: "correct", why: "same", at: iso(born - 5 * HOUR) }]));
  const score = () => {
    if (golden.length === 0) return { questions: 0, last: null, trend: [], change: null };
    const said = Object.values(verdicts()); const n = (v: string) => said.filter((one) => one.verdict === v).length;
    const percent = Math.round((n("correct") / Math.max(1, said.length)) * 100);
    return { questions: golden.length, last: { id: "run-000000000001", runId: "run-000000000001", at: iso(born - 5 * HOUR), asked: said.length, correct: n("correct"), wrong: n("wrong"), missing: 0, stale: n("stale"), failed: 0, percent }, trend: [40, 40, 60, 50, 60, percent].map((p, i) => ({ at: iso(born - (6 - i) * DAY), percent: p })), change: percent - 60 };
  };

  const job = (id: string, over: Partial<Job>): Job => ({ id, kind: "folders", status: "done", phase: "done", folders: ["~/Documents"], total: 0, done: 0, failed: 0, skipped: 0, duplicates: 0, pages: 0, commits: 1, calls: 0, usdEstimate: 0, createdAt: iso(born - DAY), updatedAt: iso(born - DAY), finishedAt: iso(born - DAY + 9 * MIN), error: null, notes: [], retryOf: null, requeued: 0, deadLetter: 0, queued: 0, skips: { ...NONE }, ...over });
  let jobs: Job[] = fresh ? [] : [
    ...(attention ? [job("job-allowance", { status: "interrupted", total: 24, done: 15, pages: 17, queued: 9, folders: ["~/Documents/Invoices"], createdAt: iso(born - 3 * HOUR), finishedAt: iso(born - 3 * HOUR + 6 * MIN) })] : []),
    job("job-000000000002", { total: 41, done: 38, pages: 44, failed: 2, deadLetter: 2, skipped: 1, duplicates: 1, skips: { ...NONE, unsupported: 12, temp: 3 } }),
    job("job-000000000001", { kind: "upload", total: 3, done: 3, pages: 4, folders: [], createdAt: iso(born - 6 * DAY), finishedAt: iso(born - 6 * DAY + MIN) }),
  ];
  const DEAD = [{ seq: 7, label: "~/Documents/Invoices/invoice-009.pdf", error: "unreadable", attempts: 2, bytes: 120_400 }, { seq: 19, label: "~/Documents/old/scan-of-the-key.pdf", error: "no text", attempts: 2, bytes: 1_840_000 }];
  let running: { id: string; stop: boolean } | null = null;
  const batches = new Map<string, string[]>();
  const change = (id: string, over: Partial<Job>) => { jobs = jobs.map((one) => one.id === id ? { ...one, ...over, updatedAt: iso(Date.now()) } : one); };
  /** The documents, one after the other, by the clock and not by who is looking. */
  const work = async (id: string, names: string[]) => {
    await wait(900);
    change(id, { phase: "write", total: names.length });
    for (const [i, name] of names.entries()) {
      await wait(1_100);
      const mine = jobs.find((one) => one.id === id)!;
      if (running?.stop) { change(id, { status: "stopped", phase: "done", queued: names.length - i, finishedAt: iso(Date.now()) }); running = null; return; }
      const title = name.split("/").pop()!.replace(/\.[^.]+(\.txt)?$/, "").replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase());
      const path = `new/${title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-")}.md`;
      if (find(path)) { change(id, { duplicates: mine.duplicates + 1, skipped: mine.skipped }); lines.push({ seq: i + 1, label: name, status: "duplicate" }); continue; }
      pages = [{ path, title, type: "source", domain: "home", owner: PEOPLE.home, about: bg ? `Написано току-що от ${name.split("/").pop()}.` : `Written just now from ${name.split("/").pop()}.`, facts: [{ slug: "from", text: bg ? `Документът е добавен на ${new Date().toLocaleDateString("bg")}.` : `The document was added on ${new Date().toLocaleDateString("en")}.`, sure: 0.9, from: name }], sources: [name], links: ["metrics/monthly-costs.md"].filter(find), days: (born - Date.now()) / DAY }, ...pages];
      change(id, { done: mine.done + 1, pages: mine.pages + 1 });
      lines.push({ seq: i + 1, label: name, status: "done" });
    }
    change(id, { status: "done", phase: "done", finishedAt: iso(Date.now()) });
    running = null;
  };
  let lines: { seq: number; label: string; status: string }[] = [];
  const begin = (over: Partial<Job>, names: string[]) => {
    const id = `job-${sha(Date.now()).slice(0, 12)}`;
    const one = job(id, { status: "running", phase: "scan", finishedAt: null, createdAt: iso(Date.now()), total: names.length, ...over });
    jobs = [one, ...jobs]; lines = []; running = { id, stop: false };
    void work(id, names);
    return json({ job: one }, 202);
  };
  const live = (id: string) => {
    const text = new TextEncoder();
    return new Response(new ReadableStream({
      async start(to) {
        const frame = (event: string, data: unknown) => to.enqueue(text.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        let told = 0;
        try {
          for (;;) {
            const one = jobs.find((j) => j.id === id);
            if (!one) break;
            while (told < lines.length) frame("file", lines[told++]);
            if (one.status !== "running") { frame("end", one); break; }
            frame("job", one);
            await wait(500);
          }
          to.close();
        } catch { /* the page closed its end */ }
      },
    }), { headers: { "content-type": "text/event-stream" } });
  };
  const rel = (dir: string) => dir === HOME ? "" : dir.replace(`${HOME}/`, "");
  const tilde = (dir: string) => dir.replace(HOME, "~");
  const names = (folders: string[]) => folders.flatMap((dir) => NAMES.slice(0, Math.min(NAMES.length, SIZES[rel(dir)] ?? 5)).map((name) => `${tilde(dir)}/${name}`)).slice(0, 14);

  const daily = (who: string | null) => {
    const owners = [...new Set(settings.domains.map((d) => d.owner).filter(Boolean))].map((owner) => ({ owner, domains: settings.domains.filter((d) => d.owner === owner).map((d) => d.name), pages: pages.filter((p) => settings.domains.some((d) => d.owner === owner && d.name === p.domain)).length, language: bg ? "bg" : "en", waiting: questions(owner).length }));
    const owner = who === null ? null : owners.find((one) => one.owner === who)?.owner ?? owners[0]?.owner ?? null;
    return { initialised: made, outbound: settings.verification.outbound, perOwner: settings.verification.perOwner, owners, owner, language: owner ? (bg ? "bg" : "en") : null, questions: owner ? questions(owner) : [] };
  };
  const questions = (owner: string) => {
    const mine = settings.domains.filter((d) => d.owner === owner).map((d) => d.name);
    const open = items.filter((one) => one.status === "open" && mine.includes((one.claimId ?? "").split("/")[0])).map((one) => ({ kind: "review", owner, domain: one.claimId!.split("/")[0], page: one.pages[0], title: find(one.pages[0])?.title ?? "", reviewId: one.id, claimId: one.claimId!, text: one.claimText ?? "", options: one.candidates.map((c) => c.text), question: bg ? `Кое е вярно за „${find(one.pages[0])?.title}“?` : `Which is right about “${find(one.pages[0])?.title}”?`, answer: { tool: "prime_radiant_review_resolve", args: {} } }));
    const facts = pages.filter((one) => mine.includes(one.domain) && one.facts.some((f) => !f.by) && !one.path.startsWith("invoices/") && !one.path.startsWith("work/order-")).map((one) => { const f = one.facts.find((g) => !g.by)!; return { kind: "claim", owner, domain: one.domain, page: one.path, title: one.title, claimId: factId(one, f.slug), text: f.text, question: bg ? `Още ли е вярно? „${f.text}“` : `Is this still true? “${f.text}”`, answer: { tool: "prime_radiant_claim_verify", args: { id: factId(one, f.slug) } } }; });
    return [...open, ...facts].slice(0, settings.verification.perOwner);
  };

  const costs = (withAllowance: boolean) => {
    const runs = fresh ? [] : jobs.filter((one) => one.status !== "running").map((one) => ({ runId: one.id, kind: "ingest", firstAt: one.createdAt, lastAt: one.finishedAt ?? one.createdAt, calls: one.pages + 2, tokensIn: one.pages * 5_900, tokensOut: one.pages * 1_050, usdEstimate: 0 })).concat(nights.filter((one) => one.status === "merged" || one.status === "held").map((one) => ({ runId: one.id, kind: "nightly", firstAt: one.startedAt, lastAt: one.finishedAt ?? one.startedAt, calls: 14, tokensIn: 38_000, tokensOut: 5_200, usdEstimate: 0 }))).sort((a, b) => b.firstAt.localeCompare(a.firstAt));
    const sum = (list: typeof runs) => list.reduce((all, one) => ({ calls: all.calls + one.calls, tokensIn: all.tokensIn + one.tokensIn, tokensOut: all.tokensOut + one.tokensOut, usdEstimate: 0 }), { calls: 0, tokensIn: 0, tokensOut: 0, usdEstimate: 0 });
    const local = person === "trial" && fresh;
    return {
      basis: "estimate", currency: "USD", rates: {}, since: runs.at(-1)?.firstAt ?? null, totals: sum(runs), byRun: runs,
      byOperation: runs.length ? [{ operation: "ingest.write", ...sum(runs.filter((r) => r.kind === "ingest")) }, { operation: "contradiction-judge", ...sum(runs.filter((r) => r.kind === "nightly")) }] : [],
      byModel: runs.length ? [{ model: "clawbox-flash", ...sum(runs) }] : [], notMeasured: runs.length ? [{ operation: "embedding", reason: "no_usage_reported" }] : [],
      ...(withAllowance ? { allowance: { countedAgainst: "clawbox-ai", windowDays: 7, since: iso(born - 7 * DAY), primeRadiant: sum(runs), local: { calls: 0, tokensIn: 0, tokensOut: 0, usdEstimate: 0 }, engine: settings.model.provider === "anthropic" ? "anthropic" : local ? "local" : "clawbox-ai", account: { available: true, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, weekly: { percentUsed: attention ? 100 : fresh ? 2 : 34, isOverLimit: attention, resetAt: iso(born + (attention ? 5 * HOUR : 3 * DAY)) }, burst: null } } } : {}),
    };
  };

  const listed = (one: Leaf) => ({ path: one.path, valid: true, title: one.title, type: one.type, domain: one.domain, owner: one.owner, status: one.facts.some((f) => f.status === "contested") ? "draft" : "stable", privacy: one.privacy ?? "internal", verified: one.confirmed === true, claims: one.facts.length, summary: one.about, bodyChars: one.about.length + 240, mtimeMs: at(one) });
  const whole = (one: Leaf) => {
    const wrong = findings().filter((f) => f.path === one.path);
    return {
      path: one.path, valid: true, errors: null, verified: one.confirmed === true, summary: one.about, inIndex: true, links: one.links.filter(find), backlinks: named(one.path), nodeSummary: { text: one.about, method: "model", at: iso(at(one)) },
      body: `${one.text ?? `## Key facts\n\n${one.facts.map((f) => `- ${f.text}`).join("\n")}`}${one.links.length ? `\n\n## Related\n\n${one.links.filter(find).map((l) => `- ${find(l)!.title}`).join("\n")}` : ""}`,
      frontmatter: {
        type: one.type, title: one.title, domain: one.domain, owner: one.owner, status: listed(one).status, generated: { at: iso(at(one)), by: "flash" }, verified: one.confirmed ? { at: iso(at(one)), by: "owner" } : null, stale_after: one.recheck ?? null, sources: one.sources, privacy: one.privacy ?? "internal", checked_by: one.confirmed ? "human" : "flash", retiredClaimIds: [],
        claims: one.facts.map((f) => ({ id: factId(one, f.slug), text: f.text, confidence: f.sure, status: f.by ? "verified" : f.status ?? "supported", updatedAt: iso(at(one)), evidence: f.from ? [{ kind: "source", path: f.from }] : [], ...(f.by ? { verified: { at: iso(at(one)), ...f.by } } : {}) })),
      },
      lint: { scope: [one.path], checked: 1, findings: wrong, errors: wrong.filter((f) => f.severity === "error").length, warnings: wrong.filter((f) => f.severity === "warning").length, ok: !wrong.some((f) => f.severity === "error") },
    };
  };
  const confirm = (id: string, text: string) => {
    const one = pages.find((p) => p.facts.some((f) => factId(p, f.slug) === id));
    const fact = one?.facts.find((f) => factId(one, f.slug) === id);
    if (!one || !fact) return null;
    const was = fact.text;
    fact.text = text; fact.sure = 0.99; fact.status = undefined; fact.by = { by: "owner" }; one.days = (born - Date.now()) / DAY;
    return say(one.path, `verify: ${id}`, ` ## Key facts\n-- ${was}\n+- ${text}`, Date.now(), { verified: { by: "owner" }, noUndo: "verification" });
  };

  return async ({ method, url, body }) => {
    const { pathname, searchParams: q } = url;
    if (pathname !== HERE && !pathname.startsWith(`${HERE}/`)) return null;
    const path = decodeURIComponent(pathname.slice(HERE.length + 1));
    await wait(method === "GET" ? 140 + (path === "graph" ? 260 : 0) : 420);
    if (state === "trouble") return no("vault_unavailable", 503, "The vault could not be read.");
    if (mayNot && method !== "GET") return no("owner_only", 403, "Only the owner can do this.");
    dawn();

    if (path === "status") {
      const lint = findings();
      return json({ initialised: made, vault: { path: "~/prime-radiant", pages: pages.length, invalidPages: 0, verifiedPages: pages.filter((p) => p.confirmed).length, claims: pages.reduce((n, p) => n + p.facts.length, 0), domains: [...new Set(pages.map((p) => p.domain))].sort(), truncated: false }, git: { branch: "main", head: null, commits: pages.length + changes.length }, plugin: { state: "wired", vault: "~/prime-radiant", conflicts: [] }, lint: { errors: lint.filter((f) => f.severity === "error").length, warnings: lint.filter((f) => f.severity === "warning").length, ok: !lint.some((f) => f.severity === "error") }, links: { pages: pages.length, median: 4, target: 3 }, starterPagesDone: true, golden: score() });
    }
    if (path === "init") { if (!made) await wait(1_600); made = true; return json({ created: fresh, plugin: { state: "wired", wrote: true }, repair: null, starter: [] }); }
    if (path === "pages") {
      const text = (q.get("q") ?? "").trim().toLowerCase();
      const found = pages.filter((one) => (!q.get("type") || one.type === q.get("type")) && (!q.get("domain") || one.domain === q.get("domain")) && (!q.get("verified") || (one.confirmed === true) === (q.get("verified") === "true")) && (!text || `${one.title} ${one.path}`.toLowerCase().includes(text))).sort((a, b) => a.title.localeCompare(b.title));
      const from = Number(q.get("offset")) || 0;
      return json({ total: found.length, pages: found.slice(from, from + (Number(q.get("limit")) || 500)).map(listed) });
    }
    if (path.startsWith("pages/")) { const one = find(path.slice(6)); return !one ? no("not_found", 404) : q.get("view") === "summary" ? json({ summary: one.about }) : json(whole(one)); }
    if (path === "graph") {
      const place = new Map(pages.map((one, i) => [one.path, i]));
      const edges = pages.flatMap((one, i) => one.links.flatMap((l) => { const j = place.get(l); return j === undefined || j === i || (pages[j].links.includes(one.path) && j < i) ? [] : [[i, j, 1]]; }));
      return json({ revision: pages.length ? sha(`${pages.length}`) : null, truncated: false, nodes: pages.map((one) => ({ id: one.path, title: one.title, domain: one.domain, degree: both(one).length, sources: one.sources.length })), edges });
    }
    if (path === "search") {
      await wait(500);
      const words = (q.get("q") ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2);
      const fit = (text: string) => words.filter((w) => text.toLowerCase().includes(w.slice(0, Math.max(3, w.length - 1)))).length / Math.max(1, words.length);
      const results = pages.flatMap((one) => [
        ...one.facts.map((f) => ({ path: one.path, id: factId(one, f.slug), kind: "claim", type: one.type, title: one.title, snippet: `${one.title}: ${f.text}`, score: Math.min(0.97, fit(`${one.title} ${f.text}`) * (f.by ? 0.97 : 0.88)), verified: !!f.by })),
        { path: one.path, id: one.path, kind: "page", type: one.type, title: one.title, snippet: `${one.title}\n\n${one.about}`, score: fit(`${one.title} ${one.about}`) * 0.8, verified: one.confirmed === true },
      ]).filter((hit) => hit.score > 0.4).sort((a, b) => b.score - a.score).slice(0, 8);
      return json({ initialised: made, shardEnabled: true, indexing: false, results });
    }
    if (path === "lint") { const found = findings(); return json({ scope: "all", checked: pages.length, findings: found, errors: found.filter((f) => f.severity === "error").length, warnings: found.filter((f) => f.severity === "warning").length, ok: !found.some((f) => f.severity === "error") }); }
    if (path === "costs") return json(costs(q.has("allowance")));
    if (path === "review") {
      const status = q.get("status");
      const found = items.filter((one) => !status || one.status === status);
      const count = (s: string) => items.filter((one) => one.status === s).length;
      return json({ total: found.length, counts: { open: count("open"), later: count("later"), resolved: count("resolved") }, items: found.slice(0, Number(q.get("limit")) || 100) });
    }
    if (path.startsWith("review/") && method === "POST") {
      const one = items.find((i) => i.id === path.split("/")[1]);
      if (!one) return no("not_found", 404);
      if (one.status === "resolved") return no("already_resolved", 409);
      const action = String(body.action ?? body.do ?? "dismiss");
      const text = action === "pick" ? one.candidates[Number(body.candidate) || 0]?.text : typeof body.text === "string" ? body.text : "";
      const done = text && one.claimId ? confirm(one.claimId, text) : null;
      const now: Item = { ...one, claimText: text || one.claimText, status: action === "later" ? "later" : "resolved", resolvedAt: action === "later" ? null : iso(Date.now()), resolution: { action, ...(text ? { text } : {}), by: "owner" } };
      items = [now, ...items.filter((i) => i.id !== one.id)];
      return json({ item: now, commit: done?.sha ?? null, retired: [] });
    }
    if (path === "nightly") return json({ running: working?.id ?? null, nextRunAt: nextRun(), runs: nights });
    if (path === "nightly/run") {
      if (typeof body.merge === "string") {
        if (items.some((one) => one.status === "open" && one.kind === "verified-touch")) return no("open_items", 409);
        nights = nights.map((one) => one.branch === body.merge ? { ...one, status: "merged" } : one);
        return json({ branch: body.merge, commit: sha(body.merge), changed: [] });
      }
      if (working) return no("busy", 409);
      const run: Night = { ...night(`run-${sha(Date.now()).slice(0, 12)}`, 0, "running"), trigger: "manual", startedAt: iso(Date.now()), finishedAt: null };
      nights = [run, ...nights]; working = { id: run.id, until: Date.now() + 12_000 }; judged = golden.length;
      return json({ run }, 202);
    }
    if (path.startsWith("history/")) { const one = find(path.slice(8)); return one ? json({ path: one.path, commits: history(one).map((c) => ({ ...c, diff: undefined, path: undefined })) }) : no("not_found", 404); }
    if (path === "diff") { const one = find(q.get("path") ?? ""); const was = one && history(one).find((c) => c.sha === q.get("commit")); return was ? json({ from: null, to: was.sha, path: was.path, commit: was, files: [was.path], diff: was.diff, truncated: false }) : no("not_found", 404); }
    if (path === "revert") {
      const one = find(String(body.path ?? "")); const was = one && history(one).find((c) => c.sha === body.commit);
      if (!was) return no("not_found", 404);
      if (was.noUndo) return no("verification", 409);
      if (was.subject.startsWith("ingest:")) return no("conflict", 409);
      const back = say(was.path, `revert: ${was.sha.slice(0, 12)} ${was.subject}`, was.diff.split("\n").map((l) => l.startsWith("+") ? `-${l.slice(1)}` : l.startsWith("-") ? `+${l.slice(1)}` : l).join("\n"));
      return json({ reverted: was.sha, commit: back.sha, changed: [was.path] });
    }
    if (path === "golden") {
      if (method === "GET") return json({ questions: golden, verdicts: verdicts(), score: score() });
      const one = { ...asked(0, "", "", null, "home"), ...(body as object), id: `gq-${sha(Date.now()).slice(0, 12)}`, createdAt: iso(Date.now()), updatedAt: iso(Date.now()) };
      judged = Math.min(judged, golden.length); golden = [...golden, one];
      return json({ question: one, commit: sha(one.id) }, 201);
    }
    if (path.startsWith("golden/")) {
      const id = path.slice(7); const one = golden.find((g) => g.id === id);
      if (!one) return no("not_found", 404);
      golden = method === "DELETE" ? golden.filter((g) => g.id !== id) : golden.map((g) => g.id === id ? { ...g, ...(body as object), updatedAt: iso(Date.now()) } : g);
      return json({ question: golden.find((g) => g.id === id) ?? one, commit: sha(id) });
    }
    if (path === "daily") return json(daily(q.get("owner") ?? (q.get("pick") === "1" ? "" : null)));
    if (path === "settings") {
      if (method === "GET") return settingsSay();
      settings = Object.fromEntries(Object.entries({ ...settings, ...body }).map(([key, value]) => [key, value && typeof value === "object" && !Array.isArray(value) ? { ...(settings as Record<string, object>)[key], ...value } : value])) as typeof settings;
      return settingsSay();
    }
    if (path === "ingest/preview") {
      const folders = (body.folders as string[] | undefined) ?? [];
      const documents = folders.reduce((n, dir) => n + (SIZES[rel(dir)] ?? 5), 0);
      const all = folders.some((dir) => rel(dir) === "" || rel(dir) === "Projects");
      return json({ preview: { documents, skips: documents ? { ...NONE, unsupported: 12, temp: 3, codeProject: all && settings.ingest.skipCodeProjects ? 2 : 0 } : { ...NONE, unsupported: 8 }, topFolders: folders.filter((dir) => SIZES[rel(dir)] !== 0).map((dir) => ({ label: tilde(dir), documents: SIZES[rel(dir)] ?? 5 })).sort((a, b) => b.documents - a.documents), codeProjects: all && settings.ingest.skipCodeProjects ? ["~/Projects/garden-planner", "~/Projects/old-experiments"] : [], truncated: false, limit: 5_000, notes: [] } });
    }
    if (path === "ingest/upload") {
      const batch = q.get("batch") || sha(Date.now()).slice(0, 16);
      batches.set(batch, [...(batches.get(batch) ?? []), q.get("name") ?? "document.txt"]);
      return json({ batch }, 201);
    }
    if (path === "ingest") {
      if (method === "GET") return json({ running: running?.id ?? null, jobs });
      if (running) return no("busy", 409);
      if (typeof body.upload === "string") { const files = batches.get(body.upload); batches.delete(body.upload); return files ? begin({ kind: "upload", folders: [] }, files) : no("unknown_batch", 409); }
      const folders = (body.folders as string[] | undefined) ?? [];
      return begin({ folders: folders.map(tilde), skips: { ...NONE, unsupported: 12, temp: 3 } }, names(folders));
    }
    if (path.startsWith("ingest/")) {
      const [, id, what] = path.split("/");
      const one = jobs.find((j) => j.id === id);
      if (!one) return no("not_found", 404);
      if (what === "events") return live(id);
      if (what === "retry") { if (running) return no("busy", 409); const left = one.deadLetter ? DEAD.map((d) => d.label) : NAMES.slice(0, one.queued || 1); change(id, { deadLetter: 0, queued: 0 }); return begin({ kind: "retry", retryOf: id, folders: one.folders }, left); }
      if (method === "DELETE") { if (running?.id !== id) return no("not_running", 409); running.stop = true; return json({ stopping: true, job: one }, 202); }
      return json({ job: one, deadLetter: one.deadLetter ? DEAD : [] });
    }
    return no("not_found", 404);
  };
}
