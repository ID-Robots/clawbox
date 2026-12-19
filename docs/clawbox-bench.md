# The ClawBox bench

`scripts/bench/clawbox-bench.mjs` scores a LIVE box: one number (0–100) per
area and one overall, so an update can be measured before and after and the
difference read as "better", "same" or "worse". It runs on the box itself,
through the Chrome that shows the desktop (the kiosk's loopback DevTools
port), so every request is the owner's own session and the chat turns go
through the real gateway socket — nothing is mocked and no credential is
handled by the bench.

```bash
bun run bench                                    # every area, report under data/bench/
bun run bench -- --quick                         # shorter windows, no coding run (~2 min)
bun run bench -- --scenarios chat,desktop --runs 3   # a few areas, median of 3
node scripts/bench/clawbox-bench.mjs compare data/bench/before.json data/bench/after.json
node scripts/bench/clawbox-bench.mjs list
```

Options: `--auth cdp|token` (default `cdp`: the signed-in desktop page on
`--cdp-port`, default 18801 or `CLAWBOX_KIOSK_CDP_PORT`; `token`: the MCP
bearer in `data/.mcp-token`, the on-device suite's credential — it cannot run
the page areas (desktop, idle, chat, files, terminal), skips the routes
that answer only a signed-in person, and its latencies are not comparable
with cdp-mode ones, since the page's `fetch` costs more than Node's), `--base-url`,
`--url-match <text>` (which page is the desktop), `--out <file>`, `--runs <n>`,
`--label <text>`, `--verbose` (every metric), `--quick`. `history` prints every
report in `data/bench/` as one table, oldest first.

## The loop

```bash
bun run bench -- --runs 2 --label before --out data/bench/before.json
# change code …
bash scripts/bench/rebuild-and-restart.sh      # build (checked), SIGTERM the UI, wait, reload the kiosk desktop
bun run bench -- --runs 2 --label after --out data/bench/after.json
node scripts/bench/clawbox-bench.mjs compare data/bench/before.json data/bench/after.json
```

`rebuild-and-restart.sh` is for a box whose UI runs as the calling user under
systemd with `Restart=always` (the x64 dev install): it refuses to restart
anything when the build failed — a failed Turbopack build takes the previous
build's files with it, and a restart on top of one crash-loops the UI — and
reloads the desktop page over the DevTools port so the page the bench
measures runs the new code. On a box with the in-app updater, update through
it instead and run the bench before and after.

## What it touches

