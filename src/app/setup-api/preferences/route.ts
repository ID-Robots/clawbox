import { NextResponse } from "next/server";
import * as config from "@/lib/config-store";
import { CODING_SKILLS_FLAG_PREF } from "@/lib/coding-skills";
import { getActiveHarness } from "@/lib/harness";
import {
  PREFERENCE_KEY_PREFIX,
  safePreferenceKey,
  currentPreferenceValue,
  sanitizePreferences,
  validatePreference,
} from "@/lib/preference-schema";
import {
  DEFERRED_LANGUAGE_KEY,
  personaFilesFor,
  personaWritesAllowed,
  writeLanguagePersona,
} from "@/lib/language-persona";
import { logSafe } from "@/lib/log-safe";
import { LOGIN_WALLPAPER_KEY } from "@/lib/login-screen";
import { PHONE_DOCK_PREF } from "@/lib/phone-dock";
import { requireSession, sessionIdentity } from "@/lib/route-auth";
import { isSameOriginRequest } from "@/lib/same-origin";
import { UI_LANGUAGE_READ } from "@/lib/ui-language-read";
import { languageFor, setUserLanguage } from "@/lib/user-language";
import { readOrgMode } from "@/lib/org-mode-server";
import { MAX_USER_PREFERENCES, setUserPreferences, userPreferencesFor } from "@/lib/user-preferences";

export const dynamic = "force-dynamic";

// The keys a caller with NO session may read: the ones UI_LANGUAGE_READ names
// — the box's UI language, nothing else. /login sits inside the same
// I18nProvider as the desktop and asks for the language before anyone has
// signed in, so the page can greet the owner in it (UI sweep 2026-09-07,
// shell-5). The middleware admits exactly that query, built from the same
// object; this is the route's own half of the cut, so a request that reached
// the handler by another door — a matcher gap, a rewrite — is still told
// nothing but the language. The owner's name, the wallpaper and the installed
// apps stay behind the session.
const ANONYMOUS_READABLE_KEYS: ReadonlySet<string> = new Set<string>(UI_LANGUAGE_READ.keys);

function isAnonymousReadable(allParam: string | null, keysParam: string | null): boolean {
  if (allParam || keysParam === null) return false;
  return keysParam.split(",").every((key) => ANONYMOUS_READABLE_KEYS.has(key));
}

// Allowed preference keys (prefix-based whitelist)
const ALLOWED_PREFIXES = ["wp_", "desktop_", "ui_", "app_", "installed_", "icon_", "pinned_", "hidden_"];

/** Does this door own that name at all? The prefix, and only the prefix. */
function isAllowed(key: string) {
  return ALLOWED_PREFIXES.some((p) => key.startsWith(p));
}

/**
 * The name this route will READ under, or null.
 *
 * Two rules, and the second is why this returns a STRING rather than a boolean.
 * The prefix says which names this door owns; `safePreferenceKey` rebuilds the
 * name out of a bounded alphabet, so the value that reaches `result[…]` below
 * is made of those characters rather than being the caller's own string. The
 * prefix test alone left everything after `ui_` free — any length, any
 * character — and both of this route's writes were on the caller's side of
 * that gap (CodeQL js/remote-property-injection #300 and #301).
 *
 * The READ filters, as it always has for a name with the wrong prefix: a query
 * that names something unreadable is answered with what IS readable rather
 * than refused. The write does not — see the POST handler.
 */
function readableKey(key: string): string | null {
  if (!isAllowed(key)) return null;
  return safePreferenceKey(key);
}

// The prefix whose WRITES need the person, not the agent. `installed_apps` and
// `installed_meta` are the desktop's list of apps and, per entry, where each
// one opens and how: `webappUrl` is what a click navigates to and
// `launch: "window"` makes that navigation a top-level `window.open`. The
// middleware admits the MCP bearer to this route like any other, and the
// bearer is a file anything running as the box's user can read — a
// prompt-injected turn or a delegated coding run — so with only the shape
// check a bearer holder could plant an entry that opens its own page as a
// first-class document. install/uninstall and webapp-registry.ts are the
// contracted writers of these keys and write the store directly; the one
// legitimate caller through THIS route is a browser with the owner's cookie.
// The read side keeps serving the prefix: `ui_list_apps` and the desktop both
// read it, and reading is not the door.
const OWNER_ONLY_WRITE_PREFIX = "installed_";

