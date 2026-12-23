"use client";

/**
 * The part of the pretend box that Settings asks (TASK-3907): invented data for
 * every page, kept in memory, so a switch stays where it was put and a saved
 * thing is still saved on the next look. Nothing reaches a server.
 *
 * Three situations, picked by `?box=` in the address: `calm` (all is well),
 * `attention` (things that wait for the owner) and `trouble` (the box does not
 * answer half of what it is asked, and is offline).
 */

export const BOX_STATES = ["calm", "attention", "trouble"] as const;
export type BoxState = (typeof BOX_STATES)[number];
export const BOX_PEOPLE = ["owner", "member", "staff", "trial"] as const;
export type BoxPerson = (typeof BOX_PEOPLE)[number];

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const HOUR = 3_600_000;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
/** What an install route streams: one line per step, then the verdict. */
function stream(lines: unknown[], gap = 900): Response {
  const enc = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    async start(out) {
      for (const line of lines) { out.enqueue(enc.encode(`${JSON.stringify(line)}\n`)); await wait(gap); }
      out.close();
    },
  }), { headers: { "content-type": "application/x-ndjson" } });
}

export interface SettingsBoxAsk { state: BoxState; person: BoxPerson; locale: string; harness: "openclaw" | "hermes"; monitors: boolean }

type Body = Record<string, unknown>;

