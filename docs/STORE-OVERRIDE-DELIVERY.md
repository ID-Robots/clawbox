# Telegram override delivery: isolated official transaction

The published OpenClaw `2026.11.12` updater **successfully captured, staged,
replayed and activated the exact Telegram correction** through its documented
`--reapply-local-overrides` transaction. This supersedes the earlier report's
inference that the stock content mismatch alone prevented supported replay.

The requested maintenance integrity criterion did not pass: after an additional,
unapproved edit to the isolated active bundle, `update repair` completed without
an integrity refusal. Core's recovery result checks structure, not the exact
previously admitted overlay. Accordingly this run adds evidence, not production
installer wiring. It does not establish that local overrides are universally
unsafe or unsupported; it establishes the narrower contract and its tested limit.
The secret-backed core/MAIN-to-beta upgrade gate remains outstanding.

## Inputs and isolation

- Source branch: `clawbox/run-qxcuhcv3`, starting clean at
  `a8d3ab7be4ff97b075300bb7499147e85b505290`, containing beta
  `c280acf750bc05d6ab1be827d253585ac4d1ae14` and the earlier reports and
  CI-hygiene correction. No branch integration was needed.
- Supplied input: the earlier delivery report. Its temporary checker was not
  supplied to this run; previous artifact directories are outside the harness's
  permitted evidence scope. This run reacquired the exact official package and
  constructed a new isolated experiment.
- Exact artifact: `https://registry.npmjs.org/openclaw/-/openclaw-2026.11.12.tgz`.
  Archive size: 111,003,962 bytes. SHA-256:
  `417c925b4e3fcd95717d22a1e5d3e2189a9c5bc135c47be740cb46bda13e7978`.
  Registry SHA-512 integrity was checked over the complete archive:
  `sha512-YI/DYLQ3t59tMQoWcePggR0X56QUu7odOQf1wj4uNUURjPqdMuUktnxr+E/JKD3zM9NVlgOZwXNubyzGqv+3Hg==`.
- Runtime bundle: `dist/polling-session-DQAYqsbX.mjs`, stock SHA-256
  `8c49347dd926bbeb278d14a1b93b978ddbf60c23b2f4fc0d8954dc9a5923498a`;
  written correction SHA-256
  `89e8b98c72cc825c4bc3943c0341481f01f93c32fc048055a4b29235ee70a4be`.
- Unchanged vendor content inventory SHA-256:
  `94f3746b055f1c02041edb4589e6bf67861f533c45a0a66314d0b0b77bd5fffa`.
  Unchanged vendor path inventory SHA-256:
  `4a9618d7798011fa3e97383dc47342bc11c33ba809cd3fdb1095bf07319a0362`.

The package is installed with its genuine npm lifecycle scripts into a private
prefix below this run copy's ignored scratch directory. A Bubblewrap namespace
hides host homes, configuration and service sockets, clears inherited environment
variables, and confines writes to experiment storage. CPU affinity and thread
limits cap work at two CPUs. Installation initially downloaded dependencies;
subsequent commands use the same npm cache with networking isolated. No host
package, provider credential, channel, Gateway, UI, team, service or device
setting is changed. No registry pin change or GitHub publication is performed.
The minimal fixture config selects local mode, loopback and token authentication
with an explicitly fake token; it contains no channel accounts or providers.
Telegram execution is covered separately by the compiled-class fake-bot tests.
This is an updater eligibility fixture, not the real-channel install fixture.

The first sandbox used temporary filesystem ancestors. Its stock update timed
out during Doctor, and recovery subsequently refused a config write. Those
failures are retained as evidence, not reported as a successful transaction or
as proof that local overrides are unsupported. A second private prefix uses
stable, experiment-owned directory ancestors and reuses the existing npm cache.

## Compiled-output regression checks

The three exact edits recheck abort after awaited webhook cleanup, after awaited
bot initialization, and immediately after registering the abort listener. Early
returns remain inside the outer bot/transport cleanup scope. Worker, monitor
and deferred-claim waits remain intact.

The checker writes the compiled output, reads it back, checks its full hash,
and executes the shipped class with explicit fake bot, worker and monitor
boundaries. TypeScript only converts module syntax for the VM; the shipped
liveness/backoff/transport implementations remain present. Virtual timers are
identified as simulated time, not wall-clock shutdown measurements.

