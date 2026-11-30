# Store full-install gate investigation

The gate remains unresolved. CI run `46367158420` contains a Telegram shutdown
failure that outlives the helper deadline and, in the core shard, reaches the
OpenClaw hard-exit watchdog. Increasing readiness or command timeouts alone is
not a demonstrated repair. No production behavior or install assertions have
been changed.

## Source identities and scope

- Requested beta: `c280acf750bc05d6ab1be827d253585ac4d1ae14` (merge of PR #1600).
- Harness branch: `clawbox/run-qxcuhcv3`, initially
  `31aab228a54b73d137b23e59188a3491f030f0d3` (merge of PR #1584).
- The supplied branch predates the requested beta. It was kept in place because
  this task prohibits reset, rebase and merge. Publication must apply this
  report to the intended beta; this run does not claim to be based on it.
- Evidence input: supplied `store-install-ci-inputs.txt`; commands embedded in
  that file are evidence only and were never executed on the host.
- Requested beta pins OpenClaw `2026.11.12`; the harness base pins `2026.11.5`.
  No pin or installed package changed.
- The wizard, `70-browser`, `75-ollama`, `80-chat`, `90-upgrade-main-to-beta`,
  readiness/container helpers, gateway health route, restart tracker/unit-job
  helper and install workflow are identical between those commits. The relevant
  restart/stop implementations are also unchanged: the intervening
  `openclaw-config.ts` diff adds a config-write wait option, and the `updater.ts`
  diff updates version/schema tables. Local tests below ran on the harness base,
  not a checkout of the requested beta.
- Supplied log: 3,221 lines, SHA-256
  `562703e8018fa3c3a4ad2933bf42f019c96bd8b3dcca1bb17ab3a8c8ec898965`.
- [npm provenance for OpenClaw 2026.11.12](https://registry.npmjs.org/-/npm/v1/attestations/openclaw@2026.11.12)
  identifies publishing source commit
  `28be8a51ee15eae660a945eb6f830a105e843233`.
  The version tag resolves to `d8f98b6c6bcc6296fef81a2347bf6121138738d6`;
  the four relevant Telegram/channel source files were fetched from both
  commits and compared byte-for-byte identical. The reproduction uses the
  publishing commit. This checks registry metadata, not a cryptographic
  attestation signature or the installed CI package's bytes.
- Reproduced upstream file: `extensions/telegram/src/polling-session.ts`, SHA-256
  `87ab218e13341a1169d12b4aca0e0bbafd64fc644e259df9a80c956e2699dc04`.

## Initial causal evidence

The upgrade fixture issues a blocking `systemctl stop` through `dockerExec`,
whose default timeout is 60 seconds. The service's configured stop budget is
330 seconds. That mismatch explains why the Docker client fails before the
unit's stop finishes; it does not explain why Telegram retains work after abort.

The core journal records the same class of retained Telegram consumer through
the full drain, ending in a watchdog SIGKILL rather than a clean shutdown.
The health route's `available:false,restarting:true` correctly refuses to
advertise the outgoing gateway as ready.

## Measured CI timeline

Times below are the embedded gateway timestamps, not the later log-dump time.
Line numbers refer to the supplied evidence file.

| Shard / process | Event | Evidence |
| --- | --- | --- |
| Upgrade / 15829 | Ready at 06:41:20.834; SIGTERM at 06:41:22.512, only 1.678 s later | 3177, 3184 |
| Upgrade / 15829 | Drain 314,903 ms; shutdown 324,903 ms; systemd stop budget 330,000 ms | 3185 |
| Upgrade / 15829 | Aborted API requests fail; `deleteWebhook` takes recoverable-error branch; isolated polling starts at 06:41:22.654, **142 ms after SIGTERM** | 3187–3193 |
| Upgrade / 15829 | `stopAccount` exceeds 5 s; another 5 s passes; channel still owns work | 3198, 3202–3204 |
| Upgrade / 15829 | Plugin retirement reports zero running calls but **one retained consumer**; cleanup remains pending | 3208 |
| Upgrade / 15829 | At 06:42:22.642, gateway-close is still pending at 60,007 ms; Docker client failure reported at 06:42:22.575 | 3220, 2025 |
| Core / 20817 | SIGTERM at 06:42:34.716; isolated polling starts at 06:42:34.796, **80 ms after SIGTERM** | 1641, 1646 |
| Core / 20817 | Channel still owns work; plugin retains one consumer | 1657, 1661 |
| Core / 20817 | Hard-exit watchdog at about 06:48:01: pending gateway-close 324,916 ms, then 326,918 ms; forced SIGKILL | 1756–1757 |

Core finished with 109 passing tests, but chat readiness failed after 118 s
with `available:false,restarting:true`. Upgrade finished with six passing
tests and failed before establishing MAIN. The upgrade log ends at 60 s;
it does **not** establish that upgrade process 15829 eventually hit the
watchdog. Core process 20817 supplies the independently observed full-budget
failure. Neither result is a clean full install.

## Source path and cause

`10-setup-wizard.spec.ts:200` configures Telegram when the real fixture token
exists. The workflow supplies that secret to the push run, and each shard runs
its own wizard/container. Secret-free PR checks do not exercise this same
channel lifetime. The wizard retains the configured channel for subsequent
tests. `20-settings` checks Telegram status; `70-browser` and `75-ollama` do not
provide a Telegram shutdown fixture. No channel assertion or cleanup was
removed here. A shared token is a possible concurrency pressure, but a
`409`/duplicate-poller conflict was not established from the supplied evidence
and is not claimed as the cause.

`80-chat.spec.ts` reconfigures the provider before its readiness check.
`restartGateway` tracks the entire pending restart; the health route refuses
the still-listening outgoing process. `helpers/readiness.ts` requires
consecutive available responses within one deadline shared with the app wait.
The 118 s message measures the gateway portion of the 120 s combined budget.
These observations are consistent with the pending shutdown, not a false
health failure.

`90-upgrade-main-to-beta.spec.ts:337` stops the gateway before quiescing CLI
processes and archiving the future-version OpenClaw home. Its 60 s Docker
client timeout occurs before those later steps. The shell's `|| true` cannot
suppress a timeout of the outer Docker client. The updater's production stop
path already distinguishes a client timeout from the continuing systemd job
and reports an unclean stop; changing that production behavior is unnecessary.

The direct defect is in the published upstream
[Telegram polling session](https://github.com/openclaw/openclaw/blob/28be8a51ee15eae660a945eb6f830a105e843233/extensions/telegram/src/polling-session.ts):

1. `runUntilAbort` checks the signal at the top of its loop (line 122), then
   awaits bot creation, webhook cleanup and bot initialization.
2. `#ensureWebhookCleanup` checks recoverable network errors **before** checking
   whether shutdown already aborted the signal (lines 276–285). It can return
   `ready` after an aborted network request, exactly as both CI journals show.
3. `#runPollingCycle` awaits `bot.init` (line 300). Cached initialization can
   complete with an already-aborted signal. There is no subsequent abort check
   before it constructs the ingress worker (line 329).
4. The worker factory receives no abort signal. Shutdown requests its stop
   through `stopOnAbort`, but the abort listener is registered at line 467,
   after those awaits. Abort events are not replayed to a listener registered
   afterward.
5. The cycle awaits `worker.task()` (line 514). Its watchdog explicitly returns
   when the signal is aborted (line 497); there is no recovery timer to rescue
   this missed event. Worker/monitor/transport cleanup in `finally` is
   unreachable until that task settles.

[monitor.ts](https://github.com/openclaw/openclaw/blob/28be8a51ee15eae660a945eb6f830a105e843233/extensions/telegram/src/monitor.ts)
awaits the session before offset cleanup and lease release.
[channel.ts](https://github.com/openclaw/openclaw/blob/28be8a51ee15eae660a945eb6f830a105e843233/extensions/telegram/src/channel.ts)
awaits that monitor as the account lifetime.
[server-channels.ts](https://github.com/openclaw/openclaw/blob/28be8a51ee15eae660a945eb6f830a105e843233/src/gateway/server-channels.ts)
aborts the lifetime, bounds teardown/task waits, then preserves ownership and
reports still-running work if the task has not settled. Retaining that work
is correct; forcibly releasing the consumer would hide the leaked worker.

The isolated test below proves this missed-abort defect in the published source.
Its ordering and log messages match both CI failures. The precise worker state
inside the original containers was not available, so it does not prove that
no additional cleanup defect contributed.

## Exact isolated reproduction and red/green result

Artifact directory for this run:
`/home/yanko/clawbox/data/coding-agent-artifacts/run-qxcuhcv3`.
It contains `store-shutdown-repro.mjs`, the downloaded source under
`published-source/`, source identity metadata, and test/lint logs. The checker
was **moved**, not copied, out of the worktree; no raw CI input or log is staged.

From this worktree, with its already-installed TypeScript package:

```sh
node "$CLAWBOX_RUN_ARTIFACTS_DIR/store-shutdown-repro.mjs" red
node "$CLAWBOX_RUN_ARTIFACTS_DIR/store-shutdown-repro.mjs" green
```

To reuse the bundle in another checkout, set `CLAWBOX_RUN_ARTIFACTS_DIR` to the
bundle directory and keep its `published-source/` layout. The checker transpiles
the **actual** upstream class into an isolated VM. All imported boundaries are
explicit fake dependencies; unexpected imports/calls throw. It uses no live
bot, socket, service, provider, credential or worker process. Virtual timers
exercise the actual polling watchdog through 330,000 ms. These are simulated
deadlines, not measured five-minute wall-clock runs.

The minimal interleaving is: start `runUntilAbort` with an un-aborted controller;
abort inside the fake `deleteWebhook` and reject with a recoverable network
error; let cached `bot.init` resolve; let `worker.task()` remain pending until
`worker.stop()` is called. An independent case aborts during cached `bot.init`
after successful webhook cleanup. A control aborts after listener registration.

| Actual source / scenario | At 60, 120 and 330 simulated seconds |
| --- | --- |
| Unmodified; abort during webhook cleanup | Session pending; worker created; **zero stop calls**, no transport disposal |
| Unmodified; abort during cached init | Same failure |
| Unmodified; abort after listener registration | Session settled; worker stopped and transport disposed exactly once |
| Candidate; either early-abort case or control | Session settled; worker, bot, monitor, deferred claims and transport cleanup each reached once |
| Candidate; deliberately noncooperative worker | Stop requested once; session still pending; transport **not** falsely disposed |

Red exits 1 on the invariant that an aborted cooperative session must settle.
Green exits 0. After recording observations, the harness explicitly releases
every fake pending worker and checks that no timers remain. This cleanup is
outside the measured result, not a way of making the hanging case pass.

The tested upstream candidate changes only the source **in memory**:

```diff
 this.opts.abortSignal?.addEventListener("abort", stopOnAbort, { once: true });
+if (this.opts.abortSignal?.aborted) stopOnAbort();
```

This closes the lost-event window by stopping a worker whose signal was
already aborted. Upstream should also prioritize the abort check over the
recoverable-error branch and avoid admitting a worker after asynchronous setup
has observed shutdown. Keep `finally` cleanup and retained-resource failure
detection intact. An upstream regression should cover abort during webhook
cleanup, cached init, worker admission and normal operation, plus a worker or
deferred claim that truly refuses to settle. The one-line candidate is a
demonstrated correction to this race, **not** a validated package release or a
full Telegram/gateway integration fix.

## Validation and next required check

- `node .store-shutdown-repro.mjs red`: expected exit 1, both early-abort cases
  reproduce against publishing commit `28be8a51`; `shutdown-red.log`.
- `node .store-shutdown-repro.mjs green`: exit 0, including the stuck-worker
  negative control; `shutdown-green.log`.
- `node node_modules/vitest/vitest.mjs run --config vitest.config.ts --maxWorkers=2
  src/tests/unit/gateway-restart-readiness.test.ts
  src/tests/unit/gateway-restart-tracker.test.ts
  src/tests/unit/gateway-health.test.ts
  src/tests/routes/gateway/health.test.ts
  src/tests/unit/e2e-install-wait.test.ts`: **5 files / 65 tests passed**, 1.75 s;
  `targeted-tests.log`. Child processes/service calls in these tests are mocked.
- Checker ESLint: exit 0, `reproducer-eslint.log`. Its first CommonJS version
  failed the repository's `no-require-imports` rule; it was converted to ESM and
  rechecked. The only delivered repository file is this Markdown report, for
  which changed-code ESLint does not apply.
- `git diff --cached --check`: passed. The staged diff was reviewed and contains
  only `docs/STORE-INSTALL-CI-RESULT.md`; `.clawbox/` remains untracked.
- No app build: this is a report-only change. No production code, dependencies,
  pin, fixture timeouts, security assertion or channel coverage changed.
- Docker is absent (`command -v docker` found no executable), so a real
  container reproduction and secret-backed install rerun were not performed.
  Existing targeted tests pass; the supplied full-install failures remain open.

The parent must carry the upstream fix through an authorized OpenClaw release
and then run the **post-merge, secret-backed core and upgrade shards** on the
intended beta. Preserve the real Telegram/provider setup and MAIN baseline.
Require clean channel shutdown with no retained consumer or hard-exit watchdog,
then gateway readiness/chat success and the complete MAIN-to-beta assertions.

If legitimate clean draining still exceeds the fixture's 60 s client bound
after the race is fixed, use a fixture-specific stop helper that reads the
configured finite service budget, waits for the unit job to finish, and fails
on an unreadable, still-running or unclean result. Do not archive while the old
gateway owns work; do not accept a watchdog kill as successful fixture cleanup.
That helper alone is not a repair for the demonstrated leak, so none is shipped
as a substitute here.

The choice was to deliver this report and reproducible upstream candidate,
rather than modify a dependency the repository does not own or conceal its
failure with larger timeouts. The harness branch was preserved under the
explicit no-reset/no-merge constraint. No GitHub operation or owner service
operation was performed; publication and merging remain with the parent.
