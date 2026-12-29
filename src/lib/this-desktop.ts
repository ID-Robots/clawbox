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

/** A turn waits this long at most for the box to have heard where it is sent from. */
const HEARD_WAIT_MS = 1_000;
let before: Promise<unknown> = Promise.resolve();

/**
 * A turn is about to be sent in `conversation` from this page, or it is spoken
 * in a call here. A turn goes out after this has resolved: its commands would
 * else overtake the word and move the desktop written on before. Resolves in
 * the order it was called, and also when the box did not hear it.
 */
export function saySpokenHere(conversation: string): Promise<void> {
  if (!conversation || typeof window === "undefined") return Promise.resolve();
  const heard = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, HEARD_WAIT_MS);
    void Promise.resolve(fetch(DESKTOP_LINE_URL, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ desk, spoke: conversation }),
    })).catch(() => {}).then(() => { clearTimeout(timer); resolve(); });
  });
  const turn = Promise.all([before, heard]).then(() => {});
  before = turn;
  return turn;
}
