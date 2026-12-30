---
name: writing-plans
description: Use when a task spans several files or parts, or comes with a spec, before touching code; not for a change of one or two files - write a short plan of files, interfaces and tests, then carry it out
---

# Writing Plans

A plan is the set of decisions that must be made before the code: which files, which names and signatures, which values from the task, which test proves each step. DRY. YAGNI. Tests first.

**When not to:** a change of one or two files with one obvious way to do it needs no plan. Make the change.

## How this fits the run

- **Nobody can answer questions,** so nobody approves the plan. Decide, write down each assumption and why, and go on.
- **The task asks for the work:** save the plan as `$CLAWBOX_RUN_ARTIFACTS_DIR/plan.md`, never in the project, then carry it out yourself in this same run.
- **The task asks for the plan itself:** write it to the file the task names, and stop there. No code.
- **Commit steps** only when the task asks for commits; push or open a pull request only when it asks for that.
- A plan never adds scope. What the task does not ask for goes in the report as a suggestion.

## Scope

Does the task hold several independent pieces? Order them so that each one leaves working, testable software, and do the first one completely before the next. If all of it will not fit the run, the finished pieces are worth more than half of everything.

## Files first

List the files you will create or change, and what each is responsible for. This is where the decomposition is decided.

- One clear responsibility per file, with a well-defined interface.
- Files that change together live together. Split by responsibility, not by technical layer.
- In an existing codebase follow its patterns. No restructuring the task did not ask for.

## Right-sized tasks

A task is the smallest piece that carries its own test. Fold setup, configuration and documentation into the task that needs them. Each task ends with something you can check.

## The plan

```markdown
# [Feature] plan

**Goal:** [one sentence]
**Approach:** [2-3 sentences]
**Constraints:** [the task's own limits, one line each, exact values copied from it]
**Assumptions:** [each choice the task left open, and why]
**Risks:** [up to five inputs or failures the task implies but does not name, most likely first, each with the behavior a reasonable person expects and the task whose test covers it]

### Task 1: [name]
**Files:** create `exact/path.ts`, change `exact/other.ts`, test `exact/path.test.ts`
**Uses:** [what it takes from earlier tasks, exact signatures]
**Gives:** [what later tasks rely on: names, parameters, return types]
- [ ] Failing test: `rejects an empty email`, expects `{ error: 'Email required' }`
- [ ] Implement `submitForm(data: FormData): Result` in `exact/path.ts`
- [ ] Check: `npm test -- exact/path.test.ts`, passes
```

## What a step contains

Enough to write exactly one reasonable thing from it, and no more:

- **A test step:** its name and its assertions, with the exact values from the task.
- **A code step:** the signature, the file, the values that are fixed. A body only for an algorithm the signature and the test do not determine.
- **A check step:** the command and the output that means it passed.

Lines that decide nothing ("TBD", "handle edge cases", "add validation", "write tests for the above") are gaps. A plan longer than the code it describes has written the code instead.

## Check the plan once

1. **Coverage:** every requirement in the task points to a plan task. Add what is missing.
2. **Steps:** each one lets you write exactly one thing.
3. **Names:** a function called `clearItems()` in Task 3 is not `clearAllItems()` in Task 7.
4. **Length:** several times longer than the task text means it is a transcript. Cut it.

Fix what you find in place and start. Do not review the plan a second time.

## Carrying it out

Go through the tasks in order and tick each one. While you work, run only the check of the task at hand. After the last one comes the run's one verification pass: once it passes, report and stop. Reality disagrees with the plan? Change the plan in one line, say why, and go on.

In the report: what was done, what was left out, and every assumption.
