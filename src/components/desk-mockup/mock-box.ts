"use client";

/**
 * A pretend box for the desktop mockups (src/app/desktop-mockups): every
 * request the desktop makes is answered here, in the page, with invented data.
 * Nothing reaches the server's API, a gateway, an account or the network, and
 * nothing the visitor does is kept past a reload.
 */

import { TOAST_EVENT } from "@/components/ToastHost";
import { CLAWBOX_AI_CHAT_MODEL } from "@/lib/clawbox-ai-models";

export const SCENARIOS = ["calm", "busy", "attention"] as const;
export type Scenario = (typeof SCENARIOS)[number];

const DAY = 86_400_000;
const USER = "mockup";

interface Entry { name: string; type: "file" | "directory"; size: number | null; modified: string }
const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();
const dir = (name: string, days = 3): Entry => ({ name, type: "directory", size: null, modified: at(days) });
const doc = (name: string, size: number, days = 1): Entry => ({ name, type: "file", size, modified: at(days) });

function sampleFiles(): Record<string, Entry[]> {
  return {
    "": [
      dir("Desktop"), dir("Documents", 1), dir("Downloads", 0), dir("Pictures", 6), dir("Music", 20), dir("Screenshots", 0),
      doc("budget-2027.xlsx", 48_210), doc("kitchen-plan.pdf", 1_204_330, 4), doc("notes.md", 2_140, 0), doc("garden.jpg", 3_880_120, 9),
      doc("walkthrough.mp4", 88_402_114, 12), doc("morning-mix.mp3", 7_410_220, 30), doc("photos-spring.zip", 214_880_010, 40),
      doc("letter.docx", 32_010, 2), doc("talk.pptx", 5_120_440, 5), doc("greenhouse.py", 6_214, 0), doc("sensors.json", 912, 0),
      doc("deploy.sh", 1_022, 8), doc("config.yaml", 640, 8), doc("readings.csv", 120_442, 1), doc("LICENSE", 1_070, 100),
    ],
    Documents: [dir("Invoices"), dir("Recipes", 14), doc("trip-ideas.txt", 1_890), doc("lease.pdf", 402_118, 60)],
    "Documents/Invoices": [doc("sample-invoice-001.pdf", 88_120, 11), doc("sample-invoice-002.pdf", 90_410, 2)],
    "Documents/Recipes": [doc("flatbread.md", 1_204, 14)],
    Downloads: [doc("map-tiles.tar", 44_120_990, 0), doc("wallpaper.png", 2_410_110, 0)],
    Pictures: [doc("harbour.jpg", 4_120_118, 6), doc("logo-draft.svg", 9_120, 7)],
    Music: [], Desktop: [], Screenshots: [doc("screenshot-1.png", 812_040, 0)],
  };
}

/** Seven to a column, as a 860 px desktop lays them; the desktop fits them to its own height. */
const ICONS = [
  "desktop-settings", "desktop-clawbox", "desktop-terminal", "desktop-coding", "desktop-files", "desktop-clawkeep", "desktop-memory-shard",
  "desktop-prime-radiant", "desktop-vault", "desktop-browser", "desktop-screenshot", "desktop-live-activity", "desktop-clawdle", "plant-watch",
  "pantry-list", "desktop-openclaw", "desktop-store",
];

const APPS = {
  icon_grid: Object.fromEntries(ICONS.map((id, i) => [id, { row: i % 7, col: Math.floor(i / 7) }])),
  installed_apps: ["plant-watch", "pantry-list"],
  installed_meta: {
    "plant-watch": { name: "Plant Watch", color: "#14b89c", iconUrl: "", webappUrl: "about:blank" },
    "pantry-list": { name: "Pantry List", color: "#2f6bff", iconUrl: "", webappUrl: "about:blank" },
  },
};

const CHAT_MODEL = {
  activeOptionId: "sample", activeModel: CLAWBOX_AI_CHAT_MODEL, activeSource: "primary", activeLabel: "ClawBox AI",
  options: [{ id: "sample", label: "ClawBox AI", model: CLAWBOX_AI_CHAT_MODEL, provider: "clawai", available: true, settingsSection: "ai", isLocal: false }],
  primary: { available: true, label: "ClawBox AI", model: CLAWBOX_AI_CHAT_MODEL },
  local: { available: false, label: null, model: null },
};

