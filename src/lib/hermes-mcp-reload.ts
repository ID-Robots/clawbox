import { readEditionSource } from "@/lib/edition-source";
import { dashboardRpc } from "@/lib/hermes-dashboard-rpc";
import { logSafe } from "@/lib/log-safe";

/**
 * Ask Hermes to rebuild its MCP tool list, for every caller that needs to.
 *
 * WHY THERE IS A CALLER AT ALL. The ClawBox MCP server probes what this device
 * can do ONCE, while it boots (`mcp/lib/context.ts`), and registers or withholds
 * whole tool families on the answer — the mailbox read tools, the coding-agent
 * family, the honest-refusal `image_generate`. It is then a long-lived stdio
 * child of the agent, so a setting the owner changes underneath it never reaches
 * the tool list until something respawns the server.
 *
 * The mechanism is Hermes' own: its dashboard JSON-RPC socket accepts
 * `reload.mcp`, and with `confirm: true` and NO `session_id` it runs
 * `shutdown_mcp_servers()` + `discover_mcp_tools()` globally — the ClawBox server
 * starts again and re-probes, and live sessions pick the new list up at their
 * next turn boundary via Hermes' own between-turns refresh.
 *
 * IT IS NOT FREE, which is why this is a plain call and not something a caller
 * fires on every save: the reload kills and respawns every MCP child process and
 * invalidates the model's prompt cache, so the next turn re-sends and re-pays for
 * a system prompt that was cached. Each caller owns the rule for WHEN that is
 * worth it, and each says so where it decides.
 */

/**
 * Hermes' own confirmation flag. Passing it is what makes the call act rather
 * than ask: `reload.mcp` is gated by `approvals.mcp_reload_confirm`, which
 * defaults to true, and without this the dashboard answers
 * `{ status: "confirm_required" }` and does nothing.
 */
const RELOAD_PARAMS = { confirm: true } as const;

/**
 * Statuses that mean the dashboard CARRIED THE RELOAD OUT.
 *
 * Deliberately generous on synonyms, because the two mistakes cost different
 * things. Calling a real reload a refusal costs one honest log line on a box
 * that is fine. Calling a refusal a reload costs the silence this whole
 * mechanism exists to remove: the tool list stays stale, and the one line that
 * would tell an operator so is the line that says the opposite.
 */
const ACTED_STATUSES = new Set(["ok", "reloaded", "success", "completed", "done"]);

/**
 * True when Hermes agreed to reload, false when it could not be asked OR said no.
 *
 * Never throws, and deliberately does not distinguish between the ways "no"
 * happens — no dashboard, a socket that died, an error frame, a dashboard that
 * wants a human. A caller that cannot fix any of those does not benefit from
 * telling them apart; what it does with the false is say so in its own words.
 *
 * READS THE VERDICT, NOT THE RETURN. `dashboardRpc` maps an error frame to null,
 * so the transport cases were always honest — but `{ status: "confirm_required" }`
 * is a perfectly ordinary non-error reply that means NOTHING HAPPENED (see
 * `RELOAD_PARAMS`), and a `result !== null` test scored it as success. That is
 * the "reported from the fact that a call returned, not from what it returned"
 * shape, in the one helper all five refresh call sites depend on.
 *
 * A reply that names NO status stays a success: that is the historical reading,
 * and only a frame that names a state is allowed to contradict it — a dashboard
 * that answers `{}` must not start reporting a refusal that never happened.
 */
export function reloadMcpServers(): Promise<boolean> {
  return reload(RELOAD_PARAMS);
}

/**
 * The same for a profile the dashboard was not started on (TASK-4301). A call
 * that names no session reloads the owner's profile alone; one that names an
 * open session reloads the profile THAT session runs in, and then every open
 * session of it (tui_gateway/methods_tools.py `reload.mcp`). Hermes' list of
 * open sessions does not say their profile, so `isTheirs` does, by the stored
 * id; where none is surely theirs, every one that `mayBeTheirs` is asked.
 * True also with none open: the next one reads the new config as it opens.
 */
export async function reloadMcpServersOfProfile(isTheirs: (storedId: string) => Promise<boolean>, mayBeTheirs: (storedId: string) => Promise<boolean>): Promise<boolean> {
  const open = await dashboardRpc("session.active_list", {}, { timeoutMs: 5_000 }).catch(() => null);
  const rows = (open as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(rows)) return false;
  const named = (rows as Array<{ id?: unknown; session_key?: unknown } | null>).flatMap((row) => (
    typeof row?.id === "string" && typeof row.session_key === "string" ? [{ id: row.id, key: row.session_key }] : []
  ));
  for (const { id, key } of named) {
    if (await isTheirs(key)) return reload({ ...RELOAD_PARAMS, session_id: id });
  }
  let done = true;
  for (const { id, key } of named) {
    if ((await mayBeTheirs(key)) && !(await reload({ ...RELOAD_PARAMS, session_id: id }))) done = false;
  }
  return done;
}

async function reload(params: Record<string, unknown>): Promise<boolean> {
  const result = await dashboardRpc("reload.mcp", params).catch(() => null);
  if (result === null || result === undefined) return false;
  const status = (result as { status?: unknown }).status;
  if (typeof status !== "string") return true;
  return ACTED_STATUSES.has(status.trim().toLowerCase());
}

