#!/usr/bin/env bash
# timeout: 1800
# tier: long
# covers: scripts/start-embed-server.sh scripts/embed-model-select.sh scripts/ensure-local-embeddings.sh
# covers: src/lib/embed-server.ts src/lib/embed-runtime-ids.ts src/lib/local-embedding-gating.ts src/lib/local-embedding-model.ts
# covers: src/lib/embed-install-task.ts src/lib/embed-model-fetch.ts src/lib/memory-embedder.ts src/lib/memory-shard.ts
# covers: src/app/setup-api/embed/* src/app/setup-api/clawkeep/memory/provider/* mcp/tools/memory.ts
#
# The local embedding model choice (TASK-2411), on a real Jetson, on whichever
# runtime the board runs (OpenClaw or Hermes):
#
#   * Qwen3-Embedding-4B is offered as UNAVAILABLE here, with the plain
#     Jetson reason — in /setup-api/embed/status, in the provider GET and in
#     the MCP server's memory_shard_provider_get;
#   * every way of asking for it is refused and changes nothing: the
#     provider POST as the owner and as the assistant (409
#     local_model_unavailable, confirm or not), its download (409), and
#     memory_shard_provider_set over the box's own MCP server
#     (NOT_SUPPORTED_HERE) — no 4B pick in data/config.json, no 4B file;
#   * Qwen3-Embedding-0.6B installs, indexes and searches as before: the
#     owner's download (when it is not here yet), the switch onto the box,
#     a full pass over a folder of the test's own, and a search that finds
#     the test's note — through ClawBox's search route on Hermes, through
#     `openclaw memory search` on OpenClaw — with the embedder answering as
#     qwen3-embedding-0.6b.
#
# On a cloud VM (TASK-3413) no model on the box is offered at all — it has no
# llama.cpp engine: embed/status says so (localOffered false, cloud_vm, the
# sentence), every model, the 0.6B included, is unavailable for the cloud_vm
# reason, the owner's download of any model and the move onto the box are
# refused with that reason (never local_not_installed), no GGUF appears and no
# embed_model root step runs. The index/search half is then SKIPPED, saying
# why: there is no model on the box to index or search with.
#
# Put back on the way out: the folder, the source, the provider and Memory
# Shard's switch as they were. An index that was in the cloud is moved back
# there and a full pass is asked for: the cloud index the test replaced is
# rebuilt, not restored byte for byte.
# jq programs (their own $variables) and board scripts are single-quoted on
# purpose throughout this file.
# shellcheck disable=SC2016
# shellcheck source=scripts/nano-tests/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/../lib.sh"

SMALL=qwen3-embedding-0.6b
LARGE=qwen3-embedding-4b
RUNTIME=$(board_runtime 2>/dev/null || echo unknown)
note "runtime: $RUNTIME"
# The reason this box truly has for the 4B, and the word its refusal names it by.
# A cloud VM's is cloud_vm, for every model (TASK-3413).
REASON=jetson REASON_WORD=Jetson CLOUD_VM=0
if board_is_cloud_vm; then REASON=cloud_vm REASON_WORD="real ClawBox" CLOUD_VM=1; fi
note "4B reason expected here: $REASON"
# The one line the box says on a cloud VM (CLOUD_VM_LOCAL_EMBEDDING_DETAIL).
VM_SENTENCE="Local memory search needs the real ClawBox. Here, memory search runs in the cloud with ClawBox AI."

# ---- 1. the 4B is unavailable on this box, with the reason ----------------------

board_owner_api GET /setup-api/embed/status
if [ "$API_STATUS" != 200 ]; then
  not_ok "embed/status did not answer: $(api_error)"
  finish
fi
EMBED_STATUS=$API_BODY
note "embed/status: model $(api_json '.model') ($(api_json '.modelId // "no id"') $(api_json '.quant // ""')), installed $(api_json '.installed')"
ROW_4B=$(api_json --arg id "$LARGE" '(.models // [])[] | select(.id == $id) | {available, reason, detail} | tostring')
if [ "$(jq -r '.available' <<<"$ROW_4B" 2>/dev/null)" = false ] && [ "$(jq -r '.reason' <<<"$ROW_4B" 2>/dev/null)" = "$REASON" ]; then
  ok "embed/status offers $LARGE as unavailable here ($REASON): $(jq -r '.detail' <<<"$ROW_4B")"