export function mockToast(message: string): void {
  window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { message } }));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", date: new Date().toUTCString() } });
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function boxFor(scenario: Scenario) {
  const files = sampleFiles();
  const now = Date.now();
  const busy = scenario === "busy";
  const attention = scenario === "attention";
  let pairing = attention ? [{ code: "MOCK42", id: "0000000", name: "Sample visitor" }] : [];
  let links: Record<string, unknown> = busy ? { "plant-watch": link("plant-watch") } : {};
  const ring: unknown[] = busy
    ? [{ id: "run-sample-7", ts: now, type: "coding_agent", runId: "run-sample-7", status: "done", projectId: "plant-watch", message: "" }]
    : attention
      ? [{ id: "run-sample-9", ts: now, type: "coding_agent", runId: "run-sample-9", status: "failed", projectId: "pantry-list", message: "" }]
      : [];
  let chatOpened = false;
  let desktop: unknown = busy
    ? {
      v: 1, savedAt: now, focusedId: "files-mock", viewport: { width: 1440, height: 860 },
      windows: [
        { id: "settings-mock", appId: "settings", x: 620, y: 300, width: 640, height: 420, minimized: false },
        { id: "store-mock", appId: "store", x: 420, y: 120, width: 640, height: 420, minimized: true },
        { id: "files-mock", appId: "files", x: 420, y: 60, width: 700, height: 500, minimized: false },
      ],
    }
    : null;

  function link(id: string) {
    return { appId: id, mode: "permanent", createdAt: now, expiresAt: null, apiAllow: [], passwordProtected: false, state: "live", url: `https://example.com/${id}`, stableAddress: true };
  }

  const task = () => {
    const total = 2_400_000_000;
    const completed = Math.min(total * 0.94, total * 0.42 + (Date.now() - now) * 9_000);
    return {
      id: "task-sample-1", kind: "sample", group: "sample", title: "Installing a voice", label: "Voice", lanes: [], needs: null, queuedAt: null, queuedBehind: null, meta: null,
      state: "running", status: "Downloading the voice model", completed, total, startedAt: now, updatedAt: Date.now(), stepStartedAt: now, finishedAt: null, error: null,
      steps: [{ id: "get", label: "Download", state: "running", weight: 4 }, { id: "set", label: "Set up", state: "pending", weight: 1 }],
      log: [], units: [], cancellable: true, cancelRequested: false, dismissed: false, percent: Math.round((completed / total) * 80), etaSeconds: 90,
    };
  };

  const filesRoute = (method: string, url: URL, body: Record<string, unknown>): Response => {
    const here = (url.searchParams.get("dir") ?? "").replace(/^\/+|\/+$/g, "");
    const query = url.searchParams.get("search")?.toLowerCase();
    if (method === "GET" && query) {
      const hits = Object.entries(files).flatMap(([folder, list]) => list.filter((f) => f.name.toLowerCase().includes(query)).map((f) => ({ ...f, path: folder ? `${folder}/${f.name}` : f.name })));
      return json({ files: hits, stoppedBy: null });
    }
    if (method === "GET") return files[here] ? json({ files: files[here] }) : json({ error: "No such folder" }, 404);
    if (body.action === "mkdir" || (body.action === undefined && typeof body.name === "string")) {
      const name = String(body.name);
      files[here] = [...(files[here] ?? []), dir(name, 0)];
      files[here ? `${here}/${name}` : name] = [];
      return json({ ok: true });
    }
    return json({ ok: true });
  };

  return async (method: string, url: URL, body: Record<string, unknown>): Promise<Response> => {
    const path = url.pathname;
    if (path === "/login-api/logout") {
      mockToast("Mockup: locking stops here. On a box this goes to the sign-in page.");
      return new Promise<Response>(() => {});
    }
    if (path === "/setup-api/files") return filesRoute(method, url, body);
    if (path.startsWith("/setup-api/files/")) {
      const full = decodeURIComponent(path.slice("/setup-api/files/".length));
      const cut = full.lastIndexOf("/");
      const folder = cut < 0 ? "" : full.slice(0, cut);
      const name = full.slice(cut + 1);
      if (method === "DELETE") files[folder] = (files[folder] ?? []).filter((f) => f.name !== name);
      if (method === "PATCH" || method === "PUT") {
        const next = typeof body.newName === "string" ? body.newName : name;
        files[folder] = (files[folder] ?? []).map((f) => (f.name === name ? { ...f, name: next } : f));
      }
      return method === "GET" ? new Response("Sample text for the mockup.\n", { headers: { "content-type": "text/plain" } }) : json({ ok: true });
    }
    switch (path) {
      case "/setup-api/setup/status": return json({ setup_complete: true, wifi_configured: true, update_completed: true, password_configured: true, ai_model_configured: true });
      case "/setup-api/users/me": return json({ username: USER, isOwner: true, multiUser: false, openclawShared: false, orgMode: false });
      case "/setup-api/harness/active": return json({ active: "openclaw", edition: "openclaw", activeKnown: true });
      case "/setup-api/preferences":
        return json(method === "GET" ? {
          ui_language: "en", wp_id: "lobster-orbital", wp_fit: "fill", desktop_apps_shed: 99, ui_chat_panel_width: 0, ...APPS,
        } : { ok: true });
      case "/setup-api/kv": {
        if (url.searchParams.get("key") === "ui:pending-actions") return json({ value: JSON.stringify(ring) });
        return json({});
      }
      case "/setup-api/desktop/state":
        if (method === "PUT") { desktop = body.state ?? null; return json({ ok: true }); }
        return json({ user: USER, state: desktop });
      case "/setup-api/ai-models/status": return json({ connected: true, provider: "clawai", clawaiConfigured: true, clawaiPlan: "flash", clawaiTier: "flash", clawaiAccountTier: "flash" });
      case "/setup-api/clawkeep":
        return json(busy
          ? { paired: true, lastBackupAtMs: Date.now() - DAY / 2, lastHeartbeatAtMs: Date.now(), lastHeartbeatStatus: "running", schedule: { enabled: true, frequency: "daily" }, encryptionConfigured: true, securityScanRunning: true }
          : attention
            ? { paired: true, lastBackupAtMs: 0, schedule: { enabled: true, frequency: "daily" }, encryptionConfigured: true }
            : { paired: true, lastBackupAtMs: Date.now() - DAY / 4, lastHeartbeatAtMs: Date.now() - DAY / 4, lastHeartbeatStatus: "idle", schedule: { enabled: true, frequency: "daily" }, encryptionConfigured: true });
      case "/setup-api/system/battery":
        return json({ available: true, percent: busy ? 62 : attention ? 8 : 84, state: busy ? "charging" : "discharging", acOnline: busy, minutesLeft: attention ? 14 : 190 });
      case "/setup-api/network/internet": return json({ online: !attention, latencyMs: attention ? null : 12 });
      case "/setup-api/background-jobs/tasks": return json({ tasks: busy ? [task()] : [] });
      case "/setup-api/update/versions":
        return json(attention
          ? { clawbox: { current: "v4.5.1", target: "v4.6.0", updateAvailable: true }, openclaw: { current: "1.0", target: "1.0", updateAvailable: false } }
          : { clawbox: { current: "v4.5.1", target: "v4.5.1", updateAvailable: false }, openclaw: { current: "1.0", target: "1.0", updateAvailable: false } });
      case "/setup-api/update/dismissal": return json({ fingerprint: null });
      case "/setup-api/telegram/pairing":
        if (method === "POST") { await wait(1400); pairing = []; return json({ ok: true }); }
        return json({ configured: true, pending: pairing });
      case "/setup-api/monitors": case "/setup-api/desktop/chrome": case "/setup-api/kiosk/tabs": return json({ available: false });
      case "/setup-api/coding-agent/status": return json({ enabled: false, ready: false, setupComplete: false });
      case "/setup-api/system/power": await wait(600); return json({ ok: true });
      case "/setup-api/apps/public-link": {
        if (method === "POST" && typeof body.appId === "string") links = { ...links, [body.appId]: link(body.appId) };
        if (method === "DELETE") links = {};
        return json({ links: Object.values(links), stableAddress: true });
      }
      case "/setup-api/clawkeep/memory/search": return json({ results: [] });
      // The chat is not part of the mockup, but its icon and the mascot open it, and it needs a model list to draw at all.
      case "/setup-api/chat/model":
        if (!chatOpened) { chatOpened = true; mockToast("Mockup: the chat is not part of this one, so it stays on Connecting."); }
        return json(CHAT_MODEL);
      case "/setup-api/gateway/ws-config": return json({ wsUrl: "ws://mockup.invalid", token: "", model: CLAWBOX_AI_CHAT_MODEL });
      case "/setup-api/pets": return json({ supported: true, placeholder: "crab", active: null, pets: [] });
      default: return json({});
    }
  };
}