/**
 * What a family may say about a reload that HAPPENED — one sentence, here,
 * because there is one mechanism.
 *
 * `reloadMcpServers` talks to HERMES' dashboard JSON-RPC and to nothing else.
 * Two of the five families said "asked the agent to reload its MCP servers",
 * which reads as "whichever harness now serves the owner" — and on the dual SKU
 * that is exactly wrong in the away direction: Hermes answers this call after
 * the box has moved to OpenClaw, and an operator reading the journal for "the
 * agent still thinks it is on Hermes" was told the OpenClaw child had been
 * reloaded when it was never asked. `harness/select` already said Hermes, with
 * a comment saying why; this is that comment made into the shared string.
 */
export const MCP_RELOAD_ASKED = "asked Hermes to reload its MCP servers";

/** …and when another family in the same request already paid for the respawn. */
export const MCP_RELOAD_ALREADY = "the MCP servers were already reloaded for this change";

/**
 * Say that a wanted reload did not happen — in the words that are TRUE for THIS
 * box, which is not the same sentence on both editions.
 *
 * Every family this module serves is registered on BOTH editions (the mailbox
 * read tools, the coding-agent family, the honest-refusal `image_generate`), but
 * the only mechanism here is HERMES' dashboard JSON-RPC. An OpenClaw box has no
 * dashboard by design, so `reloadMcpServers()` can never return true there, and
 * there is nothing else to ask: `openclaw mcp reload` disposes the MCP runtimes
 * cached in the CLI's OWN process and the running gateway never hears of it
 * (`disposeAllSessionMcpRuntimes`, OpenClaw 2026.8.1), and that gateway's
 * JSON-RPC exposes no MCP method at all. Reporting the absence as an ERROR is
 * still the recurring false-alarm shape — a repair announced over a box that is
 * behaving exactly as designed — and it costs a real one: an operator who learns
 * to skip these lines skips the Hermes box that genuinely refused.
 *
 * So `console.error` is kept for exactly the case a human can act on: a box that
 * HAS a dashboard and it said no. Everything else is a `console.log` that says
 * what will actually happen next — and WHAT that is differs per family, which is
 * why a caller may supply the sentence (`noDashboardNote`). The MCP server
 * re-probes the mailbox gate on its own now (mcp/tools/email.ts), so the mailbox
 * catches up within its poll; nothing re-probes the other FOUR families, and for
 * them the honest answer is still "when the MCP server is next spawned". That is
 * a longer wait than it reads: measured on the owner's OpenClaw box
 * (2026-09-10) the child serving the chat had been up for 28 minutes across a
 * settings change, so an OpenClaw box is not quietly respawning these servers.
 *
 * The note rides on the REFUSAL line too, not just the no-dashboard one. A
 * Hermes box whose dashboard answers `confirm_required` is a real refusal and
 * stays an error — but for the family that repairs itself, an operator reading
 * that line needs to know the tool list is not stuck, or the error is the same
 * false alarm one branch further along.
 *
 * THE QUESTION IS THE EDITION, NOT THE ACTIVE HARNESS. Which agent serves the
 * owner right now and whether this box HAS a Hermes dashboard are different
 * questions on the premium `dual` SKU: `install.sh` enables
 * `clawbox-hermes-dashboard.service` for hermes AND dual, so the dashboard runs
 * on a dual box whichever harness is active. Asking `getActiveHarness()` there
 * turned a real refusal — the dashboard up and answering `confirm_required` —
 * into the benign "this edition has no dashboard" line, on the one line that
 * exists to make the refusal visible: the false-success shape, on the report of
 * a false success. The predicate is `hasHermesHarness()`'s (edition `hermes` or
 * `dual`, the mirror of install.sh's own `has_hermes_harness()`), read from ONE
 * `readEditionSource()` so the two halves of the decision cannot come from two
 * reads of a file `install.sh` rewrites.
 *
 * UNKNOWN IS NOT OPENCLAW. An edition nothing on the device named — no lock
 * file, no `CLAWBOX_EDITION` — is this module's own default, not an answer, so
 * it keeps the error: a lookup that could not say must not be the thing that
 * quiets a real Hermes failure.
 *
 * @param tag   the caller's log prefix, e.g. `coding-agent/mcp-refresh`
 * @param what  what changed, in the caller's own words, e.g. "the coding agent
 *              became available"
 * @param noDashboardNote what happens NEXT on a box with no dashboard, in the
 *              caller's own words. Defaults to the wait every family without a
 *              re-probe of its own is in for.
 */
export async function reportMcpReloadRefused(
  tag: string,
  what: string,
  noDashboardNote = "the tool list re-probes when the MCP server is next spawned",
): Promise<void> {
  // BOUND THE RECORD, whoever the caller is. Five families share these two
  // lines — `hermes-image-refresh`, `email-mcp-refresh`, `provider-mcp-refresh`,
  // `coding-agent-mcp-refresh` and `harness-mcp-refresh` — and one of them
  // (`provider-mcp-refresh`) builds `what` by joining a provider list whose
  // length nothing here decides, so one value stays one line and one caller
  // does not decide how much gets written. It is not a barrier CodeQL
  // recognises and is not offered as one — the values that reach the journal
  // are rebuilt at their own source (see `harness-mcp-refresh.ts`); this is the
  // record's own rule.
  const line = `[${logSafe(tag, 60)}] ${logSafe(what)}`;
  const { edition, defaulted } = readEditionSource();
  const mayHaveDashboard = defaulted || edition === "hermes" || edition === "dual";
  if (!mayHaveDashboard) {
    console.log(`${line}; this edition has no dashboard to ask — ${logSafe(noDashboardNote, 160)}`);
    return;
  }
  // Names the mechanism, like the success sentences above and for the same
  // reason: what was asked is Hermes' dashboard, whatever this box calls its
  // agent.
  console.error(
    `${line}, but Hermes would not reload its MCP servers — ${logSafe(noDashboardNote, 160)}`,
  );
}
