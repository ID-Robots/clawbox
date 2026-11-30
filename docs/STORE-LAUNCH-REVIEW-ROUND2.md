# Store launch review, round 2

This is a local continuation of PR #1600 under the owner's 20-app Store
goal. Starting HEAD was `45d3341b3d`, with no tracked changes. The harness
provided its own run worktree/branch; no other checkout, owner state, protected
listener, remote PR, publication or deployment was changed. No commit or push
was made in this round. Existing untracked `.clawbox` work was preserved.

## Findings and dispositions

| Finding | Disposition and regression evidence |
| --- | --- |
| Jellyfin query values rejected as path traversal | `allowed(req)` now applies the existing encoded separator/dot/backslash rejection to the **raw pathname before `?`**. Encoded query values are forwarded unchanged. Tests retain prefix, encoded path, literal backslash, Host, Origin, cross-site and asset exceptions. |
| Jellyfin truncated upstream leaves the browser response open | The response uses Node's `pipeline`, preserving streaming/backpressure and destroying the connected streams on failure. Real loopback HTTP tests cover a complete large media response, CORS removal and an interrupted response that closes incomplete. |
| Late readiness result resurrects an exited child | The same synchronous success condition now requires `!exited`. A deterministic pending-JSON probe lets the child-close callback run first; failure remains visible, Retry succeeds with a live child, and a later exit clears readiness. |
| Test cleanup waits for an exit that already happened | `stop(id)` checks both `exitCode` and `signalCode`, attaches the live exit listener before killing, and removes the map entry in `finally`. Real child-process cases cover a running child, exit code 7, and an already completed SIGTERM exit. |
| Optional Store gateway repeated upgrade headers | The reference gateway serializes `rawHeaders` in order. A real HTTP Upgrade test asserts two separate `Set-Cookie` lines and duplex byte forwarding. This is a gateway wire regression, not application WebSocket acceptance. |
| CodeQL thread 751, `deployWebapp` metadata write | Inspected; no introduced source change found. The inherited metadata sink and validation are described below. No suppression, dismissal, or unrelated code edit was made. |

Changed files are only `docs/store-launch-inputs/jellyfin-launch.mjs`,
`docs/store-launch-inputs/store-gateway.mjs`,
`src/tests/unit/store-browser-launch.test.ts`, and this report.

## Source identities and scope

Both reference launcher inputs last changed in `0b92419d8`; the browser test
last changed in `c3219a581`. These fixes are an uncommitted patch over
`45d3341b3d`. The historical `STORE-LAUNCH-REVIEW-FIXES.md`, input reports,
package checksums and artifact identities were left untouched. Their earlier
counts and screenshots are historical, not results from this run.

**Only reference copies are repaired here.** No original Jellyfin package,
downloaded runtime, live installation or other app repository was repaired.
The new Jellyfin tests execute exact reference function sections in an
isolated VM, with real loopback streams for proxy behavior and controlled
runtime/process dependencies for readiness. They do not download or start
Jellyfin. The existing Chrome test mounts the shipping desktop/AppStore and
installer/proxy handlers behind fixture APIs; its app backend is a synthetic
storage probe. Original Jellyfin login/playback and the owner's full 20-app
install/functional acceptance remain pending with the parent.

## CodeQL thread 751 inspection

`git diff origin/beta -- src/lib/code-projects.ts` is empty at the local beta
reference `07a3d79478cefc54359eb9469c763176d9e9dfc7`.
Both that ref and starting HEAD contain blob
`1b291d0a9f95952eb08fe74092d89dabed44e478`. The last beta commit touching this
file is `17ac678c1`. The static opt-in added earlier in this PR is absent.

In `src/lib/code-projects.ts`, `deployWebapp` validates and bounds the display
name before writing. Its destination is
`path.join(webappPath(appId), "meta.json")`. `webappPath` calls
`safeProjectId`, which requires 1–64 characters, rebuilds the value exclusively
from letters, digits, `_` and `-`, and joins it under configured `WEBAPPS_DIR`.
The metadata is serialized with `JSON.stringify`. `writeWebappIndex` uses the
same path helper before the metadata write.

The create route in `src/app/setup-api/webapps/route.ts` also validates the ID,
rejects reserved IDs and validates HTML/name before calling this shared
deployment function. `src/proxy.ts` places POST behind the session/access
policy or verified MCP bearer; the public-webapp exception is GET-only.
`buildProject` uses the same sink for a first deployment. This is intentional
authorized metadata persistence inherited from beta, not an arbitrary-path
write introduced by the Store launch patch. That conclusion is limited to
the inspected source flow: no live CodeQL trace was supplied or fetched, and
this is not a claim about hostile filesystem/symlink replacement. Leave the
thread for reviewer adjudication rather than suppressing or dismissing it.

