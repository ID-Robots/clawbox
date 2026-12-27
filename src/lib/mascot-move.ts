/**
 * The assistant's `ui_mascot_move` (mcp/tools/desktop.ts): what the tool, the
 * desktop page and the mascot agree on. The tool puts a `mascot_move` on the
 * owner-notice ring, every open desktop hands it to its own mascot, and the
 * desktop puts its answer on the same ring. A ring, not a KV slot: two moves
 * taken in one poll, or two desktops, wrote over each other's answer there.
 * The ring's writer keeps it short, so nothing stays behind.
 */

export const MASCOT_MOVES = ["left", "right", "middle", "stop"] as const;
export type MascotMove = (typeof MASCOT_MOVES)[number];

/** Why a desktop did not do it. */
export type MascotRefusal = "hidden" | "absent" | "held";

/** A desktop's answer on the ring: `{ type, cmd, why }`. */
export const MASCOT_ANSWER = "mascot_moved";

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
