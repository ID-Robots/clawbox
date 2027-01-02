import { NextResponse } from "next/server";
import { openclawAppsGuard } from "@/lib/openclaw-apps-server";
import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs/promises";
import path from "@/lib/runtime-path";
import { getAll as configGetAll } from "@/lib/config-store";
import { OpenclawConfigUnreadableError, openclawSkillRoot, findOpenclawBin, openclawSkillsAgentArgs, readConfig } from "@/lib/openclaw-config";
import { CATEGORY_COLORS, DEFAULT_CATEGORY_COLOR, isPluginRef, storeApiUrl, type InstalledMeta } from "@/lib/store-categories";
import { boundPreferenceText } from "@/lib/preference-schema";
import { setPreferences } from "@/lib/preference-store";
import { isClawhubHandle, lookupClawhubOwner, pickClawhubMatch } from "@/lib/clawhub-url";
import { refreshSkillsCache } from "@/lib/openclaw-skill-info";
import { ICONS_DIR, isPng, readIconBytes, safeAppId, webappIconPath } from "@/lib/webapp-icon";
import { withOpenclawMaintenanceRetry } from "@/lib/openclaw-maintenance";
import { CLAWBOX_APP_SOURCE } from "@/lib/store-categories";
import { clawboxStoreAppFrom, installClawboxApp, type KeptDataChoice } from "@/lib/store-install";

const STORE_ICONS_BASE = "https://clawbox.com/store/icons";

export const dynamic = "force-dynamic";

const execFileAsync = promisify(execFile);

// `openclaw plugins install @openclaw/diffs` took 88 s on a Nano, where 60 s
// killed it and answered 504 while the plugin landed. Skills keep 60 s.
const PLUGIN_INSTALL_TIMEOUT_MS = 180_000;

// Worst-case backoff ≈26s — rides out ClawHub's typical 10–20s rate-limit window.
const RATE_LIMIT_BACKOFF_MS = [3_000, 8_000, 15_000];

type InstallFailureCode =
  | "rate_limited" | "timeout" | "offline" | "not_found" | "blocked" | "review_required" | "upstream" | "failed";

type ClawhubResult = {
  success: boolean;
  output?: string;
  error?: string;
  code?: InstallFailureCode;
  /** False when another attempt with the same request cannot succeed (the Store hides Retry on it). */
  retryable?: boolean;
  rateLimited?: boolean;
};

// Concurrent calls for the same ref share one subprocess so we don't double
// the rate-limit budget. Keyed by the publisher-qualified ref, not the bare
// slug: an ambiguous slug re-posted with two different publishers is two
// different installs, and sharing one subprocess would report the first
// publisher's result as the second's.
const inFlightInstalls = new Map<string, Promise<ClawhubResult>>();

/** The output of a plugin install the CLI refused because the plugin is already on the box. */
const ALREADY_INSTALLED = "already installed";
/** That refusal in the CLI's words, which name the plugin's folder. */
const ALREADY_EXISTS_RE = /plugin already exists: (.+?) \(delete it first\)/i;

// The id everything local is keyed by — the skill folder, the icon file, the
// preference entries, the desktop's `installed-<id>` — is the bare slug, and
// that is where the CLI puts an `@owner/slug` install too. Reject a leading
// hyphen: the ref is passed positionally to `openclaw skills install`, so
// "-x"/"--force" would be parsed as a CLI flag rather than a package name (the
// `@` of a namespaced ref keeps that guard for free).
const SLUG = /^(?!-)[A-Za-z0-9_-]+$/;
const REF = /^@([A-Za-z0-9][A-Za-z0-9._-]{0,39})\/([A-Za-z0-9_-]+)$/;

/**
 * `{ appId, owner? }` where appId is a bare slug or a `@owner/slug` ref (what
 * ClawHub's ambiguity answer lists, and what app_search may hand the agent).
 * The owner is only ever the CLI argument; `appId` in the answer is the slug.
 * A plugin is `{ appId: <store slug>, kind: "plugin", ref: <package> }`.
 * `keptData` answers a ClawBox app's 409 `kept_data`: "restore" or "fresh".
 */
