// The built-in desktop apps, shared so that every surface naming an app reads
// the SAME entry: the desktop grid, shelf and launcher (src/app/page.tsx) and
// the standalone `/app/<id>` window (src/app/app/[id]/page.tsx). It used to be
// private to the desktop page, with the standalone window keeping its own map
// of English names — which is how the Skills app stayed "Skills" on a Bulgarian
// box while the desktop translated around it.
//
// `name` is a TRANSLATION KEY, not copy: both surfaces resolve it with
// `t(name) || name`, so a product name (Hermes, ClawKeep) carries no key and
// falls through as itself. Everything else must have an `app.*` key in every
// locale — src/tests/unit/desktop-app-names-i18n.test.ts holds that.
import type { StoreApp } from "@/components/AppStore";

export interface AppDef {
  id: string;
  name: string;
  color: string;
  type: "settings" | "placeholder" | "external" | "store" | "hermes_skills" | "installed" | "terminal" | "coding" | "files" | "browser" | "vnc" | "webapp" | "setup" | "clawkeep" | "memory_shard" | "prime_radiant" | "system_update" | "chat" | "screenshot" | "chrome" | "vault" | "live_activity" | "clawdle" | "approvals";
  url?: string;
  // Webapps only: how the desktop opens it (InstalledMeta.launch).
  launch?: "window";
  pinned: boolean;
  defaultWidth?: number;
  defaultHeight?: number;
  storeApp?: StoreApp;
  // Only on the x64 laptop's kiosk desktop (its extension's bar is on the
  // page, `inKiosk()`); hidden everywhere else — every Jetson included.
  kioskOnly?: boolean;
}

/** The longest description "Change icon" takes: the dialog's field and its route hold the same limit. */
export const MAX_ICON_PROMPT_CHARS = 300;

