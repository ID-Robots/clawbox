import { NextResponse } from "next/server";
import { clearFinishedRuns, getRun, listOlderRuns, listRuns, MAX_WAIT_MS, runChainOpen, transcriptPath, waitForRun } from "@/lib/coding-agent";
import { listArtifacts } from "@/lib/coding-agent-artifacts";
import type { CodingRunStatus } from "@/lib/coding-agent-status";
import { proofPackView } from "@/lib/coding-proof-pack-run";
import { runSummaryLine, slimRun } from "@/lib/coding-agent-slim";
import { listCodingStarts } from "@/lib/coding-run-starts";
import { hasOwnerSession, hasPersonSession } from "@/lib/owner-session";
import { withoutChatOrigin } from "@/lib/chat-tabs";
import { isSameOriginRequest } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

/**
 * GET                      → { runs: [...] } newest first: the newest `limit`, and past them every held run (TASK-4006) and every one still being checked
 * GET ?id=run-xxxxxxxx     → { run }         404 { error } when unknown
 * GET ?id=…&wait=<seconds> → the same, but held open until the run finishes
 *                            or `wait` elapses (capped), so a caller can
 *                            block instead of polling every few seconds.
 *
 * Every run carries `summaryLine` — the first sentence of its result, at
 * most 160 characters — beside the record, for the chat's settled card.
 * A run read by `?id=` carries `chainOpen` too: true while its settle chain
 * (review pass, acceptance checker, a fix round) is still going. In the list
 * it is on such a run alone.
 *
 * Beside `runs`, `starting`: the starts on their way (a run from its
 * request until its record is written) and the runs and teams the box
 * refused to start, for a while — src/lib/coding-start-phase.ts.
 *
 * GET ?slim=1              → the list with every SETTLED run's free text
 *                            emptied (progress, result text, allow
 *                            rules, denials) and `slim: true` on it — what the
 *                            Coding Agent app's 5 s live poll reads, merged
 *                            over the full records it holds
 *                            (src/lib/coding-agent-slim.ts). A live run is
 *                            always whole.
 *
 * GET ?history=1[&offset=&limit=&project=&helped=1]
 *                          → { runs, total, offset }: the OLDER runs a history
 *                            mode keeps past the live thirty (their own files,
 *                            src/lib/coding-run-history.ts), newest first,
 *                            optionally one project folder's. `helped=1`:
 *                            every run the assistant helped instead, the live
 *                            list's before the older ones. `?id=` already
 *                            finds one of them on its own.
 *
 * DELETE                   → forget the finished runs; { cleared: n }.
 *
 * GET is read-only, and middleware's cookie-or-bearer gate is the whole gate
 * for it. The 404 carries a JSON { error } body on purpose — the MCP
 * classifier reads a non-JSON 404 as "this route does not exist on this
 * edition".
 *
 * DELETE is OWNER-ONLY, and refuses the MCP bearer like the switch does.
 * These records are the account of what the assistant did with a delegated
 * shell — which files it touched, what it was refused, what it said it did —
 * and the party they describe must not be the party that can erase them. A
 * run still in flight is kept regardless: it is the handle the stop route
 * needs.
 */
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;
/** A page of older runs: records read off one file each, so kept modest. */
const MAX_HISTORY_LIMIT = 50;
const MAX_PROJECT_CHARS = 4096;

export async function DELETE(request: Request) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  if (!(await hasPersonSession(request))) {
    return NextResponse.json(
      { error: "Clearing the coding run history needs a signed-in browser session.", kind: "owner_only" },
      { status: 403 },
    );
  }
  try {
    return NextResponse.json({ cleared: clearFinishedRuns() });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not clear the coding runs" },
      { status: 500 },
    );
  }
}

