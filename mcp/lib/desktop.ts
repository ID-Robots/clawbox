// The user's open desktop, asked to do something and heard back from.
//
// `pushUiAction` (mcp/tools/desktop.ts) drops an action where every open
// desktop picks it up, and nobody hears what became of it. This asks the one
// desktop the chat or call is on (the one touched last when that is not known), through POST /setup-api/desktop/act, and the
// answer is that page's own word (src/lib/desktop-line.ts, desktop-hands.ts).

import { apiPost } from "./api";
import { ToolError, type ErrorRule, type ToolErrorCode } from "./errors";
import { zEnumOf, zOptText, zReqInt } from "./schema";
import { isRadiantAction, OPEN_STATES, parsePlace, type ActAnswer, type DesktopCommand, type DesktopLook, type RadiantLook } from "../../src/lib/desktop-command";

/** Above the route's own patience, 6 s for who asks and 9 s for the page, so its answer is the one that counts. */
const ACT_TIMEOUT_MS = 20_000;

const LOOK_FIRST = "Call ui_desktop_state to see how the desktop stands before you try again.";
/** What is known of a command nobody heard back about: nothing. A retry could do it twice. */
const NOT_KNOWN = { message: "The desktop's answer did not arrive, so whether it changed is not known.", next: LOOK_FIRST };

/** A server error is no better: the desktop may have moved before the box failed. */
const FAILED: ErrorRule[] = [500, 502, 503, 504].map((status) => ({ status, code: "ENDPOINT_DOWN", ...NOT_KNOWN }));
/** For a command that changes something; a look that failed is simply asked again. */
const UNHEARD = { onTimeout: NOT_KNOWN, onUnreadable: NOT_KNOWN, rules: FAILED };

const REFUSED: Record<Extract<ActAnswer, { ok: false }>["code"], [ToolErrorCode, string]> = {
  no_desktop: ["NOT_FOUND", "Tell the user to open ClawBox on a screen and ask again. Do not retry before that."],
  in_background: ["CONFLICT", "Ask the user to bring the ClawBox tab to the front, then do it again."],
  whose_desktop: ["CONFLICT", "Wait until the other answer is finished, then try once more."],
  no_answer: ["TIMEOUT", LOOK_FIRST],
  not_found: ["NOT_FOUND", "Call ui_desktop_state for what is on the desktop, or ui_list_apps for the apps, and use an id from there."],
  phone: ["NOT_SUPPORTED_HERE", "Tell the user what this screen cannot do. Do not retry."],
  which_one: ["CONFLICT", "Ask the user which one they mean, then call again with its path. Do not choose for them."],
  unsaved: ["CONFLICT", "Tell the user. Do not try to put the window away another way."],
  bad_request: ["BAD_ARGUMENT", "Fix the argument and call again."],
  not_possible: ["NOT_SUPPORTED_HERE", "Tell the user what the desktop answered."],
};

/** What was looked for is a page of the wiki, not something on the desktop. */
const NO_SUCH_PAGE = "Look it up with prime_radiant_search or prime_radiant_pages, then pass the path from there.";

/** Every tool that reaches a desktop takes this: OpenClaw's plugin fills it in with who asks (clawbox-local-lean). */
export const zConversation = zOptText(600, "Leave out: set by the box.");

export interface DesktopDid {
  /** What the desktop shows now, in a sentence, and which desktop when there are several. */
  said: string;
  look?: DesktopLook;
  radiant?: RadiantLook;
  desktop: string;
  others: string[];
}

/** The desktop's answer, or a ToolError with why nothing (or nothing known) happened. `conversation` is what the tool was given, see `zConversation`. */
export async function askDesktop(command: DesktopCommand, conversation?: string): Promise<DesktopDid> {
  const looks = command.action === "look" || command.action === "radiant_look";
  const answer = await apiPost<ActAnswer>("/setup-api/desktop/act", { ...command, ...(conversation ? { conversation } : {}) }, { timeoutMs: ACT_TIMEOUT_MS, ...(looks ? {} : UNHEARD) });
  if (!answer.ok) {
    const [code, said] = REFUSED[answer.code] ?? REFUSED.not_possible;
    const next = answer.code === "not_found" && isRadiantAction(command.action) ? NO_SUCH_PAGE : said;
    const others = "others" in answer && answer.others.length > 0 ? ` That was on ${answer.desktop}; also open: ${answer.others.join(", ")}.` : "";
    throw new ToolError(code, answer.message + others, next);
  }
  const which = answer.others.length > 0 ? ` This was on ${answer.desktop}. Also open: ${answer.others.join(", ")}.` : "";
  return { said: answer.did + which, look: answer.look, radiant: answer.radiant, desktop: answer.desktop, others: answer.others };
}

/** Where a window goes when it opens: the same three on every tool that opens one. */
export const zOpenPlace = {
  state: zEnumOf(OPEN_STATES, "How it stands.").optional(),
  side: zOptText(40, "Where: left, right, middle or a corner like \"top right\"."),
  monitor: zReqInt(1, 16, "Which monitor, from 1.").optional(),
};

export interface OpenPlace { state?: (typeof OPEN_STATES)[number]; side?: string; monitor?: number }

/** Read before the tool makes or shows anything: a side that is none is refused with nothing done. */
export function openPlace({ state, side, monitor }: OpenPlace): Pick<DesktopCommand, "state" | "place" | "monitor"> {
  if (side && !parsePlace(side)) throw new ToolError("BAD_ARGUMENT", `"${side}" is not a side.`, "Say left, right, middle or a corner such as \"top right\".");
  return { ...(state ? { state } : {}), ...(side ? { place: side } : {}), ...(monitor ? { monitor } : {}) };
}