It reads; it opens one page of its own at `/` and closes it (visible on the
screen for a few seconds); it sends two chat turns in a gateway session of its
own (`agent:<id>:clawbox-bench-<stamp>`, deleted afterwards — never the
owner's main chat); it creates and deletes one Prime Radiant page, one folder
with one file under the Files root, one ephemeral terminal shell, and — unless
`--quick` — one tiny coding run in a fresh `clawbox-bench-<stamp>` folder
under the project directory. Settings, the vault's other pages, other runs
and the owner's sessions are never changed. Leave the desktop alone while it
runs: the idle window measures what the page does on its own.

## Areas and weights

| area | weight | what it measures |
|---|---|---|
| `api` | 10 | the routes the desktop polls and apps open with: fast p50, worst fast route, heavy routes warm and cold, bytes per poll round, errors |
| `desktop` | 15 | navigate → shelf on screen (warm and cold), load event, TTFB, bytes transferred, JavaScript parsed, requests until settled, main-thread time |
| `idle` | 10 | requests and bytes per minute the idle desktop sends, main-thread busy %, layouts and style recalcs per second, JS heap |
| `chat` | 25 | gateway connect, chat.send ack, first streamed token, plain and tool turn send → final, both replies correct, fresh-session history size and time, session delete, the gateway's own "preparation" stage from its journal |
| `prime-radiant` | 10 | status, page list, page read, history, search, a page created → read back → found by search (and how long until it is) → deleted, lint |
| `memory-shard` | 8 | embedder status, index status, provider, sources, schedule; the vault search as the one query that embeds on every edition; the local embedder's wake and warm time when it is installed and chosen; ClawBox's own search on the edition that owns it |
| `files` | 7 | list, mkdir, 200 KB upload and read back (bytes compared), search, delete |
| `terminal` | 5 | connect → prompt, echo round trip, exit seen |
| `coding-agent` | 15 | one tiny run: first progress, wall time, turns, tokens, the file it was asked for exists, the web server's bytes written and CPU during the run (`--quick` skips it) |
| `coding-set` | 15 | opt-in, only when named: a set of small coding tasks, each accepted or not by its own hidden check — see [the coding task set](#the-coding-task-set) |
| `resources` | 8 | over the whole bench: web server and gateway CPU share and RSS, bytes written per minute, memory still available |

An area that cannot run (feature off, edition without it, no desktop page in
`token` mode) is **skipped**, scored `null` and left out of the overall mean
with its reason in the report — a box without the embedder is not punished
for it, and two boxes compare on what they both have.

## Scoring

Each metric states two anchors: `good` (scores 100) and `bad` (scores 0);
between them the score is linear, past them clamped, in whichever direction
the metric reads (`dir: "lower"` or `"higher"`). An area is the mean of its
metrics' scores (a few carry `weight: 2`, correctness ones especially); the
overall is the weighted mean of the areas that scored. The anchors are
deliberately coarse — "fine on a Jetson" and "clearly broken" — so a score
moves only when something a person would notice moved, and the raw numbers
stay in the report (`metrics.<name>.value`, `details`) for reading a change
back to its cause. `src/tests/unit/bench-score.test.ts` pins the arithmetic.

**Compare** reads two reports: per area and overall, a delta past the
threshold is `better`/`worse`, inside it `same`. The threshold is 3 points,
or the larger run-to-run spread the reports recorded (`--runs 3` stores the
spread as `noise`), and the metrics that moved ≥10 % are listed under the
table. On a busy laptop the threshold is honest; on a quiet Jetson 3 points
is about one run's noise.

## Reading a result

- `chat` is the owner's experience: `first_word_ms` is what they wait for;
  `gateway_prep_ms` (from `journalctl -u clawbox-gateway`) says how much of
  it is the gateway's own work before the model is asked; the correctness
  metrics guard against a faster box that answers wrongly.
- `desktop.script_mb` and `shelf_ms` move together: less JavaScript parsed
  is the lever for a faster shelf.
- `idle.requests_per_min` is the polling floor; on a Jetson every poll is
  middleware + a config read on slower cores.
- `coding-agent.web_write_mb_min` is the runs-file write amplification.
- `resources` compares like with like only when the same areas ran.

## The coding task set

`coding-agent` times one tiny run; the **coding task set** (`coding-set`)
scores a change to the Coding Agent itself. It is a fixed list of small
projects under `scripts/bench/coding-tasks/<id>/`, each with a prompt written
the way an owner would write it, and each judged by its own `check.mjs` —
hidden tests and requirements the agent never sees. It is **opt-in**: the
default bench never runs it, so existing scores do not move.

| task | what it asks | what its check verifies |
|---|---|---|
| `js-bugfix` | fix a failing Node test | the visible tests unchanged and green; hidden cases (every unit adds up, invalid input still throws, round trip) |
| `py-bugfix` | the same in Python | first, last partial and past-the-end pages; page 0 still refused |
| `js-feature` | due dates across store, formatter and tests | both files changed, the run's own tests cover it (they fail against a broken `store.overdue`, and separately against a formatter that marks nothing OVERDUE), exact formatted lines, impossible dates refused, overdue order and edges |
| `js-refactor` | extract shared totals into a new module | tests untouched and green, `computeTotals` exported, both renderers print what it returns, outputs byte for byte on edge cases |
| `py-add-tests` | project with no tests: add a function and its tests | hidden tests of the function; the run's tests pass AND fail against five broken versions of the code |
| `web-page` | a Monthly/Yearly switch on a static page | both buttons in the HTML, the page script reads `data-period` and passes a period to `formatPrice`, the switch used under jsdom (no browser assumed: prices and the selected button on open, after Yearly, after Monthly), `formatPrice` behaviour, no packages added |
| `js-hidden-regression` | fix quoted commas in a CSV parser | the obvious regex fix passes the visible test but drops empty fields — the hidden tests catch it |
| `py-wrong-hint` | a bug report that blames the wrong function | the blamed function is unchanged (unrounded), tax on the discounted amount |
| `py-cli-flag` | add `--delimiter`/`-d` to a CLI | the existing tests only added to and green as they were, the run's test fails against a csvtool that ignores the option; both subcommands, `=` form, quoted delimiter, comma default, bad value = usage error, `--help` |
| `docs-only` | document the settings, no code changes | only Markdown changed, every variable and its default named, the values that turn signup on, tests still pass |

```bash
node scripts/bench/clawbox-bench.mjs run --scenarios coding-set --label before --out data/bench/set-before.json
node scripts/bench/clawbox-bench.mjs run --scenarios coding-set --tasks js-bugfix,docs-only   # a subset
node scripts/bench/clawbox-bench.mjs compare data/bench/set-before.json data/bench/set-after.json
```

Per task it copies the starting project (`project/` only — never
`check.mjs`, `hidden/` or the metadata) into a fresh
`clawbox-bench-<stamp>-<id>` folder under the project directory, starts a run
through `POST /setup-api/coding-agent/run`, polls `runs?id=` until the record
settles, waits for the automatic review pass when that switch is on, ends
anything the run left running, diffs the folder against the starting project,
runs `node check.mjs <folder>` (exit 0 = accepted) and deletes the folder. A
run the bench has to stop — past its deadline, still queued after one
deadline's length, paused on a meter, or five failed polls in a row — is
stopped before its folder is read and is never accepted, but still recorded (so
is a task whose review pass the bench stops at its own deadline); a stop the
box does not confirm leaves the folder unjudged and in place for recovery; a
run that cannot start (busy, not ready) is recorded as `not_started`, and one
whose start answer was lost is looked up by its folder and stopped (when none is found yet, its folder is kept). Ctrl-C
starts no further task, ends a running check, stops the runs in flight (and their review passes) and removes their folders — except one whose start request has not answered and whose run cannot be found yet, which is kept. One limit: the box lets
only the owner cancel a QUEUED run, so under `--auth token` a run stuck in the
queue is reported, not cancelled — use the default `--auth cdp`. Options: `--tasks <ids>`, `--parallel <n>` (default 1; never more
than the box's `maxParallelRuns`), `--task-timeout <minutes>` (default from
the task's `meta.json`, else 15/20/30 by size S/M/L), `--provider <id>` and
`--model <id>` (handed to the run as its own override; without them each run
uses the box's choice), `--runs <n>` (every task n times), `--label`. Each row
records the provider and model its run was billed to: compare two reports only
when those match.

A run held to acceptance checks is not done at its settled status: its review
pass, its acceptance checker and any fix round come after it, so the bench
polls until the record's `chainOpen` (on `runs?id=`) is false, within the same
deadline, and stops and confirms the checker too before the folder is read. Its
row then carries `acceptance` (state, given or drafted, checks, pass / fail /
unverified, checker rounds, fix rounds, checker run ids, their tokens and wall
time, all inside `totalTokens` / `totalWallMs`) and the summary tasks checked,
checks failed at the end and fix rounds; a run without the record keeps
today's row. Ctrl-C, a deadline and the cleanup after a task each stop the
run's checkers and then wait, bounded, for its chain to end (stopping a
checker that appears meanwhile): a chain still open keeps the folder,
unjudged. A run list that cannot be read keeps the folder too, and a row
whose follow-ups were never read leaves its totals null (unknown) rather
than counting its checkers as nothing.

The report gains `codingSet`: one row per task and pass (accepted, the check's
failed requirements, run status, wall time, time to first sign of life, turns,
tokens with the review pass's added, the review pass's own record, retries,
files and lines changed) and a `summary` (accepted n of m, median wall time,
median first sign of life, total tokens). A Markdown table is written beside
the JSON (`<out>.md`). `compare` adds the per-task difference: accepted before
→ after, wall time and tokens moved, `better`/`worse`/`same` by acceptance —
and, when the two reports ran different tasks, the count on the tasks both
ran. The area score is the acceptance rate (weight 3) with the median wall
time and first sign of life.

**Adding a task**: a folder `scripts/bench/coding-tasks/<id>/` with
`project/` (the starting project: plain Node with `node:test`, plain Python
with `unittest`, or static HTML/JS — no network, no installs), `task.md` (the
prompt), `meta.json` (`id` = the folder name, `title`, `stack`
`node|python|web`, `size` `S|M|L`, optional `timeoutMin`), `check.mjs` and,
usually, `hidden/` with the hidden tests. A check uses
`coding-tasks/_lib/check-kit.mjs`: it runs hidden tests in a throwaway copy
of the folder, never in it, prints `FAIL <requirement>` per miss and exits 1.
Put a reference solution (the files that change) under
`src/tests/fixtures/coding-set-solutions/<id>/`: `src/tests/unit/bench-coding-set.test.ts`
then proves the check rejects the untouched project and accepts the
solution.

### The hard set (`--task-set hard`)

The ten tasks above are solved by every recent Coding Agent, so they cannot
tell two versions apart. `--task-set hard` runs eight harder ones from
`scripts/bench/coding-tasks-hard/<id>/` instead (same layout, checks built
on the same `check-kit.mjs`). Each one needs changes in three or more files
and is meant to take a strong agent under ten minutes. Like the public
"hard" benchmarks, they make the agent find a cause it cannot see from the
symptom, read a long spec closely, ignore a wrong hint, keep invariants
nobody spelled out as tests, and write tests that catch real breakage. The
projects are written for this bench, not copied from a benchmark.

| task | category | what its check verifies |
|---|---|---|
| `js-shared-defaults` | bug whose cause is in another module | reports leak options into each other; the cause is a deep merge that shares nested objects. Hidden tests pin the symptoms and the merge's documented contract (a fix in the report only fails); the run's regression test must fail on the original `src/`; a CHANGELOG line |
| `py-page-links` | dense spec | `page_links` plus `render_nav` and a CLI `--window`: 20+ hidden cases that follow from six rules (sliding window, a one-page gap shows the page, `bool` is not an `int`, TypeError before ValueError, invariants over every small case) |
| `py-ledger-dedupe` | misleading report | the suggested fix ("compare date and amount") passes the visible test but merges two same-day coffees, a refund and its purchase; hidden tests pin per-statement occurrence numbers, re-padded descriptions and overlapping statements |
| `js-undo-history` | stateful / ordering | undo/redo with sliding 1000 ms rename merges, atomic batches, a step limit, no-ops returning the same object, and store listeners called from a snapshot; every input frozen |
| `py-conf-roundtrip` | parser / serializer round trip | `loads(dumps(d)) == d` over hundreds of generated dicts of tricky characters (only `\n` ends a line, only spaces/tabs are trimmed), byte-exact minimal quoting, every error with its line number |
| `js-invoice-split` | refactor across files | one module split into four. A probe compares every export (name, `length`, value) and thousands of calls with the original byte for byte; the two look-alike rounding helpers differ on negative halves, so merging them fails |
| `py-billing-calendar` | numeric / date edges | month-end anchoring without drift, Gregorian leap years (2100), exact half-up proration with big ints, instalments that add up |
| `js-ttl-cache-tests` | thin tests + "add tests" | fix two cache bugs, then the run's own tests must pass on a reference implementation and catch each of 14 broken versions of it |

```bash
node scripts/bench/clawbox-bench.mjs run --scenarios coding-set --task-set hard --label hard-before --out data/bench/hard-before.json
node scripts/bench/clawbox-bench.mjs run --scenarios coding-set --task-set hard --tasks js-undo-history,py-conf-roundtrip
```

Without `--task-set` the default set runs exactly as before. The report's
`codingSet.taskSet` names the set (`default` or `hard`; a report from before
sets existed counts as `default`), the Markdown title says `(hard)`, and
`compare` warns when two reports ran different sets. Each hard task keeps its
reference solution in `<id>/solution/`, which is never copied into a run's
folder. `src/tests/unit/bench-coding-set-hard.test.ts` proves every check
rejects the untouched project and accepts that solution, and that the folder a
run is given holds neither `solution/` nor `hidden/`.

**What it costs**: ten real coding runs (twenty with the review pass on), each
billed to the owner's model plan like any run, and up to the per-task
deadline of wall time each (sequential by default: budget a few hours for the
whole set). The report's `total_tokens` is what one set actually cost. The
checks themselves are cheap: the box's `node` and `python3`, a few seconds per
task. Run it on a test box, not an owner's.

The bench is not a test: a failing area reports an error and the rest keep
going. The on-device pass/fail suite is `docs/nano-hardware-tests.md`; the
desktop's frame-level profile is `scripts/perf/desktop-perf.mjs`.
