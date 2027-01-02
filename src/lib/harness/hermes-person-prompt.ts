import fsp from "fs/promises";
import os from "os";
import path from "@/lib/runtime-path";
import { filesBrowseRoot } from "@/lib/file-guard";
import { fenceFor, ownerScope } from "@/lib/files-scope";
import { hermesPictureDirs } from "@/lib/harness/hermes-generated-media";

/**
 * The pictures a person's words may bring into their turn (TASK-4301).
 *
 * SERVER ONLY.
 *
 * `hermes chat -q` opens pictures its prompt names by itself: the file the
 * prompt starts with (hermes_cli/cli_terminal_input.py `_detect_file_drop`),
 * and in other versions every picture path in it (agent/image_routing.py
 * `extract_image_refs`). That is before any tool is called, so the guard of the
 * person's profile (clawbox_staff_guard) is never asked. A picture they may not
 * open in Files is therefore taken out of what Hermes is given; the transcript
 * keeps their words.
 */

/** A picture's path in a text, at least as widely as `extract_image_refs` finds one, and a `file:` address. */
const PICTURE_PATH_RE = /(?:(?<![/:\w.])|(?<=file:\/\/))(?:~\/|\/)(?:[\p{L}\p{N}_.-]+\/)*[\p{L}\p{N}_.-]+\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|avif)\b/giu;

/** What stands in its place. */
export const CLOSED_PICTURE = "[a picture that is not open in this person's Files]";

async function realPathOf(file: string): Promise<string | null> {
  return fsp.realpath(/* turbopackIgnore: true */ file).catch(() => null);
}

/** May this person's turn open the picture `real`: one Files shows them, one their own profile drew, or one of their own chat (`ofTheirChat`)? */
export async function personPictureRule(profileHome: string, ofTheirChat: (real: string) => boolean): Promise<(real: string) => boolean> {
  const root = await realPathOf(filesBrowseRoot());
  const files = root === null ? null : fenceFor(ownerScope(root, false));
  const drawn = (await Promise.all(hermesPictureDirs(profileHome).map(realPathOf))).filter((dir): dir is string => dir !== null);
  return (real) => ofTheirChat(real) || (files !== null && files.resolve(real) !== null) || drawn.some((dir) => real.startsWith(dir + path.sep));
}

/** `text` without the pictures of this box it names that `mayOpen` refuses. A path that is no file here stays. */
export async function withoutClosedPictures(text: string, mayOpen: (real: string) => boolean): Promise<string> {
  const closed = new Set<string>();
  for (const named of new Set(text.match(PICTURE_PATH_RE) ?? [])) {
    const real = await realPathOf(named.startsWith("~/") ? path.join(os.homedir(), named.slice(2)) : named);
    if (real !== null && !mayOpen(real)) closed.add(named);
  }
  return closed.size === 0 ? text : text.replace(PICTURE_PATH_RE, (named) => (closed.has(named) ? CLOSED_PICTURE : named));
}

/**
 * The prompt as `hermes chat -q` may have it: one that starts as a path does
 * gets a line ahead of it, so no spelling of a path (quoted, with spaces, a
 * `file:` address) is taken for a file dropped into the chat.
 */
export function asCliPrompt(prompt: string): string {
  return /^(?:[^\p{L}\p{N}[(]|file:|[a-z]:)/iu.test(prompt) ? `[The person's message follows.]\n${prompt}` : prompt;
}
