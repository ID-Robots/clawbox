// Shared between the AppStore UI (`src/components/AppStore.tsx`) and the
// server-side install route (`src/app/setup-api/apps/install/route.ts`), so a
// skill installed via MCP / CLI ends up with the same on-desktop colouring
// as one installed through the Store UI.

import { validatePreference } from "./preference-schema";

export const CATEGORY_COLORS: Record<string, string> = {
  "smart-home": "#3b82f6",
  "productivity": "#8b5cf6",
  "social-media": "#ec4899",
  "finance": "#22c55e",
  "developer": "#a78bfa",
  "security": "#ef4444",
  "health": "#10b981",
  "shopping": "#f97316",
  "entertainment": "#8b5cf6",
  "weather-travel": "#06b6d4",
  "writing": "#6366f1",
  "ai-automation": "#eab308",
  // Upstream category ids the categories list omits but listings carry — the
  // bulk of the catalogue ("ai" alone is thousands of apps); without an entry
  // their tiles all fall to the grey default.
  "ai": "#eab308",
  "weather": "#06b6d4",
  // Apps published from a ClawBox (src/lib/store-publish.ts).
  "clawbox-apps": "#f97316",
};

export const DEFAULT_CATEGORY_COLOR = "#6b7280";

// ── ClawBox Apps ─────────────────────────────────────────────────────────────
//
// The Store lists two things: ClawHub skills, installed through the OpenClaw
// CLI, and ClawBox apps — Coding Agent projects another box published, with
// `source: "clawbox"`, filed under the `clawbox-apps` category, installed by
// downloading their package (src/lib/store-install.ts). The listing's
// `source` is what tells them apart; the category is only where they are shown.

export const CLAWBOX_APP_SOURCE = "clawbox";
export const CLAWBOX_APPS_CATEGORY = "clawbox-apps";
export const CLAWBOX_APPS_CATEGORY_NAME = "ClawBox Apps";

export interface StoreCategory {
  id: string;
  name: string;
  count: number;
}

/** True for a ClawBox app published from a box, false for a ClawHub skill. */
export function isClawboxListing(listing: { source?: unknown } | null | undefined): boolean {
  return listing?.source === CLAWBOX_APP_SOURCE;
}

/**
 * The Store's list API. `CLAWBOX_STORE_API_URL` points a box at another
 * portal (dev, for a board test); read per call so no restart is needed.
 */
export function storeApiUrl(): string {
  return (process.env.CLAWBOX_STORE_API_URL?.trim() || "https://clawbox.com/api/store/apps").replace(/\/+$/, "");
}

/**
 * A plugin's package name (`@openclaw/whatsapp`, `lossless-claw`): what
 * `openclaw plugins install` and `plugins uninstall` take. Lower-case, so it
 * never starts with "-" and can never be read as a CLI flag.
 */
const PLUGIN_REF_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
export function isPluginRef(ref: unknown): ref is string {
  return typeof ref === "string" && ref.length <= 214 && PLUGIN_REF_RE.test(ref);
}

/**
 * The category tabs with "ClawBox Apps" among them, FIRST: named and counted
 * even when the portal's category list does not carry it yet but the apps
 * do, and never twice. No ClawBox app anywhere, no tab — an empty one would
 * only be a dead end.
 *
 * `previous` is the tab row already on screen. A filtered or searched list
 * (or a first page of 200 that holds none) carries no ClawBox app, and on a
 * portal whose category list does not name the category yet the tab would
 * vanish the moment the owner picked another one; a tab this Store has
 * shown stays.
 */