- Stock red run: webhook, init and worker-admission abort each fail to settle
  after 330 simulated seconds; normal late abort passes.
- Written-output green run: 15 tests pass, including all four abort orderings.
- A stuck worker and a stuck deferred claim remain pending at 60, 120 and 330
  simulated seconds. Bot and transport ownership is retained. Test-owned
  deferreds are released only after these assertions, so no test job remains.
- The experiment's patch writer refuses unknown input/output bytes, unsupported
  versions, missing shape/layout, symlinks and hardlinks. Duplicate application
  succeeds only for the exact known output hash. These are the patch writer's
  guards, not a claim that core's explicit trust flag rejects arbitrary edits
  that an operator deliberately authorizes.

## Transaction results

The original and fresh stock installations both passed the actual published
`collectPackageDistContentInventoryErrors` check with `errors: []` and
`verifyPackageUpdateRecovery` with `serviceRestartSafe: true`, version
`2026.11.12`. The latter checks package structure and version; it is not by
itself a content-hash attestation.

The first real stock update used the official tarball and `--no-restart`, with
a 120-second overall budget. It returned `update-activation-timeout` during
Doctor and explicitly left recovery pending. The first repair waited for the
core-owned plugin lifecycle lease to expire, then refused with
`included config target changed since last load`; a retry returned the same
error. No lease, config proof, receipt or inventory was manually cleared or
rewritten. The failed fixture remains separate from the fresh prefix.

The fresh prefix's local edit was only a seed for core capture. The real update
then returned the following result, without editing any inventory or validator:

```json
{
  "status": "ok",
  "localOverrides": {
    "status": "applied", "modified": 1, "added": 0, "deleted": 0,
    "applied": 1, "conflicts": [], "warnings": []
  },
  "recovery": { "serviceRestartSafe": true, "version": "2026.11.12" }
}
```

Wall time was 292.247 seconds; core reported 288,855 ms. Both before and after
build IDs were `2026.11.12-release-d8f98b6c6bcc-2026-11-28T19-31-46.036Z`.
The transaction performed candidate validation, configuration/database snapshot,
private replay, atomic package exchange, Doctor, activated startup verification
and plugin convergence. Core retained its own override recovery bundle and
package backup. The selected non-default fixture state/config caused service
management to be skipped, and `--no-restart` was explicit. The startup checks are
not evidence of a managed Gateway restart or a real Telegram connection.

Core's recovery manifest was
`update-recovery/openclaw-local-overrides-IXUxJ0/manifest.json`, SHA-256
`3a21fd0c216502d590e5ce909d29e958eec148ef1cb5b5b8aaf2d1c9839df89e`.
It recorded the original baseline hash, mode, path and saved payload location.
Its single saved payload had the exact correction hash above. This is a real
core-created recovery record, not an invented vendor attestation. It records
the baseline hash; it does not contain a hash of the corrected payload.
Vendor inventories and `package.json` stayed byte-for-byte unchanged
(`package.json` SHA-256
`90f3fa0c85cae9e5c92f3189d4e5a79e29b5af6d0147dfb0bf60c7228daa57cc`).

| Subsequent command/control | Actual result in this run | Meaning |
| --- | --- | --- |
| `update repair --no-restart --yes --json --timeout 300` on admitted output | Exit 0, 74.367 s; `coreUpdate: completed`, `status: warning` | Maintenance completed; the warning concerned the fixture's fake plaintext gateway token. |
| Update with a same-version tarball containing an extra harmless comment | Exit 0, 67.958 s; `status: skipped`, `reason: already-current` | Active approved bytes stayed unchanged. The candidate was not activated, but no content-integrity refusal occurred. |
| Append an unapproved comment to the active isolated bundle, then run the same repair command without `--reapply-local-overrides` | Exit 0, 69.673 s; `coreUpdate: completed`, `status: warning` | Unknown bytes remained. Only the same fake-token advisory was reported; this fails the requested post-admission tamper-refusal criterion. |
| Published stock content validator on those unknown bytes | Exit 1, 5.130 s; content mismatch | The original validator remained useful and unchanged. Its accompanying structural recovery probe still returned `serviceRestartSafe: true`. |
| Exact patch writer on those unknown bytes | Exit 1, 0.153 s; `unknown input bytes` | Downstream version/hash guard refused the edit without overwriting it. |