else
  not_ok "embed/status does not mark $LARGE unavailable for the $REASON reason: ${ROW_4B:-no row}"
fi
if [ "$CLOUD_VM" = 1 ]; then
  if [ "$(api_json '"\(.localOffered) \(.reason)"')" = "false cloud_vm" ] && [ "$(api_json '.detail')" = "$VM_SENTENCE" ]; then
    ok "embed/status says local memory search is not offered on this cloud VM (cloud_vm): $(api_json '.detail')"
  else
    not_ok "embed/status does not say local memory search is not offered here: $(printf '%s' "$EMBED_STATUS" | head -c 300)"
  fi
  if [ "$(api_json --arg id "$SMALL" '(.models // [])[] | select(.id == $id) | "\(.available) \(.reason)"')" = "false cloud_vm" ]; then
    ok "embed/status offers $SMALL as unavailable here too (cloud_vm)"
  else
    not_ok "embed/status does not mark $SMALL unavailable for the cloud_vm reason: $(printf '%s' "$EMBED_STATUS" | head -c 300)"
  fi
elif [ "$(api_json --arg id "$SMALL" '(.models // [])[] | select(.id == $id) | .available')" = true ]; then
  ok "embed/status offers $SMALL as available"
else
  not_ok "embed/status does not offer $SMALL: $(printf '%s' "$EMBED_STATUS" | head -c 300)"
fi

board_owner_api GET /setup-api/clawkeep/memory/provider
if [ "$API_STATUS" != 200 ]; then
  not_ok "the provider GET did not answer: $(api_error)"
  finish
fi
BEFORE_SOURCE=$(api_json '.source')
BEFORE_MODEL=$(api_json '.localModel // empty')
if [ "$BEFORE_MODEL" = "$SMALL" ] \
  && [ "$(api_json --arg id "$LARGE" '(.localModels // [])[] | select(.id == $id) | "\(.available) \(.reason)"')" = "false $REASON" ]; then
  ok "the provider GET: index on $BEFORE_SOURCE, local model $BEFORE_MODEL, $LARGE unavailable ($REASON)"
else
  not_ok "the provider GET does not say local model $SMALL with $LARGE unavailable: $(printf '%s' "$API_BODY" | head -c 400)"
fi
if [ "$CLOUD_VM" = 1 ]; then
  if [ "$(api_json --arg id "$SMALL" '(.localModels // [])[] | select(.id == $id) | "\(.available) \(.reason)"')" = "false cloud_vm" ]; then
    ok "the provider GET: $SMALL unavailable here too (cloud_vm)"
  else
    not_ok "the provider GET does not mark $SMALL unavailable for the cloud_vm reason: $(printf '%s' "$API_BODY" | head -c 400)"
  fi
fi

# ---- 2. every way of asking for the 4B is refused -------------------------------

