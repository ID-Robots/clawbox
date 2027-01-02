import { CATEGORY_COLORS, CLAWBOX_APP_SOURCE, DEFAULT_CATEGORY_COLOR, isClawboxListing } from "@/lib/store-categories";

/** What the Store answers, and what one listing is here: no drawing. */

export const STORE_API = "/setup-api/apps/store";
const STORE_ICONS_BASE = "https://clawbox.com/store/icons";
// Upstream `/api/store/apps` caps any single response at 200 apps. The newer
// portal pages with `nextCursor`; an older one has no paging at all, so on its
// "All" view we walk through each category (also capped at 200) to surface
// more of the catalogue as the user scrolls. Either way later pages are
// deduped by slug against what we already have.
export const STORE_PAGE_LIMIT = 200;

export interface StoreApp {
  id: string;
  name: string;
  description: string;
  rating: number;
  color: string;
  category: string;
  iconUrl: string;
  developer?: string;
  installs?: string;
  version?: string;
  url?: string;
  tags?: string[];
  /** First-party app (ClawHub channel === "official"). The `verified` flag is
   *  true for every listing, so `channel` is the only meaningful trust signal. */
  official?: boolean;
  /** "clawbox" for a ClawBox app published from a box; absent for a ClawHub skill. */
  source?: typeof CLAWBOX_APP_SOURCE;
  /** A ClawBox app's kind, from its clawbox.json (server, webapp, site, tool). */
  kind?: string | null;
  /** What the desktop opens for a ClawBox app the install put there. */
  webappUrl?: string;
  launch?: "window";
  /** Real ClawHub downloads; absent from an older portal. */
  downloads?: number;
  /** An OpenClaw plugin (installed by its package, `ref`) rather than a skill. */
  plugin?: boolean;
  ref?: string;
}

export interface ApiApp {
  name: string;
  slug: string;
  summary: string;
  category: string;
  rating: number;
  installs: string;
  developer?: string;
  version?: string;
  url?: string;
  tags?: string[];
  channel?: string;
  /** A ClawBox app's record (src/lib/store-install.ts): its own description, no rating or installs yet. */
  source?: string;
  /** "skill" | "plugin" from the newer portal (absent = skill); a ClawBox app's own kind otherwise. */
  kind?: string | null;
  description?: string;
  downloads?: number;
  /** A plugin's package name. */
  ref?: string;
}

// The "Agent roles" page (TASK-3711): like "Installed", a view of the box's own
// rather than a ClawHub category, so it never fetches the catalogue.
export const AGENT_ROLES_PAGE = "AgentRoles";
/** The page of the skills made on this box, the owner's only (TASK-4110). */
export const MY_SKILLS_PAGE = "MySkills";

// ClawHub has no ratings, so there is no rating sort: "popular" is the
// portal's own order (sort=downloads), "name" is A–Z.
export type SortBy = "popular" | "name";
export type KindFilter = "all" | "skill" | "plugin";

// Ordering is applied when a list is BUILT (the fresh page, an explicit sort
// pick, each load-more batch on its own) and never on render — re-sorting the
// whole loaded set as batches arrive inserted newcomers above what the user
// was reading.
export function sortApps(list: StoreApp[], sortBy: SortBy): StoreApp[] {
  if (sortBy === "popular") return list;
  return [...list].sort((a, b) => a.name.localeCompare(b.name));
}

// An older portal ignores `kind` and answers skills: the filter holds anyway.
export function ofKind(app: StoreApp, kind: KindFilter): boolean {
  return kind === "all" || (kind === "plugin") === !!app.plugin;
}

export interface ApiCategory {
  id: string;
  name: string;
  count: number;
}

export interface ApiResponse {
  total: number;
  categories: ApiCategory[];
  apps: ApiApp[];
  /** The next page; null at the end; absent from an older portal, which has no paging. */
  nextCursor?: string | null;
  /** The kind it answered; absent from an older portal. */
  kind?: string;
}

/** Richer per-skill metadata from the detail endpoint (not in the list). */
export interface AppDetail {
  featured?: boolean;
  createdAt?: string;
  updatedAt?: string;
  installsAllTime?: number;
  executesCode?: boolean;
  /** The publisher ClawHub itself names — null when it could not name one. */
  ownerHandle?: string | null;
  clawhubUrl?: string;
}

export function apiToStoreApp(app: ApiApp): StoreApp {
  const clawbox = isClawboxListing(app);
  return {
    id: app.slug,
    name: app.name,
    description: typeof app.summary === "string" ? app.summary : (app.description ?? ""),
    rating: typeof app.rating === "number" ? app.rating : 0,
    color: CATEGORY_COLORS[app.category] || DEFAULT_CATEGORY_COLOR,
    category: app.category,
    iconUrl: `${STORE_ICONS_BASE}/${app.slug}.png`,
    developer: app.developer,
    installs: app.installs,
    version: app.version,
    url: app.url,
    tags: app.tags,
    official: app.channel === "official",
    ...(typeof app.downloads === "number" ? { downloads: app.downloads } : {}),
    ...(app.kind === "plugin" ? { plugin: true, ref: app.ref } : {}),
    ...(clawbox ? { source: CLAWBOX_APP_SOURCE, kind: app.kind ?? null } : {}),
  };
}

/** One publisher's skill under an ambiguous slug, from the install route's 409. */
export interface PublisherMatch {
  ownerHandle: string;
  /** `@owner/slug` — what the install route takes as `appId` on the re-post. */
  ref: string;
  url?: string;
}

export interface InstallProgress {
  appId: string;
  /** "disabled": a plugin installed but left switched off; `message` says how to turn it on. */
  status: "installing" | "success" | "error" | "ambiguous" | "disabled" | "kept";
  message?: string;
  rateLimited?: boolean;
  /** False when retrying the same request cannot succeed (Retry is hidden). */
  retryable?: boolean;
  /** The publishers to choose between when the slug is ambiguous on ClawHub. */
  matches?: PublisherMatch[];
  /** "kept": an uninstalled copy with its data is still on the box, until this moment (ms). */
  keptUntil?: number;
}
