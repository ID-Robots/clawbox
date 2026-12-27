/**
 * The assistant's `ui_mascot_move` (mcp/tools/desktop.ts): what the tool, the
 * desktop page and the mascot agree on. The tool puts a `mascot_move` on the
 * owner-notice ring, every open desktop hands it to its own mascot, and the
 * desktop answers under one of the two keys below — two, so that a desktop
 * with no mascot cannot write over the "done" of one that has it.
 */

export const MASCOT_MOVES = ["left", "right", "middle", "stop"] as const;
export type MascotMove = (typeof MASCOT_MOVES)[number];

/** Why a desktop did not do it. */
export type MascotRefusal = "hidden" | "absent" | "held";

export const MASCOT_DONE_KEY = "ui:mascot-move-done";
export const MASCOT_REFUSED_KEY = "ui:mascot-move-refused";

/** How old a move a desktop may still act on: two of its polls, and some. */
export const MASCOT_MOVE_FRESH_MS = 5_000;
/** How long the tool waits before it says no: past the moment any desktop could
 *  still take the move, so the mascot never sets off after the tool said it did
 *  not (the second and a half covers the box clock's whole seconds and the answer's way back). */
export const MASCOT_MOVE_WAIT_MS = MASCOT_MOVE_FRESH_MS + 1_500;

/** The page asks its mascot with this event; the mascot answers in `detail`. */
export const MASCOT_MOVE_EVENT = "clawbox-mascot-move";
export interface MascotMoveDetail {
  to: MascotMove;
  answer?: "done" | MascotRefusal;
}