# On a cloud VM: what is on disk and what the root step last ran, before any
# refusal, so "nothing was fetched" is a comparison rather than a guess.
if [ "$CLOUD_VM" = 1 ]; then
  # shellcheck disable=SC2016  # expanded on the board
  VM_BEFORE=$(board '
    echo "since=$(date +%s)"
    echo "files=$(ls -A "$REPO/data/embed/models" 2>/dev/null | sort | tr "\n" " ")"
    echo "step=$(systemctl show -p InvocationID --value clawbox-root-update@embed_model.service 2>/dev/null)"
  ')
  VM_SINCE=$(sed -n 's/^since=//p' <<<"$VM_BEFORE" | tail -n 1)
  note "before the refusals: $(grep -E '^(files|step)=' <<<"$VM_BEFORE" | tr '\n' ' ')"
fi

expect_refused() {  # LABEL STATUS KIND [REASON]
  if [ "$API_STATUS" = "$2" ] && [ "$(api_json '.kind')" = "$3" ] && { [ -z "${4:-}" ] || [ "$(api_json '.reason')" = "$4" ]; }; then
    ok "$1 is refused: $API_STATUS $3 ($(api_json '.reason // empty'): $(api_json '.error' | head -c 160))"
  else
    not_ok "$1 was not refused with $2 $3${4:+ ($4)}: $API_STATUS $(printf '%s' "$API_BODY" | head -c 300)"
  fi
}
# The reason every refusal must name on a cloud VM; elsewhere the kind is the check, as before.
VM_REASON=
[ "$CLOUD_VM" = 1 ] && VM_REASON=cloud_vm
board_owner_api POST /setup-api/clawkeep/memory/provider "{\"source\":\"local\",\"localModel\":\"$LARGE\"}"
expect_refused "the owner's switch to $LARGE" 409 local_model_unavailable "$VM_REASON"
board_api POST /setup-api/clawkeep/memory/provider "{\"source\":\"local\",\"localModel\":\"$LARGE\",\"confirm\":true}"
expect_refused "the assistant's switch to $LARGE with confirm: true" 409 local_model_unavailable "$VM_REASON"
board_owner_api POST /setup-api/embed/install "{\"model\":\"$LARGE\"}"
expect_refused "the owner's download of $LARGE" 409 local_model_unavailable "$VM_REASON"

# A cloud VM refuses the 0.6B and the move onto the box as well, in its one
# sentence — never `local_not_installed`, which would point at a download.
if [ "$CLOUD_VM" = 1 ]; then
  expect_vm_sentence() {  # LABEL
    if [ "$(api_json '.error')" = "$VM_SENTENCE" ]; then
      ok "$1 says why: $(api_json '.error')"
    else
      not_ok "$1 does not say the cloud-VM sentence: $(api_json '.error' | head -c 200)"
    fi
  }
  board_owner_api POST /setup-api/embed/install
  expect_refused "the owner's download of the model the box is set to" 409 local_model_unavailable cloud_vm
  expect_vm_sentence "the owner's download of the model the box is set to"
  board_owner_api POST /setup-api/embed/install "{\"model\":\"$SMALL\",\"force\":true}"
  expect_refused "the owner's download of $SMALL (Download again)" 409 local_model_unavailable cloud_vm
  board_owner_api POST /setup-api/clawkeep/memory/provider '{"source":"local"}'
  expect_refused "the owner's move of the index onto the box" 409 local_model_unavailable cloud_vm
  expect_vm_sentence "the owner's move of the index onto the box"
  board_api POST /setup-api/clawkeep/memory/provider '{"source":"local","confirm":true}'
  expect_refused "the assistant's move of the index onto the box with confirm: true" 409 local_model_unavailable cloud_vm
fi

# The box's own MCP server, started over stdio as a harness starts it.
# shellcheck disable=SC2016  # JavaScript, not shell
SESSION='
(async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const transport = new StdioClientTransport({ command: process.execPath, args: ["run", "mcp/clawbox-mcp.ts"], cwd: process.cwd(), stderr: "ignore" });
  const client = new Client({ name: "nano-ci", version: "1.0.0" });
  await client.connect(transport);
  const text = (r) => (Array.isArray(r.content) && r.content[0] && r.content[0].type === "text" ? r.content[0].text : "");
  const call = async (name, args) => { const r = await client.callTool({ name, arguments: args }); return { isError: r.isError === true, text: text(r) }; };
  const out = {};
  out.get = await call("memory_shard_provider_get", {});
  out.set = await call("memory_shard_provider_set", { source: "local", local_model: "qwen3-embedding-4b", confirm: true });
  console.log(JSON.stringify(out));
  await client.close();
  process.exit(0);
})().catch((err) => { console.error(String(err && err.message || err)); process.exit(1); });
'
# shellcheck disable=SC2016  # expanded on the board
RAW=$(board 'cd "$REPO" && exec timeout 180 bun -e "$1"' "$SESSION")
MCP=$(printf '%s\n' "$RAW" | grep '^{' | tail -n 1)
if [ -z "$MCP" ] || ! jq -e . >/dev/null 2>&1 <<<"$MCP"; then
  not_ok "the MCP session did not answer: $(printf '%s' "$RAW" | tail -n 3 | tr '\n' ' ' | head -c 300)"