function parseInstallRequest(body: unknown): { appId: string; owner?: string; clawbox: boolean; plugin?: string; keptData?: KeptDataChoice } | { error: string } {
  const { appId, owner, source, kind, ref: pluginRef, keptData } = (body && typeof body === "object" ? body : {}) as { appId?: unknown; owner?: unknown; source?: unknown; kind?: unknown; ref?: unknown; keptData?: unknown };
  if (typeof appId !== "string") return { error: "Invalid appId" };
  if (source !== undefined && source !== CLAWBOX_APP_SOURCE && source !== "clawhub") return { error: "Invalid source" };
  if (kind !== undefined && kind !== "skill" && kind !== "plugin") return { error: "Invalid kind" };
  if (keptData !== undefined && keptData !== "restore" && keptData !== "fresh") return { error: "Invalid keptData" };
  if (kind === "plugin") {
    if (!isPluginRef(pluginRef)) return { error: "Invalid plugin ref" };
    const safeSlug = SLUG.test(appId) ? safeAppId(appId) : null;
    if (!safeSlug) return { error: "Invalid appId" };
    if (source !== undefined || owner !== undefined) return { error: "A plugin has no source or owner" };
    return { appId: safeSlug, clawbox: false, plugin: pluginRef };
  }
  let slug = appId;
  let refOwner: string | undefined;
  const ref = REF.exec(appId);
  if (ref) [, refOwner, slug] = ref;
  if (!SLUG.test(slug)) return { error: "Invalid appId" };
  // The slug becomes `<data>/icons/<slug>.png` and, through the CLI, a folder
  // under the skills root — so what leaves this door is the slug REBUILT from
  // the alphabet, not the caller's string (safeAppId, webapp-icon.ts; the same
  // discipline as safeProjectId and safeSkillName). It also applies the length
  // the rest of the surface already applies — `zInstalledAppId` (mcp),
  // apps/skill-info, the webapps route and the icon route all stop at 64 — so
  // an id this route accepts is one they can all still name afterwards.
  const safeSlug = safeAppId(slug);
  if (!safeSlug) return { error: "Invalid appId" };
  if (owner !== undefined && !isClawhubHandle(owner)) return { error: "Invalid owner" };
  if (owner && refOwner && owner.toLowerCase() !== refOwner.toLowerCase()) return { error: "owner does not match appId" };
  if (source === CLAWBOX_APP_SOURCE && (owner !== undefined || refOwner)) return { error: "A ClawBox app has no ClawHub publisher" };
  return { appId: safeSlug, owner: owner || refOwner, clawbox: source === CLAWBOX_APP_SOURCE, keptData };
}

/**
 * A ClawBox app from the Store (`source: "clawbox"` — a project another box
 * published) is not a ClawHub skill: it is downloaded, checked against its
 * published SHA-256 and unpacked into the owner's project folder by
 * src/lib/store-install.ts. Its record is read from the Store HERE, never
 * taken from the caller, so the package and the digest it is checked against
 * both come from the Store.
 */
