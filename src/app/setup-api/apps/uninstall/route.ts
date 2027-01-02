import { NextResponse } from "next/server";
import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs/promises";
import path from "@/lib/runtime-path";
import { getAll as configGetAll, getKnown as configGetKnown, setMany as configSetMany } from "@/lib/config-store";
import { setPreferences } from "@/lib/preference-store";
import { clearSkillEntry, findOpenclawBin, OpenclawConfigUnreadableError, openclawSkillRoot } from "@/lib/openclaw-config";
import { withOpenclawMaintenanceRetry } from "@/lib/openclaw-maintenance";
import { isPluginRef } from "@/lib/store-categories";
import { refreshSkillsCache } from "@/lib/openclaw-skill-info";
import { kvDelete } from "@/lib/kv-store";
import { WEBAPPS_DIR } from "@/lib/code-projects";
import { safeAppId, webappIconPath } from "@/lib/webapp-icon";
import { customIconPath } from "@/lib/custom-icons";
import { disablePublicLink } from "@/lib/public-app-links";
import { keepStoreInstalledFolder } from "@/lib/store-install-receipt";
import { registeredServer } from "@/lib/app-proxy";
import { disableUserUnits, stopServerApp } from "@/lib/app-server-start";
import { clearAppStartFailure } from "@/lib/app-start-failure";

export const dynamic = "force-dynamic";

/**
 * Does the desktop know this id as a WEB APP?
 *
 * `webapp_create` and `code_project_build` register one in `installed_meta`
 * with a `webappUrl`; a store skill never has one. It decides whether this
 * uninstall has a skill half at all — and therefore whether OpenClaw's
 * configuration has anything to say about it.
 *
 * Cautious by construction: only a meta entry that NAMES a webappUrl answers
 * true. An id with no meta, or a preference file that could not be read, is
 * treated as something that may have a skill.
 */