// And the one switch whose writes need the owner: the Coding Agent skills
// experiment (src/lib/coding-skills.ts). Which skills a run gets is the
// owner's alone (coding-agent/enable refuses the bearer), so whether runs get
// any is too — the bearer, or another person here, could otherwise switch it back on after the owner
// switched it off. The owner's switch is in System Update.
const OWNER_ONLY_WRITE_KEY = CODING_SKILLS_FLAG_PREF;

// Most keys one read may name, so the work and the response a request can ask
// for do not follow the length of its query string.
//
// The largest caller is the `preferences_get` MCP tool, which sends its whole
// readable-prefs allowlist in one request — 9 keys today (READABLE_PREFS in
// mcp/tools/system.ts). The in-app callers ask for one (SettingsApp, i18n,
// mascot-client) or use `all=1`. Headroom is deliberate: if that allowlist ever
// grows past this cap the tool starts getting a 400, so raise this with it.
const MAX_KEYS_PER_READ = 32;

// Most names one WRITE may carry. The same number as the read, and for the
// same reason: the work a request costs must not follow the size of its body.
//
// The read's cap is the one to match rather than a tighter one of its own —
// the two doors take the same names, so a body this route accepts should be
// one a single `keys=` query could ask back. The widest legitimate write is
// the desktop's appearance bundle — five names (`wp_fit`, `wp_bg_color`,
// `wp_opacity`, `wp_id`, `wp_live`, page.tsx); every other writer on both pages sends one
// or two, and the MCP `preferences_set` tool sends exactly one. Headroom is
// deliberate, exactly as on the read: a legitimate caller that grows past this
// starts getting a 400, so raise this with it.
const MAX_KEYS_PER_WRITE = 32;

// Most `pref:*` names the store may hold, whatever order they were written in.
//
// The per-request cap bounds one body; this bounds the FILE. Without it a
// caller with a bearer could spend 200 legal requests to reach the same place
// one illegal request of 5000 keys would have — and `config.get()` re-reads
// and re-parses config.json synchronously on every call, so a file grown that
// way takes the desktop, Settings and the setup wizard down with it until
// someone SSHes in. The middleware admits the MCP bearer to this route, and
// the bearer is a file anything running as the box's user can read, including
// a prompt-injected agent turn — see OWNER_ONLY_WRITE_PREFIX above for the
// same threat model.
//
// 500 is the KV route's MAX_ENTRIES (src/app/setup-api/kv/route.ts), which
// bounds data/kv.json for exactly this reason. A box in the field holds a few
// dozen: the desktop's own state plus one `app_<id>_settings` per installed
// app. The cap is on NEW names — a store already at it can still be written
// to, or the wallpaper would stop changing on the box that hit it.
const MAX_STORED_PREFERENCES = 500;

// The one name whose answer depends on WHO asks. `pref:ui_language` is the box
// default — the owner's pick, the persona's language and what /login renders —
// and a signed-in ClawBox user other than the owner reads and writes a language
// of their own instead (src/lib/user-language.ts).
const LANGUAGE_KEY = "ui_language";

// And the ones whose answer is the asker's alone, each person's own on every
// box: how the screen reads, dark or light (src/lib/theme.ts), and the apps in
// their phone's dock (src/lib/phone-dock.ts). One who never picked gets no
// answer, which is the default, never the owner's pick.
const PERSONAL_KEYS: readonly string[] = ["ui_theme", PHONE_DOCK_PREF];

/**
 * Put the asker's own language in place of the box default in an answer about
 * to go out, when the request asked for it (`asked`: named in `keys`, or
 * `all=1` — which must serve a user's pick even on a box with no default set).
 * A user with no pick of their own, the owner and a caller that is no person
 * (the agent's bearer, /login before anyone signs in) keep the box default; a
 * value the store holds that is not a locale we ship is left for
 * `sanitizePreferences` to drop, exactly as before.
 */
async function answerLanguageFor(
  req: Request,
  asked: boolean,
  result: Record<string, unknown>,
  store: Record<string, unknown>,
): Promise<void> {
  if (!asked) return;
  const who = await sessionIdentity(req);
  if (!who || who.isOwner) return;
  const lang = languageFor(who, store);
  if (lang) result[LANGUAGE_KEY] = lang;
}

