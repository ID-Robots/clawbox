---
name: requesting-code-review
description: Use when the work is done and your own checks pass, before the final report - send one reviewer helper with a precise brief, then act on what it finds
---

# Requesting Code Review

One reviewer with fresh eyes catches issues before they reach the owner. It gets a precisely written brief for the evaluation, never your session's history.

**Core principle:** one review, well briefed, at the end.

## First: does this run have a review to ask for?

- Your instructions say a **separate review reads your diff**: do NOT send a reviewer. Read your own diff once against the list under "What to check" and finish.
- You have no `reviewer` helper: the same, your own diff, once.
- Otherwise send the `reviewer` helper **exactly once**: when all of the work is done and your checks pass. Not after each step, and not again after your fixes.

A change of a few lines with nothing to get wrong, or one that touches no code, still gets the one look, with a brief of a few lines.

## 1. Prepare the diff

The reviewer only reads files: it cannot run git, tests or a browser. Put the change where it can read it, in your evidence folder:

```bash
{ git status --short; git diff HEAD; } > "$CLAWBOX_RUN_ARTIFACTS_DIR/review.diff"
```

Committed during this run? Diff against the commit you started from: `git diff <start-sha>`. New files that git does not track yet are not in the diff: name them in the brief. No git repository: name every changed file.

## 2. Send the brief

Fill in the brackets, with real absolute paths:

```
You are a senior code reviewer. Review finished work against its requirements and
report real defects before they reach the owner. Read only; do the whole review yourself.

What was built: [2-3 sentences]
Requirements: [the task's requirements, copied, including its limits]
Diff: [absolute path of review.diff]
Changed files: [absolute paths, new files marked]
Checks that already passed: [command and summary line]
Edge cases to look at: [the inputs and failures you are least sure about]

Read the diff and the changed files. Do not read the rest of the project
beyond what a finding needs.

[the list from "What to check"]

The requirements do not name every input. Where they are silent, judge by what a
reasonable person using this software would expect.

For each issue: file:line, what is wrong, why it matters, how to fix it.
Group them as Critical (bugs, security, data loss, broken function), Important
(a missing requirement, poor error handling, a test gap) and Minor.
Do not mark a nitpick as Critical, and give no opinion on code you did not read.
List what you considered and set aside as out of scope, one line each.
End with: ready, or ready with fixes, or not ready, and one sentence why.
```

### What to check

- **Requirements:** everything asked for is there, nothing else is, and each deviation has a reason.
- **Correctness:** edge cases, error handling, empty and malformed input, concurrent use.
- **Security:** untrusted input, secrets, paths, permissions.
- **Fit:** it follows the patterns around it, with no needless abstraction or duplication.
- **Tests:** they check real behavior, not mocks, and would fail if the code were wrong.
- **Compatibility:** existing data, callers and settings keep working.

## 3. Act on it

- **Critical and Important:** fix them. Check each against the code first; a reviewer can be wrong.
- **Wrong finding:** do not change the code. Say in the report why it does not hold, with the line that shows it.
- **Minor:** list it in the report. Do not start another round of work for it.
- **Out of the task's scope:** report it, never fix it.

You changed code after the review? Run the check for that change once. Then report and stop; no second review.

## In the report

What the review found, what you fixed, and what you left and why. A clean review is one line.