## Regression commands and results

Installed packages and sandbox-capable `/usr/bin/google-chrome` were used.
`NODE_ENV` was unset. The run's stricter CPU budget requires one worker, below
the requested maximum of two; heavy commands ran sequentially. Every fixture
server/browser/child started by the completed tests was torn down.

The corrected new tests were first run against the original launcher/gateway
and `stop` implementation, temporarily restored in this worktree:

```sh
env -u NODE_ENV GOMAXPROCS=1 RAYON_NUM_THREADS=1 \
  node node_modules/vitest/vitest.mjs run --maxWorkers=1 \
  --reporter=default --reporter=json \
  --outputFile.json="$CLAWBOX_RUN_ARTIFACTS_DIR/round2-baseline.json" \
  src/tests/unit/store-browser-launch.test.ts \
  -t 'reference Jellyfin|reference Store gateway|cleans up a'
```

Baseline: **6 failed, 3 passed, 40 intentionally unselected**. The failures
are the two already-exited cleanup cases, encoded query, truncated response,
readiness race and repeated upgrade headers. This was an expected red
regression run, not a failure of the parent's earlier 394-test suite.

After restoring the fixes, one complete final pass ran:

```sh
env -u NODE_ENV CLAWBOX_STORE_BROWSER_TEST=1 \
  PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/google-chrome \
  GOMAXPROCS=1 RAYON_NUM_THREADS=1 \
  node node_modules/vitest/vitest.mjs run --maxWorkers=1 \
  --reporter=default --reporter=json \
  --outputFile.json="$CLAWBOX_RUN_ARTIFACTS_DIR/round2-tests.json" \
  src/tests/unit/store-browser-launch.test.ts \
  src/tests/unit/clawbox-manifest.test.ts \
  src/tests/unit/store-install.test.ts \
  src/tests/unit/webapp-registry.test.ts \
  src/tests/unit/app-proxy.test.ts \
  src/tests/unit/app-server-start.test.ts \
  src/tests/routes/apps/proxy.test.ts \
  src/tests/routes/apps/install-clawbox.test.ts \
  src/tests/components/app-store-clawbox-apps.test.tsx \
  src/tests/components/desktop-chrome-icon.test.tsx \
  src/tests/components/webapp-frame.test.tsx \
  src/tests/components/chrome-shelf-kiosk-tabs.test.tsx \
  src/tests/unit/kiosk-tabs-client.test.ts \
  src/tests/unit/kiosk-tabs.test.ts \
  src/tests/unit/desktop-chrome.test.ts \
  src/tests/unit/webapp-sandbox.test.ts \
  src/tests/unit/preference-schema.test.ts \
  src/tests/routes/preferences.test.ts
```

**403 tests passed in 18 files, zero failed/skipped (104.93 seconds).** This
includes 49 browser-file tests: its previous 40 plus nine new regressions.
The parent reported 394 tests and a production Next build at exit 0 on the
starting head; those are parent evidence, not reruns claimed here. No new
production build was needed for reference/test/documentation-only changes.

The initial focused attempt (`round2-focused.*`) had a fixture error because
the VM lacked `URL`, and an overly broad `reference` filter also selected a
stateful `preference` test without its prerequisite. Both harness issues were
corrected before the baseline comparison and final pass. They are separate
from the six reproduced product/helper defects.

All logs/JSON and screenshots live in this run's `$CLAWBOX_RUN_ARTIFACTS_DIR`.
Descriptions were read for `store-launch-before.png` (Gotify fixture launcher),
`store-launch-gateway.png` (ntfy fixture launcher) and `store-launch-after.png`
(`local-ok / session-ok / store-proof=cookie-ok`). The first two visibly label
the fixtures and show no error text. Browser assertions establish the nested
`SecurityError` and retained gateway sandbox; screenshots alone do not.

## Additional gates and baseline errors

