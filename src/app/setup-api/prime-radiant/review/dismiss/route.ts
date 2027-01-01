/**
 * POST /setup-api/prime-radiant/review/dismiss — the assistant closes several
 * review items that are no conflict, each on its own answer.
 *
 * Body: `{ items: [{ id, reason, source }] }`, 1 to 50. → `{ results: [{ id,
 * ok: true } | { id, ok: false, code, error }] }`, in the order asked; a
 * refused item stays as it was and stops no other. The codes are those of
 * `review/<id>/resolve`, whose rules these are (review.ts).
 *
 * The MCP bearer's alone, and always as the assistant: nothing in the body
 * makes it a person's word. A person dismisses an item in the app, one by one
 * (403 `assistant_only`).
 */
import { dismissReviewItems, readDismissals, ReviewError } from "@/lib/prime-radiant/review";
import { fail, json, readJsonBody, vaultFailure, writerGuard } from "@/lib/prime-radiant/route-helpers";

export const dynamic = "force-dynamic";

/** Room for 50 reasons and sources at their longest, in any script. */
const MAX_BODY = 256 * 1024;

export async function POST(req: Request) {
  const gate = await writerGuard(req, "Dismissing review items");
  if (!gate.ok) return gate.response;
  if (gate.writer.person) return fail("assistant_only", "Dismiss the items one by one in Review.", 403);
  const read = await readJsonBody(req, MAX_BODY);
  if (!read.ok) return read.response;
  try {
    const done = await dismissReviewItems(readDismissals(read.body));
    return json({ results: done.map(({ id, error }) => (error ? { id, ok: false, code: error.code, error: error.message } : { id, ok: true })) });
  } catch (err) {
    if (err instanceof ReviewError) return fail(err.code, err.message, err.status);
    return vaultFailure("review dismiss", err);
  }
}