else
  GET_TEXT=$(jq -r '.get.text' <<<"$MCP")
  if [ "$(jq -r '.local_model' <<<"$GET_TEXT" 2>/dev/null)" = "$SMALL" ] \
    && [ "$(jq -r --arg id "$LARGE" '.local_models[]? | select(.model == $id) | .runs_on_this_box' <<<"$GET_TEXT" 2>/dev/null)" = false ]; then
    ok "memory_shard_provider_get: local_model $SMALL; $LARGE runs_on_this_box false — $(jq -r --arg id "$LARGE" '.local_models[]? | select(.model == $id) | .why_not' <<<"$GET_TEXT" | head -c 160)"
  else
    not_ok "memory_shard_provider_get does not report $LARGE as not running here: $(printf '%s' "$GET_TEXT" | head -c 300)"
  fi
  if [ "$CLOUD_VM" = 1 ]; then
    if [ "$(jq -r '.on_box_model_on_offer' <<<"$GET_TEXT" 2>/dev/null)" = false ]; then
      ok "memory_shard_provider_get: no model on the box on offer — $(jq -r '.on_box_not_on_offer_because' <<<"$GET_TEXT" | head -c 160)"
    else
      not_ok "memory_shard_provider_get does not say no model on the box is on offer: $(printf '%s' "$GET_TEXT" | head -c 300)"
    fi
  fi
  if [ "$(jq -r '.set.isError' <<<"$MCP")" = true ] && grep -qiE "NOT_SUPPORTED_HERE|$REASON_WORD" <<<"$(jq -r '.set.text' <<<"$MCP")"; then
    ok "memory_shard_provider_set local_model $LARGE is refused: $(jq -r '.set.text' <<<"$MCP" | tr '\n' ' ' | head -c 200)"
  else
    not_ok "memory_shard_provider_set local_model $LARGE was not refused: $(jq -c '.set' <<<"$MCP" | head -c 300)"
  fi
fi

