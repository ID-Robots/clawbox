/**
 * Whether the new look (TASK-3907) is on, for what is coloured from code and
 * not from a stylesheet: the window's frame, the terminal's ground. Only while
 * `<html data-desk-colours="classic">` is set; every other look, and the
 * shipped desktop, gets back exactly what it gave.
 */

import { useDesktopStylePack } from "@/lib/desktop-style";

export const quietLook = (): boolean =>
  typeof document !== "undefined" && document.documentElement.dataset.deskColours === "classic";

/** The same as a hook: whoever paints from code is drawn again when the look changes under an open window. */
export const useQuietLook = (): boolean => useDesktopStylePack()?.style === "classic";