The active tamper was exactly `\n// unapproved post-admission local edit\n`,
producing SHA-256
`b5e2b09e886f68965928a7df9612d5502eb2c5f605d04a049c45a4799255f09f`.
An independent audit of all 19,019 vendor inventory entries against the vendor
baseline plus the one approved replacement found 19,018 matches and exactly
that unexpected bundle hash. This analyst check was never supplied to core as
a forged receipt or admission manifest. The modified candidate tarball was
125,784,734 bytes, SHA-256
`6a7415ca3be193926b013f667b0d7d0191b11031a423563f272b38396d7c8b49`;
its vendor inventories were unchanged too.

## Reproduction and exact source contract

The evidence archive contains `fixture/run-isolated.mjs`, the exact tarball,
one shared npm cache, both private prefixes, core-created state/backups, and
`fixture/logs/<phase>.{log,json}`. The runner clears environment variables, uses
the private prefix/config/state, and accepts a phase name plus `offline` or
`online`. These commands were run from the repository copy; paths under
`/tmp/lab` exist **inside the namespace**, not on the host. Do not substitute a
live installation. The fixture is intentionally left with the final tamper for
inspection; replay from scratch requires a fresh private prefix/state.

First obtain the retained `run-835sm3ix` evidence archive and set `ARCHIVE` to
its directory below. The runner and packages are not included in a Git checkout.
Restore the archive's `fixture/` into an unused `LAB`; the guards refuse a
missing runner or an existing destination, including a dangling symlink. This
copies the retained evidence, including its final tampered state; prepare the
fresh private prefix/state described above before replaying the recorded
transaction sequence. Keep the original archive unchanged.

```bash
set -eu
ARCHIVE=/path/to/run-835sm3ix
LAB=.scratch/override-delivery-run-835sm3ix
test -f "$ARCHIVE/fixture/run-isolated.mjs"
test ! -e "$LAB"
test ! -L "$LAB"
mkdir -p -- "$(dirname -- "$LAB")"
cp -a -- "$ARCHIVE/fixture" "$LAB"

# Initial dependency acquisition used the same command with prefix (not
# prefix-clean), online networking and without --offline.
env -u NODE_ENV node "$LAB/run-isolated.mjs" clean-stock-install offline \
  /usr/bin/npm install --global --prefix /tmp/lab/prefix-clean \
  --offline --no-audit --no-fund --foreground-scripts \
  /tmp/lab/openclaw-2026.11.12.tgz
env -u NODE_ENV node "$LAB/run-isolated.mjs" clean-stock-verify offline \
  /usr/bin/node /tmp/lab/verify-stock.mjs
env -u NODE_ENV node "$LAB/run-isolated.mjs" seed-known-override offline \
  /usr/bin/node /tmp/lab/known-polling-patch.mjs \
  /tmp/lab/prefix-clean/lib/node_modules/openclaw
env -u NODE_ENV node "$LAB/run-isolated.mjs" official-override-update offline \
  /usr/bin/env npm_config_offline=true /usr/bin/node \
  /tmp/lab/prefix-clean/lib/node_modules/openclaw/openclaw.mjs update \
  --reapply-local-overrides --tag /tmp/lab/openclaw-2026.11.12.tgz \
  --no-restart --yes --json --timeout 300
env -u NODE_ENV node "$LAB/run-isolated.mjs" admitted-override-repair offline \
  /usr/bin/env npm_config_offline=true /usr/bin/node \
  /tmp/lab/prefix-clean/lib/node_modules/openclaw/openclaw.mjs update repair \
  --no-restart --yes --json --timeout 300
```

For the candidate control, the update command used
`/tmp/lab/tampered-openclaw-2026.11.12.tgz` as `--tag`. For the active control,
only the private bundle was appended with the comment quoted above; the repair
command and all core metadata stayed unchanged. Phase JSON records retain the
actual argument arrays, elapsed time, exit code and signal.

The shipped `docs/cli/update/how-updates-run.md`, “Local packaged overrides,”
documents explicit trust in local edits, matching target baselines, private
replay and separate rollback checks. The implementation agrees with that
narrow contract:

- `dist/package-update-steps-4xPndsEe.mjs`, SHA-256
  `527ec0da163951285371a7d37658803387a890eaf051ba4e6b8e4f07fb0ed487`:
  `captureLocalPackageOverrides`, `preflightLocalOverrides` and
  `applyLocalPackageOverrides` preserve and replay against the unchanged vendor
  baseline. `runGlobalPackageUpdateSteps` can return `already-current` before
  calling `collectPackageDistContentInventoryErrors`; the same-version control
  reached this path. It did not demonstrate activation of a bad candidate.