# Nothing moved: no 4B pick recorded, no 4B file fetched.
# shellcheck disable=SC2016  # expanded on the board
LEFT=$(board '
  pick=$(python3 -c "import json,sys; c=json.load(open(sys.argv[1])); print(c.get(\"memory_shard_local_model\") or \"none\")" "$REPO/data/config.json" 2>/dev/null || echo unreadable)
  files=$(ls "$REPO/data/embed/models" 2>/dev/null | grep -c "Qwen3-Embedding-4B" || true)
  echo "pick=$pick files=$files"
' | tail -n 1)
if [[ $LEFT == "pick=none files=0" || $LEFT == "pick=$SMALL files=0" ]]; then
  ok "nothing was written by the refusals ($LEFT)"
else
  not_ok "a refusal left something behind: $LEFT"
fi

# ---- on a cloud VM: nothing fetched, no root step, and no index/search half ------
if [ "$CLOUD_VM" = 1 ]; then
  # shellcheck disable=SC2016  # expanded on the board
  VM_AFTER=$(board '
    echo "files=$(ls -A "$REPO/data/embed/models" 2>/dev/null | sort | tr "\n" " ")"
    echo "step=$(systemctl show -p InvocationID --value clawbox-root-update@embed_model.service 2>/dev/null)"
    echo "lines=$(journalctl -u clawbox-root-update@embed_model.service --since "@$1" --no-pager -q -o cat 2>/dev/null | wc -l)"
  ' "${VM_SINCE:-0}")
  files_before=$(sed -n 's/^files=//p' <<<"$VM_BEFORE" | tail -n 1)
  files_after=$(sed -n 's/^files=//p' <<<"$VM_AFTER" | tail -n 1)
  if [ -n "$VM_SINCE" ] && [ "$files_after" = "$files_before" ]; then
    ok "no GGUF appeared: data/embed/models is as it was (${files_after:-empty})"
  else
    not_ok "data/embed/models changed during the refusals: before '${files_before}', after '${files_after}'"
  fi
  step_before=$(sed -n 's/^step=//p' <<<"$VM_BEFORE" | tail -n 1)
  step_after=$(sed -n 's/^step=//p' <<<"$VM_AFTER" | tail -n 1)
  step_lines=$(sed -n 's/^lines=//p' <<<"$VM_AFTER" | tail -n 1)
  if [ -n "$VM_SINCE" ] && [ "$step_after" = "$step_before" ] && [ "${step_lines:-x}" = 0 ]; then
    ok "no embed_model root step ran (its unit's invocation unchanged, no journal line since the first refusal)"
  else
    not_ok "an embed_model root step ran: invocation '${step_before}' -> '${step_after}', ${step_lines:-unreadable} journal line(s)"
  fi
  skip "index and search with the model on this box: local memory search is not offered on a cloud VM (no llama.cpp engine, TASK-3413) — memory search here runs in the cloud with ClawBox AI"
  finish
fi

# ---- 3. the 0.6B installs, indexes and searches as before -----------------------

board_owner_api GET /setup-api/clawkeep/memory
WAS_ENABLED=$(api_json '.enabled')
note "Memory Shard before: enabled ${WAS_ENABLED:-?}, location $(api_json '.location // "?"'), model $(api_json '.model // "?"')"

DIR=/home/clawbox/nano-ci-embed-${NANO_RUN_ID:-$$}
PHRASE="The lighthouse keeper on Sveti Ivan paints his bicycle teal every April"
SOURCE_ADDED=0 SWITCHED=0 ENABLED_HERE=0 RESTORED=0 PASS_ASKED=0
# The test's own deadline (run.sh hands it over), less a minute for the rest of
# the restore: the wait below never runs the test past it.
TEST_DEADLINE=$(( $(date +%s) + ${NANO_TEST_TIMEOUT:-1800} - 60 ))
# The full pass restore() asks for, waited out, and the runtime settled after
# it: on OpenClaw 2026.11.3 an owner's pass runs with the gateway held offline
# (src/lib/clawkeep-memory.ts), and the next test's first turn must not be
# sent into that hold. Notes only: the box is being put back, not judged.
wait_restore_pass() {
  local run='' left
  while [ "$(date +%s)" -lt "$TEST_DEADLINE" ]; do
    board_owner_api GET /setup-api/clawkeep/memory
    # A status read that failed says nothing about the pass: asked again.
    if [ "$API_STATUS" != 200 ]; then run="unreadable (HTTP $API_STATUS)"; sleep 5; continue; fi
    run=$(api_json '.run.status // empty')
    case "$run" in running|queued) sleep 5 ;; *) break ;; esac
  done
  note "the restore's full pass: ${run:-no run}"
  left=$(( TEST_DEADLINE - $(date +%s) ))
  if [ "$left" -le 0 ]; then
    note "no time left in this test to wait for the runtime to settle"
  elif wait_runtime_settled "$(( left < 300 ? left : 300 ))"; then
    note "the runtime settled after the restore's pass (${SETTLE_WAITED}s)"
  else
    note "the runtime did not settle after the restore's pass: ${SETTLE_STATE:-unknown}"
  fi
}
# A full pass the restore asked for: one that started, or one already running.
pass_asked() {
  case "$API_STATUS" in 200|202) PASS_ASKED=1 ;; 409) [ "$(api_json '.kind')" = running ] && PASS_ASKED=1 ;; esac
  return 0
}
restore() {
  [ "$RESTORED" = 1 ] && return 0
  RESTORED=1
  if [ "$SOURCE_ADDED" = 1 ]; then
    board_owner_api DELETE /setup-api/clawkeep/memory/sources "{\"path\":\"$DIR\"}"
    if [ "$API_STATUS" = 200 ]; then
      note "removed the test's folder from Memory Shard"
    else
      not_ok "could not remove the test's folder from Memory Shard: $(api_error)"
    fi
  fi
  # On the box with another model (an x86 board on the 4B): that model back,
  # and the full pass its index needs.
  if [ "$SWITCHED" = 1 ] && [ "$BEFORE_SOURCE" = local ] && [ -n "$BEFORE_MODEL" ] && [ "$BEFORE_MODEL" != "$SMALL" ]; then
    board_owner_api POST /setup-api/clawkeep/memory/provider "{\"source\":\"local\",\"localModel\":\"$BEFORE_MODEL\"}"
    if [ "$API_STATUS" = 200 ]; then
      board_owner_api POST /setup-api/clawkeep/memory/index '{"mode":"full"}'
      pass_asked
      note "the index is back on $BEFORE_MODEL; full pass asked for: $API_STATUS"
    else
      not_ok "could not put the index back on $BEFORE_MODEL: $(api_error)"
    fi
  fi
  if [ "$SWITCHED" = 1 ] && [ "$BEFORE_SOURCE" = cloud ]; then
    board_owner_api POST /setup-api/clawkeep/memory/provider '{"source":"cloud"}'
    if [ "$API_STATUS" = 200 ]; then
      note "the index is back on the cloud embedder"
      # It belongs to the model that wrote it: the full pass the switch needs.
      board_owner_api POST /setup-api/clawkeep/memory/index '{"mode":"full"}'
      pass_asked
      note "full pass for the cloud index asked for: $API_STATUS"
    else
      not_ok "could not put the index back on the cloud: $(api_error)"
    fi
  fi
  if [ "$ENABLED_HERE" = 1 ]; then
    board_owner_api POST /setup-api/clawkeep/memory/enable '{"enabled":false}'
    note "Memory Shard switched off again (this test switched it on): $API_STATUS"
  fi
  # The folder first (no longer a source, so no pass needs it): a wait cut
  # short by the deadline must not leave it on the board.
  # shellcheck disable=SC2016  # expanded on the board
  board 'rm -rf -- "$1"' "$DIR" >/dev/null
  if [ "$PASS_ASKED" = 1 ]; then wait_restore_pass; fi
}
trap restore EXIT
trap 'restore; exit 143' TERM INT