/** Put the asker's own `PERSONAL_KEYS` in place of the owner's (`asked`: which of them the request named). */
async function answerPersonalFor(
  req: Request,
  asked: readonly string[],
  result: Record<string, unknown>,
  store: Record<string, unknown>,
): Promise<void> {
  if (asked.length === 0) return;
  const who = await sessionIdentity(req);
  if (!who || who.isOwner) return;
  const own = userPreferencesFor(who.username, store);
  for (const key of asked) result[key] = own[key];
}

/**
 * The member of staff asking, on an organisation box (src/lib/org-mode.ts) —
 * whose preferences are their own (src/lib/user-preferences.ts) — or null for
 * the owner, the agent's bearer, nobody, and every user on a home box. The
 * switch first, so a home box's writes pay for no cookie verification.
 */
async function orgMemberOf(req: Request): Promise<string | null> {
  if (!(await readOrgMode())) return null;
  const who = await sessionIdentity(req);
  return who && !who.isOwner ? who.username : null;
}

/**
 * Lay a member of staff's own values over the box's in an answer about to go
 * out: the names they asked for (`keys`), or every one of theirs (`null`, an
 * `all=1` read).
 */
function answerOwnPreferences(
  member: string | null,
  keys: readonly string[] | null,
  result: Record<string, unknown>,
  store: Record<string, unknown>,
): void {
  if (member === null) return;
  const own = userPreferencesFor(member, store);
  for (const [key, value] of Object.entries(own)) {
    if (keys === null || keys.includes(key)) result[key] = value;
  }
}

/** The answer differs by cookie, so no cache may hand one person's to another. */
function preferencesJson(body: Record<string, unknown>): NextResponse {
  return NextResponse.json(body, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
}

// GET /setup-api/preferences?keys=wp_opacity,wp_bg_color
// GET /setup-api/preferences?all=1  (returns all pref:* keys)
//
// Values are run through the same rules the write path enforces. A value
// stored before those rules existed is DROPPED rather than served: this
// endpoint feeds the agent-callable `preferences_get` tool, so anything the
// store still holds from an older, unvalidated write must not reach a caller.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const allParam = url.searchParams.get("all");
  const keysParam = url.searchParams.get("keys");

  // Asked only for a read wider than the language, so the one request /login
  // makes never pays for a cookie verification; `requireSession` mirrors the
  // middleware's own order (bearer, cookie, test mode), so the MCP tool's
  // `preferences_get` and the e2e harness keep the door they have. Every
  // signed-in ClawBox user reads them: they get the owner's desktop.
  if (!isAnonymousReadable(allParam, keysParam)) {
    const denied = await requireSession(req);
    if (denied) return denied;
  }

  if (allParam) {
    // Return all preferences
    const allConfig = await config.getAll();
    // Null-prototype accumulator: the names come from outside this function, so
    // an assignment here should always define an own property and never reach
    // an inherited one such as `__proto__`. Same below, and in
    // sanitizePreferences, which is where these objects end up.
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, value] of Object.entries(allConfig)) {
      if (key.startsWith(PREFERENCE_KEY_PREFIX)) {
        result[key.slice(PREFERENCE_KEY_PREFIX.length)] = value;
      }
    }
    answerOwnPreferences(await orgMemberOf(req), null, result, allConfig);
    await answerLanguageFor(req, true, result, allConfig);
    await answerPersonalFor(req, PERSONAL_KEYS, result, allConfig);
    return preferencesJson(sanitizePreferences(result));
  }

  if (!keysParam) {
    return NextResponse.json({ error: "keys or all param required" }, { status: 400 });
  }
  // Counted before the allowlist filter, so the bound is on what the request
  // names rather than on what survives it.
  const named = keysParam.split(",");
  if (named.length > MAX_KEYS_PER_READ) {
    return NextResponse.json(
      { error: `at most ${MAX_KEYS_PER_READ} keys per request` },
      { status: 400 },
    );
  }
  const keys = named.map(readableKey).filter((key): key is string => key !== null);
  // One read of the store rather than one per key: config.get() re-reads and
  // re-parses the whole file synchronously on every call, so the work of a
  // request would otherwise follow the length of its `keys` parameter.
  const allConfig = await config.getAll();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    result[key] = allConfig[`${PREFERENCE_KEY_PREFIX}${key}`];
  }
  // The read /login and the desktop both make (UI_LANGUAGE_READ) lands here
  // too: with no cookie it is the box default, with a user's cookie it is
  // theirs, so each signed-in person's desktop renders in their own language.
  // Not for the anonymous language read: nobody is asking.
  if (!isAnonymousReadable(allParam, keysParam)) answerOwnPreferences(await orgMemberOf(req), keys, result, allConfig);
  await answerLanguageFor(req, keys.includes(LANGUAGE_KEY), result, allConfig);
  await answerPersonalFor(req, PERSONAL_KEYS.filter((key) => keys.includes(key)), result, allConfig);
  return preferencesJson(sanitizePreferences(result));
}

