# Store launch review fixes — PR #1600

This work continues commit `9d48d0619` in an isolated run worktree. It is a
shared platform dependency of the owner's 20-server-app Store goal. No app
was rewritten, published, accepted, pushed, merged or deployed. Protected
services, ports, kiosk and browser profiles were not used.

## Changes

1. **Static Store opt-in is disabled.** `src/lib/clawbox-manifest.ts` accepts
   exact `launch: "window"` only alongside a valid server port. The installer
   also gates the default on a server port and never passes it to static
   `deployWebapp`. The static deployment API no longer accepts the field
   introduced by this PR. Static install replies and metadata do not gain it.
   Successful server registration still requires the existing listener
   ownership check. No auth, CSP, CORS, URL-navigation or iframe rule changed.
   Historical explicit owner window preferences, including static apps,
   remain supported. We chose the reviewer's disallow-static option; we do
   **not** claim new real-browser proof of static-route setup-api isolation.

2. **Manifest defaults have explicit provenance.** Server `meta.json`,
   `installed_meta` preferences and registration notices now use
   `manifestLaunch`. `launch` in preferences remains an owner override.
   `src/lib/store-categories.ts` shares flag handling between
   `webapp-registry.ts` and both desktop update paths in `page.tsx`.
   `app-proxy.ts` replaces the manifest default on every registration;
   `app-server-start.ts` reconstructs it from the same named field on boot.
   A removed default is absent from both records and subsequent notices.
   The install API's existing `launch` reply is interpreted as a manifest
   default in the immediate Store callback, never persisted as an owner flag.

   The authoritative `preference-schema.ts` validates bounded JSON; it does
   not declare a closed launch enum. Consequently, existing explicit owner
   values survive. Exact `"window"` opens a window; any other present value
   selects the frame and blocks the manifest default. Unserializable or
   schema-invalid owner launch values become `"iframe"` so the app is not
   dropped and a later JSON round trip cannot enable window launch. Boolean
   `public` values, including `false`, survive; malformed truthy public
   values are dropped instead of being promoted to `true`.

3. **Regressions and documentation.** `store-browser-launch.test.ts` checks
   static refusal, legacy owner behavior, current server defaults and a
   window-to-absent installed-manifest update through retry, native
   registration, disk reload and simulated reboot. It covers owner window,
   iframe and false overrides. `webapp-registry.test.ts` checks owner flags,
   serialization and malformed defaults. `desktop-chrome-icon.test.tsx`
   exercises actual desktop clicks before and after live registration
   notices. The browser regression enables Chrome's process sandbox, uses
   isolated contexts and waits for the nested storage failure before its
   screenshot. The README and previous JSON report distinguish current
   behavior from historical results and the incomplete candidate inventory.

## Verification

All commands run in this worktree with `NODE_ENV` unset and at most two test
workers, respecting the device's stricter CPU budget (below the requested
maximum of four). Existing packages and `/usr/bin/google-chrome` are used.
No dependencies, browsers or system packages were installed.

```sh
env -u NODE_ENV CLAWBOX_STORE_BROWSER_TEST=1 \
  PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/google-chrome \
  GOMAXPROCS=2 RAYON_NUM_THREADS=2 \
  node node_modules/vitest/vitest.mjs run --maxWorkers=2 \
  --reporter=default --reporter=json \
  --outputFile.json="$CLAWBOX_RUN_ARTIFACTS_DIR/review-tests-final.json" \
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

**Final result: 392 distinct tests passed across 18 files, zero failed or
skipped in the final per-file results.** The complete suite's 17 unaffected
files contribute 352 passes; the corrected browser file contributes 40
passes from its final rerun (19.26 seconds, including the enabled real Chrome
case). `NODE_ENV` was unset and `--maxWorkers=2` applied throughout.

The rerun used the same environment and reporter flags as above, with only
`src/tests/unit/store-browser-launch.test.ts` selected and JSON output named
`review-browser-final.json`. Logs are `review-tests-final.log` and
`review-browser-final.log`; both JSON reports and `review-verification.json`
are saved under `$CLAWBOX_RUN_ARTIFACTS_DIR`. The aggregate replaces the
earlier browser result; it does not count repeated assertions as extra tests.
All fixture servers and browser contexts were closed by teardown.

Final screenshot descriptions were read for `store-launch-before.png`,
`store-launch-gateway.png` and `store-launch-after.png`. The first two show
the Gotify and ntfy reference launchers with fixture descriptions and no
`undefined` placeholder. The third shows
`local-ok / session-ok / store-proof=cookie-ok`. The nested failure and the
top-level gateway's retained sandbox are established by the browser's
`SecurityError` assertions; those errors are not visible screenshot text.
These are synthetic regression images, not original app acceptance.

Additional checks:

```sh
env -u NODE_ENV GOMAXPROCS=2 RAYON_NUM_THREADS=2 \
  node --max-old-space-size=4096 node_modules/typescript/bin/tsc \
  --noEmit --incremental false --pretty false