export function mergeStoreCategories(
  categories: readonly StoreCategory[],
  apps: ReadonlyArray<{ source?: unknown; category?: unknown }>,
  previous: readonly StoreCategory[] = [],
): StoreCategory[] {
  const listed = apps.filter((app) => isClawboxListing(app) || app.category === CLAWBOX_APPS_CATEGORY).length;
  const seen = new Set<string>();
  let clawbox: StoreCategory | null = null;
  const rest: StoreCategory[] = [];
  for (const category of categories) {
    if (!category || typeof category.id !== "string" || seen.has(category.id)) continue;
    seen.add(category.id);
    if (category.id === CLAWBOX_APPS_CATEGORY) {
      clawbox = {
        id: CLAWBOX_APPS_CATEGORY,
        name: category.name?.trim() ? category.name : CLAWBOX_APPS_CATEGORY_NAME,
        count: Math.max(Number.isFinite(category.count) ? category.count : 0, listed),
      };
    } else {
      rest.push(category);
    }
  }
  if (!clawbox && listed > 0) clawbox = { id: CLAWBOX_APPS_CATEGORY, name: CLAWBOX_APPS_CATEGORY_NAME, count: listed };
  if (!clawbox) {
    const shown = previous.find((category) => category?.id === CLAWBOX_APPS_CATEGORY);
    if (shown) clawbox = shown;
  }
  return clawbox ? [clawbox, ...rest] : rest;
}

export interface InstalledMeta {
  name: string;
  color: string;
  iconUrl: string;
  // Webapp-style installs (created via `webapp_create`) carry the launch URL
  // in meta so the desktop can route clicks to an <iframe> instead of the
  // skills path. Left undefined for regular skills.
  webappUrl?: string;
  // ClawHub publisher. Recorded at install because ClawHub namespaces every
  // skill under its publisher, so the slug alone cannot address the page.
  // Undefined for installs made before this was kept, and for webapps, which
  // have no ClawHub page at all — InstalledAppSettings resolves the gap from
  // the store rather than linking somewhere that does not exist.
  developer?: string;
  // How the desktop opens a webapp. "window" opens a real top-level browser
  // window instead of the sandboxed desktop iframe — for apps that need what
  // the iframe blocks (pointer lock for a first-person game, fullscreen).
  // When absent, manifestLaunch supplies the default; otherwise the iframe.
  // The preference schema accepts bounded JSON, not a launch enum. Preserve
  // explicit owner values: only exact "window" opens a window; any other
  // present value keeps the frame and overrides the manifest default.
  launch?: unknown;
  /** Current server-manifest default, replaced on every registration. */
  manifestLaunch?: "window";
  // Served without a session over GET /setup-api/webapps?app=<id> so it can be
  // shared over the tunnel. Read-only serving of that one app's files only;
  // the middleware consults it and nothing else is opened by it.
  public?: boolean;
  /** An OpenClaw plugin from the Store, and the package it was installed as. */
  kind?: "plugin";
  ref?: string;
}

/** Shared by durable registration and the desktop's live registration paths. */
export function webappRegistrationFlags(previous: Pick<InstalledMeta, "launch" | "public" | "kind" | "ref"> | undefined, manifestLaunch: unknown) {
  return {
    // A Store plugin under the same id stays one: apps/uninstall removes the
    // plugin by this package, so a webapp registered over it must not drop it.
    ...(previous?.kind === "plugin" && isPluginRef(previous.ref) ? { kind: "plugin" as const, ref: previous.ref } : {}),
    ...(previous && Object.hasOwn(previous, "launch") ? {
      // Corrupt flags must not drop the whole app during preference validation
      // or disappear in JSON and expose a manifest default on the next boot.
      // Include the app-id slot so depth checks match installed_meta on disk.
      launch: previous.launch !== undefined && validatePreference("installed_meta", { app: { launch: previous.launch } }).ok ? previous.launch : "iframe",
    } : {}),
    ...(typeof previous?.public === "boolean" ? { public: previous.public } : {}),
    ...(manifestLaunch === "window" ? { manifestLaunch: "window" as const } : {}),
  };
}

export function webappWindowLaunch(meta: Pick<InstalledMeta, "launch" | "manifestLaunch">): "window" | undefined {
  const value = Object.hasOwn(meta, "launch") ? meta.launch : meta.manifestLaunch;
  return value === "window" ? "window" : undefined;
}
