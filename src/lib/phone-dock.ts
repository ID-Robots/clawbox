/**
 * The phone's dock (TASK-4193): four app icons under the home pages of a phone
 * held upright, the way an iPhone's or an Android's are. Landscape, a tablet
 * and the desktop have no dock.
 *
 * The dock is four PLACES, kept in the box's preferences as four app ids (the
 * ids windows open with, "" for a place left empty) — each person's own on
 * every box, and apart from the desktop shelf's pins (`pinned_apps`). Nothing
 * saved is the default four. A place whose app is not on this person's home
 * pages — uninstalled, or not theirs to open — draws nothing and keeps its
 * room, so the others do not move; the next app added takes it.
 *
 * Every rule here is pure; page.tsx keeps the state and ChromeShelf draws.
 */

/** Places in the dock. */
export const PHONE_DOCK_PLACES = 4;
/** The preference the dock is kept in, each person's own (the preferences route). */
export const PHONE_DOCK_PREF = "ui_phone_dock";
/** Chat, Settings, Files, Store — ids of src/lib/desktop-apps.ts. */
export const DEFAULT_PHONE_DOCK: readonly string[] = ["clawbox", "settings", "files", "store"];

/** The dock's outer height: the icons' row and the thin row under it. */
export const PHONE_DOCK_PX = 116;
/** Clear under the dock and at its sides, where the phone has no safe area of its own. */
export const PHONE_DOCK_GAP_PX = 8;
/** Where the dock's bottom edge stands: over the phone's own home indicator, or the gap. */
export const PHONE_DOCK_BOTTOM = `max(${PHONE_DOCK_GAP_PX}px, env(safe-area-inset-bottom))`;

/** The saved dock as four places, or null for anything that is not one (nothing saved: the default). */
export function readPhoneDock(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const places = value.slice(0, PHONE_DOCK_PLACES).map((id) => (typeof id === "string" ? id : ""));
  while (places.length < PHONE_DOCK_PLACES) places.push("");
  // One app, one place.
  return places.map((id, i) => (places.indexOf(id) === i ? id : ""));
}

/**
 * The app each place draws, null for an empty one. `onHome` is every app on
 * this person's home pages. The Store's place is Hermes Skills' on a Hermes
 * box, where that is the store, as in the desktop's own menu.
 */
export function phoneDockApps(dock: readonly string[], onHome: readonly string[]): (string | null)[] {
  return dock.map((id) => {
    if (id && onHome.includes(id)) return id;
    if (id === "store" && onHome.includes("hermes-skills") && !dock.includes("hermes-skills")) return "hermes-skills";
    return null;
  });
}

/** The dock with `appId` in its first empty place — or null when all four are taken. */
export function addToPhoneDock(dock: readonly string[], onHome: readonly string[], appId: string): string[] | null {
  const drawn = phoneDockApps(dock, onHome);
  if (drawn.includes(appId)) return [...dock];
  const free = drawn.indexOf(null);
  if (free < 0) return null;
  // An app kept for a place that draws nothing gives up any other place it had.
  return dock.map((id, i) => (i === free ? appId : id === appId ? "" : id));
}

/**
 * The dock with the place that draws `appId` left empty. Hermes Skills takes a
 * Store that draws nothing beside it along, or the Store's place would draw it
 * again at once.
 */
export function removeFromPhoneDock(dock: readonly string[], onHome: readonly string[], appId: string): string[] {
  const drawn = phoneDockApps(dock, onHome);
  return dock.map((id, i) => (drawn[i] === appId || (appId === "hermes-skills" && id === "store" && drawn[i] === null) ? "" : id));
}