/** A shell that answers from the page: enough to see the Terminal and its menus. */
class MockSocket extends EventTarget {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readonly CONNECTING = 0; readonly OPEN = 1; readonly CLOSING = 2; readonly CLOSED = 3;
  readyState = 0; binaryType = "blob"; bufferedAmount = 0; extensions = ""; protocol = "";
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  private line = "";
  constructor(readonly url: string) {
    super();
    // Any other socket (the chat's gateway) stays connecting: no server is behind the mockup.
    if (!String(url).includes("terminal-ws") && !String(url).includes(":3006")) return;
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.(new Event("open"));
      this.say({ type: "started", session: "mock-session" });
      this.out("Mockup shell. Try: ls, date, help\r\n\r\nyou@sample:~$ ");
    }, 30);
  }
  private say(data: unknown) { this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) })); }
  private out(data: string) { this.say({ type: "output", data }); }
  send(raw: string) {
    if (this.readyState !== 1) return;
    const msg = JSON.parse(raw) as { type?: string; data?: string };
    if (msg.type !== "input" || !msg.data) return;
    for (const c of msg.data) {
      if (c === "\r") {
        const said = { ls: "Documents  Downloads  Pictures  notes.md\r\n", date: `${new Date().toDateString()}\r\n`, help: "ls, date, help\r\n", "": "" }[this.line.trim()];
        this.out(`\r\n${said ?? `${this.line.trim()}: not in the mockup\r\n`}you@sample:~$ `);
        this.line = "";
      } else if (c === "\x7f") {
        if (this.line) { this.line = this.line.slice(0, -1); this.out("\b \b"); }
      } else if (c >= " ") { this.line += c; this.out(c); }
    }
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.(new CloseEvent("close", { code: 1000 }));
  }
}

