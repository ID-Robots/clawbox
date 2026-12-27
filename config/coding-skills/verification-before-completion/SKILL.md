---
name: verification-before-completion
description: Use before every final report and whenever about to claim work is complete, fixed, or passing - requires running the command that proves the claim and quoting it with its output; evidence before assertions always
---

# Verification Before Completion

**Core principle:** Evidence before claims, always.

```
NO COMPLETION CLAIMS WITHOUT FRESH VERIFICATION EVIDENCE
```

If the command has not run since your last change, you cannot claim it passes.

## One pass, then stop

This run already works by one rule: once ONE verification pass (the build or tests you have) passes, report and stop. This skill says what that pass must show, and never asks for a second one.

- A pass that ran after your last change IS the fresh evidence. Quote it; do not run it again.
- One passing check can prove several claims. Quote it once and name them; a claim it already covers needs no check of its own.
- A pass that failed proves the opposite. Fix the cause, run it again, and quote the run that passed.
- Something you cannot check here is not a reason to keep trying. Say it is not verified, and why.

## The Gate

```
BEFORE claiming any status:

1. IDENTIFY: What command proves this claim?
2. RUN: Execute the FULL command, once, after the last change
3. READ: Full output, check exit code, count failures
4. VERIFY: Does the output confirm the claim?
   - If NO: State the actual status with evidence
   - If YES: State the claim WITH evidence
5. ONLY THEN: Make the claim
```

## What the final report must hold

For what you say works, the check behind it, in this form:

```
Check: <the exact command>
Output: <the line or lines that prove it, copied from the output>
```

Copy the output, never retell it. For a long output, the summary line is enough. Give an exit code only when you saw it: a pipe such as `| tail` hides the command's own. A claim with no check behind it is written as "Not verified: <what> - <why>".

## Common Failures

| Claim | Requires | Not Sufficient |
|-------|----------|----------------|
| Tests pass | Test command output: 0 failures | A run from before the last change, "should pass" |
| Linter clean | Linter output: 0 errors | Partial check, extrapolation |
| Build succeeds | Build command: exit 0 | Linter passing, logs look good |
| Bug fixed | Test original symptom: passes | Code changed, assumed fixed |
| Helper completed | The diff shows its changes | The helper reports "success" |
| Requirements met | Line-by-line checklist | Tests passing |

## Red Flags - STOP

- Using "should", "probably", "seems to"
- About to commit or report without the check
- Trusting a helper's success report
- Relying on a partial check
- Thinking "just this once"
