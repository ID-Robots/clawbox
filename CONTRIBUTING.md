# Contributing to ClawBox

Thanks for your interest in ClawBox! 🦞

We welcome pull requests from the community. External contributors can open PRs from a fork; the [ID Robots core team](https://github.com/orgs/ID-Robots/teams/id-robots-core-team) reviews, approves, and merges.

## Ways to contribute

### Pull requests

1. **Fork** [ID-Robots/clawbox](https://github.com/ID-Robots/clawbox) to your account.
2. **Clone** your fork and create a feature branch:
   ```bash
   git clone git@github.com:<you>/clawbox.git
   cd clawbox
   git remote add upstream git@github.com:ID-Robots/clawbox.git
   git fetch upstream beta
   git checkout -b my-change upstream/beta
   ```
   Start your branch from `beta`, not `main` (see [Which branch?](#which-branch) below).
3. **Set up** the dev environment (see [README.md](README.md) and [CLAUDE.md](CLAUDE.md)):
   ```bash
   bun install
   bun run dev
   ```
   Optionally install the repo's git hooks once per clone — the pre-commit hook
   refuses a commit whose `package.json`, `bun.lock` and `package-lock.json`
   disagree (CI runs the same check first):
   ```bash
   git config core.hooksPath scripts/hooks
   ```
4. **Make your change.** Keep PRs focused — one logical change per PR.
5. **Run checks locally** before pushing:
   ```bash
   bun run lint
   bun run test
   bun run build
   ```
6. **Open a PR against `beta`.** GitHub preselects `main` as the base because it is the default branch: change it to `beta` before you click *Create pull request* (or later with **Edit** next to the PR title). The PR template will guide you through the checklist.
7. A core team member will review. Address feedback by pushing new commits to the same branch.

### Which branch?

Every change goes **from its branch into `beta` first, never straight into `main`**:

| Branch | What it is | Who merges into it |
|---|---|---|
| `beta` | Integration branch. All PRs land here, and it is tested on real ClawBox devices. | The core team, from your PR |
| `main` | Tagged releases only. It receives `beta` when a release is cut. | The core team, from `beta` |

So: branch off `beta`, open your PR against `beta`, and keep it up to date with `beta`. Once the next release has put the retarget workflow on `main`, a PR from a fork opened against `main` is moved to `beta` automatically (with a comment); then bring your branch up to date with `beta` (rebase or merge), resolving any conflicts. Until then, change the base to `beta` yourself.

### Bug reports

[Open an issue](https://github.com/ID-Robots/clawbox/issues/new/choose) with:
- Steps to reproduce
- Expected vs actual behavior
- Device info (Jetson model, JetPack version, ClawBox version)
- Screenshots or terminal output

### Feature requests

[Start a discussion](https://github.com/ID-Robots/clawbox/discussions) and we'll consider it for the roadmap.

### Security

Found a vulnerability? **Do not open a public issue.** Report it privately as described in [SECURITY.md](SECURITY.md).

## Guidelines

- **Code style:** ESLint + TypeScript. Run `bun run lint` before committing.
- **Tests:** Add or update tests in `src/tests/*.test.ts`. Coverage target is 80%.
- **Commits:** Keep commit messages clear and descriptive. Squash noisy WIP commits before review.
- **Dependencies:** After editing `package.json`, run `bun install` and `npm install --package-lock-only --ignore-scripts`, and commit both lockfiles with it. `node scripts/check-lockfiles.mjs` checks them.
- **Shell commands:** Use `execFile`, never `exec`, to avoid injection (see existing code in `src/lib/network.ts`).
- **API routes:** Always export `export const dynamic = "force-dynamic"`.
- **No direct pushes to `main`** — protected branch. All changes go through a PR into `beta`; `main` only receives `beta` at release time.
- **Signed-off commits are welcome but not required.**

## Review process

- Every PR gets two automated advisory reviews within minutes: **ClawReview** 🦀 (our bot — repo-policy checks, duplicate detection, ClawBox-convention review) and **CodeRabbit** (line-level review). Address or discuss their findings; they advise, humans decide.
- 1 approving review from a code owner (`@ID-Robots/id-robots-core-team`) is required
- All CI checks must pass
- All review conversations must be resolved
- PRs are merged by the core team once approved

## Community

- [Discord](https://discord.gg/vsTsaY4Tuk) — get help, share your setup
- [Discussions](https://github.com/ID-Robots/clawbox/discussions) — ideas and Q&A

## Code of Conduct

Be respectful. We're building something cool together. 🤝
