# Nano hardware tests

The on-device test suite: a handful of checks that only mean something on a real
Jetson, run on **one** freshly reflashed board from the nano lab for the events
in [When it runs](#when-it-runs), after which the board is recycled — handed to the lab
host's reflash queue for a clean golden restore — whether the tests passed,
failed or were cancelled (see [How recycling works](#how-recycling-works)).

Everything that does not need the hardware already runs in the container CI
(`Tests`, `E2E`, `E2E Install`, `Build identity`). This suite is only the rest.

## When it runs

In **batches** since 20 Oct 2026: a pull request into `beta` no longer takes a
board of its own. The check is **On-device tests (nano-lab)**, the workflow
`.github/workflows/nano-hardware-tests.yml`, and a board runs on

| Event | Tests |
|---|---|
| a pull request into `main` (the `beta` → `main` promotion), drafts included, when it is opened or reopened and on every push to it | the ones its changes reach, plus the core smoke set ([Which tests a run picks](#which-tests-a-run-picks)) |
| a pull request into `beta` labelled `nano-full` or `nano-long` | all of them (`nano-long`: the long tier too) |
| a dispatch ([Dispatching a branch](#dispatching-a-branch)) | all of them (`long` ticked: the long tier too) |
| every second night, 01:00 UTC, on `beta`'s head: `.github/workflows/nano-hardware-tests-schedule.yml` dispatches it | all of them — **only once that file is on `main`**, see [The night run](#the-night-run) |

Pushes to `beta` or `main` no longer start it. A pull request that does take
a board runs as long as:

| Condition | Why |
|---|---|
| The PR's branch lives in **this** repository | A fork's code never runs on the lab host (see [Safety](#safety)). |
| The PR does **not** carry the label `skip-nano` | The only opt-out. |
| The PR changes something besides documentation | See [Docs-only pull requests](#docs-only-pull-requests). |

Since 2 Oct 2026 **On-device tests (nano-lab)** is a **required** check on
`beta`, and a skipped run (a PR into `beta` without `nano-full`/`nano-long`, a
docs-only PR, `skip-nano`) counts as passing.

### The night run

GitHub starts a `schedule:` trigger only from the workflow files on the
repository's **default branch**, `main` — never from `beta`'s. Until a
promotion carries `.github/workflows/nano-hardware-tests-schedule.yml` to
`main`, GitHub does not know that workflow at all: no night run happens, and
`beta`'s head reaches a board only through a dispatch or a labelled pull
request. Whether it is live:

```bash
gh workflow list --all | grep 'every 2nd night'   # nothing: the night run is not live yet
```

Until it is, dispatch `beta` by hand after the merges that matter (add
`-f long=true` for the long tier):

```bash
gh workflow run nano-hardware-tests.yml --ref beta -f ref=beta
```

### Drafts and labels

A **draft** runs like any other PR that takes a board: the coding agent opens
most of our PRs as drafts, and the board run is part of the checks it waits for. Marking a draft
ready for review starts no second run — its head commit has already been
tested, and the check stays on that commit. Labels start nothing either: the
review bots' and auto-triage labels never cost a board.

```bash
gh pr edit <PR number> --add-label skip-nano     # this PR: no more board runs
```

`skip-nano` counts from the next event: adding it does not stop a run already
going (that always finishes, its recycle included), and removing it does not start
one — the next push or reopen is judged with the labels the PR has then. On a
`skip-nano` PR the check shows as skipped.

The `nano-test` label of the first version (opt-in) is gone; it does nothing
any more.

`skip-nano` is not created by the workflow. A maintainer creates it once:

```bash
gh label create skip-nano --color BFD4F2 \
  --description "Do not run the nano-lab hardware tests on this PR"
```

### Docs-only pull requests

A pull request that changes nothing but documentation gets no board. The
workflow's first job, **Needs a board?** (`plan`, on `ubuntu-latest`, seconds),
lists the files the PR changes at the commit under test and hands them to
`scripts/nano-tests/needs-board.sh`. A file is documentation when it matches

- `docs/**`, `docs-site/**` or `**/*.md` (at any depth, the root included),
- **except** anything under `config/`: `config/clawbox-bootstrap.md` and
  `config/clawbox-workspace-guide.md` are markdown, but `gateway-pre-start.sh`
  seeds them into the agent's workspace on the box.

When every file is documentation the board job is **skipped**, and `plan`'s job
summary and the PR comment say why. Both sides of a rename count (code moved
into `docs/` still gets a board), matching is case-sensitive like GitHub's own
path filters, and every doubt gets a board: no file listed, more than GitHub's
300-file compare can show, or a failed API call. This is a job, not a
`paths-ignore` on the trigger, because `paths-ignore` would hide the check
entirely instead of reporting it as skipped.

To put a docs-only PR on a board anyway, dispatch its branch (below) —
`plan`'s summary prints the exact command.

### Which tests a run picks

A pull request runs only the tests its changes reach, plus a core smoke set;
everything else runs on a dispatch (the night run is one). `plan` hands the PR's changed files to
`scripts/nano-tests/select-tests.sh`, which reads the map from the tests'
own headers:

| Header (first 20 lines of a test) | Means |
|---|---|
| `# covers: GLOB GLOB …` | the source areas the test exercises, as shell `case` patterns over repository paths (`*` crosses `/`); as many lines as it needs |
| `# select: always` | part of the **core smoke set** every run includes: `10-build-identity`, `20-services`, `30-chat-turn` |

A changed file picks every test whose `covers` match it; a changed test file
picks that test. Files that never reach a board pick nothing: documentation,
`src/tests/`, `e2e/`, `e2e-install/`, the CI files other than this workflow,
the test and lint configs. The board then runs the core set and the picked
tests; every other test is reported as a skip, *not affected by this change*,
in the TAP output, the job summary and `summary.json` (`selection`).

**Every doubt runs every test** — the full suite is the safe answer:

- a changed file that no test's map covers (`install.sh`, `package.json`,
  `bun.lock` and most of `src/lib/` are deliberately unmapped);
- the runner itself: `scripts/nano-tests/*.sh`, this workflow, and
  `scripts/public-hygiene.mjs`, which redacts the board's logs;
- a list of changed files that is incomplete or empty;
- a dispatch (the night run included) and a pull request labelled
  **`nano-full`** (or `nano-long`). `plan` reads the PR's labels when it runs,
  so add the label and re-run the workflow (or push) to get the full suite.

`plan`'s job summary and the board job's summary both say which tests ran and
why. The map is in the tests on purpose: a test that starts exercising a new
area adds a `# covers:` line in the same change, and the self-test fails a
pattern that matches no file.

### Dispatching a branch

**On a branch of this repository** — dispatch it:

```bash
gh workflow run nano-hardware-tests.yml --ref beta -f ref=<branch>
```

`--ref` names where the workflow file is read from: without it `gh` uses the
default branch, `main`, which has no copy of this workflow yet.

The board is always rebuilt from a **branch**: `nano-ci rebuild` hands its ref
to the board's `scripts/force-update.sh`, which checks out `origin/<branch>`
and has no way to check out a bare commit or a tag. So the dispatch input is:

| `ref=` | What runs |
|---|---|
| a branch (`beta`, `refs/heads/beta`) | that branch at its head now |
| a tag (`v2.2.2`, `refs/tags/v2.2.2`) | only if a branch's head is exactly the tag's commit — then that branch; otherwise refused with the `git push` that makes one |
| a commit SHA (7–40 hex digits) | only if a branch's head is exactly that commit — then that branch; otherwise refused |
| `refs/pull/*`, `pull/*`, `refs/remotes/*`, anything else | refused |

The job resolves the input with `git ls-remote` against this repository, and
the branch must pass the same character check as `force-update.sh`
(`^[A-Za-z0-9._/-]+$`, no leading `-`) before it reaches `nano-ci`. Since only
a branch of this repository is ever used, a fork's commit — GitHub serves
those by SHA from this repository too — cannot be dispatched onto a board.
A dispatch needs write access. One limit: the `pin` job makes its branch
(`nano-tests/pin-…`) at the input's commit before either test job resolves the
input, so a tag of this repository whose commit no other branch has as its
head is still taken, through that branch, by the board job and the cloud VM
job alike.

**Re-running** a finished or failed job is the Actions page's *Re-run jobs*, or
`gh run rerun <run id>`. It reserves a board afresh. A re-run judges the event
it re-runs, labels included, as they were then — and rebuilds the board from
the PR's branch as it is now, so re-running an older commit's run after newer
pushes ends as [superseded](#superseded-by-a-newer-push).

## Parallel runs

Each pull request has its own concurrency group,
`nano-lab-pr-<PR number>` (a dispatch: `nano-lab-pr-<ref it was dispatched
from>`), with `cancel-in-progress: false`:

- **Within one PR, one board job at a time, and a running one is never
  cancelled** — its recycle (or the release fallback) must run. A push queues
  behind the PR's own running job. GitHub keeps only ONE pending job per group,
  so when a third push arrives the second one is cancelled before it starts: it
  never had a board, nothing needs recycling, and it was an older commit of the
  same PR. That cancelled job does not touch the PR comment. A job cancelled
  after it started — by a person while it waited for a free board, or by its
  timeout — does: the section then says *cancelled* for that commit.
- **Different PRs run side by side.** Two limits bound how many: the number of
  runner instances with the `nano-lab` label on the lab host (each runs one job
  at a time; on 2 Oct 2026 the lab host runs four — `lab-runner-1` …
  `lab-runner-4` — so **at most four PRs' board jobs run at once**), and the
  number of clean boards that `nano-ci reserve` finds FREE (see
  [Throughput and waiting](#throughput-and-waiting)). A fifth waits on GitHub
  for a free runner instance, before its 90 minutes start.

### Superseded by a newer push

The board is rebuilt from the PR's **branch**, so it gets whatever the branch
points at when the rebuild fetches it. When someone pushed to the PR after the
run was queued, that is a newer commit than the one under test. The verify
step then sees the board on another commit, and asks `git ls-remote` where the
branch is now:

- the board **moved** during the rebuild (it is not on the commit it had
  before — or, if that commit could not be read, it is exactly the branch's
  head now) **and** the branch is no longer at the commit under test → the run
  is **superseded**: a `Superseded by a newer push` warning, the suite is not
  run, the job **passes**, and the job summary and PR comment say
  *superseded, not tested*. It is not a hardware failure and does not fail the
  PR: the newer push has its own run, queued behind this one in the PR's
  concurrency group, and that run reports on the commit that is now the PR's
  head. The board is recycled as always.
- anything else → `Wrong commit on the board`, which fails the job: the
  rebuild left the board where it was, its commit could not be read, or it is
  on some commit although the branch never moved.

### No free board

When no clean board is free — the boards are leased by other PRs' jobs, by
people (`nano-lease list`) or by the reflash service that is still restoring
them — `nano-ci reserve` exits 3. The lab host keeps a small **CI pool** of
boards that only CI uses and that `reserve` hands out first, so this is rare.
The job asks again with a growing pause (1 minute, ×1.5 each time, at most 5)
for up to **30 minutes**, logging each try. If a board frees up it carries on,
and its summary says how long it waited. If none does, the job ends
**skipped, not failed**: a warning `Skipped: no free nano-lab board`, the
board steps are skipped, and the PR comment says *skipped — no free lab
board*. No board is lab capacity, not a verdict on the commit; re-run the job
to test it. It never held a board, so there is nothing to recycle. How many clean boards the lab returns an hour:
[Throughput and waiting](#throughput-and-waiting).

The wait comes out of the suite's 60 minutes, never out of the room the
`always()` steps keep at the end: the suite's cap is 60 minutes less every
started minute spent waiting, and never less than 20.

## What runs where

| Where | What |
|---|---|
| GitHub (`ubuntu-latest`), every PR | `shellcheck` over `scripts/nano-tests/` and its self-test (`scripts/nano-tests/selftest.sh`, also run by `npm test` through `src/tests/unit/nano-tests-runner.test.ts`) — the runner, with fixture tests and a stub `nano-ci`, no board. `npm test` also covers the docs-only classifier (`src/tests/unit/nano-tests-needs-board.test.ts`). |
| GitHub (`ubuntu-latest`), this workflow | **Needs a board?** (`plan`): the gate, the changed files and the docs-only verdict. **PR comment**: the results section of the PR's CI Summary comment. Neither touches the lab. |
| The nano-lab runner (`self-hosted, nano-lab`) | The board job of `.github/workflows/nano-hardware-tests.yml` and `scripts/nano-tests/run.sh` |
| GitHub (`ubuntu-24.04`), dispatch and the promotion PR only | **On-device tests (cloud VM)**: the same suite on a fresh cloud VM, see [On a fresh cloud VM](#on-a-fresh-cloud-vm) |
| One reserved board | Only what `nano-ci ssh` runs there, as the `clawbox` user |

The runner host reaches a board **only** through its `nano-ci` helper. This
repository holds no board address, key or password:

| `nano-ci …` | Does |
|---|---|
| `reserve "<purpose>"` | leases one FREE board with the **clean** marker (freshly reflashed, see [How recycling works](#how-recycling-works)) and prints `SERIAL IP LAB` (CI pool boards first; exit 3: none free — the job asks again with backoff for 30 minutes, then ends skipped) |
| `rebuild <serial> <branch>` | force-updates the board's checkout to `origin/<branch>` (`scripts/force-update.sh`) and rebuilds it (5–10 min); fails when force-update does. A **branch** only: there is no `origin/<sha>` or `origin/<tag>`, so a SHA or a tag fails |
| `health <serial>` | exit 0 when `clawbox-gateway` and `clawbox-setup` are active and the dashboard answers |
| `ssh <serial> <cmd…>` / `scp <serial> <src> <dst>` | runs a command on / copies a file to the board as `clawbox` |
| `recycle <serial>` | hands the board to the reflash queue (seconds; never waits for the reflash). The board is no longer yours once it returns 0 — the job's step 7 |
| `cleanup <serial>` | **legacy, by hand only** — the workflow no longer calls it: rebuilds the board back to `beta` and wipes test projects; reflashes it from the golden image if it is still unhealthy (~40 min) |
| `release <serial>` | releases the lease — in the job only the **fallback** when `recycle` failed (step 8) |

A reserved board shows as leased in `nano-lease list` like any board a person
has locked.

## The job

Three jobs. **Needs a board?** (`plan`) decides, the board job does the work,
and **PR comment** reports it.

0. **Needs a board?** (`ubuntu-latest`): the gate above, then the docs-only
   verdict and the test selection ([Which tests a run picks](#which-tests-a-run-picks)).
   `false` skips the board job, with the reason in this job's summary.
1. **Resolve the branch under test**: a PR's head branch and head commit; a
   dispatch's input resolved to a branch (see
   [Dispatching a branch](#dispatching-a-branch)). The branch must pass
   `force-update.sh`'s character check. Then **check out** the commit under
   test — the PR's head commit, not the merge commit — with plain `git` into an
   emptied workspace (see [What is published](#what-is-published)).
2. **Resolve the commit** and check the runner host has `nano-ci`, `jq`,
   `timeout`, `base64` and `node`, and that the commit carries
   `scripts/public-hygiene.mjs` — the redactor the rest of the job prints
   through. A branch from before it was added is refused: rebase it on `beta`.
3. **Reserve** a board: `nano-ci reserve "clawbox PR #<n> <sha>"`, asked again
   with a growing pause for up to 30 minutes while no board is free; then the
   job ends skipped (see [No free board](#no-free-board)). The
   board's address is masked in the log as soon as the reservation is read.
4. **Rebuild** the board from the PR's branch, `nano-ci rebuild <serial>
   <branch>` (≤ 45 min) — the commit under test is written to the board first,
   and the rebuild checks the board reached exactly that commit, retrying once
   with the memory freed when the build failed — **wait** for `nano-ci health` (≤ 10 min), and
   **verify** that the board's `git rev-parse HEAD` is the head commit. A board
   on a newer commit of the branch is
   [superseded](#superseded-by-a-newer-push) — the job passes without testing,
   the newer push has its own run. A board on any other commit fails the job
   before a single test runs.
5. **Run the suite** (≤ 60 min, less any time spent waiting for a board, never
   less than 20; not on a superseded run): `scripts/nano-tests/run.sh <serial>`
   with `NANO_TESTS_SELECT` from `plan`.
6. **Redact** `results/` and upload it as the artifact
   `nano-results-<run id>-<attempt>`, and write the redacted **job summary**:
   board serial and lab, the commit, one row per test with its result,
   duration and reason, what each step did, whether the job was cancelled, and
   how long it waited for a board.
7. **Recycle** (`if: always()`): `nano-ci recycle <serial>` hands the board to
   the reflash queue within seconds; from then on it is not the job's. A
   recycle that fails fails the job.
8. **Release — fallback only** (`if: always()` and the recycle did not
   succeed): `nano-ci release <serial>`. Skipped after a successful recycle.
9. **PR comment** (`ubuntu-latest`): the *Nano hardware tests* section of the
   PR's one **CI Summary** comment — the comment `Tests`, `E2E` and
   `E2E Install` already edit in place — is rewritten with the verdict, the
   commit, the board and what became of it (*recycled for a clean reflash*,
   *recycle FAILED, released* or *recycle FAILED and release FAILED: board
   needs a look*), and the job summary. One comment per PR,
   never one per push. A skipped docs-only run says so there too. Only a board
   job cancelled before it ever started — the pending job a newer push
   replaced in the PR's concurrency group, or one a person cancelled while it
   still waited for a runner instance — leaves the section alone: it never ran
   a step, so its `reserve` output is empty. A cancelled job that started
   reports *cancelled*, with or without a board.

The board job on the lab host holds only a read token (`contents: read`, never
handed to its `git` checkout). The comment is written by the separate job on
GitHub's runners, the only one with `pull-requests: write`; it takes nothing
from the PR's tree but the redactor the comment passes through.

## What is published

This repository is public, and so is everything the workflow writes: the job
log, the job summary, the PR comment and the results artifact. None of it may
name the lab — no board address, no private address of any kind, no host or
user name of the lab, no home folder (TASK-1366). So:

- The board is named by its **serial and lab** only — in the log, the summary,
  `summary.json` and the comment.
- The reserve step masks the board's address (`::add-mask::`) the moment it
  reads the reservation and never prints it; GitHub then shows `***` wherever
  it would appear in the job's log.
- Everything `nano-ci` prints (rebuild, health, recycle, release, and what ssh
  says when a commit cannot be read) passes through
  `scripts/public-hygiene.mjs redact`, which turns the board's address into
  `<board-ip>` and any other private address, home folder, internal name or
  credential into a placeholder. `run.sh` passes every test's output through it
  before the log is written, so the suite's output and its logs are redacted
  at the source.
- The job summary, the PR comment and every file in `results/` go through the
  same redactor before they are written or uploaded. A summary the redactor
  cannot process is withheld, results it cannot process are not uploaded, and
  a comment it cannot process is not posted.
- The results folder is relative to the workspace, and the board job checks
  out with plain `git` rather than `actions/checkout`, which logs the
  workspace's absolute path — that path names the runner host's home folder.

What the workflow cannot change: GitHub prints the runner's name and machine
name at the top of every job's log, before any step runs. Those are set on the
lab host (the runner registration and the host name), and must be neutral
there.

Every pull request's added lines are checked for the same things by the
`public-hygiene` check (`.github/workflows/public-hygiene.yml`, on GitHub's
runners).

## How recycling works

Every board a run gets was **restored from the golden image and provisioned to
the current `beta` head** since the last time anyone used it.

Step 7 runs whenever a board was reserved — after a pass, a failed test, a
failed rebuild, a wrong commit, a timeout or a cancel (`always()` covers a
cancel too, and the summary then says the job was cancelled). `nano-ci recycle
<serial>` hands the board from the CI lease to the **reflash service** on the
lab host (outside this repository) and returns 0 within seconds: the job never
waits for the reflash, and the board is no longer the job's. The service then

1. restores the board from the golden image (~20 min);
2. provisions it to the current `beta` head — claimed, ClawBox AI and the
   coding agent on — and verifies it: the build identity is the `beta` head,
   `clawbox-gateway` and `clawbox-setup` are active, and a real chat turn
   answers (~15 min);
3. releases it FREE with a **clean** marker.

`nano-ci reserve` hands out only boards with that marker, so every run gets a
freshly reflashed board, never one another run or a person has touched since.
A board whose reflash fails is **quarantined** by the service and never handed
out. The service reflashes one board per lab at a time, `nano-lab1` and
`nano-lab2` in parallel.

A recycle that fails fails the job with `Board recycle failed`, says so in the
summary and the PR comment, and only then does step 8, the **fallback**,
release the board: it is still leased to `ci` and must not stay so. After a
recycle that succeeded the release is skipped — the board belongs to the
reflash service, and the broker would refuse to release it for `ci`. A board
the fallback released carries no clean marker, so `nano-ci reserve` does not
hand it to a run again until it has been reflashed.

The budget: the job has 155 minutes, the sum of every step's cap. Before the
recycle: 3 (resolve the branch) + 11 (checkout) + 2 (resolve the commit) + 45
(rebuild) + 10 (health) + 3 (verify) + 60 (suite) = 134, and the suite's cap
shrinks by any wait for a board. After it, the `always()` steps: 2 (redact) + 5
(upload) + 2 (summary) + 5 (recycle) + 5 (fallback release) = 19, so 153 at the
very worst. The reflash runs on the lab host after the job, not inside it. A
normal run spends about 60 minutes. Each test also has its own deadline (below), so one
stuck test cannot eat the suite's.

### Throughput and waiting

A reflash takes about 35–40 minutes per board, one per lab at a time, so the
lab returns **about 2–4 clean boards per hour across both labs**. When fewer
than 2 clean boards are free, a PR waits for one with the existing 20-minute
board wait (one `nano-ci reserve` try a minute, see
[No free board](#no-free-board)) and then fails with `No free nano-lab board` —
re-run the job when `nano-ci status` shows a clean board. Boards whose reflash
fails are quarantined and never handed out.

### Cancelled, or the runner died

Nothing in the workflow cancels a running board job: the per-PR concurrency
group does not cancel in progress (see [Parallel runs](#parallel-runs)). A
person can still cancel a run; the recycle (and, if it fails, the release)
then runs as above. If the job is stopped outright before the recycle step
finishes, neither step runs and the board stays leased to `ci` — nobody else
gets a board that was not reflashed. Find it in `nano-lease list` and recycle
it by hand on the lab host: `nano-ci recycle <serial>`.

If the runner host itself dies mid-job, nothing on GitHub can recycle the
board: `nano-lease list` shows it still leased to `ci`, and it is recycled by
hand the same way, `nano-ci recycle <serial>`. Its lease would expire after 24
hours, but only a reflashed board is ever handed to a run again, so recycle it
rather than wait.

## On a fresh cloud VM

**On-device tests (cloud VM)** (`nano-vm-tests`, TASK-3414) runs the same
suite beside the board job on a Hetzner Cloud server made for the run. It is
not a required check and does not replace the board. On GitHub's own runner
(`ubuntu-24.04`), never the lab host, which must not hold the cloud token, it:

1. makes a throwaway SSH key (the private half never leaves the runner) and a
   server: Ubuntu 22.04, `cax21`, IPv4 only, labelled `ci=clawbox-nano-tests`,
   `run=<run id>` and `attempt=<n>`. The address is masked in the log as soon
   as the API returns it and is redacted to `<board-ip>` everywhere else;
2. installs the commit under test in cloud-VM mode, as
   `scripts/trial/build-image.sh` steps 1–3 make the trial image:
   `/etc/clawbox/cloud-vm.env`, the `clawbox` user, a full clone,
   `CLAWBOX_BRANCH=<branch> CLAWBOX_EDITION=openclaw bash install.sh`, then
   first setup with a random password nobody keeps. The branch is `pin`'s,
   made at exactly that commit (install.sh installs a branch, never a SHA),
   and the job checks the VM's `HEAD` before the suite;
3. once the VM is back up, sets it up as the lab's reflash service sets up a
   board: connects ClawBox AI with the token `NANO_CI_CLAWAI_TOKEN` and
   switches the Coding Agent on, then checks that ClawBox AI is the connected
   provider and that the Coding Agent is on, ready and set up (*The secrets*
   below);
4. runs `scripts/nano-tests/run.sh` with `NANO_CI` set to
   `scripts/nano-tests/vm-ci.sh` — the `nano-ci` verbs over plain SSH, its key,
   address and state taken from the environment (`VM_CI_KEY`, `NANO_IP`,
   `VM_CI_STATE`, `VM_CI_KNOWN_HOSTS`; see the file's head) — every test, the
   long tier off;
5. deletes the server, whatever happened, and publishes like the board job:
   the redacted artifact `nano-vm-results-<run id>-<attempt>` (with the
   install's own log, `vm-install.log`), the job summary, and a *Nano tests on
   a cloud VM* section of its own in the PR's CI Summary comment, written
   after the board job's section (both share one concurrency group, which
   keeps only one waiting job).

**When:** a dispatch of this workflow — so also the night run, which is one —
and the `beta` → `main` promotion PR from this repository. No other pull
request, whatever its labels. As for the board, a docs-only promotion or
`skip-nano` starts nothing.

**The secrets:** two repository secrets, both needed.

- `HCLOUD_CI_TOKEN`, a read & write API token of a Hetzner Cloud project kept
  for CI. Only the first step (which checks that it is set) and the steps
  that call the cloud API read it.
- `NANO_CI_CLAWAI_TOKEN`, a ClawBox AI token on the Max plan made only for
  this job and used by nothing else, so it can be revoked and replaced on its
  own: the model the VM's chat and Coding Agent run on, as every lab board has
  one. Only the step *Connect ClawBox AI and switch the Coding Agent on* has it
  in its env. That step builds the request body with it on the runner and
  hands the body to the VM on the SSH session's stdin, where a script makes the
  calls to the box's own API (`ai-models/configure` with ClawBox AI on the
  `pro` tier, then `coding-agent/enable`) as the owner, with a session it mints
  on the VM. The token is never on a command line, never in a file on the
  runner, and never printed: GitHub masks it, and everything the step prints passes
  through the redactor with the token masked too. The box keeps it in its
  `data/config.json`, which no step copies off the VM, and the VM is deleted
  with it. The first step is handed only whether it is set.

Both secrets are trusted to the commit under test: the steps that hold them
run its own redactor (`scripts/public-hygiene.mjs`, on a cloud API error and
on everything the ClawBox AI step prints), and the ClawBox AI step also its
SSH helper (`scripts/nano-tests/vm-ci.sh`), both copied to the runner's temp
folder, as the board job runs the redactor from its checkout too. That is no wider than the
workflow already is: on the promotion PR the workflow file itself comes from
that commit, so it could as well change the step that holds a secret; a
fork's PR never gets the job; and whoever may dispatch the job may also push
a branch and dispatch the workflow from it. One limit of that: with no pin
branch the VM clones the branch under test by name later than the job saw
its tip at the commit under test, so a push in between has its installer
run as root on the VM before the commit check stops the job, and that check
asks the same VM. That is no wider either: such a push needs write access to
this repository, and whoever has that may dispatch this same job with the same
secrets on what they pushed (a push to the promotion PR's `beta` starts that
run by itself); the cloud token is never on the VM, and the ClawBox AI token
reaches it only after the check. The job trusts the VM's SSH host
key on first contact (`StrictHostKeyChecking=accept-new` into a known_hosts
file of the run's own; no key is pinned through another channel): the first
connection is the job's own SSH poll right after the cloud API returned the
address over TLS, and every later one, the one that carries the ClawBox AI
token included, must present that same key.

Without either, the job's first step prints the notice *Cloud VM tests
skipped* naming the missing secret(s), every later step is skipped and no VM
is made, the job ends green, and the PR comment says *skipped — no cloud token*
(or *no ClawBox AI token*) and names the secret(s): a missing secret never
fails a PR. Without the ClawBox AI token the suite would be known to go red, so
the job does not make a VM to find that out. When the step cannot connect
ClawBox AI (up to 10 tries, 20 s apart, right after the install), or the Coding
Agent does not end up on, ready and set up, the job fails with an error naming
the call, its HTTP status and the box's own words, before the suite runs; the
VM is deleted as always.

**Cost guard:**

| Guard | How |
|---|---|
| One VM at a time | the job's concurrency group `nano-cloud-vm` is one for the whole repository; a running job is never cancelled, the next waits (a newer one replaces a waiting one) |
| Time limits | 150 min for the job, with every step capped (install 45, ClawBox AI 8, suite 50) and the caps adding up to 150, so the delete always has its time |
| Labels | `ci=clawbox-nano-tests` and the run id, on the server and on its SSH key |
| Sweep | before a server is made, every server and SSH key labelled `ci=clawbox-nano-tests` that is older than 3 h is deleted |
| Delete | `if: always()`, found by the run's label (so a server a timed-out create left goes too), asked again until none is listed; the job fails with *Cloud VM NOT deleted* when it cannot see that |

### A leftover server

The sweep runs only when the next job does. To find and delete one by hand
(only ever a server with that label: the project may hold others):

```bash
curl -sS -H "Authorization: Bearer $HCLOUD_TOKEN" \
  'https://api.hetzner.cloud/v1/servers?label_selector=ci%3Dclawbox-nano-tests' |
  jq -r '.servers[] | "\(.id) \(.created) run=\(.labels.run)"'
curl -sS -X DELETE -H "Authorization: Bearer $HCLOUD_TOKEN" https://api.hetzner.cloud/v1/servers/<id>
```

or `hcloud server list -l ci=clawbox-nano-tests` and `hcloud server delete
<id>`; the run's SSH key the same way (`ssh_keys?label_selector=…`,
`hcloud ssh-key list -l …`).

### What a fresh VM lacks

A lab board arrives provisioned by the lab's reflash service: first setup
done, ClawBox AI connected, the coding agent on. The job does the same for the
VM: it completes first setup in the install, then connects ClawBox AI with
`NANO_CI_CLAWAI_TOKEN` and switches the Coding Agent on before the suite.
Without that step the tests that need a model — `30-chat-turn` and the chat
turn in `75-full-reboot`, the coding-run and coding-team tests, `60-media-tools`,
`69-external-engine` and `72-local-engine-features` — cannot pass, which is
why the job needs that secret.

Tests that need hardware a VM does not have (a Jetson GPU, a WiFi radio) skip.

## The tests

Each is `scripts/nano-tests/tests/NN-name.sh`, run in order, each with its own
deadline. A failed test does not stop the next one. Neighbours that share a
`# parallel: GROUP` header run **side by side**, each under its own deadline,
and their results still come out in NN order with their own durations: only
tests that read the box do — no restart, no reboot, no memory pressure, no
`sudo` (the self-test refuses a parallel test that uses one). Today that is
`10-`, `20-` and `25-` (`probes`), `30-` and `40-` (`agent`, after the probes
have waited out the gateway's settling) and `77-` and `78-` (`after-boot`).
`NANO_PARALLEL=0` runs every test on its own.

| Test | Deadline | Checks | Skips when |
|---|---|---|---|
| `10-build-identity` | 5 min | `/setup-api/system/build-identity?force=1` names the head commit for both the checkout and the build, `dirty` false for both, `drift.buildVsCheckout` `match`, the stamped build is the deployed `BUILD_ID`; `clawbox-setup.service` started **after** that build was deployed (so it serves it); `scripts/verify-build-identity.sh` passes on the board | — |
| `12-db-maintenance-status` | 5 min | read-only: the core's `package.json` sits beside the binary's npm prefix (`~/.npm-global/lib/node_modules/openclaw`); `openclaw-db-maintenance.py status --json` with that `--core-pkg` names its version; the owner's `GET /setup-api/gateway/db-maintenance` reports the same `core` and `supported` (Hermes: `available: false`). Nothing is compacted and the gateway is not stopped | — |
| `20-services` | 5 min | `clawbox-gateway` and `clawbox-setup` active, `clawbox-vnc` too when the board enables it; `nano-ci health`; `/setup-api/gateway/health` 200 with `available: true`; the dashboard serves `/login`; `~/.npm-global/bin/openclaw --version` works as `clawbox` | — |
| `25-gateway-channels` | 5 min | the gateway's own `/startupz` answers 200 and `/readyz` reports its event loop not degraded on two probes in a row (a gateway that just started says `degraded: cpu` for its first seconds: that is waited out for up to 180 s, not reported); `/readyz` lists nothing in `failing`; `openclaw channels status --json` has no status issue and every enabled channel account is running with no last error | — (no channel configured: only the gateway half runs) |
| `30-chat-turn` | 11 min | `openclaw agent --agent main -m "Reply with exactly this text and nothing else: NANO-CI-OK <serial>" --json` answers `NANO-CI-OK <serial>` within 240 s through the `main` agent's configured provider (ClawBox AI on every lab board); retried once after 60 s | — |
| `40-coding-agent-claude-repair` | 15 min | a box with no `claude` installs it again by itself (TASK-3412): every `claude` on the runner PATH (`~/.bun/bin`, `~/.npm-global/bin`, `~/.local/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`, `/snap/bin`) is MOVED aside, never deleted; `GET /setup-api/coding-agent/status` must then say `readiness.claudeRepair.state` `installing` with "Installing the coding tool" in `problems` and no `sudo bash install.sh` (an earlier failure still in its backoff is retried through the owner's `POST /setup-api/coding-agent/claude-install`), and within 12 minutes report `claudeInstalled` true with no `claudeRepair` (the box allows 5 minutes for the download and 10 for the installer, but a test is capped at 15 minutes with its setup and restore, so an attempt slower than 12 minutes fails the test though the box is still within its limits), and `claude --version` on the runner PATH must answer. On every exit each original goes back unless the repair put a `claude` there (then an aside that is only a symlink is dropped, any other file moved back over the repaired one) | `claude` is already missing; a `claude` on the runner PATH sits in a folder the `clawbox` account cannot write; Anthropic's installer cannot be downloaded from the board (unreachable, or an empty / HTML / region page) |
| `40-coding-agent-run` | 10 min | `POST /setup-api/coding-agent/run` in a fresh `~/Projects/nano-ci-<run id>` (or inside the owner's project folder if one is set) asks for `hello.txt` with one given line; `runs?id=` is long-polled until the run settles; it must be `completed` and the file must hold exactly that line | — |
| `41-coding-agent-mcp-servers` | 15 min | a stand-in board MCP server is registered with the board's own harness (`openclaw mcp set`, a fixture token in its env); the owner's checklist (`GET /setup-api/coding-agent/mcp-servers`, an owner cookie minted on the board) lists it usable and unticked and never the token, the MCP bearer may not tick it, the owner ticks it and "ClawBox read-only tools" for a fresh code project; a run there must call the board's tool (which answers after 30 s, so the run stays live) and `device_status` — while it runs the Coding Agent app itself (`/app/coding` in a headless Chromium of the box's own, with an owner session, the run opened by the app's open-run event) shows its live card with both servers in the timeline, its record names both servers and the harness argv keeps `--strict-mcp-config` with a 0600 `--mcp-config` file under `data/coding-agent-streams/` and no token; it completes with the board's answer on disk, the token is in no run record, history or evidence file, and the config file is gone. Undone on the way out | OpenClaw is not installed |
| `42-coding-agent-openai` | 10 min | OpenAI as a coding provider on the board's pinned Codex CLI (`config/codex-target.txt`, `~/.local/bin/codex`): its `exec` and `exec resume` take `--json`, `--skip-git-repo-check`, `-c` and `-m`, `login` takes `--device-auth` and `logout` answers (help read with a throwaway `CODEX_HOME`, never `~/.codex`); the status lists OpenAI with its models and finds the CLI; the MCP bearer gets 403 from `GET /setup-api/coding-agent/openai` and the owner (a cookie minted on the board) its state, with nothing key-shaped in it; Settings → Coding Agent in a headless Chromium of the box's own shows the OpenAI provider row (Connect, or Connected) and the OpenAI card's status, key field and "Sign in with ChatGPT"; pressing that shows OpenAI's own device page and a one-time code (never printed) and Cancel ends it; with an OpenAI credential on the board, one small run on `openai` must complete with exactly the line asked for | the run step, when the board holds no OpenAI credential for coding runs |
| `43-coding-run-keepalive` | 15 min | a git repository in a fresh `~/Projects/nano-ci-<run id>-keepalive` with `main` and `beta`, checked out on an unrelated branch, and a one-line file in `~/Documents`; a run started with `baseBranch: "beta"` and that file as an input reads the line, starts a 3-minute background job that writes it to `late.txt`, and is told to end its turn at once. It must fork from beta (the record says so, its branch has none of the unrelated branch), receive the file, and settle `completed` only after the job is done, with "The stop guard kept the run working" on its page, no line there that a job was cut off, and `late.txt` holding the line on its branch — whether the assistant waits for the job or only repeats that it started it. A failure leaves the run's end, page, stop-guard files and the end of its log in the test's log (`run_evidence`) | — |
| `46-coding-run-launcher-watcher` | 15 min | the board's `claude-ds` is put behind a stand-in launcher that forks a `--heal-watch <session dir>` watcher into the run's scope (its own session, adopted by init, alive until the harness exits, its cgroup logged), and put back afterwards. A run that only copies the word in `word.txt` into `done.txt` (it cannot know it without a tool call, which is what stamps the clock) must settle `completed` within 5 minutes with the word in `done.txt`, no stop-guard line, no `stop-blocks.json`, a stamped command clock and `leftover` false, while the log shows the watcher in `clawbox-run-<run id>-….scope`; a run that leaves `python3 -m http.server` listening must settle `completed` with `leftover` true, its command clock stamped, the port answering, and the owner's Kill must end it. A failure leaves each run's evidence, as in 43 | — |
| `47-coding-run-launcher-watcher-midrun` | 15 min | the same stand-in launcher in front of `claude-ds`, except that its watcher waits for the spawn's command clock to be stamped and then RESTARTS itself (as on an account failover mid-run) as `<launcher> --heal-watch <the harness's CLAUDE_CONFIG_DIR, else ~/.claude>`, its own session, adopted by init, and stays 6–8 s after the harness has gone. A run that sleeps 8 s and writes `done.txt` must settle `completed` with no stop-guard line, no `stop-blocks.json` and `leftover` false, while the log shows the restarted watcher in `clawbox-run-<run id>-….scope`, started after the clock's stamp and ending only after the harness, and `<clock>.stop-ran` names its session folder; a run that leaves `setsid python3 -m http.server` listening must settle `completed` with `leftover` true, no stop refusal naming `--heal-watch`, the port answering, and the owner's Kill must end it | — |
| `48-coding-run-autocompact` | 70 min, **long tier** | a ClawBox AI session must compact before it can fail on its window (TASK-2203, TASK-2638). The Claude Code version, the plan tier and the environment `claude-ds` hands Claude Code for a `[1m]` and a 200k model (a stand-in `claude` records it — on the 200k model `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS` is 8000, on the `[1m]` one unset); what the proxy serves behind the model id, asked in 16 tokens; a scripted `claude-ds` session on `deepseek-v4-flash[1m]` reading 60 files of ~20k tokens must compact (`compact_boundary`, trigger `auto`, above 200k and below the cap less the reply) and finish; the same climb over 24 files as a delegated run on the plan's own model (200k to Claude Code, which compacts at ~167k) must end `completed` and its transcript must show a compaction. A model that reads four ~20k-token files in a message adds ~70k a turn, which put a run back at the compaction line two turns after each compact and ended it with "Autocompact is thrashing"; the test tells the model to read a file that is too large in ranges, and prints the context of every turn so the gap between compactions can be read off the log | no ClawBox AI connection on the board (the coding agent cannot start a run) |
| `49-coding-role-defaults` | 5 min | a coding team's role with nothing stored starts on its own default model (TASK-2217): `GET /setup-api/coding-agent/settings` (what `coding_settings_get` reads) names, for every role the board left on auto, the planner on its provider's best model and a worker and a reviewer on its middle one; the board's checkout, run with its bun, resolves every provider × role with nothing stored to Anthropic `claude-fable-5-1` / `claude-opus-5-5` / `claude-opus-5-5`, OpenAI `gpt-6-astra` / `gpt-5.6-sol` / `gpt-5.6-sol` and ClawBox AI `deepseek-v4-flash` for all three. Read-only | — (a role the board stored a choice for is a note, not a check) |
| `45-codex-auth-mirror-lock` | 10 min | the codex credential mirror is not held up by the live gateway's writes. A fixture login (a `state-db` shared store holding `openai:chatgpt`, reached through `OPENCLAW_STATE_DIR`, and an app-server `codex-home` that has rotated) in a throwaway folder whose agent `openclaw-agent.sqlite` is a symlink to the live main agent's; real chat turns (two rounds of two) keep the gateway writing that database while `scripts/codex-auth-mirror.js` runs over and over as `clawbox-codex-auth-sync.service` runs it. Every pass must exit 0 in under 2 s, reach the write-back and find no profile to record the rotation in, adopt nothing and leave the live `auth_profile_store` row unchanged; every other pass runs under a `node --require` statement recorder, and on the live store those may only open read-only and read its `auth_profile_store` row first, never `BEGIN IMMEDIATE` or a write; at least one pass must run while the gateway holds the write lock (a non-waiting probe every 10 ms), and a `BEGIN IMMEDIATE` queued beside the passes shows what beta's write-back waited | the main agent holds a ChatGPT sign-in of its own (never written by a fixture), or any other profile under `openai:chatgpt` (it shadows the fixture login); no SQLite agent store; the gateway never held the lock during a pass (that leg only) |
| `50-memory-pressure` | 7 min | swap is on with at least 1 GB; a throwaway hog (oom_score_adj 1000, random bytes so zram cannot compress it away) takes memory down to ~350 MB available and holds 45 s; the gateway's `/healthz` and the dashboard's `/login` must answer at least 3 in 4 probes meanwhile; afterwards `clawbox-gateway` and `clawbox-setup` are the same processes (no OOM kill, no restart) and the gateway settles again | — |
| `55-multi-user` | 10 min | the owner adds a user through `POST /setup-api/users` (the real `user_add` root step) and the account is a `clawbox-users` member in no admin group, with `signIn.available` true; a wrong password is refused 401 and the user's own password signs them in through `/login-api`; with their cookie the routes that used to answer `owner_only` (preferences, kv, coding-agent runs, Files, store, VNC, ClawKeep, Prime Radiant, Users, Wi-Fi, AI status) answer them and the desktop page serves, while the owner's password route and the gateway console page answer 403 and `ws-config` hands them no token; their chat socket gets a hello naming `agent:main:clawbox-user-<name>` and no device token, the owner's `chat.history` is refused `FORBIDDEN`, a real turn on their key is answered and no frame of another session arrives; the owner removes them, the Linux account is gone and their password no longer signs in. Both cookies are minted on the board from `data/.session-secret` and never leave it | — |
| `56-org-mode-staff` | 35 min (long tier) | an organisation box's limited assistant and private memory (TASK-2444, TASK-2445), on the runtime the board runs: the owner adds two users and turns `org_mode` on; on OpenClaw each has their own `clawbox-staff-<name>` agent with the staff policy and the owner's agent stays `systemAgent`; member A is shown only `/new` and `/reasoning`, and `/model`, `/config`, `/restart`, `/bash` (relay `FORBIDDEN`, Hermes 403 `staff_command_refused`) and a model patch are refused; A's web search, e-mail, scheduled job, shell command and `tools.profile` flip run no such tool and `tools.profile` is unchanged; the owner's same requests run the tool (the owner's job is removed after); A's "remember X" lands in A's own workspace/profile, B cannot get it back, the owner's MEMORY.md (and USER.md on Hermes) are unchanged; the switch off takes the staff agents off the roster and removing the users removes their folders. Transcripts are `#` lines in the log (`scripts/nano-tests/board/org-mode-staff.mjs`) | — |
| `57-multi-user-limits` | 10 min | the owner's limits for every other user and the audit log (TASK-2446), on the runtime the board runs: the owner adds user A (one wrong password, then a sign-in) and sets 1 MB uploads, a 2 MB home quota and one chat message a minute — A is refused reading or changing them (403); A's 2 MB Files upload and 1.5 MB chat attachment are refused 413 `upload_too_large` naming the limit and nothing lands, their small ones and the owner's 2 MB upload go through; a 2 MB overwrite of an existing file sent chunked (no size declared) is refused part-way and the old file survives byte for byte, with no `.clawbox-upload-*.part` temporary file left; A's first chat turn is taken and the second within the minute is refused by the box (OpenClaw: the relay's `RATE_LIMITED` frame; Hermes: 429 `rate_limited` with `Retry-After`), the owner's two turns both run, and A may send again a minute later (`scripts/nano-tests/board/multi-user-limits.mjs`); with organisation mode on, two 900 KB uploads into A's own home fit and a third is refused 507 `quota_exceeded`, the owner sees A's usage, and a delete makes room; the owner's audit log holds A's sign-in and failed sign-in, the user added, the limits and the switch, A is refused it, and `data/audit-log.jsonl` is 0600. The limits, the switch and the user are put back on any way out | — |
| `60-media-tools` | 10 min | a coding run asked to use `generate_image` leaves a PNG of at least 4 KB and 64×64 px, and the run's `mediaGenerated` counter shows the tool was used | the coding agent's `generateMedia` is off |
| `64-vault` | 5 min | ClawBox Vault, the built-in password manager (TASK-2524), on whichever runtime the board runs: `clawbox-vault.service` is enabled, active and runs as `clawbox` out of the checkout; port 4796 is bound on `127.0.0.1` only and does not answer on the board's network address; the first start made `~/.clawbox-vault` (keyring, git-tracked store, all mode 700), the agent token and the browser's pairing secret are mode 600, and the extension folder the launcher loads is built with nothing web-accessible; cards are off (the status says so, the card routes answer 404, no card tool is registered); the desktop app answers the owner's cookie and refuses the assistant's bearer (403 `owner_only`) and a caller with no session, and the agent, extension and pairing routes are not reachable through the web server at all; the box's own MCP server over stdio lists the seven `vault_*` tools. The test never chooses the vault PIN: on a board without one the tools and the agent API must answer "not set up" and nothing can pair; on a board whose owner chose one they must answer. Neither the agent token nor the pairing secret is in the unit's journal. | never as a whole; single checks skip when the board has no global IPv4 address (the probe of port 4796 on the board's own address; the check of what the port is bound on still runs), or when the box's browser is not running or is branded Google Chrome (the loaded-extension check) |
| `65-prime-radiant-mcp` | 5 min | the box's own MCP server, started over stdio from the checkout as a harness starts it, lists all 31 `prime_radiant_*` tools; `prime_radiant_status` answers; with a page in the wiki, `prime_radiant_page` reads the first one `prime_radiant_pages` lists and `prime_radiant_search` answers for its title (hits, or Memory Shard's off / indexing state). Read-only | the wiki has no page yet (search and page half only) |
| `68-local-ai-chat` | 15 min | Local AI as the chat model, the way an owner uses it: when the picker has no local row yet, Settings → Local AI's Install (`POST /setup-api/llamacpp/install`, `scope: local`) turns Gemma on; the chat header's pick (`POST /setup-api/chat/model`) makes `llamacpp/<id>` the primary and `tools.toolSearch` must read `{"enabled": false}` (direct tool schemas); then `openclaw agent --agent main` is asked "направи ми проста todo страница" on a session of its own. The turn must be answered by `llamacpp` (no cloud fallback, from the CLI's `agentMeta`), call `clawbox__webapp_create` (`toolSummary`) and leave a new HTML page in `data/webapps/`, stay under 8,000 prompt tokens per model call (the lean prompt; OpenClaw's full one is ~13k), and reply in Bulgarian, not Russian (letters and whole words only one of the two has, judged by the test, not by the plugin); two attempts, one must pass. The gateway and the web server must be the same processes afterwards, and llama-server must decode at 10 tok/s or more on one fixed ~900-token prompt (its own `timings`; no measurement fails too); MemAvailable before and at its lowest during the turn, llama-server's RSS and the prefill speed are noted. Then the launch, read off the running box: llama-server's `--ctx-size` must equal the row's `contextWindow`, and neither the window, the KV cache nor the row's `maxTokens` may still be a superseded shipped value (131072, `q4_0`, 131072 — the shipped 32768, `q8_0`, 8192 pass; any other value is noted as an owner's `.env`); the row must declare reasoning `none`/`high` with `off` as the model's default, and llama-server must start with `--reasoning off`; one short question ("Колко е 17 × 23?") asked through the gateway at the default level and again with `--thinking high` must cost at least 40 more output tokens the second time (its reasoning). Undone on the way out, a deadline included: the web apps it made uninstalled, the primary and `tools.toolSearch` back as they were (a ClawBox AI primary comes back as the one chat id `chat/model` writes for every ClawBox AI pick), Local AI off again when the test turned it on (a 200 that carries a `warning`, such as a chat left on the stopped local model, is a `not ok`). The primary put back is the model active before the test; when its provider is not connected any more (no key or sign-in, e.g. a lab board's dead Anthropic accounts, which `chat/model` answers 400 `provider_credential_missing`) that one step is a SKIP line naming the provider, and the chat stays on the local model. It waits up to 240 s for the gateway to be up before it starts: the test before can leave it restarting (66 puts memory search back in the cloud), and Install's configure step refuses a gateway that is not up yet | OpenClaw, the llama.cpp runtime or the Gemma GGUF is not on the board (the test downloads nothing), or Local AI is an Ollama model |
| `69-external-engine` | 15 min | the external AI engine (TASK-2376) on the runtime the board runs — the Hermes pass switches and runs it again. An OpenAI-compatible mock (`board/openai-mock.mjs`, 127.0.0.1 only, a key of its own made and read on the board, never printed) stands in for the owner's engine. Settings → Local AI → External engine's Test (`POST /setup-api/local-ai/external/test`, as the owner) must refuse a wrong key `unauthorized`, a model the engine does not list `model_not_listed` (with its list), a dead port `unreachable`, and pass the right fields; Save must answer `success`, leave the key out of `data/config.json` and in a 0600 `data/.external-engine-key`, and GET must answer the engine and a live status without the key. Then what the UI reads: OpenClaw's chat model is `clawext/<model>` with the local row named for the model and `external: true`, Hermes' selection is `clawext` / the model and its model list offers the row; the provider list's Local AI row and `setup/status` name it. A real chat turn (`30-chat-turn`'s, or Hermes' `hermes chat -q`) must be answered and reach the mock with its key; the Local AI proxy must answer `/setup-api/local-ai/llamacpp` with 503, no llama-server for chat may run (the memory embedder's is not counted) and no `ollama` process either — Remove must start Ollama again when it was running before; in a headless Chromium of the box's own, Settings → Local AI's External engine card and the chat header must name the model (`board/external-engine-ui.mjs`, PNGs left in `NANO_SHOTS_DIR` when set). Remove must answer `removed` and put the chat (or Hermes' selection) back where it was. An engine the test saved is removed and the mock stopped on any way out; a browser run that ends without both verdicts fails | no Chromium on the board (the browser leg only). An engine the owner configured is a failure, not a skip: the test will not run over it |
| `69-external-engine-reasoning` | 30 min (long tier) | the external engine's reasoning switch (TASK-2497) on the runtime the board runs — the Hermes pass switches and runs it again. `board/openai-mock.mjs --reasoning` stands in for a DeepSeek-class model behind vLLM / SGLang: it takes `reasoning_effort`, answers a `reasoning_content` part (`NANO-THINK[<reply>] effort=<value>`) for every effort but `none`, and logs the effort each request carried. Test with `detectReasoning` must say the engine reasons; Save with the switch on must answer `reasoning: true` and, on OpenClaw, write clawext's model `reasoning: true` with efforts `none/low/medium/high` and `off→none`, and the gateway must publish low/medium/high for it (Hermes: no key written). Every level by the runtime's CLI (`openclaw agent --thinking`, `hermes chat --reasoning`) and in a headless Chromium (`board/external-engine-reasoning-ui.mjs`: the picker's list, each level picked in turn in ONE conversation, the reply's reasoning part opened) must reach the mock as the expected `reasoning_effort` (Off/None → `none`), with the reasoning shown exactly when the engine sent one on Hermes and never leaking into the reply on OpenClaw (its chat does not render the model's reasoning); the picked level must survive a page reload and a restart of the runtime (on OpenClaw `gateway-pre-start.sh` must keep the entry), and Edit → Save must keep the switch. After Remove, a save with the switch off must write `reasoning: false` with no `compat`, the turn must carry no effort and the picker must offer no levels (Hermes: unchanged, it still sends its level). Each turn prints a `# TABLE runtime \| path \| level \| sent \| thinking \| verdict` line. Remove puts the chat back; an engine the test saved is removed and the mock stopped on any way out | no Chromium on the board (the browser legs only). An engine the owner configured is a failure |
| `69-memory-shard-embed-model` | 30 min (long tier) | The local embedding model choice (TASK-2411) on whichever runtime the board runs: `embed/status`, the provider GET and `memory_shard_provider_get` (the box's own MCP server over stdio) must offer Qwen3-Embedding-4B as unavailable for the `jetson` reason and the 0.6B as available; the 4B is refused everywhere it can be asked for — the provider POST as the owner and as the assistant with `confirm: true`, its download, and `memory_shard_provider_set` (`NOT_SUPPORTED_HERE`) — and nothing is written (no 4B pick in `data/config.json`, no 4B file). Then the 0.6B as before: the owner's download runs every time (Install when absent, Download again when it is there), must run as install.sh's `embed_model` root step (its unit's journal since the click — an x86 PC fetches the file as the web server's user instead, TASK-2418), and the GGUF must hash to the catalog's sha256, the index switched onto the box, a full pass over a folder of the test's own must succeed with `model` `qwen3-embedding-0.6b` and chunks, the embedder must answer as `qwen3-embedding-0.6b` through the proxy, and a search must find the test's note (ClawBox's search route's `results` on Hermes, `openclaw memory search` on OpenClaw). Undone on the way out: the folder and source removed, the provider and Memory Shard's switch as they were. On a cloud VM (TASK-3413) no model on the box is offered: `embed/status` must say `localOffered: false`, `reason` `cloud_vm` and the sentence, both models (the 0.6B too) unavailable for `cloud_vm` in it, in the provider GET and in `memory_shard_provider_get` (`on_box_model_on_offer: false`); every refusal above must name `cloud_vm`, and so must the owner's download of the model the box is set to (no body, the sentence) and of the 0.6B with `force`, and the move onto the box as the owner (the sentence) and as the assistant — never `local_not_installed`; `data/embed/models` must be as it was and the `embed_model` root step's unit must not have run (its InvocationID unchanged, no journal line since the first refusal) | Memory Shard cannot be switched on (the paid-plan gate): the index/search half only. A cloud VM: the index/search half, saying why (no model on the box is offered there) |
| `72-local-engine-features` | 15 min | Prime Radiant, picture descriptions and Memory Shard's embedder on the box's own engine (TASK-2501 PR-C), on the runtime the board runs. The local-only AI lock (`ai_cloud_lock: true` in `data/config.json`) is put on for the test's length — and Local AI on llama.cpp when it is off and the Gemma GGUF and the binary are on disk. In-process from the checkout with bun, every fetch recorded: `feature-engine.ts` names the box's own engine, Prime Radiant's client is the local one with its budget (window, `parallel` 1), a picture is refused in words asking nothing on llama.cpp (no vision projector) or described by an engine that can see, Memory Shard's embedder is the one on the box and embeds a text through the Local AI proxy when its model is installed (the on-box embedding server answers 502 until its model is loaded, so a refusal is waited out — up to 12 tries 10 s apart within 100 s, every refusal logged — and only then is it a failure, TASK-2638), and no request reaches ClawBox AI's proxy or its cloud embedder (the count is made even when an earlier check crashed, and a request that did go out is named by its URL without the query). Through the running server, as the owner: an ingest of two small documents under `~/Documents` must be written by that engine (pages; every cost row under its ref; `costs?allowance=1` names `engine: local` and gains no ClawBox AI call), then every commit it made is undone through `POST /setup-api/prime-radiant/revert`. Every key the test set is put back on any way out, its documents removed | no engine of the box's own: Local AI off and no Gemma GGUF on the board (the test downloads nothing); the embedding leg alone when the embedding model is not installed |
| `73-speech-local-only` | 15 min | Speech local-only (TASK-2501 PR-D), on the runtime the board runs. A mock OpenAI-compatible speech-to-text server on the board (127.0.0.1 only, one fixed sentence, every request's model logged) stands in for the owner's own speech server, and the local-only AI lock (`ai_cloud_lock: true`) is put on for the test's length. Saved through `POST /setup-api/stt/endpoint` as the owner, `GET /setup-api/stt` must answer `localOnly`, primary `endpoint` and the chain `["endpoint"]`; a recording posted to `/setup-api/chat/transcribe` must come back from it (`engine: "endpoint"`, the mock logs the model). On OpenClaw `tools.media` must hold the server's CLI row (`scripts/stt-endpoint-client.py`) alone with no ClawBox AI row or endpoint, and `openclaw infer audio transcribe` — the media-understanding path a channel voice note takes — must reach the mock. Kokoro's cold start needs `CLAWBOX_TTS_MIN_FREE_MB` (3000 MB) free: below it, and with no resident kokoro-server, the local engines earlier tests left loaded are put on standby first (Ollama models unloaded, the memory embedder stopped — the box's own idle stop; llama.cpp's chat server is only reported). A 502 `local_memory` that remains is the product's guard: an `ok` for its reason and a SKIP of the spoken leg with the numbers. A spoken reply (`POST /setup-api/tts/speak`) must be the box's own voice (with Kokoro not installed — its stamp and user unit, read on the board — it must be refused, `no_local_voice` or `cloud_refused`: a skip that names the refusal, and a 200 then fails; with Kokoro installed a refusal fails): on Hermes the factory `edge` is selected first and must be replaced by `clawbox-local` (a skip when Kokoro is not installed: there is nothing to move to); on OpenClaw no ClawBox AI cloud voice entry may be left in openclaw.json. On Hermes the guard's words come back inside Hermes' answer (400, the script's stderr in `detail`), and the reply route must still say 502 `local_memory` with the numbers, not `cloud_refused` (TASK-2649). With the mock stopped the recording must be refused with `code: "cloud_ai_locked"`, through the running server and in-process with every fetch recorded (zero requests beyond the stopped server), and OpenClaw's media understanding must hear nothing; a control with the lock lifted notes the cloud leg a linked box still has. Every key, the channel list, Hermes' voice selection and the cloud voice entry are put back on any way out, and the mock is stopped | no voice (Kokoro) on the board: the spoken-reply leg alone; the channel legs on Hermes |
| `73-local-coding-provider` | 15 min | A coding run on the box's own engine under the local-only AI lock (TASK-2501 PR-E), on the runtime the board runs. The lock is put on and an OpenAI-compatible engine (`board/coding-engine-mock.mjs`, a key of its own) is recorded as the box's External engine for the test's length. Through the running server: the coding agent's status names the box's engine (`local`) as the only provider and turns media off; a Codex run is refused saying the pinned Codex speaks only the Responses API, and an `anthropic` / `clawbox-ai` run is refused with the lock's words; one Claude Code run on the owner's default fixes a tiny repository's bug and runs its test through `/setup-api/local-ai/anthropic` — the engine's log holds every turn (Read, Edit, Bash, the closing words), each with the box's key and the engine's model and none asking for thinking, and `sh test.sh` passes on the board after. While it works, `board/run-egress-sampler.mjs` records where the run's processes connect: nothing off the box. Every key it set (the lock, the engine record and its key file, the coding agent's switch) is put back on any way out | an External engine the owner set up is on the board |
| `70-mcp-first-call-after-idle` | 40 min, **long tier** | the first assistant tool call after the box's MCP server sat idle (TASK-2189), on the runtime the board runs: a chat turn opens the server (`prime_radiant_status`), the box is left alone for 11 min — past the 10-minute idle rule in `mcp/clawbox-mcp.ts` — and the assistant is then asked to create one Prime Radiant page with `prime_radiant_page_create`, calling it once and never retrying. **Hermes** (the desktop chat's own `/setup-api/hermes/chat`, as the owner): the server the chat holds — one in the process tree of `clawbox-hermes-dashboard`, the long-lived Hermes that carries the chat (the one the warm-up opened, else the oldest there), not one an earlier test's other `hermes` process left — must still run after the pause, `~/.hermes/logs/errors.log` must gain no "lost its stdio subprocess" line, and two fresh conversations must add no server. **OpenClaw** (`openclaw agent` on one session key): that session's server must have idle-exited as before, and the create on the same key must work. Either way the page exists exactly once; every page made is deleted again (a vault-less box is initialised the way opening the app does) | Hermes runs no long-lived process holding the server |
| `74-gateway-watchdog` | 40 min, **long tier** | the gateway liveness watchdog (TASK-2490). **OpenClaw**: `clawbox-gateway-watchdog.timer` is enabled and active and the root-owned `/usr/local/libexec/clawbox/gateway-watchdog.sh` and `gateway-unit-guard.sh` match the checkout; with a real agent turn in flight the gateway's main process is SIGSTOPped for 150 s and SIGCONTed, and 6.5 min after the stall began it is the same invocation and process with no `RESTARTING` line from `clawbox-gateway-watchdog`; then it is SIGSTOPped and left stopped, and the unit must get a new invocation no sooner than 230 s and within 15 min, the decision must be in the journal, the stopped process must be gone and the gateway healthy and settled again. Cleanup always SIGCONTs the stopped process and restarts a gateway that is not running. **Hermes**: no watchdog timer or script, the gateway unit masked, no failed `clawbox*` unit, the runtime settled | — |
| `75-full-reboot` | 15 min | ONE pass, so the board reboots once: first the gateway is restarted the way the box does it (`sudo -n systemctl restart clawbox-gateway.service`, or `systemctl --user` for a legacy user unit); within 120 s it is back as a new process and `/setup-api/gateway/health` reports it available, and the `30-chat-turn` turn passes again. Then a REAL reboot (`sudo -n systemctl reboot`, the power menu's grant): the board comes back with a new boot id within 6 min, a `/tmp` file is gone and a home file kept; `clawbox-gateway`/`clawbox-setup` come back enabled and active by themselves, no `clawbox*` unit failed; **boot-time readiness**: the gateway's early `degraded: cpu` is waited out, and it must be started and settled within 5 min; same commit, `/login` 200, and a chat turn answers. Reboot-to-answer, -to-settled and -to-chat times are noted. A failed restart is reported and the reboot still runs (this was `70-reboot-survival` and `75-full-reboot`) | — |
| `76-gnome-initial-setup` | 15 min | GNOME's first-run assistant does not run for `clawbox` after boot. When `~/.config/gnome-initial-setup-done` is missing or newer than the boot (`nano-ci rebuild` runs no install.sh step), `step_gnome_initial_setup_done` is run from the board's checkout as `clawbox` — it must write `yes` and end the running assistant — and the board reboots as in `75`. After a boot that started with the marker, once the session is 90 s up: the marker is `clawbox`'s and holds `yes`, and `pgrep` finds no `gnome-initial-setup` for `clawbox` | no GNOME session for `clawbox` (desktop off) |
| `77-vnc-clean-boot` | 3 min | in the boot `75` made: `clawbox-vnc` is active, and the current boot's journal (`journalctl -b`, systemd's own lines for the unit) shows it started exactly once with no `clawbox-vnc.service: Main process exited` line, so the first-boot VNC unit did not restart a desktop that was already up. Whether that unit ran this boot is noted. A journal that shows no start of the unit at all (the `clawbox` user cannot read it) is a failure, not a pass | `clawbox-vnc` undefined, or disabled (headless) |
| `78-one-browser` | 4 min | in the boot `75` made: exactly one browser process serves a DevTools port, on the profile the Browser app reports, and none runs on a gateway-managed profile; the gateway's browser config is attach-only on that port and the default profile; Close in the Browser app answers `409 shared_browser` and the browser keeps its pid | Chromium not installed, or the isolated assistant browser is configured |
| `79-browser-clean-start` | 7 min | the shared browser starts clean (`scripts/lib/browser-clean-start.sh`). Twice — after a clean stop of its unit (as a reboot does) and after a SIGKILL (its profile must then record a crashed exit) — with three tabs of its own open and its profile then set to restore the last session, it is started again with the Browser app's Open and must have exactly one tab, none of the three, a new pid and `--hide-crash-restore-bubble` on its command line. Started twice more while it runs — Open (`alreadyRunning`) and `scripts/launch-browser.sh` (exit 0) — it keeps its pid and its one tab | Chromium not installed, or the isolated assistant browser is configured |
| `80-coding-team-branches` | 15 min | a real coding team (`POST /setup-api/coding-agent/team`, the board's own models) in a simulated repository (`make_sim_repo` in `lib.sh`: a `develop` base, a local bare origin, a fake `./test.sh`), with pull requests on and two runs at once: two tasks side by side, one of whose workers is asked to commit on a branch it makes itself (`git checkout -b`), both appending to `CHANGELOG.md`. That worker's commit must reach the team branch with no `NO CHANGE` rejection; a merge conflict between the two must not stop the team, and a team whose every task is accepted must end `done`; each task's own reviewer must have a shell and run something, and the read-only one over the merged result must have run its git reads and ruled — never "static review only"; a `done` team must have pushed its branch to the origin (opening the pull request on GitHub needs a login the board does not have). Then a second team in the same folder, which the first left on its branch, must fork from `develop` without the first team's commits (stopped once it has its branch); it is started only when the first team left the checkout on its branch and was not stopped, since a team the owner stopped holds its folder and its goal (`ownerStopRefusal`, 409). Both goals carry the run's tag and the folder is the run's own, so no team an earlier run stopped holds this run's work. Each task owns two files of its own so the plan stays under the 60% overlap that makes a team one ordinary run (`teamAdvice`); a planner that still makes one run of it is a valid outcome: the board must say why, and the team must end `done` (a failed or timed-out single run is a `not ok`) with both changes in the project or on the run's own branch (not only on `fix/arrow-up-own`, never `NO CHANGE`); the team-only checks are notes and the second team is not started. The settings are put back | — (a situation the models did not bring about — no conflict, no branch of the worker's own — is a note, not a pass) |
| `81-coding-team-busy-slot` | 12 min | with one run at a time allowed and a run in **another** folder holding that slot (`sleep 60`), a team is started in a simulated repository whose checkout was left on a coding team's branch, with a goal whose two steps edit the same two files, asked as two tasks. The team must wait for the slot — no alert for it, not failed — and end `done`; a plan whose tasks share most of their files must run as **one** run; that run's copy of the project must fork from `develop`, without the leftover team branch's commit. The settings are put back | — (the other run over before the team needed the slot, or a planner that did not split the work: a note, not a pass) |
| `85-update-rollback` | 70 min, **long tier** | the board is put on the current release (head of `main`, via `nano-ci rebuild`), then updated to `NANO_BRANCH` through the box's own updater (`/setup-api/update/run`) while every `next build` it starts is SIGKILLed, as an OOM kill would (the build cache is dropped first, so the build runs cold and is not over before a poll sees it); the update must end `failed` with a reason, and the box must still serve `/login`, settle its gateway, serve a build that names its checked-out commit (no drift) and answer a chat turn. One exception, by design and never on Hermes: when the update had already moved the OpenClaw core past the pin of the restored build's commit, the checkout stays on the branch (the release's build over the branch's checkout until the next update); that state must have the checkout on `NANO_SHA`, the restored build a build of the commit the board started on (the release's) and whole as that commit's (`verify-build-identity.sh --expect-sha`), and no `update_rollback_target` left in `data/config.json`. On every edition but Hermes the checkout must not pin an older OpenClaw than the one installed (read from the core's `package.json`). The board must start on a build of the release's commit (otherwise the test fails at the start), and the core it starts with is recorded: only a board that starts with the release's own core, updated to a branch that pins a newer one, exercises the core move; any other run says it proves nothing about that, and `NANO_REQUIRE_CORE_MOVE=1` (a release run) fails it, on every edition but Hermes, where no OpenClaw core moves | `NANO_BRANCH` unset; a cloud VM while that release's `install.sh` has no cloud-VM mode (`is_cloud_vm`) |
| `90-upgrade-from-release` | 70 min, **long tier** | from the current release (kept when `85` left the board there, rebuilt otherwise), an owner's update to `NANO_BRANCH` through `/setup-api/update/run` must end `completed` on exactly `NANO_SHA`, with no drift, a settled gateway, no failed `clawbox*` unit, a project file, the setup/password flags, the main agent's model and its session store unchanged, and a chat turn that answers | `NANO_BRANCH` or `NANO_SHA` unset; a cloud VM while that release's `install.sh` has no cloud-VM mode (`is_cloud_vm`) |
| `91-update-gateway-stop-race` | 70 min, **long tier** | the update's gateway stop survives another job taking its place (TASK-2200). On OpenClaw, first the race on the board's own systemd: under the maintenance guard, a `systemctl restart clawbox-gateway.service` queued while the gateway is stopping must cancel the stop ("Job for clawbox-gateway.service canceled.") and the unit must still end down. Then a watcher queues that restart every time the gateway is stopping under the guard — from the start and again from `@reboot`, where "Applying system fixups" runs — while an owner's update to `NANO_BRANCH` runs; it must end `completed` with `post_update` completed, on `NANO_SHA`, with the runtime settled and kept. On Hermes the race is skipped (no gateway) and the fixups step must complete all the same | `NANO_BRANCH` or `NANO_SHA` unset |
| `93-update-root-log-limit` | 70 min, **long tier** | an owner on an older release updates to `NANO_BRANCH` and the rebuild keeps every line of its output (TASK-2428). The board is put on the newest release whose root update unit sets no limit of its own (the newest commit on `main`'s first-parent line whose `config/clawbox-root-update@.service` has no `LogRateLimit` line: today the head of `main`, after the next release still the last one before it — the head of `beta` never is one, TASK-2638), via `nano-ci rebuild` of a branch made for it in the board's own clone (`nano-tests-93-older-release`, removed at the end), and the test asserts that this IS the stale state: the root update unit has journald's default limit and no drop-in. While `rebuild_reboot` runs, journald holds a limit no step reaches for it (the bridge drop-in); after the update `apt_update` said it bridged the limit, the unit carries the limit itself, the bridge is gone, and `rebuild_reboot`'s journal has no "Suppressed … messages" line. Unless the owner's update completed and left the board on `NANO_SHA`, it rebuilds the board back to it before leaving, so `99` judges the build under test; an update whose end it did not see is first waited out within the test's own time (a rebuild beside a running update would race it), and one that never ends is left alone and reported, and every test after it is reported as not run (`NANO_STOP_FILE`). `rebuild_reboot`'s journal is read from the board's own clock, and an empty one is a failure, not a pass | `NANO_BRANCH` or `NANO_SHA` unset; that release is the commit under test or contains it; no release in `main`'s last 500 first-parent commits lacks the limit; a cloud VM while that release's `install.sh` has no cloud-VM mode (`is_cloud_vm`) |
| `95-cluster-view` | 15 min | Settings → System → Cluster (TASK-2670) on the runtime the board runs — the Hermes pass switches and runs it again. Checks the API (the tab is drawn by Settings from it, covered by the component tests). A lab board is not a Workstation, so the owner's `GET /setup-api/system/cluster` must say `enabled: false` (the Settings page and System's own figures still load), peers listed alone must not turn the view on, a second (staff) account must be answered 403 `owner_only` by both forms of the route and a request with no session exactly 401. Then a FAKE cluster configuration — `CLAWBOX_CLUSTER_VIEW=on`, two peers that can never answer (a TEST-NET address that drops packets and a name under `.invalid`) and `CLAWBOX_CLUSTER_ENGINE_URL` pointed at a loopback fixture of the test's own that holds every request open (so the read is slow by design and an engine saved on the board is never asked) — written into the board's `.env` (backed up and checked first; any failed step stops the test), the web server restarted onto it with `systemctl restart clawbox-setup.service` — must answer inside 15 s with this Spark online and both peers offline with a reason and no figures; `system/stats` must answer while the fixture still holds the cluster read and before its answer; the engine must be the fixture, offline, sent no key; the next answer must carry the same readings (`checkedAt`) from memory, and the staff account must still be refused. Puts the `.env` back and restarts the web server onto it, stops the fixture and removes the second account (once the dashboard answers, confirmed by 200 or 404) even when it fails half way; a cleanup step that fails is reported and what it could not undo is kept on the board. Nothing is sent to any other machine | — |

Notes on what the brief asked for and what the box actually offers:

- **`/health`.** The dashboard has no public `/health`: a bare `/health` is
  session-gated and proxied to the gateway, and the MCP bearer opens
  `/setup-api/*` only (`src/proxy.ts`). The suite asks
  `/setup-api/gateway/health` and `nano-ci health` instead.
- **ClawBox AI only.** The suite tests the happy path: a box on the ClawBox
  AI plan, which is how every lab board is set up. The chat turn goes through
  whatever provider the `main` agent is configured with; the suite does not
  assert which one. Gemma on llama.cpp is tested by `68-local-ai-chat`, which
  makes it the primary for its own turns and puts the board's model back
  after; the wizard's ollama presets are not tested for now.
- **A reboot.** `75-full-reboot` restarts the gateway the way the box does,
  then reboots the whole board through `sudo -n systemctl reboot`, the grant
  the power menu uses — one reboot per run.
- **Readiness settles.** Every readiness wait in the suite
  (`wait_gateway_settled` in `lib.sh`) treats an early `degraded` event loop
  as a gateway still warming up and waits for two settled probes in a row; only
  a gateway still degraded when its budget runs out is a failure.
- **The long tier.** A test whose header says `# tier: long` takes tens of
  minutes: `85-` and `90-` rebuild the board and run the box's own updater (up
  to ~70 min), `70-` waits out the MCP server's 10-minute idle rule, `56-`
  holds a dozen real model turns. It runs only
  with `NANO_TESTS_LONG=1`: on a pull request labelled `nano-long` (add the
  label, then push or re-run the job — labelling alone starts no run) or a
  dispatch with `long` ticked; the job's limit is then 285 min. Otherwise it
  is reported as a skip.
- **The ClawBox edition.** The suite assumes the OpenClaw edition every lab
  board runs; on a Hermes-only board the gateway tests fail rather than skip.
- **The kept state `85` leaves (known limit).** On every edition but Hermes,
  when the failed update had already moved the OpenClaw core, the box serves
  the release's build over the newer checkout until an update completes. Once
  the failed run is dismissed, System Update's drift card offers **Update
  everything**, which ends the state. Until it has run, saving an API key
  through the release's dashboard fails: it passes `--profile-id`, which the
  newer core refuses while its gateway runs. That is Settings → Local AI's
  install (`68-local-ai-chat`) and setting a provider's API key. Do not run
  `68` against this state.
- **A migration cut short (known limit; not a state a passing `85` leaves).**
  When doctor's migration does not finish (doctor killed, or a blocker it
  reports), the core step stops before the rebuild and leaves the gateway
  stopped. At its next start the gateway exits 78 on the databases the newer
  core has not finished migrating, whichever build is served, and is not
  restarted. A `85` run that meets this state ends `not ok`. One completed
  update, which runs doctor again, clears it. Run neither `68` nor `75`
  against it.

### Secrets

Tests that call `/setup-api` authenticate with the board's MCP bearer
(`data/.mcp-token`). It is read **on the board** inside the same
`nano-ci ssh` command that uses it, handed to `curl` on stdin — never on a
command line, never printed, never copied to the runner. On top of that,
`run.sh` redacts bearer tokens, the session cookie and any
`token`/`password`/`secret`/`api key`/`cookie` value from every log before it is
written, and then passes it through `scripts/public-hygiene.mjs` (see
[What is published](#what-is-published)). Each coding run is a fresh folder with a run-id name; the folder is
removed at the end, and the board is reflashed from the golden image after the
run anyway.

## Results

`results/` holds one `<test>.log` per test (everything the test printed,
redacted) and `summary.json`:

```json
{
  "serial": "…", "lab": "…", "sha": "…", "run_id": "gh123-1",
  "started_at": "2026-09-30T10:00:00Z", "finished_at": "2026-09-30T10:14:12Z",
  "planned": 7, "total": 7, "passed": 5, "failed": 1, "skipped": 1,
  "interrupted": false, "ok": false,
  "tests": [
    { "name": "10-build-identity", "status": "pass", "reason": "",
      "duration_s": 12, "timeout_s": 300, "exit_code": 0, "log": "10-build-identity.log" }
  ]
}
```

`status` is `pass`, `fail` or `skip`; `reason` is the first `not ok` line, the
skip reason, `timed out after Ns`, `exited N: …` or `interrupted`. `run.sh`
exits 0 when nothing failed (skips are fine), 1 when something did, 130 when it
was cancelled (and still writes `summary.json` for what ran).

## Running it by hand

On the lab host, with a board you reserved yourself:

```bash
read -r SERIAL IP LAB <<<"$(nano-ci reserve "TASK-NNN: nano tests by hand")"
nano-ci rebuild "$SERIAL" <branch>                  # a branch, never a SHA or tag
NANO_SHA=<the commit the board runs> scripts/nano-tests/run.sh "$SERIAL"
scripts/nano-tests/run.sh --only 30-chat "$SERIAL"  # one test
NANO_TESTS_SELECT="10-build-identity 50-memory-pressure" scripts/nano-tests/run.sh "$SERIAL"  # these, the rest skipped
git diff --name-only origin/beta... | scripts/nano-tests/select-tests.sh  # what a PR would run
nano-ci recycle "$SERIAL"                           # to the reflash queue; no longer yours
```

Always recycle, also when the tests fail; only when `nano-ci recycle` itself
fails, release the board with `nano-ci release "$SERIAL"`. `NANO_SHA` defaults
to the commit your checkout is on — `10-build-identity` compares the board
with it.

One suite at a time per board. Tests that switch something box-wide (the chat
model, Local AI, memory search) put it back when they end, so a second suite on
the same board changes it under the first suite's tests. A lease does not stop
that, because runs can share a lease's owner. So `run.sh` claims the board
itself before the first test runs (`~/.cache/clawbox-nano-tests/suite.claim`
on the board). It keeps the claim valid past the running test's deadline plus
300 s (`NANO_CLAIM_MARGIN`), renewing it before a test when it would expire too
soon, and gives it back when it ends or is cancelled. A second
`run.sh` on that board exits 2 before any test and names the run that holds the
claim. A claim left by a run that died lapses at its expiry.

A load run — parallel chats, one long session, one tool-heavy session, with
latency, memory, swap, temperature, runtime RSS and restarts per step — is not
part of this suite: it is `scripts/nano-stress/run.sh`, run by hand
([nano-stress-test.md](nano-stress-test.md)).

## Adding a test

1. Create `scripts/nano-tests/tests/NN-what-it-checks.sh`. `NN` sets the order;
   the name is lower-case with dashes. Anything not named `NN-*.sh` never runs.
2. Start it like the others:

   ```bash
   #!/usr/bin/env bash
   # timeout: 300
   #
   # What this checks, and why it needs the real board.
   # shellcheck source=scripts/nano-tests/lib.sh
   source "$(dirname "${BASH_SOURCE[0]}")/../lib.sh"
   ```

   `# timeout: NNN` (seconds, within the first 20 lines) is the deadline; the
   default is 600. Keep the suite inside the job's 60-minute cap. In the same
   first 20 lines: `# covers: GLOB …` for the source areas it exercises (a
   PR touching them runs it — see
   [Which tests a run picks](#which-tests-a-run-picks); without one it runs on
   pull requests only when its own file or an unmapped file changes),
   `# select: always` only for the core smoke set, and
   `# parallel: GROUP` only when it reads the box and nothing else.
3. Report with `lib.sh`: `ok "…"`, `not_ok "…"`, `skip "…"` (prints
   `ok # SKIP …`), `note "…"` for the log, and end with `finish`. The verdict is
   what the test prints — any `not ok` fails it, only `# SKIP` oks skip it, and
   a test that prints no result at all fails. Board output goes through `note`,
   never straight to stdout.
4. Talk to the board only through `lib.sh`: `board '<bash script>' ARG…` runs a
   script there as `clawbox` (arguments arrive as `$1…`, nothing to quote),
   `board_api METHOD PATH [JSON]` calls `/setup-api` with the bearer and sets
   `API_STATUS`/`API_BODY`, `api_json '<jq filter>'` reads the answer,
   `wait_gateway_health`, `chat_turn`, and the coding-run helpers
   (`fresh_project_dir`, `start_coding_run`, `wait_coding_run`,
   `expect_completed`, `remove_project_dir`).
5. Keep it self-contained: no state shared with another test except
   `results/`, and nothing left on the board for the tests after it — the
   board is reflashed only once the whole run is over.
6. Check it: `shellcheck -x scripts/nano-tests/*.sh scripts/nano-tests/tests/*.sh`
   and `bash scripts/nano-tests/selftest.sh` (both run in CI), then on a
   reserved board with `--only`.

## Safety

**External contributors never trigger the lab Nanos.** Two layers enforce it,
and a team rule backs them:

1. **On the lab host (the real fence).** Every `nano-lab` runner instance on
   the lab host (`lab-runner-1` … `lab-runner-4`) has a job-started hook
   (`ACTIONS_RUNNER_HOOK_JOB_STARTED`) that refuses every job that is not a
   same-repo pull request, a push or a dispatch of `ID-Robots/clawbox`. It
   runs before any step of the job, outside anything a PR can change. That
   matters because a `pull_request` run takes its workflow file **from the
   PR**: a fork could rewrite every `if:` in it.
2. **In the workflow (the second layer).** The `plan` job's `if:` and the board
   job's own both admit a `pull_request` only when its head repository **is**
   this repository, and the board job checks it again before it uses the PR's
   branch. A dispatch is only ever resolved to a branch of this repository
   (see [Dispatching a branch](#dispatching-a-branch)), so neither a
   `refs/pull/*` ref nor a fork commit's SHA reaches a board.

On top of both, the repository requires a maintainer's approval before any
workflow runs for an outside contributor. **Team rule: never "Approve and run"
a fork PR's workflows.** Approving runs the fork's own copy of the workflow,
which can aim any job at the lab runners: the hook refuses those, and the rule
means the hook never has to. If a contributor's change needs the lab, review
it, push it to a branch of this repository and open the PR from there.

The rest:

- `permissions: contents: read`, and the checkout on the lab host uses no
  token at all. Only the **PR comment** job, on GitHub's runners, may write
  (`pull-requests: write`); of the PR's tree it runs only the redactor,
  `scripts/public-hygiene.mjs`.
- Every value from the event reaches a shell through `env:`, never spliced into
  a script; the board serial and the branch are validated before `nano-ci`
  sees them.
- No credential for the lab or a board is in this repository. The lab host's
  `nano-ci` owns them.
