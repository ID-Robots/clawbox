# Shared Store launcher backport to main

This is host launcher plumbing under the existing 20-app delivery goal. It
does not establish acceptance of any physical desktop or deployed Store app.

## Source and scope

- Exact base: `3421dee89c88ba18ff32321897f08ef6bd437992` on `main`, also
  `origin/main` and the remote main tip at the start of this run.
- Managed branch: `clawbox/run-xlv84oe3`. No beta ancestry was merged.
- Initial implementation commit: `b64982e1ec432ca236b939e643ebb7dea92ed3b6`
  (25 files). This report began as a separate documentation commit.
  Subsequent review and CI corrections are recorded below.
- Source: [PR #1600](https://github.com/ID-Robots/clawbox/pull/1600), merge
  `c280acf750bc05d6ab1be827d253585ac4d1ae14`, first-parent diff (25 files).
- Supplied patch: `store-window-main-backport-20261130.patch`, SHA-256
  `8d6f166a772e9167741124f6b7c3f81541f31f7082af152254999e932e567355`.
  It is byte-identical to `git diff c280acf^1 c280acf`.
- Read before implementation: `CLAUDE.md` and the apps-and-webapps, desktop,
  setup-api, and testing-and-ci area documents.
- The only apply-check conflict was
  `src/tests/components/desktop-chrome-icon.test.tsx:318`. Main has fewer
  fixtures than the source PR's beta parent. The adaptation adds preference
  and notice-ring fixtures and waits for the installed app, without assuming
  the off-session Chrome icon exists. All existing main cases remain intact.
- The initial production hunks have stable patch ID
  `899520933ee5dd7543791255c01daff4bb754ac5`, identical to the source PR's
  production diff. Four resulting files differ from the source commit's full
  contents: `page.tsx`, the install route, and the two desktop Chrome tests;
  their main context is retained. In particular main's off-session Chrome
  state remains `hidden`, rather than beta's `link` behavior.
- Historical source reports and launcher reference files are carried unchanged
  as provenance and regression inputs. Their old results are not new main or
  live-deployment evidence. Existing source credit is preserved; no coauthor
  trailer is inferred.

The downloaded server manifest's exact `launch: "window"` propagates through
the installer response, AppStore, persisted registration, desktop notices,
metadata, and boot reconstruction. `manifestLaunch` is a replaceable default;
an explicit owner `launch` value wins, including values which keep the frame.
Static packages and servers without the opt-in keep the sandboxed frame.
The registered `/apps/<id>/` document retains its CSP even when opened as a
top-level window. A launcher link can then navigate to the app's own normal
document, where the browser storage/cookie fixture exercises persistence.

## Isolation and unchanged boundaries

All work is confined to the managed worktree and the run's evidence folder.
`node_modules` and its Next, TypeScript, esbuild, and Playwright packages are
real directories resolving within this worktree, not links into a live tree.
The Core source pin remains `2026.11.5`. No updater, provider, gateway,
installer, system configuration, dependency manifest, or lockfile change is
part of this backport. No live service or owner app is started or restarted.

## Verification

Evidence is saved under `$CLAWBOX_RUN_ARTIFACTS_DIR` for `run-xlv84oe3`.

| Check | Result | Evidence |
| --- | --- | --- |
| Focused tests, real sandbox-enabled Chromium included | 572 passed in 19 suites, 0 failed/skipped; 41.20 s | `backport-tests.log`, `backport-tests.exit` |
| Production build, including production TypeScript | Passed, exit 0; two page workers; no postbuild | `production-build.log`, `production-build.exit` |
| Changed-file ESLint | 39 errors / 8 warnings, same baseline diagnostic kinds and counts; 0 additions; other 16 files clean | `changed-file-lint.log`, `changed-file-lint.json` |
| Full-program TypeScript after backport | Exit 2; same 70 diagnostics, output byte-identical to the baseline | `typecheck-backport.log`, `typecheck-backport.exit` |
| Main-based added-line public hygiene | Passed for implementation commit, 2,455 added lines | `public-hygiene-diff.log` |
| Pin and protected source boundaries | Byte-identical to base | `source-boundaries.json`, `unchanged-source-hashes.txt`, empty `unchanged-boundaries.diff` |
| Whitespace | `git diff --check` and staged check passed | Local verification |

The build reports a CSS media-query warning and 244 Turbopack warnings,
including Edge instrumentation imports. It completes successfully; no warning
or typecheck suppression was added. Full-file public-hygiene scanning also
found an inherited home-path fixture at `project-import.test.ts:133`, verified
byte-identical to main. The CI-equivalent added-line scan is clean.

Test command (the temporary root and all subprocesses belong to this run):

```sh
env -u NODE_ENV CLAWBOX_STORE_BROWSER_TEST=1 \
  PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/google-chrome \
  TMPDIR="$CLAWBOX_RUN_ARTIFACTS_DIR" \
  GOMAXPROCS=4 RAYON_NUM_THREADS=4 UV_THREADPOOL_SIZE=4 \
  node node_modules/vitest/vitest.mjs run --config vitest.config.ts --maxWorkers=2 \
  src/tests/unit/store-browser-launch.test.ts \
  src/tests/unit/store-install.test.ts \
  src/tests/unit/clawbox-manifest.test.ts \
  src/tests/unit/webapp-registry.test.ts \
  src/tests/unit/app-proxy.test.ts \
  src/tests/unit/app-server-start.test.ts \
  src/tests/unit/desktop-chrome.test.ts \
  src/tests/unit/project-import.test.ts \
  src/tests/unit/webapp-sandbox.test.ts \
  src/tests/unit/webapp-kv-bridge.test.ts \
  src/tests/unit/desktop-csp-header.test.ts \
  src/tests/routes/desktop-chrome.test.ts \
  src/tests/routes/apps/install-clawbox.test.ts \
  src/tests/routes/apps/install.test.ts \
  src/tests/routes/preferences.test.ts \
  src/tests/components/desktop-chrome-icon.test.tsx \
  src/tests/components/app-store-install-modal.test.tsx \
  src/tests/components/standalone-app-installed.test.tsx \
  src/tests/proxy/proxy.test.ts
```

Build command, explicitly bypassing package-script postbuild and retaining
TypeScript checking (Next computes its worker count as `CIRCLE_NODE_TOTAL - 1`).
The recorded run additionally unset the install-only typecheck escape hatch;
its exact invocation is in the run evidence, outside the tracked repository.
Run this command with that escape hatch absent from the environment:

```sh
env -u NODE_ENV \
  CIRCLE_NODE_TOTAL=3 RAYON_NUM_THREADS=4 GOMAXPROCS=4 UV_THREADPOOL_SIZE=4 \
  NODE_OPTIONS=--max-old-space-size=4096 NEXT_TELEMETRY_DISABLED=1 \
  CLAWBOX_SKIP_BOOT_JOBS=1 CLAWBOX_ROOT="$CLAWBOX_RUN_ARTIFACTS_DIR/build-root" \
  TMPDIR="$CLAWBOX_RUN_ARTIFACTS_DIR" bunx next build
```

The real browser pass bundles the shipping desktop and AppStore, calls the
actual installer, native registry and proxy handler, uses an extracted local
package and the committed launcher, and supplies a synthetic storage backend.
It replaces Next's router context and process supervision and stands at an
authenticated test boundary; it does not test a real owner's session. Existing
route/proxy suites separately check owner authentication and same-origin
refusals. Host and hostile/opaque Origin controls, iframe source attribution,
default CSP, owner overrides, failed registration, re-registration and boot
reconstruction are covered by the focused suites.

`store-launch-browser.json` records immediate desktop launch after Store UI
installation, the default frame, nested-frame `SecurityError`, top-level gateway
CSP, normal backend storage/cookie round trips, and reload. Screenshots
`store-launch-before.png`, `store-launch-gateway.png` and
`store-launch-after.png` were described and checked: the first two show the
fixture launchers; the last shows
`local-ok / session-ok / store-proof=cookie-ok`. The storage refusal itself is
an executable assertion, not visible error text in the launcher screenshot.
The browser and all test servers exited with the suite.

The unmodified-main full typecheck ran separately before source edits:
`env -u NODE_ENV node --max-old-space-size=4096 node_modules/typescript/bin/tsc --noEmit --incremental false`.
It exits 2 with 70 TypeScript diagnostics (`typecheck-baseline-4gb.log`).
An initial attempt at the default Node heap exited 134 from heap exhaustion
(`typecheck-baseline.log`); it was not treated as a typecheck result.

The same 4 GB command after the backport and production build returns the
same 70 diagnostics. `cmp typecheck-baseline-4gb.log typecheck-backport.log`
exits 0: no added full-program diagnostics, including in the new tests. The
full-program gate is still failing; a successful production-only check is not
a claim that full typecheck passes.

The evidence-only lint checker `main-backport-lint.mjs` runs ESLint on all 18
changed TS/TSX/MJS files and on their main versions via `lintText`. It compares
diagnostic messages separately from line-number/code-frame shifts. Run it from
the worktree with `env -u NODE_ENV node --max-old-space-size=4096
"$CLAWBOX_RUN_ARTIFACTS_DIR/main-backport-lint.mjs"`; its nonzero exit honestly
retains the inherited lint errors. No test, lint rule or typecheck is disabled.

## Assumptions and choices

- Retain all 25 supplied files, including historical reports and reference
  launchers: they are the exact reviewed input, and the browser regression
  consumes those launcher files. Add only this requested main report.
- Adapt the one conflicted component test to main's actual fixtures instead
  of importing unrelated beta Chrome behavior. The production patch is exact.
- Use the existing local Chrome with its sandbox enabled and isolated package
  fixtures because live Store downloads, owner applications and desktop
  services are outside this run's authorized scope.
- Keep inherited full-typecheck/lint failures as separate baseline findings;
  broad unrelated fixes would exceed a reviewed backport.
- Treat the user's explicit main target as authoritative over the repository's
  beta-first convention. Any publication-policy refusal must remain a blocker.

## Historical CI and publication

GitHub reports PR #1600 targeted **beta** and merged as the source commit
above. Its ten Vitest shards and aggregate test job passed, along with checks,
build-identity, public-hygiene, harness-contract, E2E, E2E-install and CodeQL.
On-device tests were skipped. The review decision returned by GitHub remains
`CHANGES_REQUESTED`; merged status and green checks do not erase that fact.
The complete response is `pr1600-ci.json` in the evidence directory.

- [Source test CI](https://github.com/ID-Robots/clawbox/actions/runs/46365860713)
- [Source build identity](https://github.com/ID-Robots/clawbox/actions/runs/46365860701)
- [Source public hygiene](https://github.com/ID-Robots/clawbox/actions/runs/46365860820)
- [Source E2E](https://github.com/ID-Robots/clawbox/actions/runs/46365860893)
- [Source E2E-install](https://github.com/ID-Robots/clawbox/actions/runs/46365860777)

The repository default branch is main. The existing project branch
`fix/store-install-ci-followup` tracks `origin/beta`; that setting was only
inspected. The new worktree branch initially has no upstream. The publisher
implementation takes an explicit PR base, and the review script's beta-first
convention is a warning. This task explicitly requires **main**, with no
merge. No remote routing policy is changed by this work.

Publication succeeded: [draft PR #1607](https://github.com/ID-Robots/clawbox/pull/1607)
targets **main**, from `clawbox/run-xlv84oe3`. It was opened at
`610110c2190e9bff0ba6ac0ee732ac1eb840578e` (implementation plus this report's
first revision). GitHub confirmed `OPEN`, `isDraft: true`, and
`autoMergeRequest: null`. The branch was pushed explicitly and the PR created
with `--draft --base main`; no remote policy or upstream was changed. This
publication record is a documentation-only follow-up to that head.

At the opening snapshot, public-hygiene and the test plans had passed;
build-identity, CodeQL, E2E, harness-contract, install/on-device checks and
Vitest shards were still running. `main-backport-pr.json` captures that exact
head and its check URLs. These are **pending**, not an accepted main release.
The final pushed head/check snapshot is `main-backport-pr-final.json` in the
evidence folder. The managed draft-PR watcher owns subsequent CI/review; this
run neither marks it ready nor enables auto-merge nor merges it. Actual live
deployment and Store desktop acceptance remain the gates below.

An exact diff from the requested main base and a two/three-commit mbox series
are retained as `store-main-launch-backport.patch` and
`store-main-launch-backport.mbox` in the evidence folder, with SHA-256 hashes
in `delivery.json`. Reapply with `git apply --check` on that exact base before
using the plain diff; use `git am` for the commit series. Neither is a Core
override or an admission artifact.

## Review and CI corrections after the initial backport

Review commit `bad9f156dafd187fa501e85a22f3400ce48a5de7` preserves the latest
server `manifestLaunch` in delayed generated-icon registration notices.
Otherwise the icon's arrival cleared the current desktop's default even
though disk metadata still said `window`. Its five regressions also retain
explicit owner overrides. That production fix and the original launcher
changes are unchanged by the following CI repair.

Fresh GitHub logs for that exact head confirmed two failures:

- [Vitest shard 10/10](https://github.com/ID-Robots/clawbox/actions/runs/46410196704/job/141818909191):
  3,229 passed, 1 failed, 4 skipped. The repository guard rejected this report's
  literal mention of the install-only typecheck escape hatch, even though the
  recorded command unset it. This report now describes that unset in prose;
  the guard, allowlist and production build configuration remain unchanged.
- [Core install E2E](https://github.com/ID-Robots/clawbox/actions/runs/46410196552/job/141819230382):
  106 passed, 1 failed, 8 skipped, 2 not run. The helper posted only `appId`
  for `adminer-clawbox` and called an HTTP-200 answer installed; preferences
  contained only `e2e-webapp`. A fresh public catalog read confirms the first
  six entries are ClawBox packages, with both source and channel `clawbox`.

The repair changes the E2E client and Store spec, their regressions, and this
report. Catalog candidates retain source/channel/version/kind, including a
forced slug resolved through the catalog. The client shares the UI's source
discriminator: ClawBox packages send `source: "clawbox"`; skills and publisher
refs still use ClawHub. Channel/category alone never select the installer.
Success requires affirmative Box registration or successful ClawHub install,
without a preference-sync failure. Legacy HTTP-200 failures and files-only
`registered: false` answers fail with their actual detail/version/kind in the
log. Local startup, dependency, malformed-package and unknown failures cannot
become outage skips. Only identifiable upstream refusals retain that policy;
recognized ClawHub release refusals may advance to the next candidate, and
exhausting candidates fails. Real packages are not filtered out. Preferences,
icon/fallback and uninstall assertions remain in the live integration suite.

Evidence for this repair is in the separate `run-02berdeo` evidence folder:

| Check | Fresh result | Evidence |
| --- | --- | --- |
| Reproduce strict guard before report edit | 1 failed, 8 passed; this report was the only offending path | `guard-before.log` |
| New helper regressions before client fix | 10 failed, 3 passed | `helper-before.log` |
| Launcher/browser + helper/route + strict guard | 653 passed in 22 suites; 0 failed/skipped; 42.16 s | `launcher-ci-fix-tests.log` |
| Final helper/route/guard pass after distinguishing upstream HTTP 400 from WAF/outage | 68 passed in 4 suites; 0 failed/skipped; 3.33 s | `ci-fix-final-focused.log` |
| Changed TypeScript-file ESLint | Passed, no diagnostics | `changed-lint-final.log` |
| Full-program TypeScript | Exit 2, 70 diagnostics; none in changed files; fresh result, not a new baseline comparison | `typecheck.log` |
| Playwright discovery | All 6 Store lifecycle tests load; not a container execution | `playwright-list.log` |
| Protected source paths | Empty diff against requested main; Core pin still `2026.11.5` | `protected-boundaries.diff` |
| Independent dependencies | Real directories in this worktree | `dependencies.log` |

The broad pass included 28 client/policy regressions; the final pass adds a
29th case that refuses to classify upstream HTTP 400 as an outage. Two tests
go through the actual install route with an isolated mocked installer boundary.
These checks do not
install the public Adminer package in a fresh CI container. Docker is absent
from this harness. The parent-reported package/download checks likewise do
not substitute for a new core-install CI pass. Fresh CI/review is requested
through the ordinary push and draft-PR watcher; no refused FixCI record is
read, rewritten or bypassed, and no unrelated job is manually retried.
Current-head CI results and exact commit are retained in this run's PR
snapshot and report; pending checks are not claimed green.

## Remaining live delivery gates

1. Review and accept the main-targeted backport; resolve any CI findings on
   its exact head. Source PR CI is not backport CI.
2. Owner-controlled deployment through the normal main release path, keeping
   Core `2026.11.5`. No deployment or channel switch was performed here.
3. On the actual physical desktop, download each intended Store package,
   install it, click its desktop icon, and verify the normal launcher/backend
   window and the real app's sign-in, cookies, storage and functionality.
4. Confirm persistence across real desktop reload and device/service restart,
   explicit owner overrides, removal/reinstallation, and the default sandbox
   path on the intended kiosk/monitor session and remote browser.
5. Check real tunnel/LAN access and hostile origins/frames with the deployed
   authorization boundary. The local fixture uses real handler code with
   isolated state and a synthetic backend; it is not a production session.

No physical desktop success or completion of the 20-app goal is claimed.