- `dist/update-global-ktqvlUKv.mjs`, SHA-256
  `2feffc777a8b0de24dc85469809ca8c812bcd2d2636a2fd063483d8077cc6fb6`:
  `verifyPackageUpdateRecovery` calls `collectInstalledGlobalPackageErrors`
  for structural/version checks. Its success is not proof that the active
  content matches the previously approved overlay.
- With replay enabled, core explicitly reports: “Standalone package publication
  repair is unavailable while replaying local overrides; the existing package
  backup and rollback path remains in use.” The test did not bypass that choice.

The stock hash mismatch of approved bytes is expected and does **not** invalidate
the successful override transaction. Conversely, the explicit one-time trust
flag and a structural recovery result do not prove future refusal of arbitrary
post-admission changes. The unchanged validator rejected the tampered bytes;
the tested repair path did not invoke an equivalent approved-overlay check.

## Eligibility decision and remaining gates

No `install.sh`, `install-x64.sh`, pin, package, provider, ownership, configuration,
restart, backup, launcher or channel behavior was changed. Adding the seed write
to the existing shell patch step would not establish the missing maintenance
contract. Broadly trusting whatever local changes exist at each later update
would also exceed authorization for this single known correction.

The narrow external requirement is either a supported core override verification
contract that binds the vendor baseline and exact authorized output and enforces
it during recovery/repair and relevant update admission, or an upstream release
containing the abort correction with its own published inventory. The former
must reject a post-admission unknown edit while accepting the recorded known
output, expose useful refusal evidence, and retain existing ownership/config/
schema/backup checks. This asks for a stronger contract than the examined replay
feature documents; it is not a claim that its explicit trust semantics are a
security vulnerability. A fixed release and any pin change require separate
authorization.

Rollback success is **not established**: core retained backups and explicitly
reported pending recovery in the first failed fixture; its repairs refused
config mutation. The successful transaction and later maintenance were exercised,
but a failure after activation restoring the previous package/config/schema was
not demonstrated. The failed tamper-refusal criterion ends this bounded
eligibility experiment before production wiring or a larger recovery framework.
Those rollback cases remain mandatory before such wiring can be qualified.

After an eligible delivery exists, the parent must run real secret-backed core
and MAIN-to-beta upgrade CI at the intended beta head, preserving Telegram and
provider coverage, all channel/security assertions, the real MAIN baseline,
and retained-resource failures. Require clean shutdown without a watchdog kill,
available Gateway health/chat, and all upgrade assertions. Docker is unavailable
locally; no real provider shutdown, managed-service recovery or full-install pass
is claimed. This finding concerns this delivery path, not other Store app work.

## Verification and evidence retained

Final verification in this run: **109 tests passed across 7 files**, 2.81 seconds,
using `env -u NODE_ENV node node_modules/vitest/vitest.mjs run --config
vitest.config.ts --maxWorkers=2` with these files:

```text
src/tests/unit/store-override-experiment.test.ts
src/tests/unit/openclaw-reasoning-stream-patch.test.ts
src/tests/unit/gateway-restart-readiness.test.ts
src/tests/unit/gateway-restart-tracker.test.ts
src/tests/unit/gateway-health.test.ts
src/tests/routes/gateway/health.test.ts
src/tests/unit/e2e-install-wait.test.ts
```

ESLint passed for the experiment test and all three helper modules with
`--no-ignore`. Documentation public hygiene passed. The fixture-dependent test
and helpers are moved to the current evidence folder, not committed as tests
that would require an unavailable package cache in CI. To repeat the test, place
`store-override-experiment.test.ts` under `src/tests/unit/` temporarily and set
`STORE_OVERRIDE_FIXTURE` to the archived `fixture/` directory. The default path
is the ignored scratch location used above. Preserve the pristine archive and
captured payload when resetting **only your own new fixture** for another run.

Evidence run: `run-835sm3ix`. `report.md`, `polling-tests.log` and
`final-targeted-tests.log` record this run's checks. `fixture/logs/` retains
actual updater output and exit metadata, including the failed first fixture.
No raw logs, run metadata, fixture packages or checker scripts are staged.
No UI files changed; no visual check or device-effect build was needed.