export function settingsBox({ state, person, locale, harness, monitors: hasMonitors }: SettingsBoxAsk) {
  const now = Date.now();
  const attention = state === "attention";
  const trouble = state === "trouble";
  const owner = person === "owner" || person === "trial";
  const hermes = harness === "hermes";
  const flags: Record<string, boolean> = { toolsOn: true, guard: true, computerUse: false, sharing: false, alerts: true, dbNightly: true, weekly: true, desktop: true, performance: false, localOnly: false, backToFirst: true };
  const prefs: Body = { ui_language: locale, ui_linked_boxes: true };
  let hostname = "clawbox";
  let wifi: string | null = trouble ? null : "Garden House";
  let hotspot = { enabled: false, ssid: "ClawBox-Setup", hasPassword: true, active: false, blockedBy: null as string | null };
  let saved = [{ name: "Garden House", priority: 10, device: trouble ? null : "wlan0" }, { name: "Workshop", priority: 5, device: null }];
  let users = [{ username: "mira", createdAt: "2026-11-04T09:30:00.000Z" }, { username: "ivo", createdAt: "2026-12-01T16:10:00.000Z" }];
  let telegram = { configured: true, receiving: !attention, username: "garden_house_bot", firstName: "Garden House", link: "https://t.me/garden_house_bot" };
  let approved = [{ id: "4410021", name: "Mira" }];
  let pending = [{ code: "K7PM42QX", id: "4419985", name: "Ivo" }];
  let streaming = true;
  let email = { configured: true, address: "g•••••@example.com", smtpHost: "smtp.example.com", smtpPort: 587, imapHost: "imap.example.com", allowedSenders: [] as string[], inbound: false, inboundSupported: hermes, mode: "read", imapHostExplicit: null, askBeforeSend: true, pendingCount: attention ? 1 : 0 };
  let drafts = attention ? [{ id: "d1", to: ["supplier@example.com"], subject: "Order for two bags of compost", preview: "Hello,\nplease send two bags of compost to the usual address on Friday.\nThank you.", createdAt: now - HOUR }] : [];
  let outcomes: unknown[] = [{ id: "d0", kind: "sent", at: now - 3 * HOUR, to: ["library@example.com"], subject: "Renewing the gardening book" }];
  let chatApproval = { enabled: false, botConfigured: false, botUsername: null as string | null, ownerChats: 0 };
  let whatsapp: Body = { supported: true, verified: true, state: "not_configured", enabled: false, paired: false, mode: "bot", allowedUsers: [], allowAllUsers: false, bridgeReady: true, authorized: false, receiving: false };
  let pairing: { at: number } | null = null;
  let discord: Body = { configured: false, receiving: false, state: "offline", username: null, allowedUserIds: [], allowlistSupported: true, allowAllUsers: false, inviteUrl: null };
  let tunnel = { installed: true, service: "active", url: "https://garden-house.example.com", mode: "named", hostname: "garden-house.example.com" };
  let phones = [{ id: "p1", username: "clawbox", name: "Mira's phone", pairedAt: new Date(now - 9 * 24 * HOUR).toISOString(), lastSeen: new Date(now - HOUR).toISOString(), push: true }];
  let voice = { choice: "auto", autoReply: true, autoPlayAll: false, shortSpoken: true, language: locale, voice: { local: "af_heart", cloud: "alloy" } as Record<string, string> };
  let stt = "cloud";
  let jobs = [
    { id: "checkIns", enabled: true, supported: true, key: "agents.defaults.heartbeat.every" },
    { id: "memoryReview", enabled: false, supported: true, key: "plugins.entries.memory-core.config.dreaming.enabled" },
    { id: "skillLearning", enabled: true, supported: true, key: "skills.workshop.autonomous.mode" },
  ];
  let defaultProvider = "clawai";
  let off: string[] = [];
  const signedIn = new Set(["clawai", "openai", "anthropic"]);
  let google: Body = { configured: true, connected: false, email: null, scopes: [], pending: false, runtimes: { openclaw: !hermes, hermes }, ownClient: false };
  let mailDraft: Body = { enabled: false, endpoint: "", authHeader: "Authorization", hasAuth: false, active: false };
  let boxes = [{ name: "Workshop", url: "https://workshop.example.com" }];
  let caps: Record<string, Body> = {};
  let pet = "";
  let petOn = true;
  let monitorState = twoMonitors();
  let branch = "";
  let dbTime = "04:30";
  let personPassword = "";

  const provider = (id: string, label: string, section = "ai") => ({
    id, label, section, isDefault: defaultProvider === id, enabled: !off.includes(id), credentialHeld: true,
    state: id === "clawai" && attention ? "needs-reauth" : "connected", ...(id === "openai" ? { credentialLane: "sign-in" } : {}),
  });
  const LABELS: Record<string, string> = { clawai: "ClawBox AI", openai: "OpenAI GPT", anthropic: "Anthropic Claude", google: "Google Gemini", openrouter: "OpenRouter", xai: "xAI Grok" };
  const providersStatus = () => ({
    harness, degraded: false, defaultProvider,
    providers: [...[...signedIn].map((id) => provider(id, LABELS[id] ?? id)), provider("llamacpp", "Gemma 4", "localAi")],
  });
  const aiStatus = () => ({
    connected: true, provider: defaultProvider, providerLabel: LABELS[defaultProvider] ?? "Gemma 4", mode: "subscription",
    model: { clawai: "clawai/deepseek-v4-flash", openai: "openai/gpt-6.2-astra", llamacpp: "llamacpp/gemma-4" }[defaultProvider] ?? "clawai/deepseek-v4-flash",
    clawaiConfigured: true, clawaiPlan: "pro", clawaiTier: "pro", clawaiAccountTier: "pro", clawaiTokenRejected: attention && defaultProvider === "clawai",
  });
  /** Slow, honest figures: they move a little on every look. */
  const stats = (processes: boolean, perCore: boolean) => {
    const wave = (base: number, by: number, pace: number) => Math.max(1, Math.min(99, Math.round(base + Math.sin(Date.now() / pace) * by)));
    const cpu = attention ? wave(88, 6, 4000) : wave(17, 7, 5000);
    const mem = attention ? 91 : 46;
    const list = [["1201", "clawbox", 42.5, 31.2, "llama-server --alias gemma"], ["998", "clawbox", 11.2, 6.4, "node production-server.js"], ["1310", "clawbox", 6.1, 8.8, "openclaw gateway"], ["1544", "clawbox", 3.4, 5.1, "chrome --type=renderer"], ["640", "root", 0.6, 0.4, "NetworkManager"]]
      .map(([pid, user, c, m, command]) => ({ pid, user, cpu: c, mem: m, command }) as { pid: string; user: string; cpu: number; mem: number; command: string });
    return {
      overview: { hostname, os: "Ubuntu 22.04 LTS", kernel: "5.15.148-tegra", uptime: "6d 4h", arch: "arm64", platform: "linux" },
      cpu: { usage: cpu, model: "ARMv8 Processor rev 1 (v8l)", cores: 6, loadAvg: attention ? ["5.92", "5.10", "4.31"] : ["1.02", "0.96", "0.88"], speed: 1728, ...(perCore ? { perCore: [cpu, wave(cpu, 9, 3100), wave(cpu, 12, 2700), wave(cpu, 8, 3600), wave(cpu, 14, 2200), wave(cpu, 10, 4100)] } : {}) },
      memory: { total: 7.4 * GB, used: (7.4 * GB * mem) / 100, free: (7.4 * GB * (100 - mem)) / 100, usedPercent: mem, swap: { used: attention ? 2.6 * GB : 0.4 * GB, total: 11.7 * GB, percent: attention ? 22 : 3 } },
      temperature: { value: attention ? 78.4 : 47.2 }, gpu: { usage: attention ? 71 : wave(9, 5, 4700) },
      storage: [{ filesystem: "/dev/nvme0n1p1", size: "469G", used: attention ? "441G" : "58G", avail: attention ? "28G" : "411G", usePercent: attention ? 94 : 13, mountpoint: "/" }],
      network: [{ name: "wlan0", ip: "192.0.2.24", rx: 1.8 * GB, tx: 0.4 * GB }],
      ...(processes ? { processes: list, processesByMemory: [...list].sort((a, b) => b.mem - a.mem) } : {}), timestamp: Date.now(),
    };
  };
  const later = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
  const used = (use: number, limit: number, hours: number) => ({ used: use, limit, percentUsed: Math.round((use / limit) * 100), isOverLimit: use >= limit, resetAt: later(hours), unavailable: false });
  const allowance = () => ({
    shape: "weekly", plan: "pro", tierDisplayName: "Pro", weekly: used(3_400_000, 8_000_000, 62), burst: used(310_000, 1_200_000, 3),
    meters: { images: used(12, 60, 62), speechSeconds: used(1500, 7200, 62), audioSeconds: used(6300, 7200, 62) },
    credits: { balanceCents: 400, usedThisWeekCents: 0, currency: "EUR", canBuy: true, unavailable: false }, billingInterval: "month",
    legacy: { percentUsed: 0, resetIn: null, isOverLimit: false, tier: null, tierDisplayName: null, buckets: null },
  });
  let claude = [
    { id: "a1", label: "Work", email: "work@example.com", kind: "oauth", status: "ok", limitedUntil: null, usage: { sessionPercent: 38, weeklyPercent: 61, models: [], extraUsage: null } },
    { id: "a2", label: "Home", email: "home@example.com", kind: "oauth", status: "limited", limitedUntil: Date.now() + 5_400_000, usage: { sessionPercent: 100, weeklyPercent: 82, models: [], extraUsage: null } },
    { id: "a3", label: "Spare key", email: null, kind: "api_key", status: "ok", limitedUntil: null },
  ];
  const claudePool = () => ({
    accounts: claude.map((one, i) => ({ ...one, priority: i + 1, active: one.id === claude.find((c) => c.status === "ok")?.id })),
    health: { total: claude.length, healthy: claude.filter((c) => c.status === "ok").length, limited: 1, allLimited: false, nextResetAt: null },
    activeAccountId: claude.find((c) => c.status === "ok")?.id ?? null, loginAvailable: false, returnToPrimary: flags.backToFirst, lastSwap: null, gateway: { following: true, accountId: "a1", label: "Work", available: true },
  });
  const spend = () => {
    const row = (p: string, model: string, kind: string, calls: number, tokens: number, usd: number | null, credits: number | null) => ({ provider: p, model, kind, calls, input: tokens, output: Math.round(tokens / 6), cacheRead: 0, cacheWrite: 0, unmeasured: 0, usd, credits });
    const total = (rows: ReturnType<typeof row>[]) => ({ calls: rows.reduce((n, r) => n + r.calls, 0), tokens: rows.reduce((n, r) => n + r.input + r.output, 0), usd: rows.reduce((n, r) => n + (r.usd ?? 0), 0), usdComplete: true, credits: rows.reduce((n, r) => n + (r.credits ?? 0), 0), creditsComplete: true });
    const period = (rows: ReturnType<typeof row>[]) => ({ rows, totals: total(rows), total: total(rows) });
    const today = [row("clawai", "deepseek-v4-flash", "clawai", 24, 182_000, null, 36), row("openai", "gpt-6.2-astra", "own-key", 6, 41_000, 0.31, null)];
    const month = [row("clawai", "deepseek-v4-flash", "clawai", 512, 4_100_000, null, 804), row("openai", "gpt-6.2-astra", "own-key", 96, 702_000, 5.12, null), row("llamacpp", "gemma-4", "local", 41, 160_000, 0, 0)];
    return { available: true, report: { runtime: harness, timeZone: "Europe/Sofia", day: "2026-12-23", month: "2026-12", agents: [{ agentId: "main", today: period(today), month: period(month) }], notes: [], complete: true, measuredAt: Date.now() } };
  };
  const model = (over: Body) => ({ kind: "llm", runtime: "llama.cpp", installed: true, enabled: true, running: "idle", diskBytes: null, memoryBytes: null, control: "none", ...over });
  const localModels = () => ({ unavailable: [], models: [
    model({ id: "llamacpp", name: "Gemma 4", managedBy: "localAi", diskBytes: 3.2 * GB, detail: "Ready. Sleeps until it is needed.", detailCode: "llamacppReady" }),
    model({ id: "kokoro", name: "Kokoro", kind: "tts", runtime: "systemd user service", running: "running", control: "user-unit", diskBytes: 0.9 * GB, memoryBytes: 410 * MB, detailCode: "kokoroSpeaking", detail: "Speaks on this box." }),
    model({ id: "whisper", name: "Whisper", kind: "stt", runtime: "systemd user service", running: "running", control: "user-unit", diskBytes: 1.5 * GB, memoryBytes: 380 * MB, detail: "Understands speech on this box.", detailCode: "whisperReady" }),
    model({ id: "embedding", name: "Memory search", nameCode: "memorySearch", kind: "embedding", managedBy: "clawkeep", diskBytes: 640 * MB, detail: "Finds things in your memory on this box.", detailCode: "embeddingsLocal" }),
  ] });
  const tts = () => {
    const cloud = voice.choice !== "local";
    return {
      ...voice, activeProviderId: cloud ? "openai" : "local", activeEngine: cloud ? "cloud" : "local", preferredEngine: cloud ? "cloud" : "local", drifted: false, warning: null,
      engines: [
        { id: "local", providerId: "local", label: "Kokoro", configured: true, installed: true, detail: "Speaks on this box.", voices: ["af_heart", "am_michael", "bf_emma"] },
        { id: "cloud", providerId: "openai", label: "ClawBox cloud", configured: true, installed: true, detail: "Speaks in the cloud.", voices: ["alloy", "nova", "onyx"] },
      ],
      disclosure: cloud ? { kind: "uses-cloud", providers: ["ClawBox AI"], primaryIsLocal: false } : null,
    };
  };
  const pairSnapshot = () => {
    if (!pairing) return { phase: "idle", qr: null, qrImage: null, qrCount: 0, restarts: 0, error: null, user: null };
    const since = Date.now() - pairing.at;
    const phase = since < 1800 ? "preparing" : since < 3600 ? "starting" : since < 16_000 ? "waiting" : since < 18_500 ? "scanned" : "paired";
    if (phase === "paired") whatsapp = { ...whatsapp, state: "paired", paired: true, enabled: true, receiving: true, authorized: true };
    return { phase, qr: phase === "waiting" ? "demo-only-this-code-links-nothing,invented-for-the-clawbox-demo,0000" : null, qrImage: null, qrCount: 1, restarts: 0, error: null, user: phase === "paired" ? { id: "359880000000:1@s.whatsapp.net", name: "Garden House" } : null };
  };
  const versions = () => {
    const target = attention ? "v4.6.0" : "v4.5.1";
    return {
      edition: harness, clawbox: { current: "v4.5.1", target, updateAvailable: attention }, openclaw: { current: hermes ? null : "2026.12.4", target: hermes ? null : "2026.12.4", updateAvailable: false },
      ...(hermes ? { hermes: { current: "0.14.2", target: "0.14.2", updateAvailable: false } } : {}),
      remote: trouble ? { reachable: false, reason: "network", error: "Could not reach the update server." } : { reachable: true }, checkedAt: now - 5 * 60_000,
    };
  };
  const NETWORKS = [["Garden House", 92, "WPA2"], ["Workshop", 71, "WPA2"], ["Library Guest", 54, "--"], ["Upstairs", 33, "WPA3"]].map(([ssid, signal, security]) => ({ ssid, signal, security, inUse: ssid === wifi }));
  const DISCORD_MEMBERS = [{ id: "100000000000000001", displayName: "Mira", username: "mira", isOwner: true, guildName: "Garden House" }, { id: "100000000000000002", displayName: "Ivo", username: "ivo", isOwner: false, guildName: "Garden House" }];

  /** In `trouble` these do not answer: the page has to say so itself. */
  const DEAD = /\/(?:system\/stats|telegram\/status|whatsapp\/status|providers\/status|local-models|background-jobs$|job-alerts|users$|linked-boxes|tts$|portal\/status|gateway\/db-maintenance|harness\/status|system\/hotspot|email\/status)/;

  return async (method: string, url: URL, body: Body): Promise<Response | null> => {
    const path = url.pathname;
    if (path === "/login-api/pair") { await wait(500); return json({ url: "https://garden-house.example.com/pair/demo", id: "code-1", expiresAt: Date.now() + 5 * 60_000 }); }
    if (path === "/login-api/pair/devices") { if (method === "DELETE") phones = []; return json({ devices: phones }); }
    if (!path.startsWith("/setup-api/")) return null;
    const get = method === "GET";
    if (trouble && get && DEAD.test(path)) { await wait(500); return json({ error: "The box did not answer." }, 503); }
    if (!owner && /\/(?:users$|update\/|system\/(?:diagnostics|cluster)|settings\/|ai-models\/spend)/.test(path)) return json({ error: "owner_only" }, 403);
    switch (path) {
      case "/setup-api/preferences": {
        if (!get) { Object.assign(prefs, body); return json({ ok: true }); }
        const keys = url.searchParams.get("keys")?.split(",");
        return keys && keys.every((key) => key in prefs) ? json(Object.fromEntries(keys.map((key) => [key, prefs[key]]))) : null;
      }
      case "/setup-api/setup/status": return json({ setup_complete: true, wifi_configured: true, update_completed: true, password_configured: true, ai_model_configured: true, local_ai_configured: true, local_ai_provider: "llamacpp", local_ai_model: "Gemma 4" });
      case "/setup-api/users/me": return json(owner ? { username: "clawbox", isOwner: true, multiUser: true, openclawShared: false, orgMode: false, trial: person === "trial" } : { username: "mira", isOwner: false, multiUser: true, openclawShared: false, orgMode: person === "staff" });
      case "/setup-api/users/me/password": await wait(700); if (String(body.currentPassword ?? "") === "wrong") return json({ error: "That is not your current password." }, 403); personPassword = String(body.newPassword ?? ""); return json({ ok: true, success: true, changed: personPassword.length > 0 });
      case "/setup-api/trial": return json({ trial: person === "trial", passwordPending: person === "trial" });
      case "/setup-api/ai-models/status": return json(aiStatus());
      case "/setup-api/ai-models/oauth/providers": return json({ providers: ["openai", "anthropic", "google"] });
      case "/setup-api/ai-models/spend": return json(spend());
      case "/setup-api/ai-models/spend-caps": if (!get) caps = { ...caps, [String(body.agentId ?? "main")]: (body.caps ?? {}) as Body }; return json({ runtime: harness, caps, checks: {} });
      case "/setup-api/ai-models/configure": await wait(1200); if (typeof body.provider === "string") { signedIn.add(body.provider); defaultProvider = body.provider; } return json({ success: true });
      case "/setup-api/providers/status": return json(providersStatus());
      case "/setup-api/providers/default": await wait(700); defaultProvider = String(body.provider ?? body.id ?? defaultProvider); return json({ success: true, ok: true, defaultProvider });
      case "/setup-api/providers/enabled": { await wait(300); const id = String(body.provider ?? body.id ?? ""); off = body.enabled === false ? [...off, id] : off.filter((one) => one !== id); return json({ success: true, ok: true }); }
      case "/setup-api/providers/sign-out": { await wait(900); signedIn.delete(String(body.provider ?? body.id ?? "")); return json({ success: true, ok: true }); }
      case "/setup-api/settings/cloud-providers": return json({ hidden: false, setting: "auto", autoHidden: false, orgMode: person === "staff", localOnly: flags.localOnly, externalEngine: null, localModel: null });
      case "/setup-api/ai-models/usage": return json(signedIn.has("clawai") ? { available: true, timeZone: null, usage: allowance() } : { available: false, reason: "not_connected" });
      case "/setup-api/anthropic/accounts": {
        if (!get) {
          if (body.action === "remove") claude = claude.filter((one) => one.id !== body.id);
          if (body.action === "rename") claude = claude.map((one) => (one.id === body.id ? { ...one, label: String(body.label) } : one));
          if (body.action === "reorder") claude = (body.ids as string[]).flatMap((id) => claude.filter((one) => one.id === id));
          if (body.action === "set_return_to_primary") flags.backToFirst = body.on === true;
          await wait(400);
        }
        return json(claudePool());
      }
      case "/setup-api/local-models": return json(localModels());
      case "/setup-api/whisper": return json({ installed: true, running: true, active: "base", freeBytes: 20 * GB, reserveBytes: 512 * MB, sizes: [{ id: "tiny", bytes: 78 * MB, cached: false, diskBytes: null }, { id: "base", bytes: 150 * MB, cached: true, diskBytes: 150 * MB }, { id: "small", bytes: 490 * MB, cached: false, diskBytes: null }] });
      case "/setup-api/embed/status": return json({ installed: true, binaryAvailable: true, modelAvailable: true, modelBytes: 640 * MB, model: "qwen3-embedding-0.6b", engine: "llama.cpp" });
      case "/setup-api/clawkeep/memory/provider": return json({ source: "local" });
      case "/setup-api/stt": if (!get) stt = String(body.primary ?? stt); return json({ primary: stt, engines: { cloud: { configured: true, label: "ClawBox AI" }, local: { installed: true, label: "Whisper" } }, chain: stt === "cloud" ? ["cloud", "local"] : ["local", "cloud"] });
      case "/setup-api/stt/endpoint": return json({ configured: false });
      case "/setup-api/local-ai/exclusive": if (!get) flags.localOnly = body.enabled === true; return json({ enabled: flags.localOnly, success: true });
      case "/setup-api/local-ai/external": return json({ configured: false, activeHarness: harness, localOnlyMode: false, hermesMinContextWindow: 64000, unsupported: [] });
      case "/setup-api/local-ai/app-keys": return json({ keys: [], ready: true });
      case "/setup-api/tts": {
        if (get) return json(tts());
        await wait(400);
        const on = body.enabled === true;
        if (body.action === "autoReply" || body.action === "autoPlayAll" || body.action === "shortSpoken") voice = { ...voice, [body.action]: on };
        else if (body.action === "language") voice = { ...voice, language: String(body.language ?? voice.language) };
        else if (body.action === "voice") voice = { ...voice, voice: { ...voice.voice, [String(body.engine)]: String(body.voice) } };
        else if (typeof body.choice === "string" || typeof body.engine === "string") voice = { ...voice, choice: String(body.choice ?? body.engine) };
        return json(tts());
      }
      case "/setup-api/tts/install": return stream([{ status: "Getting the voice ready" }, { status: "Almost there" }, { success: true }]);
      case "/setup-api/monitors":
        if (!hasMonitors) return json({ available: false });
        if (!get) await wait(500);
        return json(get ? monitorState : (monitorState = { ...monitorState }));
      case "/setup-api/harness/status": return json({ active: harness, edition: harness, locked: true, harnesses: [{ id: harness, label: hermes ? "Hermes" : "OpenClaw", healthy: true }], shellScan: null });
      case "/setup-api/harness/active": return json({ active: harness, edition: harness, activeKnown: true });
      case "/setup-api/harness/swap": return get ? json({ swappable: true, target: hermes ? "openclaw" : "hermes", inProgress: false, inProgressTarget: null, planNameKey: "ai.plan.pro", maxPlanRequired: false, allowed: true, subscribed: true }) : stream([{ phase: "request" }, { phase: "install", status: "Downloading" }, { phase: "lock" }, { phase: "provision", status: "Moving your settings" }, { phase: "carry" }, { error: "This demo stops here. A real box would now restart.", code: "demo" }]);
      case "/setup-api/harness/mcp": if (!get) { await wait(900); flags.toolsOn = body.enabled === true; } return json({ enabled: flags.toolsOn, registered: { openclaw: hermes ? null : flags.toolsOn, hermes: hermes ? flags.toolsOn : null } });
      case "/setup-api/settings/path-guard": if (!get) flags.guard = body.enabled === true; return json({ enabled: flags.guard, supported: true, effective: flags.guard });
      case "/setup-api/settings/computer-use": return json({ error: "Not found" }, 404);
      case "/setup-api/settings/openclaw-sharing": if (!get) flags.sharing = body.enabled === true; return json({ enabled: flags.sharing, available: !hermes });
      case "/setup-api/background-jobs": if (!get) { await wait(400); jobs = jobs.map((job) => (job.id === body.id ? { ...job, enabled: body.enabled === true } : job)); } return json({ harness, degraded: false, jobs });
      case "/setup-api/job-alerts":
        if (!get) flags.alerts = body.enabled === true;
        return json({ enabled: flags.alerts, off: null, runtime: harness, reachable: true, checkedAt: now, watched: 4, problems: attention ? [{ id: "j1", name: "Morning weather", problem: "failing", count: 3, since: now - 2 * HOUR, error: "The weather page did not answer." }] : [] });
      case "/setup-api/system/desktop": if (!get) { await wait(600); flags.desktop = body.enabled === true; } return json({ supported: true, enabled: flags.desktop, active: flags.desktop, rebootRequired: false, defaultTarget: "graphical.target", displayManager: "gdm" });
      case "/setup-api/system/power-profile": if (!get) { await wait(900); flags.performance = body.mode === "performance"; } return json({ supported: true, mode: flags.performance ? "performance" : "balanced", nvpmodelId: 0, nvpmodelName: "MAXN", clocksPinned: flags.performance });
      case "/setup-api/gateway/db-maintenance": {
        if (!get && body.schedule && typeof body.schedule === "object") { const next = body.schedule as { enabled?: boolean; time?: string }; flags.dbNightly = next.enabled ?? flags.dbNightly; dbTime = next.time ?? dbTime; }
        return json({ ok: true, available: true, supported: true, core: "2026.12.4", totalBytes: 1.4 * GB, diskFreeBytes: 411 * GB, databases: [{ key: "agent:main", label: "agent main", kind: "agent", agentId: "main", bytes: 1.3 * GB, freeRatio: 0.31, error: null, needs: "31% free pages", blocked: null }, { key: "state", label: "the shared state database", kind: "state", agentId: null, bytes: 90 * MB, freeRatio: 0.02, error: null, needs: null, blocked: null }], running: null, lastRun: { trigger: "scheduled", outcome: "compacted", finishedAt: new Date(now - 15 * HOUR).toISOString(), beforeBytes: 2.1 * GB, afterBytes: 1.3 * GB, gatewayRestarted: true }, schedule: { enabled: flags.dbNightly, time: dbTime }, nextRunAt: now + 9 * HOUR });
      }
      case "/setup-api/system/cluster": return json({ enabled: false });
      case "/setup-api/system/build-identity": return json({ sha: "a1b2c3d4", builtAt: new Date(now - 6 * 24 * HOUR).toISOString(), matches: true });
      case "/setup-api/system/stats": return json(stats(url.searchParams.get("processes") !== "0", url.searchParams.get("perCore") !== "0"));
      case "/setup-api/system/hostname": if (!get) { await wait(500); hostname = String(body.hostname ?? hostname); return json({ success: true, hostname }); } return json({ hostname, ipv4: "192.0.2.24" });
      case "/setup-api/system/hotspot":
        if (!get) { await wait(700); hotspot = { ...hotspot, enabled: body.enabled === true, active: body.enabled === true && !wifi, blockedBy: wifi, ssid: String(body.ssid ?? hotspot.ssid), hasPassword: hotspot.hasPassword || typeof body.password === "string" }; return json({ success: true, apAction: "deferred" }); }
        return json(hotspot);
      case "/setup-api/system/credentials/verify": await wait(500); return body.password === "wrong" ? json({ error: "That is not the current password." }, 403) : json({ success: true });
      case "/setup-api/system/credentials": await wait(700); return json({ success: true });
      case "/setup-api/system/diagnostics": await wait(1500); return new Response("demo", { headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="clawbox-diagnostics.zip"' } });
      case "/setup-api/setup/reset": await wait(600); return json({ error: "This is the demo: nothing is erased here." }, 403);
      case "/setup-api/system/power": await wait(500); return json({ error: "This is the demo: the box stays on." }, 503);
      case "/setup-api/users": {
        if (method === "POST") { await wait(1300); const username = String(body.username ?? "").toLowerCase(); if (users.some((one) => one.username === username)) return json({ error: "That name is taken.", code: "exists" }, 409); users = [...users, { username, createdAt: new Date().toISOString() }]; return json({ owner: { username: "clawbox" }, users, currentUser: "clawbox", signIn: { available: true } }); }
        if (method === "DELETE") { await wait(700); const gone = String(body.username ?? url.searchParams.get("username") ?? ""); users = users.filter((one) => one.username !== gone); return json({ owner: { username: "clawbox" }, users, currentUser: "clawbox", signIn: { available: true } }); }
        return json({ owner: { username: "clawbox" }, users, currentUser: "clawbox", signIn: { available: true } });
      }
      case "/setup-api/settings/staff-mcp": return json({ orgMode: false, harness, staffMcpSupported: true, servers: [], users: users.map((one) => ({ username: one.username, credentials: {} })) });
      case "/setup-api/settings/org-mode": return json({ orgMode: false, canChange: true });
      case "/setup-api/settings/user-limits": return json({ limits: { uploadMaxMb: 512, homeQuotaMb: 20480, chatPerMinute: 10, chatPerHour: 120 }, max: { uploadMaxMb: 10240, homeQuotaMb: 204800, chatPerMinute: 60, chatPerHour: 1000 }, orgMode: false, users: users.map((one, i) => ({ username: one.username, usedBytes: (i + 1) * 1.4 * GB, truncated: false, quotaBytes: 20 * GB })) });
      case "/setup-api/settings/audit-log": return json({ entries: [{ ts: new Date(now - HOUR).toISOString(), event: "login", actor: "mira", ip: "192.0.2.31" }, { ts: new Date(now - 5 * HOUR).toISOString(), event: "user.add", actor: "clawbox", target: "ivo" }], total: 2, more: false });
      case "/setup-api/wifi/status": return json(wifi ? { connected: true, ssid: wifi, signalDbm: -48, bitrateMbps: 433, pingMs: 4 } : { connected: false, ssid: null });
      case "/setup-api/wifi/ethernet": return json({ connected: false, iface: null });
      case "/setup-api/wifi/scan": await wait(900); return json({ networks: NETWORKS });
      case "/setup-api/wifi/saved": return json({ profiles: saved });
      case "/setup-api/wifi/update": await wait(500); if (body.action === "forget") saved = saved.filter((net) => net.name !== body.ssid); return json({ success: true });
      case "/setup-api/wifi/connect": wifi = String(body.ssid ?? wifi); saved = [{ name: wifi, priority: 10, device: "wlan0" }, ...saved.filter((net) => net.name !== wifi).map((net) => ({ ...net, device: null }))]; return json({ success: true });
      case "/setup-api/wifi/connect-status": return json({ phase: "connected", ssid: wifi, ip: "192.0.2.24" });
      case "/setup-api/telegram/status": return json(telegram);
      case "/setup-api/telegram/streaming": if (!get) streaming = body.enabled === true; return json({ enabled: streaming });
      case "/setup-api/telegram/pairing":
        if (get) return json({ configured: telegram.configured, approved, pending: url.searchParams.get("pending") ? pending : [] });
        await wait(700); approved = [...approved, { id: "4419985", name: pending.find((one) => one.code === body.code)?.name ?? "New person" }]; pending = pending.filter((one) => one.code !== body.code);
        return json({ success: true, approved });
      case "/setup-api/telegram/configure": await wait(1500); if (!/^\d+:/.test(String(body.botToken ?? ""))) return json({ error: "Telegram does not know this token. Copy it again from BotFather." }, 400); telegram = { ...telegram, configured: true, receiving: true }; return json({ success: true });
      case "/setup-api/email/status": return json({ ...email, pendingCount: drafts.length });
      case "/setup-api/email/pending":
        if (!get) { await wait(700); const draft = drafts.find((one) => one.id === body.id); drafts = drafts.filter((one) => one.id !== body.id); if (draft) outcomes = [{ id: draft.id, kind: body.action === "approve" ? "sent" : "rejected", at: Date.now(), to: draft.to, subject: draft.subject }, ...outcomes]; return json({ success: true }); }
        return json({ pending: drafts, outcomes });
      case "/setup-api/email/chat-approval": if (!get) chatApproval = method === "DELETE" ? { enabled: false, botConfigured: false, botUsername: null, ownerChats: 0 } : { enabled: body.enabled !== false, botConfigured: true, botUsername: "garden_mail_bot", ownerChats: 1 }; return json(chatApproval);
      case "/setup-api/email/configure":
        await wait(1200);
        if (method === "DELETE") { email = { ...email, configured: false, address: "" }; return json({ success: true }); }
        email = { ...email, configured: true, address: String(body.address ?? ""), smtpHost: String(body.smtpHost ?? ""), smtpPort: Number(body.smtpPort ?? 587), mode: String(body.mode ?? "send"), askBeforeSend: body.askBeforeSend === true }; return json({ success: true });
      case "/setup-api/email/test": await wait(900); return json({ success: true });
      case "/setup-api/email/draft-approval": if (!get) mailDraft = { ...mailDraft, ...body, active: body.enabled === true }; return json(mailDraft);
      case "/setup-api/whatsapp/status": return json(whatsapp);
      case "/setup-api/whatsapp/pair": if (method === "POST") pairing = { at: Date.now() }; if (method === "DELETE") pairing = null; return json(pairSnapshot());
      case "/setup-api/whatsapp/unpair": await wait(700); pairing = null; whatsapp = { ...whatsapp, state: "not_configured", paired: false, enabled: false, receiving: false }; return json({ success: true });
      case "/setup-api/whatsapp/configure": await wait(500); whatsapp = { ...whatsapp, ...body }; return json({ success: true });
      case "/setup-api/discord/status": return json(discord);
      case "/setup-api/discord/members": return json({ configured: discord.configured, supported: true, available: true, members: discord.configured ? DISCORD_MEMBERS : [], allowedUserIds: discord.allowedUserIds });
      case "/setup-api/discord/configure": await wait(1100); if (body.sync) return json({ success: true, needsInvite: false, changed: true }); discord = { ...discord, configured: true, receiving: true, state: "connected", username: "Garden House", allowedUserIds: body.allowedUserIds ?? [DISCORD_MEMBERS[0].id] }; return json({ success: true, username: "Garden House", members: DISCORD_MEMBERS, allowedUserIds: discord.allowedUserIds, needsInvite: false });
      case "/setup-api/plugins/repair": return json({ repairs: [] });
      case "/setup-api/google/connect": return json(google);
      case "/setup-api/google/connect/disconnect": google = { ...google, connected: false, email: null }; return json({ ok: true });
      case "/setup-api/portal/status": return json({ tunnel, portalAddDeviceUrl: "https://example.com/add", portalWeb: "https://example.com" });
      case "/setup-api/portal/start": await wait(900); tunnel = { ...tunnel, service: "active" }; return json({ ok: true });
      case "/setup-api/portal/stop": await wait(600); tunnel = { ...tunnel, service: "inactive" }; return json({ ok: true });
      case "/setup-api/tunnel/status": return json({ mode: "named", hostname: tunnel.hostname, tunnelUrl: tunnel.url });
      case "/setup-api/linked-boxes": if (!get && Array.isArray(body.boxes)) boxes = body.boxes as typeof boxes; return json({ boxes });
      case "/setup-api/pets": return json(get ? { supported: true, placeholder: "crab", edition: harness, enabled: petOn, activeSlug: pet, defaultSlug: "crab", pets: [{ slug: "owl", displayName: "Night Owl", kind: "bird", submittedBy: "", curated: false, builtin: true, installed: true }, { slug: "fox", displayName: "Fern Fox", kind: "fox", submittedBy: "", curated: false, builtin: true, installed: true }] } : { ok: true });
      case "/setup-api/pets/select": petOn = body.enabled !== false; pet = String(body.slug ?? ""); return json({ ok: true, success: true, activeSlug: pet, enabled: petOn });
      case "/setup-api/update/versions": return json(versions());
      case "/setup-api/update/status": return json({ phase: "idle", steps: [] });
      case "/setup-api/update/weekly-check": if (!get) flags.weekly = body.enabled === true; return json({ enabled: flags.weekly, nextCheckAt: now + 70 * HOUR, lastNotified: null });
      case "/setup-api/system/update-branch": if (!get) branch = String(body.branch ?? ""); return json({ branch });
      case "/setup-api/network/internet": return json({ online: !trouble, latencyMs: trouble ? null : 12 });
      default: return null;
    }
  };
}

function twoMonitors() {
  const mode = (width: number, height: number, refresh: number, preferred = false) => ({ width, height, refresh, preferred, current: preferred });
  const one = (id: string, label: string, x: number) => ({
    id, name: id, label, builtIn: false, enabled: true, modes: [mode(2560, 1440, 60, true), mode(1920, 1080, 60), mode(1920, 1080, 75)], current: { width: 2560, height: 1440, refresh: 60 },
    scale: 1, transform: "normal", rect: { x, y: 0, width: 2560, height: 1440 }, physicalSize: { width: 600, height: 340 }, adaptiveSync: null,
  });
  return { available: true, monitors: [one("HDMI-A-1", "Example 27 left", 0), one("DP-2", "Example 27 right", 2560)], order: ["HDMI-A-1", "DP-2"], main: "HDMI-A-1", box: { width: 5120, height: 1440 }, pending: null, mirror: false };
}
