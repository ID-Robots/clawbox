# Telegram abort repair: package experiment and admission blocker

**The full-install gate remains unresolved.** A correction written to an isolated
copy of the actual published JavaScript fixes the demonstrated abort race and
preserves detection of stuck resources. However, OpenClaw's unchanged package
content validator rejects those corrected bytes. No installer patch is wired in:
the existing `openclaw_patch` step provides no package-admission transaction that
resolves this mismatch. Rewriting the vendor inventory to hide it is not an
acceptable repair.

This is the task's integrity-blocker outcome, not a claim that a patched Gateway
has passed installation. The experiment does not prove that every normal
Gateway startup rejects local modifications; the concrete failures below are
package validation and publication settlement. Those checks must remain useful
through future upgrades and recovery as well as the immediate chat test.

## Branch and source identities

- Working branch: `clawbox/run-qxcuhcv3`, the original supplied run copy.
- `git fetch origin beta` returned
  `c280acf750bc05d6ab1be827d253585ac4d1ae14`.
- `git merge --no-edit origin/beta` completed without conflicts, producing
  `04bf4e86e8691849b0051ab4ae4b30c7428bab37`. This preserves the branch's prior
  commits and incorporates the shared launcher fix and current core pin.
  No reset, rebase, force, push, PR or remote merge was performed.
- The pin remains OpenClaw `2026.11.12`. No installed package, provider,
  credential, service or owner checkout was accessed or changed.
- Supplied `polling-session.ts` SHA-256:
  `87ab218e13341a1169d12b4aca0e0bbafd64fc644e259df9a80c956e2699dc04`.
  The supplied reproducer and `STORE-INSTALL-CI-RESULT.md` were read. Their
  TypeScript-only experiment is not treated as proof about shipped layout.