# shellcheck disable=SC2016  # expanded on the board
board 'mkdir -p "$1" && printf "# Island notes\n\n%s, and logs the ferry times in a green notebook.\n" "$2" > "$1/island-notes.md" && echo made' "$DIR" "$PHRASE" >/dev/null

# The owner's download, every time: Install when the GGUF is absent, and
# "Download again" when it is here — so the install path (install.sh's
# embed_model, now disk-checked and sha256-verified) runs on every board.
# An NDJSON stream whose last line says how it ended.
FORCE=false
[ "$(jq -r '.installed' <<<"$EMBED_STATUS")" = true ] && FORCE=true
# On a Jetson that download is still install.sh's own embed_model, as root —
# an x86 PC fetches the same file as the web server's user instead, since
# neither x86 install has the step (TASK-2418). The step's own journal lines
# since the click are the proof, not the route's word for it.
DL_SINCE=$(board 'date +%s' | tail -n 1)
# shellcheck disable=SC2016  # expanded on the board
out=$(board 'API_MAX_TIME=1500 owner_api POST /setup-api/embed/install "$1"' "{\"model\":\"$SMALL\",\"force\":$FORCE}")
last=$(printf '%s\n' "$out" | tail -n +2 | jq -c 'select(.success != null or .error != null)' 2>/dev/null | tail -n 1)
if [ "$(jq -r '.success // false' <<<"$last" 2>/dev/null)" = true ]; then
  ok "$SMALL $([ "$FORCE" = true ] && echo "downloaded again" || echo installed) through the owner's download (embed_model, verified): $(jq -r '.status // ""' <<<"$last")"
else
  not_ok "the $SMALL download did not finish: ${last:-$(printf '%s' "$out" | tail -n 2 | head -c 300)}"
  finish
fi
# shellcheck disable=SC2016  # expanded on the board
STEP_LINES=$(board 'journalctl -u clawbox-root-update@embed_model.service --since "@$1" --no-pager -q -o cat 2>/dev/null | grep -ci "memory-search model" || true' "$DL_SINCE" | tail -n 1)
if [ "${STEP_LINES:-0}" -gt 0 ] 2>/dev/null; then
  ok "the download ran as install.sh's embed_model root step ($STEP_LINES line(s) of it in the step's journal)"
else
  not_ok "no embed_model root step ran for the download: a Jetson's default slot must still come through install.sh"
fi
# shellcheck disable=SC2016  # expanded on the board
SUM=$(board 'sha256sum "$REPO/data/embed/models/Qwen3-Embedding-0.6B-Q8_0.gguf" 2>/dev/null | cut -c1-64' | tail -n 1)
if [ "$SUM" = 06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439 ]; then
  ok "the GGUF on the board is the catalog's: sha256 $SUM"
else
  not_ok "the GGUF on the board does not hash to the catalog's sha256: ${SUM:-unreadable}"
fi

if [ "$WAS_ENABLED" != true ]; then
  board_owner_api POST /setup-api/clawkeep/memory/enable '{"enabled":true,"setupComplete":true}'
  if [ "$API_STATUS" = 200 ]; then
    ENABLED_HERE=1
  else
    skip "Memory Shard could not be switched on here ($API_STATUS $(api_json '.error // .message // empty' | head -c 160)): the index/search half needs it"
    finish
  fi
fi

board_owner_api POST /setup-api/clawkeep/memory/sources "{\"path\":\"$DIR\"}"
if [ "$API_STATUS" = 200 ]; then
  SOURCE_ADDED=1
else
  not_ok "could not add the test's folder: $(api_error)"
  finish
fi