export const apps: AppDef[] = [
  { id: "settings", name: "app.settings", color: "#6b7280", type: "settings", pinned: true, defaultWidth: 980, defaultHeight: 720 },
  { id: "clawbox", name: "app.chat", color: "#0a0f1a", type: "chat", pinned: true },
  { id: "openclaw", name: "app.openclaw", color: "#0a0f1a", type: "external", url: "/chat", pinned: true },
  // Hermes dashboard — only shown on the Hermes edition. Opened via the
  // auth-gated dashboard proxy (url computed at click time from the host).
  { id: "hermes", name: "Hermes", color: "#1a1230", type: "external", url: "hermes-dashboard", pinned: true },
  // Hermes Skills Store — only shown on the Hermes edition (gated via
  // HERMES_ONLY_APP_IDS in desktop-app-editions.ts, same mechanism as `hermes`).
  { id: "hermes-skills", name: "app.skills", color: "#1a1230", type: "hermes_skills", pinned: true, defaultWidth: 900, defaultHeight: 600 },
  { id: "terminal", name: "app.terminal", color: "#1a1a2e", type: "terminal" as const, pinned: false, defaultWidth: 900, defaultHeight: 600 },
  // The coding agent: the owner's switch for letting the assistant delegate a
  // whole task to a headless `claude-ds` run, what such a run needs, and the
  // recent runs. Pinned like OpenClaw because it is a headline capability, not
  // a power-user shortcut, and shown on both harnesses — the harness needs only
  // the portal token and the CLI, both of which every edition installs. (It
  // used to open an interactive terminal running the harness; that is still a
  // `claude-ds` away in the Terminal app.)
  { id: "coding", name: "app.codingAgent", color: "#14304d", type: "coding" as const, pinned: true, defaultWidth: 960, defaultHeight: 640 },
  { id: "files", name: "app.files", color: "#f97316", type: "files", pinned: true, defaultWidth: 980, defaultHeight: 680 },
  { id: "clawkeep", name: "ClawKeep", color: "#14532d", type: "clawkeep", pinned: true, defaultWidth: 980, defaultHeight: 720 },
  // The memory index — health, "Index now", the schedule — as its own window.
  // It used to be a card inside ClawKeep and borrowed its green; it has its own
  // tile colour now, because the app was rebuilt on the Coding Agent's pattern
  // and green is reserved there for a STATE (on, healthy) rather than for an
  // identity. Sized for the single card it shows.
  { id: "memory-shard", name: "app.memoryShard", color: "#2f2a52", type: "memory_shard", pinned: true, defaultWidth: 720, defaultHeight: 640 },
  // Prime Radiant, the "living wiki": a git-backed vault of pages and claims
  // that Memory Shard searches as one of its sources. Its own app, pinned
  // beside Memory Shard because the two are read together, and on every
  // edition. A product name, so it carries no translation key.
  { id: "prime-radiant", name: "Prime Radiant", color: "#0f2a52", type: "prime_radiant", pinned: true, defaultWidth: 980, defaultHeight: 720 },
  { id: "system_update", name: "app.systemUpdate", color: "#0ea5e9", type: "system_update", pinned: false, defaultWidth: 900, defaultHeight: 720 },
  // ClawBox Vault, the box's password manager (vault/): logins the extension
  // in the box's own browser fills and the assistant's vault_* tools use,
  // without the assistant ever seeing a password. The window is the vault
  // service's own page behind the owner-only route (src/lib/vault-proxy.ts),
  // so the app is the owner's alone (OWNER_ONLY_APP_IDS) on every edition. A
  // product name, so it carries no translation key.
  { id: "vault", name: "Vault", color: "#f97316", type: "vault", pinned: true, defaultWidth: 1040, defaultHeight: 720 },
  { id: "store", name: "app.store", color: "#22c55e", type: "store", pinned: true, defaultWidth: 900, defaultHeight: 600 },
  { id: "browser", name: "app.browser", color: "#f8fafc", type: "browser", pinned: false, defaultWidth: 1000, defaultHeight: 700 },
  // The web itself: a start page with a search box, opened as an EXTERNAL
  // page through the kiosk API on the x64 laptop's kiosk Chrome, where the
  // extension's bar then gives it an address bar and tab chips. Kiosk-only:
  // no other box shows it. Not the `browser` app above, which is the
  // VNC-framed Chromium the agent drives. kiosk/extension/content.js opens
  // its own new tabs on the same start page; the kiosk extension test holds
  // the two URLs together.
  { id: "web", name: "app.web", color: "#0f766e", type: "external", url: "https://duckduckgo.com/", pinned: false, kioskOnly: true },
  // The owner's own Google Chrome as a native window on the ClawBox Desktop
  // session's screen (src/lib/desktop-chrome.ts): their profile and logins,
  // not the kiosk's, while the session is up (`useDesktopChrome`); every other
  // desktop hides it (no plain link to Google).
  { id: "chrome", name: "Google Chrome", color: "#f1f3f4", type: "chrome", pinned: false },
  { id: "vnc", name: "app.remoteDesktop", color: "#7c3aed", type: "vnc", pinned: false, defaultWidth: 1000, defaultHeight: 700 },
  // Capture the desktop and mark it up (TASK-1475). On the desktop, off the
  // shelf: its keys (Print Screen, Ctrl+Shift+S, Alt+Shift+S) and the tray's
  // Screenshot button (TASK-1491) take a capture with the app closed, and the
  // window opens itself on the result. Last in the list so a desktop that
  // already has its icons arranged gains one at the end.
  { id: "screenshot", name: "app.screenshot", color: "#be123c", type: "screenshot", pinned: false, defaultWidth: 1100, defaultHeight: 680 },
  // What is running on the box right now — chat turns, background jobs,
  // coding runs, automations — with a Stop where the kind has one (TASK-3702).
  // The owner's alone (OWNER_ONLY_APP_IDS): it lists every conversation.
  { id: "live-activity", name: "app.liveActivity", color: "#0f3d3a", type: "live_activity", pinned: false, defaultWidth: 760, defaultHeight: 560 },
  // The shared scratchpad canvas the owner and the agent draw on together
  // (TASK-2881): Screenshot's Edit and Files' Annotate open their picture
  // here. Last and off the shelf, like Screenshot before it.
  { id: "clawdle", name: "app.clawdle", color: "#4338ca", type: "clawdle", pinned: false, defaultWidth: 1100, defaultHeight: 720 },
  // Every action an agent waits on the owner for, in one list (TASK-3701):
  // the Coding Agent's decision inbox and the other agents' exec and e-mail
  // approvals, with Approve and Reject, and a count on the icon. The owner's
  // alone (OWNER_ONLY_APP_IDS): its rows carry commands and mail. Last, so a
  // desktop that already has its icons arranged gains one at the end.
  { id: "approvals", name: "app.approvals", color: "#92400e", type: "approvals", pinned: false, defaultWidth: 760, defaultHeight: 640 },
];

/**
 * The Material Symbols glyph each app is drawn with — on the desktop, and as
 * the mark beside a chat step that used the app (`chat-tool-events.tsx`), so
 * the two cannot disagree. Apps drawn as artwork instead (Hermes, the Agent
 * Browser, Chrome, Prime Radiant, the chat's crab, OpenClaw) are not here.
 */
export const APP_GLYPHS: Readonly<Record<string, string>> = Object.freeze({
  settings: "settings",
  setup: "construction",
  terminal: "terminal",
  files: "folder",
  clawkeep: "shield_lock",
  // A faceted gem rather than a memory chip: the shard is the thing the app
  // is named for. `diamond`, not `diamond_shine` — both ship a ligature in
  // the bundled subset, but the shine variant's sparkle marks sit right on
  // top of the facet lines, and at desktop-icon size (48px) the two read as
  // one blob instead of a gem. The plain gem keeps the identity and stays
  // legible small.
  "memory-shard": "diamond",
  system_update: "system_update",
  vault: "key",
  vnc: "desktop_windows",
  // The plain globe glyph: the open web. `browser` carries its own picture
  // (page.tsx AppIcon).
  web: "language",
  camera: "photo_camera",
  screenshot: "screenshot_monitor",
  "live-activity": "monitor_heart",
  // A stamp: something waits on the owner's say-so.
  approvals: "approval",
  // A pen drawing a squiggle: a scratchpad, not a picture editor.
  clawdle: "draw_abstract",
  store: "storefront",
  chat: "chat_bubble",
  "hermes-skills": "extension",
  // The same glyph the finish card's Open button and the run page use for
  // the agent, so the icon on the desktop is the icon in the app.
  coding: "smart_toy",
});