// POST /setup-api/preferences  { wp_opacity: 80, wp_bg_color: "#111" }
//
// Every name and every value is validated before it is stored. The request is
// rejected whole rather than partially applied — a caller that sent an
// impossible name or an impossible value should learn that, not have the rest
// of its bundle silently land. A name this door does not own at all (the wrong
// prefix) is a different thing and is still skipped: the caller was not asking
// this route to store it.
export async function POST(req: Request) {
  try {
    const body = await req.json();
    // Refused WHOLE, with a code, rather than the key silently dropped: a
    // caller that lands here without a cookie is off-contract and should
    // learn why, and a partial write would leave it believing the entry took.
    // Asked only when the body names such a key, so the ordinary desktop
    // write (wallpaper, window state) never pays for a cookie verification.
    //
    // Loaded here rather than imported at the top, unlike the sibling routes
    // that use the same helper (email/pending, coding-agent/enable): a static
    // import would pull auth.ts into this module's load, and auth.ts builds
    // its secret path from config-store's DATA_DIR at import time. The
    // language suite for this route (src/tests/routes/preferences-language.test.ts)
    // mocks @/lib/config-store with the four functions it uses and no
    // DATA_DIR, so the static chain broke that suite at import. Deferring the
    // load to the one branch that needs it keeps the module's imports what
    // that suite expects; it is not a per-request saving — a module import is
    // paid once per process either way.
    const writesInstalled = Object.keys(body).some((key) => key.startsWith(OWNER_ONLY_WRITE_PREFIX));
    // On an organisation box a member of staff writes only their own
    // preferences (src/lib/user-preferences.ts) and has no installed apps.
    const member = await orgMemberOf(req);
    if (member !== null && writesInstalled) {
      return NextResponse.json(
        { error: "Only the box owner can change the installed apps", code: "owner_only" },
        { status: 403 },
      );
    }
    if (writesInstalled && !(await (await import("@/lib/owner-session")).hasPersonSession(req))) {
      return NextResponse.json(
        { error: "Installed apps can only be changed from a signed-in person's own session", code: "owner_only" },
        { status: 403 },
      );
    }
    if (Object.prototype.hasOwnProperty.call(body, OWNER_ONLY_WRITE_KEY) && !(isSameOriginRequest(req) && await (await import("@/lib/owner-session")).hasOwnerSession(req))) {
      return NextResponse.json(
        { error: "Coding Agent skills can only be switched on or off from the owner's own session", code: "owner_only" },
        { status: 403 },
      );
    }
    // Counted before the loop and on what the body NAMES rather than on what
    // survives the prefix filter, the same way the read counts what the query
    // names: the bound is on the work one request may ask for.
    if (Object.keys(body).length > MAX_KEYS_PER_WRITE) {
      return NextResponse.json(
        { error: `at most ${MAX_KEYS_PER_WRITE} keys per request` },
        { status: 400 },
      );
    }
    // Whose language a `ui_language` in this body is. A signed-in ClawBox user
    // other than the owner picks their OWN: it is kept apart from the box
    // default and never reaches the persona below, which every chat and every
    // cron run reads. The owner's cookie, and every caller that is no person —
    // the agent's bearer, the setup wizard before a password exists, the e2e
    // harness — set the box default exactly as before. Asked only when the
    // body names the key, so the desktop's other writes pay for no cookie check.
    // Their `PERSONAL_KEYS` are their own the same way, kept with their preferences.
    const picks = [LANGUAGE_KEY, ...PERSONAL_KEYS].some((key) => Object.prototype.hasOwnProperty.call(body, key));
    const picker = member === null && picks ? await sessionIdentity(req) : null;
    const pickerUsername = member ?? (picker && !picker.isOwner ? picker.username : null);
    let userLanguage: unknown;
    const personal: Record<string, unknown> = Object.create(null);
    // Null-prototype accumulator, like every other one that takes a name from
    // outside: the key written below is `pref:` + a rebuilt name, so it cannot
    // be `__proto__` today, but a later change that drops the prefix or adds a
    // second assignment here must not be the one that discovers this.
    const entries: Record<string, unknown> = Object.create(null);
    for (const [key, sent] of Object.entries(body)) {
      // A name with the wrong prefix is not this door's to write and is
      // skipped, as it always has been. A name WITH the prefix but spelled
      // impossibly is this door's and is refused, like an impossible value:
      // the caller meant a preference, so it should learn that the write did
      // not land rather than read `ok: true` over it — InstalledAppSettings
      // branches on this response (`preferencesRes.ok`), which is exactly how
      // a dropped write would have been rendered as "Saved". The desktop's
      // other writer, `usePreferenceWriter` in page.tsx, still discards the
      // response entirely (`.catch(() => {})`), so for THAT caller this 400 is
      // only a truthful answer, not yet a visible one.
      if (!isAllowed(key)) continue;
      const safeKey = safePreferenceKey(key);
      if (!safeKey) {
        // The name is NOT quoted back: it is caller-supplied, and this body is
        // both returned and logged.
        console.error("[preferences] Rejected write: name outside the preference alphabet");
        return NextResponse.json(
          { error: "preference name is not one this box stores" },
          { status: 400 },
        );
      }
      const value = currentPreferenceValue(safeKey, sent);
      const check = validatePreference(safeKey, value);
      if (!check.ok) {
        // The reason is built from the rejected key. That key is now bounded
        // and alphabet-only (`safePreferenceKey` above), so `logSafe` is the
        // second rule rather than the only one — kept because this line must
        // stay safe whatever the reason is built from next.
        console.error(`[preferences] Rejected write: ${logSafe(check.reason ?? "")}`);
        return NextResponse.json({ error: check.reason ?? "Invalid preference value" }, { status: 400 });
      }
      // Validated like every other name, so a user's pick is refused for the
      // same reasons the owner's is; stored after the bundle passes as a whole.
      if (pickerUsername !== null && safeKey === LANGUAGE_KEY) {
        userLanguage = value;
        continue;
      }
      if (member === null && pickerUsername !== null && PERSONAL_KEYS.includes(safeKey)) {
        personal[safeKey] = value;
        continue;
      }
      entries[`${PREFERENCE_KEY_PREFIX}${safeKey}`] = value;
    }
    if (member !== null) {
      // A member of staff's own map, never the box's `pref:` names.
      const own: Record<string, unknown> = Object.create(null);
      for (const [key, value] of Object.entries(entries)) own[key.slice(PREFERENCE_KEY_PREFIX.length)] = value;
      if (Object.keys(own).length > 0 && (await setUserPreferences(member, own)) === "full") {
        console.error("[preferences] Rejected write: the user already holds the most preferences they may");
        return NextResponse.json(
          { error: `each user stores at most ${MAX_USER_PREFERENCES} preferences` },
          { status: 400 },
        );
      }
    } else if (Object.keys(entries).length > 0 || Object.keys(personal).length > 0) {
      // One read of the store before the write, and only for a body that
      // actually stores something: `setMany` is about to read the same file
      // anyway (read-modify-rewrite), so this costs one extra parse on the
      // debounced write path and nothing at all on a body this door owns no
      // name in. Every limit is asked of it before anything is stored, and
      // nothing is waited for between that and the write.
      const stored = await config.getAll();
      const held = new Set(
        Object.keys(stored).filter((key) => key.startsWith(PREFERENCE_KEY_PREFIX)),
      );
      const names = Object.keys(entries);
      if (names.length > 0 && held.size + names.filter((key) => !held.has(key)).length > MAX_STORED_PREFERENCES) {
        console.error("[preferences] Rejected write: the store already holds the most preferences it may");
        return NextResponse.json(
          { error: `this box stores at most ${MAX_STORED_PREFERENCES} preferences` },
          { status: 400 },
        );
      }
      const own = pickerUsername !== null && Object.keys(personal).length > 0 ? userPreferencesFor(pickerUsername, stored) : {};
      if (Object.keys(own).length + Object.keys(personal).filter((key) => !(key in own)).length > MAX_USER_PREFERENCES) {
        console.error("[preferences] Rejected write: the user already holds the most preferences they may");
        return NextResponse.json({ error: `each user stores at most ${MAX_USER_PREFERENCES} preferences` }, { status: 400 });
      }
      if (names.length > 0) await config.setMany(entries);
      // The sign-in screen shows the owner's wallpaper (TASK-4249), so it follows the owner's own change and nobody else's.
      // `picked: false` is the number the desktop has after an uploaded picture was removed, which the page tells
      // /setup-api/login-screen itself. Who it is, is asked only while it is shown there.
      if (body.picked !== false && names.some((key) => key.startsWith(`${PREFERENCE_KEY_PREFIX}wp_`)) && (await config.get(LOGIN_WALLPAPER_KEY)) && (await sessionIdentity(req))?.isOwner) {
        // A desktop loaded before 4.6.1 writes back what it found, perhaps somebody else's pick: the whole look in one body, and
        // the live one. Of those only what differs was chosen. A setting on its own, or a live one sent as `picked`, always was.
        const wroteBack = body.picked !== true && (names.length > 1 || `${PREFERENCE_KEY_PREFIX}wp_live` in entries);
        const chosen = wroteBack ? Object.fromEntries(Object.entries(entries).filter(([key, value]) => String(value) !== String(stored[key]))) : entries;
        await (await import("@/lib/login-wallpaper")).followOwnersWallpaper(chosen);
      }
    }
    if (pickerUsername !== null) {
      // Their own language and nothing else: not the box default, not the
      // persona, not the deferral flag. Their chat carries it per turn instead
      // (src/lib/user-language.ts).
      if (userLanguage !== undefined) await setUserLanguage(pickerUsername, userLanguage);
      if (Object.keys(personal).length > 0) await setUserPreferences(pickerUsername, personal);
      return NextResponse.json({ ok: true });
    }
    // When the BOX DEFAULT changes, update the persona files of the harness
    // that is actually running — only then: a user's own pick returned above.
    // Validation above already constrained ui_language to a locale we ship, so
    // nothing free-form reaches the agent's system prompt.
    //
    // The write is skipped while OpenClaw's first-conversation ritual is
    // pending or has never started: creating USER.md in a brand-new workspace
    // is what tells OpenClaw the agent is already configured, and the setup
    // wizard's language picker fires this route minutes before the owner's
    // first hello. The preference is stored either way, so a language chosen
    // in the wizard is not lost, only deferred past the introduction.
    //
    // A deferral is RECORDED rather than merely skipped, because "deferred"
    // needs a due date. Nothing restarts the gateway when the introduction
    // ends, so the ExecStartPre that re-applies the pick could sit unrun for
    // as long as the box stayed up — the desktop in Bulgarian and the agent's
    // persona carrying no language directive at all. The flag is what the
    // five-minute portal heartbeat drains, through
    // applyDeferredLanguagePersona(); see src/lib/language-persona.ts.
    //
    // The guard sits here rather than inside writeLanguagePersona because this
    // route is the single door: the desktop, the setup wizard and the agent's
    // own `preferences_set` tool all arrive through it, so closing it here
    // also stops the agent from suppressing its own ritual mid-conversation.
    if (typeof body.ui_language === "string" && body.ui_language) {
      const harness = await getActiveHarness();
      const allowed = await personaWritesAllowed(harness);
      if (allowed) await writeLanguagePersona(body.ui_language, personaFilesFor(harness));
      // Cleared on the way through as well as set: a pick that landed in the
      // persona owes nothing, and a stale flag would cost one pointless
      // rewrite of the agent's own files on the next tick.
      await config.set(DEFERRED_LANGUAGE_KEY, !allowed);
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[preferences] Invalid request:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }
}