async function installFromStore(appId: string, keptData?: KeptDataChoice): Promise<NextResponse> {
  let raw: unknown = null;
  // The record comes from the catalogue the Store listed it from
  // (storeApiUrl, CLAWBOX_STORE_API_URL or clawbox.com), so the slug never
  // resolves to another catalogue's app. A relative package address is still
  // the portal's (PORTAL_WEB, store-install.ts), and a package that is not the
  // listed one fails its checksum, so a test portal of ClawBox apps names both.
  try {
    const res = await fetch(`${storeApiUrl()}/${encodeURIComponent(appId)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 404) {
      return NextResponse.json({ ok: false, error: `The ClawBox Store has no app named "${appId}".`, code: "not_found", retryable: false, appId, source: CLAWBOX_APP_SOURCE }, { status: 404 });
    }
    if (!res.ok) {
      return NextResponse.json({ ok: false, error: `The ClawBox Store answered HTTP ${res.status}. Try again in a moment.`, code: "upstream", retryable: true, appId, source: CLAWBOX_APP_SOURCE }, { status: 502 });
    }
    raw = await res.json();
  } catch {
    return NextResponse.json({ ok: false, error: "The ClawBox Store could not be reached. Check the box's internet connection and try again.", code: "offline", retryable: true, appId, source: CLAWBOX_APP_SOURCE }, { status: 502 });
  }
  const app = clawboxStoreAppFrom(raw);
  if (!app || app.slug !== appId) {
    return NextResponse.json({ ok: false, error: `The Store's record of "${appId}" is not a ClawBox app the box can install.`, code: "invalid_listing", retryable: false, appId, source: CLAWBOX_APP_SOURCE }, { status: 502 });
  }
  const outcome = await installClawboxApp(app, keptData);
  if (!outcome.ok) {
    return NextResponse.json({ ok: false, error: outcome.error, code: outcome.code, retryable: outcome.retryable, appId, source: CLAWBOX_APP_SOURCE, ...(outcome.keptUntil ? { keptUntil: outcome.keptUntil } : {}) }, { status: outcome.status });
  }
  // Files in the owner's projects are not an app on the desktop: only a
  // registered one is in installed_apps (its server listening, for a server
  // app — src/lib/app-start-failure.ts). One that is not was answered 200
  // `ok: true`, so app_install and scripts reported an install the owner never
  // got a tile for. Installing again retries the registration over the files.
  if (!outcome.registered) {
    return NextResponse.json({
      ok: false,
      error: outcome.detail ?? `${app.name} is in your projects, but it could not be put on the desktop.`,
      code: "not_registered",
      retryable: true,
      appId,
      source: CLAWBOX_APP_SOURCE,
      version: outcome.version,
      folder: outcome.folder,
      kind: outcome.kind,
      registered: false,
      detail: outcome.detail,
      alreadyInstalled: outcome.alreadyInstalled,
    }, { status: 502 });
  }
  return NextResponse.json({
    ok: true,
    appId,
    source: CLAWBOX_APP_SOURCE,
    version: outcome.version,
    folder: outcome.folder,
    kind: outcome.kind,
    registered: outcome.registered,
    webappUrl: outcome.webappUrl,
    ...(outcome.launch === "window" ? { launch: "window" } : {}),
    detail: outcome.detail,
    alreadyInstalled: outcome.alreadyInstalled,
    iconPath: `/setup-api/apps/icon/${appId}`,
  });
}

function titleCaseFromSlug(slug: string): string {
  // Split on `-` and `_` since the appId validator accepts either. All-
  // separator inputs (e.g. "---") would otherwise return "" and the desktop
  // would render a blank label; fall back to the raw slug in that case.
  const parts = slug.split(/[-_]+/).filter(Boolean);
  if (parts.length === 0) return slug;
  return parts.map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
}

interface StoreDetail { slug?: string; name?: string; category?: string; developer?: string }

// The store's own detail record: name and category for the desktop entry, and
// `developer`, which names the right publisher when ClawHub lists several.
// Started alongside the ClawHub lookup so the install pays one round trip.
async function fetchStoreDetail(appId: string): Promise<StoreDetail | null> {
  try {
    const res = await fetch(`${storeApiUrl()}/${encodeURIComponent(appId)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const detail = await res.json() as StoreDetail;
    return detail && detail.slug === appId ? detail : null;
  } catch (err) {
    console.warn(`[apps/install] Store metadata lookup failed for ${appId}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

function storeMeta(appId: string, detail: StoreDetail | null): InstalledMeta {
  // Use the remote Store icon URL as the fallback iconUrl so the client's
  // <InstalledAppIcon> has a second source when the local icon download
  // in the POST handler failed. Matches what AppStore.tsx's apiToStoreApp
  // stores for UI-initiated installs, so both paths produce identical meta.
  const remoteIconUrl = `${STORE_ICONS_BASE}/${appId}.png`;
  // The name ends up in a stored preference, so bound it to what one may hold.
  const fallbackName = boundPreferenceText(titleCaseFromSlug(appId), appId);
  if (!detail) return { name: fallbackName, color: DEFAULT_CATEGORY_COLOR, iconUrl: remoteIconUrl };
  // hasOwnProperty.call so a malicious `category: "__proto__"` from the
  // remote Store doesn't resolve to an inherited property.
  const category = detail.category;
  const color = typeof category === "string"
    && Object.prototype.hasOwnProperty.call(CATEGORY_COLORS, category)
    ? CATEGORY_COLORS[category]
    : DEFAULT_CATEGORY_COLOR;
  const meta: InstalledMeta = { name: boundPreferenceText(detail.name, fallbackName), color, iconUrl: remoteIconUrl };
  // What a UI-initiated install records too, so an MCP/CLI install gets the
  // same "View on ClawHub" link.
  const developer = boundPreferenceText(detail.developer, "");
  if (developer) meta.developer = developer;
  return meta;
}

async function downloadIcon(appId: string): Promise<{ saved: boolean }> {
  const iconUrl = `${STORE_ICONS_BASE}/${appId}.png`;
  try {
    // Inside the try: `webappIconPath` refuses an id outside the alphabet by
    // throwing, and a missing icon is never a reason to fail an install that
    // has already put the skill on disk.
    const iconPath = webappIconPath(appId);
    // Bound the icon fetch: it's awaited inline before the install returns, so
    // a stalled ClawHub host would otherwise hang the whole install request.
    const [res] = await Promise.all([
      fetch(iconUrl, { signal: AbortSignal.timeout(10_000) }),
      fs.mkdir(ICONS_DIR, { recursive: true }),
    ]);
    if (!res.ok) return { saved: false };
    // A tile-sized PNG or nothing: the icon route serves this file as
    // `image/png` from then on, so an error page answered 200, or a body of
    // any size, must not become the app's icon.
    const buffer = await readIconBytes(res);
    if (!buffer || !isPng(buffer)) return { saved: false };
    await fs.writeFile(iconPath, buffer);
    return { saved: true };
  } catch (err) {
    console.warn(`[apps/install] Failed to download icon for ${appId}:`, err);
    return { saved: false };
  }
}

// Sanitize raw subprocess errors — the message embeds the absolute path of
// the openclaw binary, which leaks local layout and is incomprehensible. The
// CLI's stable shape is `ClawHub <path> failed (<status>): <body>`, so the
// ClawHub rows key on the status number. The two trust rows are the CLI's
// own gate: a `blocked` release is refused outright, and a `review-required`
// one is refused without a TTY to confirm on — which is why the route does
// NOT pass --acknowledge-clawhub-risk: that would install a release the owner
// never saw the warning for.
const FAILURES: Array<{
  pattern: RegExp;
  code: InstallFailureCode;
  status: number;
  retryable: boolean;
  message: (ref: string, plugin: boolean) => string;
}> = [
  { pattern: /\b429\b|rate ?limit/i, code: "rate_limited", status: 429, retryable: true,
    message: () => "ClawHub is rate-limiting installs. Please wait a moment and try again." },
  { pattern: /failed \(404\)|Skill not found|Package not found/i, code: "not_found", status: 404, retryable: false,
    message: (ref, plugin) => `ClawHub has no ${plugin ? "plugin" : "skill"} named "${ref}".` },
  { pattern: /blocked this release|DOWNLOAD_BLOCKED/i, code: "blocked", status: 422, retryable: false,
    message: () => "ClawHub has blocked this release, so it cannot be installed." },
  // A plugin's own gate is OpenClaw's capability consent and install policy:
  // refused without a TTY too, and never acknowledged from here either.
  { pattern: /Install cancelled|acknowledge-clawhub-risk|RISK_ACKNOWLEDGEMENT|accept-capabilities|install-policy/i, code: "review_required", status: 422, retryable: false,
    message: (ref, plugin) => plugin
      ? `OpenClaw needs your consent for this plugin. Read its warning and, if you accept it, install from the Terminal: openclaw plugins install ${ref}`
      : `ClawHub flagged this release for review. Read its warning and, if you accept it, install from the Terminal: openclaw skills install ${ref} --acknowledge-clawhub-risk` },
  { pattern: /failed \(5\d\d\)/, code: "upstream", status: 502, retryable: true,
    message: () => "ClawHub is having trouble right now. Try again in a few minutes." },
  { pattern: /timeout|ETIMEDOUT|timed out/i, code: "timeout", status: 504, retryable: true,
    message: () => "Install timed out. Check your connection and try again." },
  { pattern: /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|getaddrinfo/i, code: "offline", status: 502, retryable: true,
    message: () => "Could not reach ClawHub. Check your internet connection." },
];
const UNKNOWN_FAILURE = { code: "failed" as const, status: 502, retryable: true, message: () => "Install failed. Please try again." };

/**
 * Request-derived text on its way into a log line: JSON-quoted so every
 * newline and control character is escaped (the one sanitizer CodeQL models
 * for js/log-injection), bounded so a CLI dump cannot flood the journal, and
 * never handed to console.* as a format string (js/tainted-format-string).
 * The ref is validated upstream; the sink carries its own guard.
 */
function logSafe(value: string): string {
  return JSON.stringify(value.slice(0, 200));
}

function classifyInstallError(rawMsg: string, killed: boolean) {
  if (killed) return FAILURES.find((f) => f.code === "timeout") ?? UNKNOWN_FAILURE;
  return FAILURES.find((f) => f.pattern.test(rawMsg)) ?? UNKNOWN_FAILURE;
}

function httpStatusForInstallFailure(code: InstallFailureCode | undefined): number {
  return FAILURES.find((f) => f.code === code)?.status ?? UNKNOWN_FAILURE.status;
}

async function runOpenclawInstall(openclawBin: string, ref: string, plugin: boolean): Promise<ClawhubResult> {
  // A plugin is the core's own: `openclaw plugins install <package>` applies it
  // through the running gateway (or saves it for the next start) and enables
  // it, so nothing is restarted here either. Plugins are not per agent.
  // Measured on a box with four agents: `skills install` refuses with the
  // multi-agent error BEFORE it looks at the ref, so every install failed
  // there. `--agent` is named only when the box has more than one — see
  // openclawSkillsAgentArgs. Resolved once, outside the retry loop: the
  // backoff is for ClawHub's 429 and nothing about the config changes between
  // attempts.
  const agent = plugin ? [] : await openclawSkillsAgentArgs();
  // One literal argv per kind, so the harness-contract scan checks both
  // against the pinned OpenClaw.
  const args = plugin
    ? ["plugins", "install", ref]
    : ["skills", "install", ref, ...agent, "--force"];
  for (let attempt = 0; ; attempt++) {
    try {
      // Asked again while the core's state is under offline maintenance (a
      // gateway start, a doctor run): see `@/lib/openclaw-maintenance`.
      const { stdout, stderr } = await withOpenclawMaintenanceRetry((timeout) => execFileAsync(openclawBin, args, {
        timeout,
        env: { ...process.env, PATH: `${path.dirname(openclawBin)}:${process.env.PATH}` },
      }), { timeoutMs: plugin ? PLUGIN_INSTALL_TIMEOUT_MS : 60_000, label: plugin ? "openclaw plugins install" : "openclaw skills install" });
      return { success: true, output: stdout || stderr };
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      // Without `--force` (which would also confirm a non-ClawHub source) the
      // CLI refuses a plugin that is already on the box: it IS installed.
      if (plugin && /plugin already exists/i.test(rawMsg)) return { success: true, output: ALREADY_EXISTS_RE.exec(rawMsg)?.[0] ?? ALREADY_INSTALLED };
      // execFile's timeout kills the child with SIGTERM and says nothing about
      // a timeout in the message.
      const killed = !!(err as { killed?: boolean })?.killed;
      const failure = classifyInstallError(rawMsg, killed);
      if (failure.code === "rate_limited" && attempt < RATE_LIMIT_BACKOFF_MS.length) {
        const delay = RATE_LIMIT_BACKOFF_MS[attempt];
        console.warn("[apps/install] ClawHub 429 on %s (attempt %d); backing off %dms", logSafe(ref), attempt + 1, delay);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      console.warn("[apps/install] openclaw %s install %s failed: %s", plugin ? "plugins" : "skills", logSafe(ref), logSafe(rawMsg));
      return {
        success: false,
        error: failure.message(ref, plugin),
        code: failure.code,
        retryable: failure.retryable,
        rateLimited: failure.code === "rate_limited",
      };
    }
  }
}

/**
 * The id of a plugin already on the box, from `plugins list --json`: the row
 * whose folder (`rootDir`) the CLI's refusal named, else the one whose `name`
 * is the package (`name` is the manifest's display name when it has one, so
 * "Diffs" for @openclaw/diffs). Null when the list cannot be read or names
 * neither.
 */
async function installedPluginId(openclawBin: string, ref: string, dir?: string): Promise<string | null> {
  try {
    const { stdout } = await withOpenclawMaintenanceRetry((timeout) => execFileAsync(openclawBin, ["plugins", "list", "--json"], {
      timeout,
      maxBuffer: 16 << 20,
      env: { ...process.env, PATH: `${path.dirname(openclawBin)}:${process.env.PATH}` },
    }), { timeoutMs: 60_000, label: "openclaw plugins list" });
    const rows = (JSON.parse(stdout) as { plugins?: unknown } | null)?.plugins;
    const list = Array.isArray(rows) ? rows as Array<{ id?: unknown; name?: unknown; rootDir?: unknown } | null> : [];
    // The folder first across every row: a row listed earlier whose display
    // name happens to be the package is another plugin.
    const row = (dir !== undefined ? list.find((r) => r?.rootDir === dir) : undefined) ?? list.find((r) => r?.name === ref);
    return typeof row?.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(row.id) ? row.id : null;
  } catch (err) {
    console.warn("[apps/install] openclaw plugins list failed: %s", logSafe(err instanceof Error ? err.message : String(err)));
    return null;
  }
}

/**
 * OpenClaw enables what `plugins install` installs — except over the
 * `enabled: false` an earlier uninstall leaves behind, and for a plugin whose
 * required config is missing. A Store install is the owner asking for it on,
 * so a plugin not recorded as on (or a config that could not be read) is
 * enabled the documented way (`plugins enable <id>`, idempotent).
 * When OpenClaw would not, the plugin stays installed, off, and the answer
 * says how to turn it on. A plugin that was already on the box is held to the
 * same: the CLI's refusal names only its folder, so its id is looked up, as it
 * is when the install's output does not name it.
 */
async function enableInstalledPlugin(openclawBin: string, output: string | undefined, ref: string): Promise<string | null> {
  const named = /^Installed plugin:\s*([A-Za-z0-9][A-Za-z0-9._-]*)/m.exec(output ?? "")?.[1];
  const id = named ?? await installedPluginId(openclawBin, ref, ALREADY_EXISTS_RE.exec(output ?? "")?.[1]);
  if (!id) return "Installed, but ClawBox could not tell whether OpenClaw has it switched on. Check from the Terminal: openclaw plugins list";
  if ((await readConfig()).plugins?.entries?.[id.toLowerCase()]?.enabled === true) return null;
  try {
    await withOpenclawMaintenanceRetry((timeout) => execFileAsync(openclawBin, ["plugins", "enable", id], {
      timeout,
      env: { ...process.env, PATH: `${path.dirname(openclawBin)}:${process.env.PATH}` },
    }), { timeoutMs: 60_000, label: "openclaw plugins enable" });
    return null;
  } catch (err) {
    console.warn("[apps/install] openclaw plugins enable %s failed: %s", logSafe(id), logSafe(err instanceof Error ? err.message : String(err)));
    return `Installed, but OpenClaw left it switched off; it may need a setting first. Turn it on from the Terminal: openclaw plugins enable ${id}`;
  }
}

async function installSkill(openclawBin: string, ref: string, plugin = false): Promise<ClawhubResult> {
  // Reuse the existing in-flight subprocess if one is already running for
  // this exact ref — see comment on `inFlightInstalls`.
  const key = plugin ? `plugin:${ref}` : ref;
  const existing = inFlightInstalls.get(key);
  if (existing) return existing;
  const promise = runOpenclawInstall(openclawBin, ref, plugin);
  inFlightInstalls.set(key, promise);
  try {
    return await promise;
  } finally {
    inFlightInstalls.delete(key);
  }
}

// Sticky-fallback caveat: if the first install happened while the Store was
// unreachable, `storeMeta` wrote the title-cased fallback and re-installs
// won't refresh it — uninstall+reinstall to recover. Accepted because hitting
// the Store API on every install retry is worse. The install and uninstall
// routes and the webapp registry (src/lib/webapp-registry.ts) are the only
// writers of these two keys; the desktop reads them.
async function syncInstalledPreferences(appId: string, detail: Promise<StoreDetail | null>, plugin?: string): Promise<string | undefined> {
  try {
    const all = await configGetAll();
    const list = Array.isArray(all["pref:installed_apps"]) ? (all["pref:installed_apps"] as string[]) : [];
    const metaMap = (all["pref:installed_meta"] && typeof all["pref:installed_meta"] === "object"
      ? all["pref:installed_meta"]
      : {}) as Record<string, InstalledMeta>;

    const alreadyListed = list.includes(appId);
    const hasMeta = !!metaMap[appId];
    const nextUpdates: Record<string, unknown> = {};

    // A plugin's package is what apps/uninstall removes it by, so it is
    // recorded even over meta an earlier install left.
    if (!hasMeta) {
      nextUpdates["pref:installed_meta"] = { ...metaMap, [appId]: { ...storeMeta(appId, await detail), ...(plugin ? { kind: "plugin", ref: plugin } : {}) } };
    } else if (plugin && (metaMap[appId].kind !== "plugin" || metaMap[appId].ref !== plugin)) {
      nextUpdates["pref:installed_meta"] = { ...metaMap, [appId]: { ...metaMap[appId], kind: "plugin", ref: plugin } };
    }
    if (!alreadyListed) {
      nextUpdates["pref:installed_apps"] = [...list, appId];
    }
    // setPreferences applies the preference rules — this does not go through
    // POST /setup-api/preferences, and the update carries over every entry read
    // above alongside the one being added.
    await setPreferences(nextUpdates);
    return undefined;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[apps/install] Failed to update installed_apps/meta preferences:", msg);
    return msg;
  }
}

export async function POST(req: Request) {
  // The App Store is OpenClaw-only; refuse on a Hermes device (the UI hides
  // it, this makes HTTP agree). See src/lib/openclaw-apps-server.ts.
  const blocked = await openclawAppsGuard();
  if (blocked) return blocked;

  try {
    const parsed = parseInstallRequest(await req.json());
    if ("error" in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });
    const { appId } = parsed;
    let owner = parsed.owner;
    if (parsed.clawbox) return await installFromStore(appId, parsed.keptData);

    const openclawBin = findOpenclawBin();
    // The SAME expression the uninstall route deletes under. Two spellings of
    // one path is how a wrong-directory delete comes back.
    //
    // Behind openclawAppsGuard() the active harness is `openclaw`, so the
    // edition has OpenClaw and `null` is unreachable here; it keeps a branch as
    // a defensive refusal. What IS reachable behind that guard, on exactly the
    // boxes that have skills, is the throw: openclaw.json present and
    // momentarily unreadable (the in-place `openclaw config set` rewrite, an
    // EACCES). Both refusals carry this route's own failure contract —
    // `ok:false` with an honest `code` and `retryable` — so the Store shows
    // Retry on the one that will work on the next try and not on the one that
    // never will.
    let skillRoot: string | null;
    try {
      skillRoot = openclawSkillRoot();
    } catch (err) {
      if (!(err instanceof OpenclawConfigUnreadableError)) throw err;
      console.warn("[apps/install] Could not resolve the skills root:", err.message);
      return NextResponse.json(
        {
          ok: false,
          error: "The device's OpenClaw configuration could not be read, so nothing was installed. Try again in a moment.",
          code: err.code,
          retryable: true,
          appId,
        },
        { status: 503 },
      );
    }
    if (!skillRoot) {
      return NextResponse.json(
        {
          ok: false,
          error: "This device has no OpenClaw skills directory to install into.",
          code: "no_openclaw",
          retryable: false,
          appId,
        },
        { status: 409 },
      );
    }
    const storeDetail = fetchStoreDetail(appId);
    if (parsed.plugin) {
      const result = await installSkill(openclawBin, parsed.plugin, true);
      if (!result.success) {
        return NextResponse.json(
          { ok: false, error: result.error, code: result.code, retryable: result.retryable, appId, ref: parsed.plugin, kind: "plugin", clawhub: result },
          { status: httpStatusForInstallFailure(result.code) },
        );
      }
      const [notEnabled, icon, syncError] = await Promise.all([
        enableInstalledPlugin(openclawBin, result.output, parsed.plugin),
        downloadIcon(appId),
        syncInstalledPreferences(appId, storeDetail, parsed.plugin),
      ]);
      return NextResponse.json({
        ok: !syncError,
        appId,
        ref: parsed.plugin,
        kind: "plugin",
        ...(notEnabled ? { enabled: false, detail: notEnabled } : {}),
        iconSaved: icon.saved,
        iconPath: icon.saved ? `/setup-api/apps/icon/${appId}` : null,
        clawhub: result,
        preferenceSyncError: syncError,
      });
    }
    await fs.mkdir(skillRoot, { recursive: true });

    // `openclaw skills install` takes `@owner/slug`; handed a bare slug it asks
    // ClawHub the same question and fails with "Skill not found" for every slug
    // more than one publisher uses — all of the Store's "Top rated" first
    // screen. So the publisher is resolved here first. Nothing installs on a
    // guess: an ambiguous slug is settled only by the store listing's own
    // developer, otherwise the candidates go back for the owner to choose.
    if (!owner) {
      const lookup = await lookupClawhubOwner(appId);
      if (lookup.status === "found") {
        owner = lookup.ownerHandle;
      } else if (lookup.status === "not_found") {
        // Not a skill — but it may be a ClawBox app, named by a caller that
        // did not say so (the agent's app_install, a script).
        if (clawboxStoreAppFrom(await storeDetail)) return await installFromStore(appId, parsed.keptData);
        return NextResponse.json(
          { ok: false, error: `ClawHub has no skill named "${appId}".`, code: "not_found", appId },
          { status: 404 },
        );
      } else if (lookup.status === "ambiguous") {
        const picked = pickClawhubMatch(lookup.matches, (await storeDetail)?.developer);
        if (picked) {
          owner = picked.ownerHandle;
        } else {
          return NextResponse.json({
            ok: false,
            error: `"${appId}" is published by ${lookup.matches.length} people on ClawHub. Choose one and install it by its full name.`,
            code: "ambiguous",
            appId,
            matches: lookup.matches,
          }, { status: 409 });
        }
      }
      // `unavailable`: the CLI asks ClawHub itself, and its answer is mapped
      // honestly below — a unique slug still installs through a lookup blip.
    }

    const ref = owner ? `@${owner}/${appId}` : appId;
    const clawhubResult = await installSkill(openclawBin, ref);
    if (!clawhubResult.success) {
      // Non-2xx so a caller that only reads the status (the MCP tools, curl)
      // is not told an install happened; the body keeps the `clawhub` shape
      // the Store reads its message from.
      return NextResponse.json(
        { ok: false, error: clawhubResult.error, code: clawhubResult.code, retryable: clawhubResult.retryable, appId, ref, clawhub: clawhubResult },
        { status: httpStatusForInstallFailure(clawhubResult.code) },
      );
    }

    // The icon is fetched only now: data/icons holds installed apps' icons,
    // and a failed install used to leave one behind. No gateway bounce here on
    // purpose: the skill landed under `<workspace>/skills`, which OpenClaw
    // watches itself, so the running gateway picks it up without being
    // signalled. See openclaw-config.ts.
    const [iconResult, preferenceSyncError] = await Promise.all([
      downloadIcon(appId),
      syncInstalledPreferences(appId, storeDetail),
    ]);
    const iconSaved = iconResult.saved;
    // The installed-app window's skill-info rescans behind this reply, so the
    // window opened right after the install finds the skill already listed.
    refreshSkillsCache();

    // `ok: false` lets MCP/CLI callers detect the case where install+icon
    // succeeded on disk but the desktop won't see it because pref sync failed.
    return NextResponse.json({
      ok: !preferenceSyncError,
      appId,
      ref,
      iconSaved,
      iconPath: iconSaved ? `/setup-api/apps/icon/${appId}` : null,
      clawhub: clawhubResult,
      preferenceSyncError,
    });
  } catch (err) {
    console.error("[apps/install] Install failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Install failed" }, { status: 500 });
  }
}
