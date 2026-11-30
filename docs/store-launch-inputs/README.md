## Reference context before this change

Reference copies only, not production imports. Owner authorizes all20 Store app repair/publication. Existing Store gateways launch original backend at loopback with target=_self. Actual nested desktop sandbox retains opaque origin; top-level gateway followed by same-frame navigation succeeds. src/app/page.tsx already supports webapp launch=window via openInKiosk. Store manifest parser lacks this field and native registration does not propagate it. Need supported declarative opt-in to existing top-level path, preserving all sandbox/auth protections and current default behavior. Do not modify live install or owner data. These copies contain no credentials.

## Supported manifest setting in this worktree

Add exactly this field at the root of each candidate's existing `clawbox.json`:

```json
{
  "launch": "window"
}
```

This is a fragment to merge into the manifest, not a replacement for its
required `name`, existing `kind`, `slug`, `port`, `start`, or proxy settings.
The only accepted value is the case-sensitive string `window`. Omission or
any other type/value keeps the existing default on a fresh install. Invalid
optional fields are ignored, consistent with the rest of the manifest parser.
This opt-in requires a valid server port and successful server registration.
Static Store manifests cannot opt in, even with `"launch": "window"`; their
installer response, metadata and registration retain the framed default.
There is no launch URL, external command, browser executable, or child-message
navigation option. The installer still chooses `/apps/<slug>/` for a server
and `/setup-api/webapps?app=<slug>` for a static app. Explicit owner `launch`
values and boolean `public` flags survive registration, including non-window
values and `false`. Only exact `launch: "window"` opens a window. Any other
present owner launch value keeps the iframe, overriding the manifest.

The manifest default is stored separately as `manifestLaunch` in server
`meta.json`, installed preferences and registration notices. Removing the
manifest field clears that default on re-registration and subsequent boot.
The install API's `launch` reply remains a manifest default, which the desktop
combines with its saved owner override. Older unmarked preference `launch`
values are treated as owner overrides: their origin cannot safely be inferred.

The owner's current goal covers **20 server apps**. The historical input
inventory below names only six candidates and Jellyfin; it is not an updated
20-app roster or acceptance record. Apply the setting to the existing server
manifests through the parent's authorized release process:

| Candidate scope | Manifest addition | Parent acceptance still required |
| --- | --- | --- |
| Gotify (`gotify-clawbox`, identified by the reference gateway) | `"launch": "window"` | Actual Store install, local gateway click, original login and notifications |
| ntfy (`ntfy-clawbox`, identified by the reference gateway) | `"launch": "window"` | Actual Store install, local gateway click, original subscribe/publish flow |
| Each of the other four shipping candidates | `"launch": "window"` in each existing manifest | Actual Store install and each app's original functional acceptance |
| Jellyfin (`jellyfin-clawbox`) | `"launch": "window"` | Actual Store install, runtime download/start, local gateway click, original login and playback |

The committed inputs do not contain the other four candidates' names,
manifests, or a six-app roster. This document applies the exact same setting
to all four without inventing identities or claiming to have edited their
packages. All seven package edits/rebuilds and publication remain with the
parent. The reference gateway and Jellyfin launcher/report are unchanged
historical evidence; their earlier unsupported-launch statements describe
their tested release, not this worktree's new support.

The desktop opens the **registered URL**, using its existing `openInKiosk`
behavior: the kiosk's normal tab mechanism on a kiosk, and `window.open` with
`noopener,noreferrer` elsewhere. The proxied gateway still has the same HTTP
CSP sandbox. Its existing actual `target="_self"` link navigates that normal
document to the loopback service, where there is no enclosing opaque-origin
iframe. The gateway itself is still unable to use browser storage while
served under the ClawBox origin. Static Store opt-in is deliberately disabled;
this change does not claim new real-browser proof of static-route setup-api
isolation. Historical explicit owner window preferences remain supported.
Loopback-only backends remain unavailable to a remote browser.

For Jellyfin, keep the launcher's embedded warning and all existing checks.
In the normal document `self === top`, so its existing local link is shown.
Do not remove auth, Origin/Host checks, CSP, CORS rules, or iframe sandbox
attributes. No child `postMessage` is allowed to open the owner's desktop.

Fresh install, `alreadyInstalled` retry, native re-registration, the immediate
Store success callback, server notices, and persisted preferences carry the
server default. Server `meta.json` also retains it for reconstruction on boot. Existing
default apps continue to open inside the desktop. Packages already installed
from older releases are not silently rewritten or downloaded again by the
`alreadyInstalled` path: the parent must arrange its normal package rollout
and re-registration after the platform change is accepted.

## Regression evidence and release boundary

`src/tests/unit/store-browser-launch.test.ts` installs real tarballs into a
temporary fixture and reads actual installer-created metadata. Its optional
headless test bundles the shipping desktop/AppStore, serves the actual app
proxy route, and runs the committed gateway with a small storage backend.
The explicit old nested-frame fixture preserves the outer iframe sandbox and
the gateway's real CSP. Actual clicks demonstrate the old inherited storage
failure and the normal-document loopback path. This is a platform regression
test, not execution of the original Gotify/ntfy/Jellyfin clients.

Run with the project's existing frozen dependencies and an installed browser:

```sh
CLAWBOX_STORE_BROWSER_TEST=1 PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/google-chrome \
  GOMAXPROCS=2 RAYON_NUM_THREADS=2 env -u NODE_ENV node node_modules/vitest/vitest.mjs run --maxWorkers=2 src/tests/unit/store-browser-launch.test.ts
```

Omit the executable override to use Playwright's already installed Chromium.
No browser is downloaded by the test. Without `CLAWBOX_STORE_BROWSER_TEST=1`,
only the headless case is skipped. Test servers and browser children are
stopped in teardown. Evidence is written to `CLAWBOX_RUN_ARTIFACTS_DIR` when
provided. Chrome's process sandbox is enabled. See
`docs/STORE-LAUNCH-REVIEW-FIXES.md` for this review's commands and outcomes;
`docs/STORE-BROWSER-LAUNCH.json` retains the earlier run's historical evidence.

No live checkout, services, gateway, owner browser/profile/data, Store
publication, or upstream branch is changed. The earlier refused deployment
is final for this run: no retry or substitute deployment is attempted. The
parent owns platform deployment approval and real desktop/Store acceptance
for all20; none of the six candidates or Jellyfin is marked accepted here.