env -u NODE_ENV node node_modules/eslint/bin/eslint.js \
  src/lib/clawbox-manifest.ts src/lib/store-install.ts src/lib/app-proxy.ts \
  src/lib/app-server-start.ts src/lib/code-projects.ts src/lib/store-categories.ts \
  src/lib/webapp-registry.ts src/app/page.tsx \
  src/tests/unit/store-browser-launch.test.ts \
  src/tests/unit/webapp-registry.test.ts \
  src/tests/components/desktop-chrome-icon.test.tsx
git diff --check
```

`git diff --check` passes. No checker files or generated test artifacts are
added to the project; the evidence directory holds outputs.

ESLint exits 1: `page.tsx` has 38 errors and seven warnings, matching the
starting commit's counts; all other changed TypeScript files have zero.
The page's diagnostics are identical after removing code-frame line numbers
(`review-lint-baseline-normalized.json`).
The baseline was linted from `git show HEAD:<file>` through ESLint's
`lintText`, without replacing any working file. Comparison evidence is in
`review-lint-comparison.json`; raw output is in `review-lint.log`.
No lint rules were disabled and no unrelated desktop refactoring was attempted.

The full test-inclusive TypeScript check completed with exit 2 and 76
diagnostics across 16 untouched test files; there are no diagnostics in any
changed file. This is **not** a passing repository-wide typecheck. The initial
check also found 13 diagnostics in the browser fixture's untyped preference
snapshot; that fixture now declares its installed metadata type, and the
second check confirms those diagnostics are gone. Both outputs are retained
in `review-typecheck.log` and `review-typecheck-final.log`. No clean-baseline
TypeScript run or new production Next build was performed in this review run;
the earlier report's build belongs to its earlier commit.

The initial pass completed with 389 passing and three failing assertions.
The new desktop tests expected relative URLs where the shipping launcher
normalizes them to absolute URLs. The first simulated reboot retained the
injected supervisor's original listener cache; the fixture now explicitly
clears it to model a reboot. The sandbox-enabled browser case passed on that
initial run. No product changes were needed for those failures.

The next complete suite had 391 passing tests and one browser assertion
failure. A screenshot refinement incorrectly waited for the backend probe
inside the nested frame. The reference gateway's storage check deliberately
prevents automatic resume in that frame: it stays on the launcher. The final
test waits for that launcher and asserts `SecurityError` programmatically.
Only the affected browser file was rerun after correcting that expectation;
the other 17 files had already passed against the final product code.

## Remaining risks and assumptions

- Unmarked historical preference `launch` values are treated as owner
  overrides. A `"window"` stored by an earlier unpublished revision of this
  PR cannot be distinguished safely from an explicit owner choice. We do
  not erase such ambiguous state or infer ownership from `meta.json`.
  Automatic removal applies to the separately tracked defaults written by
  this revision; rollout must account for any older experimental installs.
- Reboot uses the latest registered metadata, as the existing startup
  contract does. Editing an installed manifest takes effect after normal
  re-registration; `alreadyInstalled` does not download replacement packages.
  The upgrade regression models that manifest replacement and registration,
  not a real Store update transaction.
- The browser mounts shipping desktop/AppStore code and real installer/proxy
  handlers behind fixture APIs. Auth/session responses and process supervision
  are isolated substitutes; the backend remains a synthetic storage probe
  behind the committed reference gateway. Storage success is **not** original
  Gotify/ntfy/Jellyfin login, playback, notification or real Store acceptance.
  The parent still owns all 20 apps' install and functional acceptance.
- The server-app criterion follows the existing installer: a valid `port`,
  followed by successful native registration. Static opt-in is unnecessary
  for the stated goal. Only exact optional `"window"` is accepted; malformed
  manifest fields keep the existing ignore-invalid behavior.
- The optional reference gateway WebSocket duplicate-header suggestion was
  left unchanged to keep this patch focused on the two substantive findings.
  No real app runtime outside this repository was changed.
- This run does not publish review replies or modify the PR. The starting
  commit matched the requested base; the harness's own run branch is used
  instead of changing another worktree's branch. Existing untracked harness
  files are left untouched.

## Draft review responses

**Static manifest isolation:** Resolved by removing the new static opt-in.
Only manifests with a valid server port can supply the window default, and
the static installer/deployer never forwards it. Regressions assert static
install responses and persisted metadata remain unopted-in, while an
existing explicit owner window preference survives. Existing auth/CSP/CORS
and sandbox behavior is unchanged. This does not assert new browser proof
for static-route setup-api isolation.

**Sticky manifest launch / owner flags:** Resolved by storing the manifest
default as `manifestLaunch` separately from owner `launch`. Registration,
live desktop notices, immediate Store install and boot use the same
precedence. Removing the manifest default clears it without deleting owner
flags, including non-window launch values and `public: false`. Regressions
cover re-registration, installed-manifest replacement, simulated reboot,
live desktop clicks, fresh defaults and malformed values. Ambiguous legacy
unmarked values are conservatively retained as owner preferences.