async function isRegisteredWebapp(appId: string): Promise<boolean> {
  try {
    const meta = (await configGetAll())?.["pref:installed_meta"];
    if (!meta || typeof meta !== "object") return false;
    const entry = (meta as Record<string, unknown>)[appId];
    if (!entry || typeof entry !== "object") return false;
    const url = (entry as { webappUrl?: unknown }).webappUrl;
    return typeof url === "string" && url.length > 0;
  } catch (err) {
    console.warn("[uninstall] Could not read the installed-app meta:", err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * The package a Store plugin was installed as (apps/install records it), null
 * when the app is not one, undefined when the store could not be read: the
 * cleanup below may read it the next moment and drop the only record of it.
 */
async function installedPluginRef(appId: string): Promise<string | null | undefined> {
  const { value, known } = await configGetKnown("pref:installed_meta");
  if (!known) return undefined;
  const entry = (value as Record<string, { kind?: unknown; ref?: unknown }> | undefined)?.[appId];
  return entry?.kind === "plugin" && isPluginRef(entry.ref) ? entry.ref : null;
}

/** Removing @openclaw/diffs by id took 46 s on a Nano: the minute the CLI had is too close. */
const PLUGIN_UNINSTALL_TIMEOUT_MS = 180_000;

type PluginRow = { id?: unknown; name?: unknown; rootDir?: unknown; origin?: unknown } | null;

/** The plugins on the box that are not OpenClaw's own, from `plugins list --json`; null when it cannot be read. */
async function installedPlugins(bin: string): Promise<PluginRow[] | null> {
  try {
    const { stdout } = await withOpenclawMaintenanceRetry((timeout) => promisify(execFile)(bin, ["plugins", "list", "--json"], {
      timeout,
      maxBuffer: 16 << 20,
      env: { ...process.env, PATH: `${path.dirname(bin)}:${process.env.PATH}` },
    }), { timeoutMs: 60_000, label: "openclaw plugins list" });
    const rows = (JSON.parse(stdout) as { plugins?: unknown } | null)?.plugins;
    return Array.isArray(rows) ? (rows as PluginRow[]).filter((r) => r?.origin !== "bundled") : null;
  } catch (err) {
    console.warn("[uninstall] openclaw plugins list failed:", JSON.stringify((err instanceof Error ? err.message : String(err)).slice(0, 200)));
    return null;
  }
}

/**
 * The id of the installed plugin that IS this package: the row whose folder
 * (`rootDir`) holds the package's package.json, first across every row, else
 * one with no readable package.json whose `name` is the package (`name` is the
 * manifest's display name when it has one, "Diffs" for @openclaw/diffs). Null
 * only when every row is positively another package; undefined when one may be
 * this package and its id cannot be told: a row with no readable package.json
 * and another name, or a matching row with no usable id.
 */
async function pluginIdOf(rows: PluginRow[], ref: string): Promise<string | null | undefined> {
  let row: PluginRow | undefined;
  const unnamed: PluginRow[] = [];
  for (const r of rows) {
    const pkg = typeof r?.rootDir === "string"
      ? await fs.readFile(path.join(r.rootDir, "package.json"), "utf8").then((t) => JSON.parse(t) as { name?: unknown } | null, () => null)
      : null;
    if (pkg?.name === ref) { row = r; break; }
    if (typeof pkg?.name !== "string") unnamed.push(r);
  }
  row ??= unnamed.find((r) => r?.name === ref);
  if (!row) return unnamed.length ? undefined : null;
  return typeof row.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(row.id) ? row.id : undefined;
}

/**
 * `openclaw plugins uninstall <package> --force` — the core drains it from the
 * running gateway and removes its settings and files. A plugin the core does
 * not know is already gone, which is what this asked for. A package the core
 * refuses as untracked (an install killed before it recorded its owner, and
 * seen on a Nano after a complete one too) is removed by its id, and counts
 * as removed only once it is no longer listed — or as gone when no listed
 * plugin can be it.
 */
async function uninstallPlugin(ref: string): Promise<string | null> {
  const bin = findOpenclawBin();
  const uninstall = (target: string) => withOpenclawMaintenanceRetry((timeout) => promisify(execFile)(bin, ["plugins", "uninstall", target, "--force"], {
    timeout,
    env: { ...process.env, PATH: `${path.dirname(bin)}:${process.env.PATH}` },
  }), { timeoutMs: PLUGIN_UNINSTALL_TIMEOUT_MS, label: "openclaw plugins uninstall" });
  try {
    await uninstall(ref);
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/plugin not found/i.test(msg)) return null;
    if (!/not associated with a tracked package install/i.test(msg)) {
      console.warn("[uninstall] openclaw plugins uninstall failed:", JSON.stringify(msg.slice(0, 200)));
      return msg;
    }
  }
  const rows = await installedPlugins(bin);
  if (!rows) return "OpenClaw's plugin list could not be read";
  const id = await pluginIdOf(rows, ref);
  if (id === null) return null;
  if (id === undefined) return `OpenClaw lists a plugin that may be ${ref}, and its id could not be told`;
  try {
    await uninstall(id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[uninstall] openclaw plugins uninstall by id failed:", JSON.stringify(msg.slice(0, 200)));
    return msg;
  }
  const after = await installedPlugins(bin);
  return after && !after.some((r) => r?.id === id) ? null : `OpenClaw still lists the plugin ${id}`;
}

export async function POST(req: Request) {
  // Hoisted so the OUTER catch can say what landed. By the time anything below
  // the skill removal can throw, that folder may already be gone, and a 500
  // saying only "Uninstall failed" withholds the one fact the owner and the
  // agent need to decide what to do next.
  let skillRemoved: boolean | null = null;
  try {
    // Parsed OUTSIDE the outer catch's contract. A body that is not JSON, or
    // one that is JSON but not an object, threw into that catch and was
    // answered `500 { code: "uninstall_failed", retryable: true }` — and
    // `mcp/tools/desktop.ts` turns that body into "Call app_uninstall once
    // more". A malformed body cannot succeed on retry however long the caller
    // waits, so that is both a client error reported as a server fault and a
    // retry instruction attached to a request that can never be satisfied.
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const { appId: requestedId } = (body ?? {}) as { appId?: unknown };
    // Everything local is keyed by ONE plain path segment: the skill folder,
    // the deployed webapp directory, the icon file. The id that reaches those
    // joins is REBUILT here out of a constant alphabet rather than tested and
    // passed through — the discipline `safeProjectId` (code-projects.ts) and
    // `safeSkillName` (openclaw-skill-info.ts) already apply, each for the
    // reason it states: a `.test()` guard leaves the CALLER'S string in play,
    // so every path joined from it is still assembled out of request data, and
    // the containment checks below are then all that stands between a widened
    // alphabet and a delete outside the directory. That alphabet is a shared,
    // moving thing — #627 widened it and gave `app_uninstall`, `webapp_update`
    // and `code_project_*` one spelling of it (`INSTALLED_APP_ID_RE`,
    // mcp/lib/schema.ts) — and the rebuild is what holds when it moves again.
    // `safeAppId` (webapp-icon.ts) is that rule: `[A-Za-z0-9_-]`, the alphabet
    // of `APP_ID_RE` (code-projects.ts), so `..`, `/`, `\`, NUL and the empty
    // string are all outside it. A LEADING HYPHEN is refused on top, as
    // apps/install refuses it, so the two doors agree on what an id may be.
    //
    // WITHOUT the length bound, and this is the one caller that drops it.
    // `safeAppId`'s 64 characters are a rule about what may ARRIVE — every
    // surface that has to NAME an app applies it — and `apps/install` did not
    // until this change, so a box can be holding a longer id already. A
    // REMOVAL door that refuses what an install door let in would strand that
    // app with nothing left to delete it from: the desktop still draws its
    // tile, and this route is the only thing that removes one. Length is not
    // what makes an id safe here — the rebuild is, and an over-long name is
    // still exactly one path segment.
    const appId = typeof requestedId === "string" && !requestedId.startsWith("-")
      ? safeAppId(requestedId, Number.POSITIVE_INFINITY)
      : null;
    if (!appId) {
      // A code and `retryable: false` rather than a bare `error`: an id that
      // cannot be spelled will not become spellable on a second attempt, and
      // every refusal this route answers after this point already carries the
      // three fields. (The Store renders `error`; mcp/tools/desktop.ts maps the
      // 503s and 500s by body and lets a 400 fall through to its own
      // BAD_ARGUMENT.) Nothing has been touched at this point.
      return NextResponse.json({
        ok: false,
        error: "That app id is not one this ClawBox can have installed, so nothing was removed.",
        code: "invalid_app_id",
        retryable: false,
      }, { status: 400 });
    }
    // Resolved HERE, beside the rebuild, rather than at the removal below: the
    // path is built by a function that refuses an id outside the alphabet, and
    // an argument that throws would do so after the skill folder and the
    // deployed webapp had already gone — a half-uninstall answered 500, which
    // is the report this route was rewritten to stop making.
    const iconPath = webappIconPath(appId);

    // Remove the skill directory (with path traversal guard).
    //
    // ONLY where there is an OpenClaw to have one. This route is deliberately
    // reachable on Hermes — openclaw-apps-server.ts records why: the MCP
    // `app_uninstall` tool posts here, so the agent can still remove a webapp
    // whose store the UI has hidden, and refusing would strand those apps in
    // the prefs with nothing able to delete them. What must not follow from
    // that is a delete under a path the edition does not have: `getSkillsDir()`
    // falls back to ~/clawd, and this line resolved <appId> under it and
    // answered {ok:true} for the removal it had not made.
    //
    // `null` is the hermes SKU alone. An openclaw.json that EXISTS and cannot
    // be read is a THROW, and it is answered here — before anything at all is
    // deleted — because the one thing worse than not removing the skill is
    // removing the tile, the preferences and the KV while the skill stays on
    // disk and loaded: the owner is then told the app is gone, and the entry
    // they would have retried from is gone with it. Nothing is touched, and
    // the answer says so. Retryable: the file is rewritten in place by
    // `openclaw config set`, so the next attempt a moment later reads it.
    //
    // Being a WEB APP decides whether that refusal is FATAL — never whether
    // the skill half runs. A registered webapp has no skill of its own, so an
    // openclaw.json this box cannot read has nothing to say about removing it:
    // without that exception, on a licensed `dual` box a config belonging to a
    // harness that is not even running would block the removal of the agent's
    // own web app, permanently if the file is invalid rather than half-written,
    // where beta removed it.
    //
    // What must NOT follow is skipping the removal. Nothing stops a webapp id
    // from also being a store slug — `webapp_create` REPLACES
    // `installed_meta[<id>]` for any id (webapp-registry.ts), with no collision
    // check, and `apps/install` writes meta only when there is none — so an id
    // with both would have kept its skill folder and its `skills.entries.<id>`
    // while the tile, the prefs, the KV and the icon went, and answered
    // `{ok:true}`. That is this route's own defect reached through the meta
    // instead of through the edition.
    const isWebapp = await isRegisteredWebapp(appId);
    let skillRoot: string | null = null;
    // Set only on the one branch that removes a web app WITHOUT having been
    // able to look at the skill half. `skillRemoved: null` cannot carry it:
    // that value means "there is no skill half here to report on", and the
    // whole reason this branch exists is that an id can be both a web app and
    // a store skill, which is precisely what an unreadable config makes
    // unknowable. Left unsaid, the answer is a bare `{ok:true}` over a skill
    // folder still on disk and still loaded, with the desktop entry the owner
    // would have retried from already gone — this route's own defect, one
    // condition narrower. Refusing instead is the worse trade (a `dual` box
    // with a permanently invalid openclaw.json could never remove the agent's
    // own web apps), so the route says what it could not check and lets the
    // caller relay it.
    let skillHalfChecked = true;
    try {
      skillRoot = openclawSkillRoot();
    } catch (err) {
      if (!(err instanceof OpenclawConfigUnreadableError)) throw err;
      console.warn("[uninstall] Could not resolve the skills root:", err.message);
      // A web app that shares its id with a Store plugin (or whose meta cannot
      // be read to say it does not) keeps the refusal: the plugin cannot be
      // looked for without the config, and the cleanup would drop its record.
      if (!isWebapp || (await installedPluginRef(appId)) !== null) {
        return NextResponse.json({
          ok: false,
          error: "The device's OpenClaw configuration could not be read, so nothing was removed. Try again in a moment.",
          code: err.code,
          retryable: true,
          appId,
        }, { status: 503 });
      }
      skillHalfChecked = false;
    }

    // Whether it is a Store plugin, asked before anything is stopped or
    // removed: a store that cannot be read says nothing about it, and the
    // cleanup below could read it the next moment and drop the only record.
    // Only where there is an OpenClaw to have one.
    const pluginRef = skillRoot ? await installedPluginRef(appId) : null;
    if (pluginRef === undefined) {
      return NextResponse.json({
        ok: false,
        error: "The device's settings could not be read, so nothing was removed. Try again in a moment.",
        code: "config_unreadable",
        retryable: true,
        appId,
      }, { status: 503 });
    }

    // A Store plugin goes through the core first, before a server of the same
    // id is stopped; one that will not go stops the uninstall with nothing
    // else touched, as a server that will not stop does.
    if (pluginRef && await uninstallPlugin(pluginRef)) {
      return NextResponse.json({
        ok: false,
        error: `OpenClaw could not remove the plugin ${pluginRef}, so nothing was removed. Try again in a moment.`,
        code: "plugin_remove_failed",
        retryable: true,
        appId,
      }, { status: 503 });
    }

    // An app with a server of its own (a Store app, or one the agent built,
    // registered with a port in data/webapps/<id>/meta.json) has it STOPPED
    // before any folder goes. Left running, it served on from a deleted folder
    // and held the app's port, and the next install of the same app found the
    // port taken and started nothing. Outside the skill branch: a server app
    // is the same on every edition. A server that will not stop stops the
    // uninstall with nothing else removed, so the owner keeps the entry to
    // retry from — the contract of the two refusals around it.
    let serverStopped = false;
    // The app's own user `.service` units the stop went through: disabled
    // below only if the app's folder is put away (a Store app), never for an
    // app whose project stays.
    let serverUnits: string[] = [];
    const server = await registeredServer(appId);
    if (server) {
      const stop = await stopServerApp(appId, server);
      if (!stop.ok) {
        console.warn(`[uninstall] Could not stop the app's server: ${stop.detail}`);
        return NextResponse.json({
          ok: false,
          error: `The app's server could not be stopped, so ${pluginRef ? `nothing but the plugin ${pluginRef} was removed` : "nothing was removed"}. Try again in a moment. ${stop.detail}`,
          code: "server_stop_failed",
          retryable: true,
          appId,
        }, { status: 503 });
      }
      serverStopped = stop.stopped;
      serverUnits = stop.units ?? [];
    }

    // A ClawBox app installed from the Store is also a project folder in the
    // owner's project folder (src/lib/store-install.ts), and what the app
    // saved is in it. Only a folder that carries the Store's receipt for
    // exactly this id goes — never one of the same name the owner made — and
    // it is not deleted: it is moved to the box's 30-day trash, where an
    // install of the same app finds it. FIRST of everything below, because a
    // folder that will not move must leave the whole app as it was.
    let keptUntil: number | null = null;
    try {
      keptUntil = (await keepStoreInstalledFolder(appId))?.keptUntil ?? null;
    } catch (err) {
      console.warn("[uninstall] Failed to put the app's project folder away:", err instanceof Error ? err.message : err);
      return NextResponse.json({
        ok: false,
        error: `The app's folder with its saved data could not be put away for safe keeping, so ${pluginRef ? `nothing but the plugin ${pluginRef} was removed` : "nothing was deleted"} and the app is still installed.${serverStopped ? " Its server was stopped and starts again when the box restarts." : ""} Check the disk's free space and the project folder, then try again.`,
        code: "project_keep_failed",
        retryable: true,
        appId,
      }, { status: 503 });
    }
    // Its folder is gone: a unit of its own left enabled would start a server
    // from nowhere at the next boot.
    if (keptUntil !== null) await disableUserUnits(serverUnits);

    // What actually happened to the skill half, so the answer can say it.
    //   true  — a skill directory was there and is gone
    //   false — this box has a skills root and nothing of that name was in it
    //   null  — there is no skill half here to report on: the hermes SKU, or a
    //           web app, which never had a skill of its own — UNLESS
    //           `skillHalfChecked` is false above, the one answer where `null`
    //           means "could not look" instead
    // `{ok:true}` alone said the same thing for all three, which is the half of
    // the wrong-directory delete that a guard on its own does not close.
    if (skillRoot) {
      const skillDir = path.resolve(skillRoot, appId);
      if (!skillDir.startsWith(skillRoot + path.sep)) {
        return NextResponse.json({ error: "Invalid appId" }, { status: 400 });
      }
      try {
        // No `force`, so the removal itself answers the question. A `stat`
        // ahead of a forced `rm` answered "could I stat it", not "was it
        // there": an EACCES on the parent or an EIO read as `false`, the one
        // value the MCP tool states out loud as "there was no skill of that
        // name on disk" — over a directory that is there and did not go.
        await fs.rm(skillDir, { recursive: true });
        skillRemoved = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          // `fs.rm` deletes as it WALKS and throws on the first entry it
          // cannot remove, so by here the folder is in an unknown state —
          // possibly part-deleted. The message says that rather than "nothing
          // was removed", which would be the same false report in the other
          // direction. The uninstall stops all the same (beta stopped too,
          // as an opaque 500): the desktop entry is what the owner retries
          // and reports from, and dropping it over a skill still on disk is
          // the failure this route exists to stop making.
          console.warn("[uninstall] Failed to remove the skill directory:", err instanceof Error ? err.message : err);
          // Part of the folder is probably gone, and `SKILL.md` is usually the
          // first casualty — so the gateway's watcher drops the skill on its
          // next scan while `apps/skill-info` keeps serving "installed and
          // enabled" from its cache. Rescan before answering: this is the one
          // path where the owner is actively looking for the truth. (Not on
          // the refusal above — nothing was touched there.)
          refreshSkillsCache();
          return NextResponse.json({
            ok: false,
            error: "The app's skill folder could not be fully removed, so the uninstall was stopped and part of the folder may already be gone. Try again; if it keeps failing, remove the folder from the Terminal.",
            code: "skill_remove_failed",
            retryable: true,
            appId,
          }, { status: 503 });
        }
        skillRemoved = false;
      }
    }

    // Remove the deployed webapp, if this app is one. `webapp_create`,
    // `webapp_update` and `code_project_build` all deploy to
    // data/webapps/<appId>/, and /setup-api/webapps serves straight off that
    // directory — so an uninstall that only dropped the preference left the
    // page live at /setup-api/webapps?app=<appId> for anyone who still had the
    // URL, while the desktop said the app was gone. code_project_delete's own
    // guidance ("any copy already installed on the desktop stays until it is
    // removed with app_uninstall") promises this removal.
    const webappRoot = path.resolve(WEBAPPS_DIR);
    const webappDir = path.resolve(webappRoot, appId);
    if (!webappDir.startsWith(webappRoot + path.sep)) {
      return NextResponse.json({ error: "Invalid appId" }, { status: 400 });
    }
    // Without `force`, so the removal itself says whether there was a webapp
    // here — the fact the report below needs. Every other failure still throws,
    // exactly as it did with `force`, which only ever swallowed ENOENT.
    // An app that is going must not stay on the internet: its public link
    // (TASK-1478) is disabled first, and the folder is removed under the same
    // lock link creation takes, so no link can appear in between. When the
    // link list cannot be read or rewritten the uninstall fails here with the
    // folder still in place: removing it would leave the link stored, live
    // again for whatever is next deployed under the same id.
    let webappRemoved = false;
    await disablePublicLink(appId, "app_uninstalled", async () => {
      try {
        await fs.rm(webappDir, { recursive: true });
        webappRemoved = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      }
    });

    // `false` is "this box has a skills root and nothing of that name was in
    // it", and `mcp/tools/desktop.ts` says that out loud: "there was no skill
    // of that name on disk". Over a WEB APP that is an absence report about
    // something that never existed, which a small model relays as a partial
    // failure — so a web app answers `null`, "no skill half to report on",
    // whichever way it was recognised: its `installed_meta.webappUrl`, or the
    // deployed directory this uninstall just removed (the meta can be missing,
    // or unreadable for a moment, and `isRegisteredWebapp` is deliberately
    // cautious there).
    if (skillRemoved === false && (isWebapp || webappRemoved || pluginRef)) skillRemoved = null;

    // Remove the cached icon, through the one function that says where an app's
    // icon lives (webapp-icon.ts) rather than a third spelling of
    // `<DATA_DIR>/icons/<id>.png` — the install and icon routes each had their
    // own, and the hardcoded ~/clawbox/data/icons that preceded them diverged
    // whenever CLAWBOX_ROOT != $HOME/clawbox, orphaning the PNG on disk.
    await fs.rm(iconPath, { force: true }).catch(() => {});

    // The skill's `skills.entries.<id>` in openclaw.json goes too, or a later
    // install under the same id silently inherits `enabled: false`. Best
    // effort, like the icon: the files are already gone. Same condition as the
    // directory above, and for the same reason it is not the WEBAPP condition:
    // an id that is both keeps its entry otherwise. Not because the call would
    // write anything on a box with no config (it returns early on a missing
    // entry, before `writeConfig` is reached), but because on the hermes SKU
    // there is no OpenClaw configuration for this route to own, and a leftover
    // ~/.openclaw/openclaw.json on that SKU is not ours to rewrite.
    if (skillRoot) {
      await clearSkillEntry(appId).catch((err) => {
        console.warn("[uninstall] Failed to clear the skill's openclaw.json entry:", err instanceof Error ? err.message : err);
      });
    }

    // Keep the desktop's `installed_apps` and `installed_meta` preferences
    // in sync — same reason as the install route: MCP / CLI uninstalls would
    // otherwise leave stale entries in the Store's Installed tab and a
    // phantom desktop icon until the next page mount. These routes are the
    // only writers of the two keys; the desktop reads them.
    try {
      const all = await configGetAll();
      const currentApps = all["pref:installed_apps"];
      const currentMeta = all["pref:installed_meta"];
      const updates: Record<string, unknown> = {};

      if (Array.isArray(currentApps)) {
        const next = (currentApps as string[]).filter((id) => id !== appId);
        if (next.length !== currentApps.length) {
          updates["pref:installed_apps"] = next;
        }
      }
      if (currentMeta && typeof currentMeta === "object" && appId in (currentMeta as Record<string, unknown>)) {
        const metaMap = { ...(currentMeta as Record<string, unknown>) };
        delete metaMap[appId];
        updates["pref:installed_meta"] = metaMap;
      }
      // setPreferences applies the preference rules — this does not go through
      // POST /setup-api/preferences, and removing one entry writes the rest of
      // the collection back out with it.
      await setPreferences(updates);
      // The window's saved form values. A delete, not a preference write, so
      // it goes straight to the store — `setMany` is where `undefined` means
      // "remove this key" (src/lib/config-store.ts). `setPreferences` would in
      // fact pass it through (`sanitizePreferenceWrites` has no undefined skip
      // and `validatePreference` accepts one), but nothing says so at that
      // door, and a delete routed through the preference RULES is a delete one
      // future rule can silently turn into a no-op.
      const settingsKey = `pref:app_${appId}_settings`;
      if (settingsKey in all) await configSetMany({ [settingsKey]: undefined });
    } catch (err) {
      console.warn("[uninstall] Failed to update installed_apps/meta preferences:", err instanceof Error ? err.message : err);
    }

    // The picture the owner had drawn for this icon ("Change icon"). After the
    // list above on purpose: a drawing that finishes during the uninstall looks
    // at that list again once it has written, and takes its picture back.
    await fs.rm(customIconPath(`installed-${appId}`), { force: true }).catch(() => {});

    // What the installed-app window kept in KV for this app: the form draft,
    // the enabled flag it used to mirror, and the window size. Left behind,
    // the flag made a reinstalled skill open as "Disabled".
    for (const key of [
      `clawbox-app-settings-${appId}`,
      `clawbox-skill-enabled-${appId}`,
      `clawbox-winsize-installed-${appId}`,
    ]) {
      try {
        kvDelete(key);
      } catch (err) {
        console.warn(`[uninstall] Failed to drop KV key ${key}:`, err instanceof Error ? err.message : err);
      }
    }

    // No gateway bounce: removing the skill directory is a change under a
    // watched skill root, so the agent drops the skill on its next turn. The
    // skill-info cache rescans behind this reply.
    refreshSkillsCache();
    // A failed start of the app is not news once the app is gone
    // (src/lib/app-start-failure.ts). Here, once nothing above can refuse:
    // an uninstall stopped part-way leaves the app, and its window keeps
    // saying why it is not running.
    await clearAppStartFailure(appId);
    // The field is present only when it is false, so an older MCP or desktop
    // reading `undefined` degrades to exactly today's answer.
    return NextResponse.json({
      ok: true,
      appId,
      skillRemoved,
      ...(skillHalfChecked ? {} : { skillHalfChecked: false }),
      ...(keptUntil !== null ? { projectRemoved: true, keptUntil } : {}),
      ...(serverStopped ? { serverStopped: true } : {}),
    });
  } catch (err) {
    console.error("[uninstall] Uninstall failed:", err instanceof Error ? err.message : err);
    // The same failure contract the two refusals above carry, and the same
    // rule: say what is true. Everything after the skill removal can still
    // throw — an EACCES under data/webapps, say — and by then the skill folder
    // may already be gone, so an opaque "Uninstall failed" hides the one fact
    // that decides what to do next. Retryable because the rest of the cleanup
    // is idempotent: a second attempt removes what is left.
    return NextResponse.json({
      ok: false,
      error: skillRemoved === true
        ? "The uninstall failed after the app's skill folder had already been removed, so the app is only partly gone. Try again."
        : "The uninstall failed. Try again in a moment.",
      code: "uninstall_failed",
      retryable: true,
      skillRemoved,
    }, { status: 500 });
  }
}