```sh
env -u NODE_ENV GOMAXPROCS=1 RAYON_NUM_THREADS=1 \
  node --max-old-space-size=4096 node_modules/typescript/bin/tsc \
  --noEmit --incremental false --pretty false
env -u NODE_ENV node node_modules/eslint/bin/eslint.js \
  src/lib/clawbox-manifest.ts src/lib/store-install.ts src/lib/app-proxy.ts \
  src/lib/app-server-start.ts src/lib/code-projects.ts src/lib/store-categories.ts \
  src/lib/webapp-registry.ts src/app/page.tsx \
  src/tests/unit/store-browser-launch.test.ts \
  src/tests/unit/webapp-registry.test.ts \
  src/tests/components/desktop-chrome-icon.test.tsx
env -u NODE_ENV node --test --test-concurrency=1 scripts/public-hygiene.test.mjs
node scripts/public-hygiene.mjs scan-diff origin/beta HEAD
node scripts/public-hygiene.mjs scan-files \
  docs/store-launch-inputs/jellyfin-launch.mjs \
  docs/store-launch-inputs/store-gateway.mjs \
  src/tests/unit/store-browser-launch.test.ts docs/STORE-LAUNCH-REVIEW-ROUND2.md
node --check docs/store-launch-inputs/jellyfin-launch.mjs
node --check docs/store-launch-inputs/store-gateway.mjs
git diff --check
```

- Full test-inclusive TypeScript: **exit 2, 76 diagnostics in 16 untouched
  test files**, none in the changed file. This matches the earlier report's
  count, but no separate clean-baseline compiler pass was run this round;
  do not describe the repository-wide typecheck as passing.
- ESLint CLI: **exit 1, 38 errors and seven warnings**, all in the untouched
  `src/app/page.tsx`. The other ten inspected files, including the changed
  browser test, have zero diagnostics. A separate `lintText` comparison
  against `git show 45d3341b3d:<file>` confirms identical diagnostics in all
  eleven files after removing code-frame line numbers. The comparison gate
  exits 0; it does not erase the CLI failure.
- Scanner self-tests, both public-hygiene scans, both reference syntax checks
  and whitespace check pass. `scan-diff` checks the committed PR head against
  beta; the additional `scan-files` covers all four final working files,
  including this uncommitted report.
- Outputs are `round2-typecheck.log`, `round2-eslint-cli.log`,
  `round2-lint.log`, `round2-lint-comparison.json`, `round2-hygiene-tests.log`
  and `round2-hygiene.log`. The temporary comparison checker was moved into
  the evidence folder as `round2-lint.mjs`; it is not a project change.

## Draft review replies (not posted)

1. **Encoded query:** Fixed in the Jellyfin reference: the existing rejection
   checks raw pathname only. A `%2Fmedia%5Cfolder%2Ename` query reaches upstream
   unchanged; encoded separators/traversal in the path, foreign Host/Origin
   and cross-site API requests remain rejected. The original package is not
   changed by this reference patch.
2. **Truncated streaming:** Replaced the response pipe with `pipeline`. A
   truncated upstream now closes the browser response; complete large media
   streaming and CORS stripping pass the loopback regression.
3. **Readiness race:** Added `!exited` to the synchronous success condition
   after the awaited probe. The deterministic race keeps failure/Retry active;
   Retry and later child-exit handling also pass.
4. **Cleanup:** Both exit fields are checked before waiting, the listener is
   registered before killing a live child, and the map entry is deleted in
   `finally`. Numeric early exit, signal early exit and live cleanup pass.
5. **Repeated upgrade headers:** Applied the optional `rawHeaders` change to
   the Store gateway reference. Separate cookie lines and bidirectional
   upgraded traffic pass the wire regression.
6. **CodeQL 751:** This file is byte-identical to local beta after the static
   opt-in removal. The metadata sink uses the bounded, rebuilt app ID beneath
   `WEBAPPS_DIR` and the existing authorized creation flow. I found no new
   arbitrary-path write introduced here; no suppression/dismissal was made.
   Please assess the inherited alert with its full query trace.

## Assumptions and remaining work

- Used the harness worktree at the requested commit instead of switching the
  owner's named branch, to preserve isolation. Used local `origin/beta` for
  comparison without fetching or changing remotes.
- Treated `maxWorkers2` as an upper limit; the device's one-job budget takes
  precedence. No dependencies, system packages or device settings changed.
- Took the optional gateway header fix because it is a small local change
  with direct regression coverage. Other launchers' upgrade code was not
  broadened into this task.
- Kept historical evidence intact and used VM dependencies/synthetic backends
  because no original Jellyfin package was supplied for this run.
- Review replies remain drafts. Parent integration/push and real-app Store
  acceptance remain outside this run; no publication, deployment or merge
  was performed.
