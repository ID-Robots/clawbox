#!/usr/bin/env bash
# Clears the "failed (abandoned)" record that OpenClaw's OWN updater leaves
# behind, once ClawBox has installed the pinned core (TASK-2902).
#
#   scripts/openclaw-update-record-reconcile.sh <openclaw binary> [--check]
#
# --check only reads `openclaw update status --json`: it prints nothing,
# changes nothing and exits 0 when there is a record to clear, 1 otherwise
# (install.sh's fast path asks it with the gateway running).
#
# THE RECORD. `openclaw update`, or the gateway tool's `update.run` that the
# assistant takes when the owner says "update OpenClaw", can start on a ClawBox
# and stall: on a box with a large session store it sat in phase "validating",
# rewriting the state database in a loop, until it was stopped by hand. The
# core then settles that run as `failed` / `abandoned` with a
# `reconcile:abandoned` step (`inactive-driver-dead`), or, until something
# settles it, reports it still `running` beside a top-level `abandonedRun`
# naming that rule (what a field box showed, 2026-11-30). ClawBox moves the core
# with npm and `doctor --fix` and never calls `openclaw update`, so nothing it
# does acknowledges the run: `openclaw update status` goes on saying "OpenClaw
# update failed: abandoned" and doctor goes on listing it, over a box that is
# current and healthy.
#
# THE CORE'S OWN WAY OUT is `openclaw update repair` (pinned 2026.11.12,
# docs/cli/update/repair-and-recovery.md "update repair"). There is no
# supported command that edits the update ledger, and ClawBox never touches
# OpenClaw's database itself. A repair that succeeds acknowledges every
# outstanding abandoned run in the latest 100 history rows; the failed attempt
# stays in the history. For a run settled more than 30 minutes ago it takes
# the full finalization (doctor --fix, then a plugin sync for the update
# channel), so it runs only when such a record is there. install.sh calls it
# before its own plugin refresh, which puts every plugin ClawBox manages back
# on the pinned release; the two x64 paths have no such refresh, so there a
# plugin the sync moved stays where it moved, unless the gateway's pre-start
# reinstalls it by version (codex and the DeepSeek provider).
#
# ONE ATTEMPT per record: a repair records a run of its own, so after one that
# failed the latest run is no longer the abandoned one and the next install
# finds nothing to do. Only a row the core still holds as running
# (`abandonedRun`) outlives a failed repair, and the next update tries again.
# The record is harmless either way, and the line below says so rather than
# promising a retry.
#
# The caller runs this as the account that owns the core, with the core's
# OPENCLAW_STATE_DIR, OPENCLAW_CONFIG_PATH and OPENCLAW_SERVICE_REPAIR_POLICY
# in the environment, after the new core is in place and its migration has
# completed, with the gateway still stopped. BEST EFFORT: it says what it did
# and always exits 0, so it can never fail an update. No clock of its own:
# the repair's phases carry the core's own deadlines.
set -uo pipefail

bin="${1:-}"
check="${2:-}"
say() { printf '  OpenClaw update record: %s\n' "$*"; }
if [ -z "$bin" ] || [ ! -x "$bin" ]; then
  [ "$check" != --check ] || exit 1
  say "no OpenClaw at ${bin:-(none given)}; nothing to check"
  exit 0
fi

# The first JSON object on stdin that carries one of the comma-separated keys
# in $KEY, as JSON, or nothing. Every `{` is tried in turn, so a line the CLI printed before its
# answer (a warning that itself holds a brace included) is stepped over.
JSON_WITH_KEY='
import json, os, sys
text = sys.stdin.read()
decoder = json.JSONDecoder()
at = text.find("{")
while at >= 0:
    try:
        doc, end = decoder.raw_decode(text, at)
    except ValueError:
        at = text.find("{", at + 1)
        continue
    if isinstance(doc, dict) and any(k in doc for k in os.environ["KEY"].split(",")):
        print(json.dumps(doc))
        break
    at = text.find("{", end)
'

# The latest run's ID when it is an abandoned one nobody has acknowledged, and
# nothing otherwise. The core's own rules (dist update-run-record:
# isAbandonedUpdateRun, isAcknowledgedAbandonedUpdateRun), less the
# `legacy-driver-expired` shape, which heals by itself and needs no repair.
# Or the run the top-level `abandonedRun` names: a row still recorded as
# running whose driver the core has found dead, which status reports but
# leaves to the Gateway or `update repair` to settle (pinned docs,
# docs/cli/update/status-and-history.md; status never names the legacy shape
# there). The repair reconciles that row and lists it in reconciledRuns.
# Two lines: the ID as the core wrote it, as JSON (one line whatever it holds),
# for the comparison with what the repair names; then the form that is printed,
# the ID only when it is one plain word.
abandoned_run() {
  "$bin" update status --json </dev/null 2>/dev/null | KEY=lastRun,abandonedRun python3 -c "$JSON_WITH_KEY" 2>/dev/null | python3 -c '
import json, re, sys
try:
    doc = json.load(sys.stdin)
except ValueError:
    sys.exit(0)
pending = doc.get("abandonedRun")
run = doc.get("lastRun")
if isinstance(pending, dict) and isinstance(pending.get("runId"), str) and pending["runId"]:
    run_id = pending.get("runId")
else:
    if not isinstance(run, dict) or run.get("status") != "failed" or run.get("reason") not in ("abandoned", "handoff-terminated"):
        sys.exit(0)
    steps = run.get("steps") if isinstance(run.get("steps"), list) else []
    if any(isinstance(s, dict) and s.get("step") == "reconcile:acknowledged" and s.get("status") == "completed" for s in steps):
        sys.exit(0)
    run_id = run.get("runId")
print(json.dumps(run_id))
print(run_id if isinstance(run_id, str) and re.fullmatch(r"[A-Za-z0-9._:-]{1,80}", run_id) else "unnamed")
' 2>/dev/null || true
}

found="$(abandoned_run)"
if [ "$check" = --check ]; then
  [ -n "$found" ] && exit 0
  exit 1
fi
[ -n "$found" ] || exit 0
run_raw="${found%%$'\n'*}"
run="${found#*$'\n'}"
say "OpenClaw's own updater left a failed (abandoned) run behind ($run); the box runs the pinned core, so the record is cleared with openclaw update repair"

rc=0
out="$("$bin" update repair --yes --json </dev/null 2>&1)" || rc=$?
# Cleared only when the repair names THIS run, by the ID the core wrote (never
# the printed form): each repair records a run of its own, so the latest run no
# longer tells.
verdict="$(printf '%s' "$out" | KEY=reconciledRuns python3 -c "$JSON_WITH_KEY" 2>/dev/null | RUN_RAW="$run_raw" python3 -c '
import json, os, sys
try:
    runs = json.load(sys.stdin).get("reconciledRuns")
except ValueError:
    runs = None
ids = [r.get("runId") if isinstance(r, dict) else r for r in runs] if isinstance(runs, list) else []
want = json.loads(os.environ["RUN_RAW"])
print("cleared" if isinstance(want, str) and want in ids else "kept")
' 2>/dev/null || true)"

if [ "$rc" -eq 0 ] && [ "$verdict" = "cleared" ]; then
  say "cleared ($run acknowledged; OpenClaw keeps the failed attempt in its history)"
else
  printf '%s\n' "$out" | tail -n 5 | LC_ALL=C tr -d '\000-\010\013-\037' | sed 's/^/    /'
  echo "  WARN: OpenClaw update record: openclaw update repair did not clear $run (exit $rc); it is only a record and harmless, the box runs the pinned OpenClaw"
fi
exit 0
