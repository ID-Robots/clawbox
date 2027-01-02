import { NextResponse } from "next/server";
import { knownDesktopAppId, listCustomIcons, readCustomIcon, removeCustomIcon, saveCustomIcon } from "@/lib/custom-icons";
import { MAX_ICON_PROMPT_CHARS } from "@/lib/desktop-apps";
import { ClawaiImageError, generateClawaiImageBytes } from "@/lib/harness/clawai-images";
import { requireSession } from "@/lib/route-auth";
import { buildIconPrompt, GenerationSlotBusy, iconColorFor, shrinkIcon, withGenerationSlot } from "@/lib/webapp-icon";

export const dynamic = "force-dynamic";

/**
 * "Change icon" on a desktop icon. `id` is the desktop's own id for the app
 * (`settings`, `installed-notes`; see src/lib/custom-icons.ts).
 *
 *   GET                 → { icons: { [id]: version } }
 *   GET ?id=&v=         → the picture
 *   POST { id, prompt, name?, color? } → draws one and answers the new list;
 *                         without a colour the box picks one
 *   DELETE { id }       → back to the original, and the new list
 *
 * Drawing spends the box's daily pictures, so both writes are the owner's.
 */

/** One picture drawing plus this many other requests waiting: the media image route's bound. */
const MAX_WAITING_PICTURES = 2;

/** What the dialog says in the owner's language, by the status the image module answers with. */
const CODE_BY_STATUS: Record<number, string> = { 409: "local_only", 429: "allowance", 503: "not_linked" };

function refuse(error: string, code: string, status: number): NextResponse {
  return NextResponse.json({ error, code }, { status });
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const requested = params.get("id");
  if (requested === null) {
    return NextResponse.json({ icons: await listCustomIcons() }, { headers: { "Cache-Control": "no-store" } });
  }
  const id = await knownDesktopAppId(requested);
  const icon = id && (await readCustomIcon(id));
  if (!icon) return refuse("This icon has no custom picture.", "not_found", 404);
  // Only the URL that names THIS picture may be kept by the browser.
  const named = params.get("v") === String(icon.version);
  return new NextResponse(icon.bytes, {
    headers: { "Content-Type": "image/png", "Cache-Control": named ? "private, max-age=31536000, immutable" : "no-store" },
  });
}

export async function POST(request: Request) {
  const refused = await requireSession(request, { ownerOnly: true });
  if (refused) return refused;

  const body = await readBody(request);
  const id = await knownDesktopAppId(body.id);
  if (!id) return refuse("There is no such app on this desktop.", "unknown_app", 400);
  const subject = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!subject || subject.length > MAX_ICON_PROMPT_CHARS) {
    return refuse(`Say what the icon should show, in at most ${MAX_ICON_PROMPT_CHARS} characters.`, "bad_prompt", 400);
  }
  const prompt = buildIconPrompt({
    subject,
    name: typeof body.name === "string" ? body.name : "",
    color: iconColorFor(null, body.color),
  });

  try {
    // The one slot every picture of this box goes through, ahead of the
    // automatic icons still waiting: the owner is looking at a spinner.
    const { bytes } = await withGenerationSlot(
      () => generateClawaiImageBytes(prompt, { signal: request.signal }),
      { maxWaiting: MAX_WAITING_PICTURES, priority: "request" },
    );
    // Decoded whole or refused: a cut-off picture never replaces the old icon.
    const icon = await shrinkIcon(bytes, undefined, { strict: true });
    // Cancelled or uninstalled while it was drawn: the old icon stays.
    if (request.signal.aborted) return refuse("Stopped.", "stopped", 499);
    if (!(await knownDesktopAppId(id))) return refuse("The app was uninstalled.", "unknown_app", 409);
    await saveCustomIcon(id, icon);
    if (!(await knownDesktopAppId(id))) {
      await removeCustomIcon(id);
      return refuse("The app was uninstalled.", "unknown_app", 409);
    }
  } catch (err) {
    if (err instanceof GenerationSlotBusy) {
      return refuse("This ClawBox is already drawing other pictures. Try again in a minute.", "busy", 429);
    }
    if (err instanceof ClawaiImageError) return refuse(err.message, CODE_BY_STATUS[err.status] ?? "failed", err.status);
    // The reason only, never the prompt.
    console.warn("[apps/custom-icon] failed:", err instanceof Error ? err.message : err);
    return refuse("The icon could not be drawn.", "failed", 500);
  }
  return NextResponse.json({ icons: await listCustomIcons() });
}

export async function DELETE(request: Request) {
  const refused = await requireSession(request, { ownerOnly: true });
  if (refused) return refused;

  const id = await knownDesktopAppId((await readBody(request)).id);
  if (!id) return refuse("There is no such app on this desktop.", "unknown_app", 400);
  try {
    await removeCustomIcon(id);
  } catch (err) {
    console.warn("[apps/custom-icon] restore failed:", err instanceof Error ? err.message : err);
    return refuse("The original icon could not be restored.", "failed", 500);
  }
  return NextResponse.json({ icons: await listCustomIcons() });
}