- Downloaded the exact [npm package metadata](https://registry.npmjs.org/openclaw/2026.11.12)
  and tarball into this run's evidence folder. All 111,003,962 compressed bytes
  were hashed and matched the metadata's SHA-512 integrity:
  `sha512-YI/DYLQ3t59tMQoWcePggR0X56QUu7odOQf1wj4uNUURjPqdMuUktnxr+E/JKD3zM9NVlgOZwXNubyzGqv+3Hg==`.
  This is archive-integrity verification against the registry response, not
  independent verification of a registry signature.
- The archive contains 21,271 regular files. Its runtime polling implementation
  is **`dist/polling-session-DQAYqsbX.mjs`**, 14,578 bytes, SHA-256
  `8c49347dd926bbeb278d14a1b93b978ddbf60c23b2f4fc0d8954dc9a5923498a`.
  It does not ship the supplied `extensions/telegram/src/polling-session.ts` as
  the executable source. Editing a TypeScript lookalike would not repair it.
- Registry tags observed in this pass: `latest=2026.11.12`,
  `extended-stable=2026.10.34`, `beta=2026.12.1-beta.2`. The beta package was not
  qualified as fixed, and no version change was made or recommended on that
  evidence alone.

## Existing installer conventions and their limits

`scripts/openclaw-reasoning-stream-patch.mjs` restricts its edits to reviewed
`@openclaw/ai` versions and known source shapes, reports mismatches, preserves
file ownership/mode, and uses a temporary file plus rename. Both `install.sh`
and `install-x64.sh` invoke it through `step_openclaw_patch`, as the account
owning the core, before their OpenClaw 2 early return. Its failures currently
produce a warning. It is not an admission API, and a required Telegram repair
must not inherit a warning-only success path.

The reasoning correction operates under
`node_modules/@openclaw/ai/dist/`; the Telegram implementation is in the core's
own inventoried `dist/`. Consequently the existing correction does not establish
that replacing this Telegram bundle preserves the core's integrity contract.
The old OpenClaw 1 scope/device-auth compatibility patches are not applicable.

The x64 root-step code also reapplies owner-provided compatibility helpers if
present. Those external helpers were not read or invoked. Their invocation is
not proof of a supported admission method for this package.

## Written-output experiment

The evidence checker `telegram-abort-package-check.mjs` only writes beneath
this run's evidence directory. It is deliberately not a deployable patcher.
It writes the correction into `candidate-package/dist/`, reads that output back,
and executes the actual compiled class in a VM with explicit fake network,
worker and monitor boundaries. The shipped polling liveness, backoff and
transport-state implementations remain in the evaluated bundle. No provider,
bot connection, real worker or system service is used.

The candidate makes three exact substitutions after verifying the full input
hash and package version:

1. Recheck abort after awaited webhook cleanup before entering the polling cycle.
2. Recheck abort after awaited bot initialization before constructing a monitor
   or worker.
3. Immediately call `stopOnAbort` after registering its listener if the signal
   is already aborted. This also closes abort during synchronous worker
   admission, after the preceding check.

The first two returns remain inside the outer cleanup scope: bot stop and
transport disposal still run. The third retains the original worker-stop,
monitor-stop and deferred-claim waits. Nothing forcibly releases retained work.

Written output: 14,705 bytes, SHA-256
`89e8b98c72cc825c4bc3943c0341481f01f93c32fc048055a4b29235ee70a4be`.
The original package inventories are copied unchanged into the isolated fixture
and are never regenerated to match the correction.

| Check | Result in this pass |
| --- | --- |
| Stock bundle, abort during webhook cleanup | Still pending through 60/120/330 simulated seconds; no worker stop request |
| Stock bundle, abort during cached initialization | Same missed-abort failure |
| Stock bundle, abort during worker admission | Same missed-abort failure |
| Stock bundle, normal late abort | Cooperative shutdown completes |
| Written correction, webhook/init abort | No worker admitted; bot stop and transport disposal each occur once |
| Written correction, worker-admission/late abort | Worker, monitor, deferred-claim wait, bot and transport cleanup each reached once |
| Written correction, genuinely stuck worker | Stop requested; session remains pending and transport remains owned |
| Written correction, genuinely stuck deferred claim | Worker/monitor stop; claim wait stays pending and transport remains owned |
| Duplicate application | Returns already-applied only for the exact output hash |
| Wrong versions | `2026.11.5`, `2026.12.1-beta.2`, and `2026.11.12-local` refused without changing payload |
| Unknown bytes or shape | Extra bytes, altered output and removed anchor refused without writes |
| Missing expected bundle layout | Refused; no search for another similarly named bundle |

Timers are simulated, not five-minute wall-clock measurements. Deliberately
stuck fake resources are released only after recording their failure to drain;
every scenario then finishes with no timers left. The red command exits 1 on
the cooperative-shutdown invariant. The green experiment exits 0 while explicitly
asserting that **delivery admission still fails**.

## Concrete integrity blocker and supported-override investigation

The unchanged `dist/postinstall-content-inventory.json` records the polling
file's original SHA-256, size 14,578 and mode 420. The experiment evaluates the
published `comparePackageDistContentInventory` function from
`dist/package-dist-inventory-BgxkmdN9.mjs` over that actual entry and file bytes:

- Original bytes: zero errors.
- Corrected bytes: one error; the vendor inventory remains unchanged.

```text
Invalid package dist content inventory: content mismatch at dist/postinstall-content-inventory.json: expected packaged file hashes and sizes to match current dist files.
```

This is not merely an unused checksum. The shipped code calls the validator
when checking a package update candidate, reusing a node auto-update runtime,
and resolving update triage. `package-update-activation-PxNuA_YX.mjs` also
compares inventoried files during external-change publication settlement and
refuses changed files. The published
[repair documentation](https://github.com/openclaw/openclaw/blob/28be8a51ee15eae660a945eb6f830a105e843233/docs/cli/update/repair-and-recovery.md)
explicitly requires restoring changed inventoried files before retrying that
settlement; a working Gateway does not waive the check.

There **is** a supported local-override feature, and it was investigated rather
than dismissed: [Local packaged overrides](https://github.com/openclaw/openclaw/blob/28be8a51ee15eae660a945eb6f830a105e843233/docs/cli/update/how-updates-run.md)
documents `openclaw update --reapply-local-overrides`. The core captures existing
trusted edits, verifies the new package baseline, and replays compatible edits
inside its private staging transaction. Inventory metadata is excluded from
override payloads. Conflicts preserve the edits instead of replaying them.

That feature does not make modified bytes equal to the vendor inventory or
expose an admission hook to the existing ClawBox shell patch step. The actual
`swapStagedPackageInstall` code disables standalone publication repair while
replaying local overrides and uses its separate backup/rollback path. ClawBox's
installer and updater use npm plus doctor, rather than this core-owned update
transaction. Calling a whole additional OpenClaw update from `openclaw_patch`
has not been established as safe for ClawBox's pin, plugin, ownership, restart
and recovery contracts. It is not a minimal bundle edit and is not shipped here.

Therefore a direct post-install write is not demonstrated to satisfy all the
requested integrity/recovery constraints. No fake receipt, changed inventory,
signature, loader bypass, admission exemption or swallowed validator error was
added. This conclusion is bounded: it does not claim that upstream forbids all
local overrides, only that the examined installer integration cannot present
this modified artifact as a fully admitted replacement under the unchanged
checks.

## Commands, results and remaining gate

From this run copy, with its existing packages:

```sh
env -u NODE_ENV node .telegram-abort-package-check.mjs red
env -u NODE_ENV node .telegram-abort-package-check.mjs green
```

The checker is moved to this run's evidence folder after verification, as
`telegram-abort-package-check.mjs`. To reuse it, keep `npm-package/` beside it,
set `CLAWBOX_RUN_ARTIFACTS_DIR` to that bundle, and run from a checkout with
TypeScript installed. It is restricted to its own evidence fixture and must
not be pointed at an installed core. Logs: `package-red.log` and
`package-green.log`; the latter records the explicit inventory refusal.

The baseline reasoning-patch suite passed **29 tests** after the beta merge.
Final repository verification passed **94 tests across 6 files** in 1.70 seconds:
reasoning-patch, gateway readiness/tracker/health, health route and install-wait
coverage. Checker ESLint, staged whitespace and public-hygiene checks passed.
Exact commands and logs are recorded in this run's evidence `report.md`.
No device-effect build or full provider-backed install is claimed.

The required release path is an upstream correction incorporating the abort
checks and negative controls, built and published with its own matching package
inventory and registry integrity. The latest stable observed here still
contains the defect. A fixed release must be qualified and its pin change
separately authorized; this run does not select a beta or change the pin.
Alternatively, upstream would need a supported downstream-override admission
transaction that ClawBox can integrate without weakening the identified checks.

After that delivery is available, the parent must run the actual **secret-backed
core and MAIN-to-beta upgrade shards** at the intended beta head, retaining the
real Telegram/provider fixture, all channel and security assertions, and the
MAIN baseline. Require clean shutdown without retained consumers or a watchdog
kill, available gateway health and chat, and the complete upgrade assertions.
Docker is unavailable locally; this pass did not run that gate.
