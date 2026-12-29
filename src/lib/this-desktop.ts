/**
 * Which desktop this page is, and its word to the box on where a conversation
 * goes on (TASK-4107): "open the Map" moves the desktop it was asked on, also
 * when another one was touched since. The box's half is `spokenOn` in
 * src/lib/desktop-line.ts.
 */

export const DESKTOP_LINE_URL = "/setup-api/desktop/line";

let desk: string | null = null;

/** The id this page's desktop goes by (`useDesktopLine`); null on a page that is none, such as the chat on a page of its own. */
export const thisDesktop = (): string | null => desk;
export function setThisDesktop(id: string | null): void {
  desk = id;
}

/** A turn is about to be sent in `conversation` from this page, or it is spoken in a call here. */
export function saySpokenHere(conversation: string): void {
  if (!conversation || typeof window === "undefined") return;
  void Promise.resolve(fetch(DESKTOP_LINE_URL, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ desk, spoke: conversation }),
  })).catch(() => { /* the desktop used last is asked then */ });
}