class MockEventSource extends EventTarget {
  onopen = null; onmessage = null; onerror = null; readyState = 0;
  constructor(readonly url: string) { super(); }
  close() { this.readyState = 2; }
}

declare global {
  interface Window {
    /** The requests the mock box answered with an empty body, for checking the mockup. */
    __deskMockUnknown?: string[];
  }
}

const PICTURE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 420"><path fill="#bfe0f2" d="M0 0h640v420H0z"/><circle cx="520" cy="90" r="46" fill="#ffd25e"/><path fill="#5fa777" d="M0 270q160-90 330-20t310-40v210H0z"/><path fill="#2f7a55" d="M0 340q200-70 380-10t260-20v110H0z"/></svg>')}`;

/** Files opens and downloads by address, not by fetch: those get sample content here too. */
function mockFileAddresses(): void {
  const page = URL.createObjectURL(new Blob(["<p style='font:16px sans-serif;margin:40px'>Sample document"], { type: "text/html" }));
  const sample = (el: Element, value: string) => (!value.startsWith("/setup-api/files/") ? value : el instanceof HTMLImageElement ? PICTURE : page);
  const set = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name: string, value: string) {
    if (name === "src" && this instanceof HTMLMediaElement && String(value).startsWith("/setup-api/files/")) return; // an empty player
    set.call(this, name, name === "src" ? sample(this, String(value)) : value);
  };
  // React sets a picture's address a second time, as a property, once it is on the page.
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  if (src?.set) Object.defineProperty(HTMLImageElement.prototype, "src", { ...src, set(value: string) { src.set?.call(this, sample(this as Element, String(value))); } });
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (this.download) mockToast(`Mockup: this downloads ${this.download}.`);
    else click.call(this);
  };
}

/** Put the pretend box in front of the page. Before anything of the desktop loads. */
export function installMockBox(scenario: Scenario): void {
  for (const key of Object.keys(localStorage)) if (key.startsWith("clawbox")) localStorage.removeItem(key);
  // Land on the phone's home pages, not in the chat: the chat is another card's.
  localStorage.setItem("clawbox:phone-chat-closed:v1", "1");

  const answer = boxFor(scenario);
  const realFetch = window.fetch.bind(window);
  window.__deskMockUnknown = [];
  const mocked = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request?.url ?? String(input), location.href);
    if (url.protocol === "data:" || url.protocol === "blob:") return realFetch(input, init);
    // The page's own code and pictures; nothing else leaves it.
    if (url.origin === location.origin && !/^\/(setup-api|login-api|api|apps)\//.test(url.pathname)) return realFetch(input, init);
    if (url.origin !== location.origin) return json({}, 503);
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> = {};
    if (typeof init?.body === "string") try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { /* not JSON */ }
    const res = await answer(method, url, body);
    if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if ((await res.clone().text()) === "{}") window.__deskMockUnknown?.push(`${method} ${url.pathname}${url.search}`);
    return res;
  };
  window.fetch = mocked as typeof fetch;
  window.WebSocket = MockSocket as unknown as typeof WebSocket;
  window.EventSource = MockEventSource as unknown as typeof EventSource;
  window.open = (url) => { mockToast(`Mockup: this opens ${String(url ?? "a page")} in a new tab.`); return null; };
  navigator.sendBeacon = () => true;
  mockFileAddresses();
}
