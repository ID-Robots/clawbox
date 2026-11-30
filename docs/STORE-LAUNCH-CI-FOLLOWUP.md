# Store launch CI follow-up — 2026-11-30

Continuation of PR #1600. No owner project or protected running checkout was
changed. The release branch now integrates the completed review fixes from
both stacked coding-run PRs, excluding harness-only `.clawbox/run.json`.

## Reproduced failures and fixes

- Real ARM install CI run 46362359352 correctly rejected x86-only packages.
  The subsequent uninstall failed with `ENOTEMPTY` in the new linkding
  repository's `.git/objects`; the complete job journal identifies this path.
- A new real-Git regression forces the automatic-maintenance threshold low
  in an isolated temporary HOME and captures Git trace2 events. Before the
  fix, the initial import commit launched `maintenance run --auto` and
  `gc --auto`. It failed the no-background-maintenance assertion. After the
  fix, no maintenance child runs, the repository's first commit exists, and
  immediate real filesystem removal succeeds. The owner's/global settings
  are unchanged: the overrides apply only to this one import commit.
- A separate regression executes the reference Jellyfin stop function with
  a real HTTP listener opened while shutdown awaits startup. Before the
  fix, the listener remains open. After startup settles, shutdown now closes
  it again and destroys connections accepted in that interval.

Two early regression attempts had test-harness issues: the production child
runner intentionally scrubs an environment-only trace variable (use isolated
Git trace2 config), and final cleanup attempted to close an already closed
server (guard the test cleanup). Corrected red tests reproduced the actual
maintenance and listener defects before production fixes were applied.

## Final verification

- 451 tests passed in 22 files, zero failed/skipped, including the sandboxed
  Chrome Store-launch fixture, manifest/preference registration, proxy,
  import, uninstall, and typecheck-configuration guards.
- Production `next build` passed with production type checking enabled and
  app autostart disabled, against an isolated build-state root.
- ESLint passed for all three changed TypeScript files; launcher syntax and
  whitespace checks passed. Public-hygiene diff scan is clean.
- Logs retained outside the repository: `pr1600-integrated-final-nov30.log`,
  `pr1600-final-production-build.log`, `pr1600-maintenance-red.log`,
  `pr1600-maintenance-green.log`, `pr1600-jellyfin-stop-red.log`.

The full-file hygiene scan flags an unchanged pre-existing test fixture path
in project-import.test.ts; the public diff contains no such new path. Existing
full test-inclusive typecheck/lint baseline failures are not called fixed.

These are host/reference repairs. The real Jellyfin shipping package must
receive and validate its corresponding reference changes separately. The
browser fixture uses a synthetic app backend, not proof that the owner's real
installed apps are accepted. No deployed-host, downloaded-install desktop,
or 20-app completion claim is made here. CI and review at the pushed head
remain required before landing.
