/**
 * System Update is one page: Settings → Updates. Its own icon, its links and
 * `/app/system_update` stay, and all of them open that page (TASK-3907).
 */
export const UPDATES_APP_ID = "system_update";
/** What Settings calls the page. */
export const UPDATES_SECTION = "update";

/**
 * Windows saved before that: a System Update window comes back as the Settings
 * window on that page, in the same place, unless Settings was open as well,
 * which then takes its turn on the page. `opened` says that it has to be told.
 */
export function updatesIntoSettings<W extends { appId: string }>(windows: readonly W[]): { windows: W[]; opened: boolean } {
  if (!windows.some((win) => win.appId === UPDATES_APP_ID)) return { windows: [...windows], opened: false };
  let settings = windows.some((win) => win.appId === "settings");
  const next: W[] = [];
  for (const win of windows) {
    if (win.appId !== UPDATES_APP_ID) next.push(win);
    else if (!settings) { settings = true; next.push({ ...win, appId: "settings" }); }
  }
  return { windows: next, opened: true };
}