board_owner_api POST /setup-api/clawkeep/memory/provider "{\"source\":\"local\",\"localModel\":\"$SMALL\"}"
if [ "$API_STATUS" = 200 ] && [ "$(api_json '.model')" = "$SMALL" ]; then
  SWITCHED=1
  ok "memory search is on the box: $(api_json '.provider')/$(api_json '.model') ($(api_json '.engine'))"
else
  not_ok "the switch onto $SMALL did not land: $API_STATUS $(printf '%s' "$API_BODY" | head -c 300)"
  finish
fi

board_owner_api POST /setup-api/clawkeep/memory/index '{"mode":"full"}'
note "full pass asked for: $API_STATUS $(api_json '.run.status // .kind // empty')"
# 409 `running` is a pass already under way, which the poll below follows;
# any other refusal means no run will ever appear, so say so now rather than
# after the whole poll.
if [ "$API_STATUS" != 200 ] && [ "$API_STATUS" != 202 ] && ! { [ "$API_STATUS" = 409 ] && [ "$(api_json '.kind')" = running ]; }; then
  not_ok "the full pass on $SMALL was not started: $API_STATUS $(printf '%s' "$API_BODY" | head -c 300)"
  finish
fi
DONE="" STATUS_LINE=""
for _ in $(seq 1 120); do
  sleep 10
  board_owner_api GET /setup-api/clawkeep/memory
  RUN=$(api_json '.run.status // empty')
  STATUS_LINE="run ${RUN:-none} ($(api_json '.run.mode // empty')), location $(api_json '.location // empty'), model $(api_json '.model // empty'), files $(api_json '.files // 0'), chunks $(api_json '.chunks // 0'), identity $(api_json '.indexIdentity // empty')"
  case "$RUN" in
    running|queued|"") ;;
    *) DONE=$RUN; break ;;
  esac
done
note "after the pass: $STATUS_LINE"
if [ "$DONE" = succeeded ] && [ "$(api_json '.model')" = "$SMALL" ] && [ "$(api_json '.chunks // 0')" -gt 0 ]; then
  ok "the full pass on $SMALL succeeded: $STATUS_LINE"
else
  not_ok "the full pass on $SMALL did not succeed: $STATUS_LINE"
fi

# The embedder that answered: the proxy's /models, through the box's own token.
# shellcheck disable=SC2016  # expanded on the board
SERVED=$(board 'curl -sS --max-time 120 -H "Authorization: Bearer $(cat "$REPO/data/.local-ai-token")" "$DASHBOARD/setup-api/local-ai/embed/v1/models"' | tail -n 1)
if [ "$(jq -r '.data[0].id // empty' <<<"$SERVED" 2>/dev/null)" = "$SMALL" ]; then
  ok "the embedder answers as $SMALL"
else
  not_ok "the embedder does not answer as $SMALL: $(printf '%s' "$SERVED" | head -c 200)"
fi

QUERY="who paints a bicycle at the lighthouse"
if [ "$RUNTIME" = hermes ]; then
  board_owner_api GET "/setup-api/clawkeep/memory/search?q=$(jq -rn --arg q "$QUERY" '$q|@uri')&limit=5"
  # The route answers `results` (`hits` from an older shape is read too).
  if [ "$API_STATUS" = 200 ] && api_json '[(.results // .hits // [])[]?.path // empty] | join(" ")' | grep -q island-notes.md; then
    ok "the search for \"$QUERY\" finds the test's note on $SMALL (Hermes, ClawBox's index): $(api_json '(.results // .hits)[0] | "\(.path), score \(.score // "?")"')"
  else
    not_ok "the search for \"$QUERY\" did not find the test's note: $API_STATUS $(printf '%s' "$API_BODY" | head -c 300)"
  fi
else
  # shellcheck disable=SC2016  # expanded on the board
  FOUND=$(board 'timeout 300 openclaw memory search --json "$1" 2>/dev/null || timeout 300 openclaw memory search "$1" 2>&1' "$QUERY")
  if grep -q island-notes.md <<<"$FOUND"; then
    ok "openclaw memory search for \"$QUERY\" finds the test's note on $SMALL (OpenClaw's index)"
  else
    not_ok "openclaw memory search for \"$QUERY\" did not find the test's note: $(printf '%s' "$FOUND" | tr '\n' ' ' | head -c 300)"
  fi
fi

restore
finish