/** Device-derived fields the record does not persist: the transcript path
 *  (the app's live preview needs it) and — only when asked (?artifacts=1) —
 *  the evidence-folder listing. Opt-in because listing is a readdir + a stat
 *  per file on every run returned, and this route is polled every 5s by two
 *  UIs, only one of which renders artifacts.
 *
 *  `proofPack` (src/lib/coding-proof-pack.ts) rides with a `?id=` read and
 *  with `?artifacts=1`, never with the slim poll: the box's own copy of the
 *  run's pack parsed (never the evidence folder's export a run can write),
 *  `{ complete: false, reason }` for a settled run that has none, and
 *  null while the run is live. */
function withDerived<T extends { id: string; status: CodingRunStatus; summary?: string | null; resultText?: string | null } & Parameters<typeof transcriptPath>[0]>(run: T, withArtifacts: boolean, withProof = withArtifacts) {
  return {
    ...run,
    transcriptPath: transcriptPath(run),
    // The result's first sentence, for the chat's settled card: worked out
    // here so the card never parses the result text (a slim read has none).
    summaryLine: runSummaryLine(run),
    ...(withArtifacts ? { artifacts: listArtifacts(run.id) } : {}),
    ...(withProof ? { proofPack: proofPackView(run) } : {}),
  };
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  const withArtifacts = url.searchParams.get("artifacts") === "1";
  const slim = url.searchParams.get("slim") === "1";
  // Which of the owner's chats asked for a run is the owner's to read: the
  // agent's bearer and a ClawBox user get the records without it (TASK-3060).
  const owner = await hasOwnerSession(request);
  const view = <T extends object>(record: T): T => (owner ? record : withoutChatOrigin(record));

  try {
    if (id) {
      const waitRaw = Number(url.searchParams.get("wait") ?? "0");
      const waitMs = Number.isFinite(waitRaw) ? Math.max(0, Math.min(waitRaw, MAX_WAIT_MS / 1000)) * 1000 : 0;
      const run = waitMs > 0 ? await waitForRun(id, waitMs) : getRun(id);
      if (!run) {
        return NextResponse.json({ error: "There is no coding run with that id.", kind: "not_found" }, { status: 404 });
      }
      // `chainOpen`: the run's settle chain (review pass, acceptance checker,
      // a fix round) is still going though its status may read settled.
      return NextResponse.json({ run: { ...view(withDerived(run, withArtifacts, true)), chainOpen: runChainOpen(run.id) } });
    }
    if (url.searchParams.get("history") === "1") {
      const offsetRaw = Number(url.searchParams.get("offset") ?? "0");
      const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
      const pageRaw = Number(url.searchParams.get("limit") ?? String(DEFAULT_LIMIT));
      const limit = Number.isFinite(pageRaw) ? Math.max(1, Math.min(Math.floor(pageRaw), MAX_HISTORY_LIMIT)) : DEFAULT_LIMIT;
      const projectRaw = url.searchParams.get("project");
      const project = projectRaw && projectRaw.startsWith("/") && projectRaw.length <= MAX_PROJECT_CHARS ? projectRaw : null;
      const page = listOlderRuns({ offset, limit, project, helped: url.searchParams.get("helped") === "1" });
      return NextResponse.json({ runs: page.runs.map((run) => view(withDerived(run, withArtifacts))), total: page.total, offset });
    }
    const limitRaw = Number(url.searchParams.get("limit") ?? String(DEFAULT_LIMIT));
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(Math.floor(limitRaw), MAX_LIMIT)) : DEFAULT_LIMIT;
    return NextResponse.json({
      runs: listRuns(limit).map((run) => ({ ...view(withDerived(slim ? slimRun(run) : run, withArtifacts, withArtifacts && !slim)), ...(runChainOpen(run.id) ? { chainOpen: true } : {}) })),
      // The starts on their way and the ones refused, beside the records and
      // never among them (src/lib/coding-run-starts.ts): what the cards draw
      // as "Starting…" — or the reason — before a record exists.
      starting: listCodingStarts().map(view),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not read the coding runs" },
      { status: 500 },
    );
  }
}
