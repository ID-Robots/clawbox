---
name: systematic-debugging
description: Use when encountering any bug, test failure, or unexpected behavior, before proposing fixes - find the root cause first, prove it, then make one fix
---

# Systematic Debugging

**Core principle:** ALWAYS find the root cause before attempting a fix. Symptom fixes are failure.

```
NO FIXES WITHOUT ROOT CAUSE INVESTIGATION FIRST
```

Use it for any technical issue: test failures, bugs, unexpected behavior, performance problems, build failures. Above all when "just one quick fix" seems obvious, or when a previous fix did not work.

**Size it to the bug.** When the error message and the code it points at already show the cause, Phases 1 to 3 are one reading and one sentence. The phases are there for the bugs where they do not.

## Phase 1: Root Cause Investigation

Before any fix:

1. **Read the error.** All of it: the message, the stack trace, line numbers, file paths, error codes. It often holds the answer.
2. **Reproduce it.** Find the one command that triggers it, and run that one: a single test file, not the suite. If it does not reproduce, gather more data; do not guess.
3. **Check recent changes.** Git diff, recent commits, new dependencies, config, differences between environments.
4. **With several components, find where it breaks.** For each boundary (request to service, service to database, script to script) log what goes in and what comes out, run once, and read which layer fails. Then investigate that layer. Use made-up data; where only real data shows the bug, log nothing taken from it, only the answer to your question: its type, whether it is empty, whether the field you expect is there.
5. **Trace the bad value back to its source.** See below.

### Tracing backward

A bug often shows deep in the call stack. Fixing it where it shows treats a symptom.

```
Symptom:          git init failed in the source folder
Immediate cause:  execFile('git', ['init'], { cwd: projectDir })
Called by:        createWorkspace(projectDir), called by Project.create(name, dir)
Value passed:     projectDir = ''  ->  an empty cwd means process.cwd()
Original trigger: the test read context.dir before the setup had filled it
```

Ask "what called this, and with which value?" until you reach the place that made the bad value. Fix it there. If you cannot see it by reading, log the value and `new Error().stack` just before the failing operation, and remove that logging once you know. The rule of step 4 holds here too: a made-up value may be logged, of a real one only its type and whether it is empty. What was written to a log stays there after the line is gone.

## Phase 2: Pattern Analysis

1. **Find working examples:** similar code in the same codebase that works.
2. **Compare with the reference.** If you follow a pattern, read the part you follow completely; a skim guarantees bugs.
3. **List the differences** between working and broken, however small. Do not assume "that can't matter".

## Phase 3: Hypothesis

1. **State one hypothesis:** "X is the root cause because Y."
2. **Test it with the smallest change or observation,** one variable at a time.
3. **It holds?** Phase 4. **It does not?** Undo what you tried and form a NEW hypothesis. Never add a fix on top of a fix.
4. **You do not know?** Say so, and look further.

## Phase 4: Implementation

1. **Have the failing case first:** a test where the project has tests, otherwise a small script kept in the evidence folder. Watch it fail.
2. **Make ONE fix,** at the root cause. No "while I'm here" improvements and no bundled refactoring.
3. **Check it.** First take out every log line you added to investigate. The failing case passes now. That case, with the tests of the files you touched, or the check the task names, is this run's one verification pass: once it passes, report and stop. Run the project's full suite only when the task asks for it.
4. **The fix did not work?** Undo it. Fewer than 3 tried: back to Phase 1 with what you learned.
5. **3 fixes failed?** STOP. Each one revealing a new problem somewhere else means the design is wrong, not the hypothesis. Nobody can answer you during a run, so do not start a redesign: leave the code in its last good state and report what you tried, what each attempt showed and what you would change.

## Timing bugs and flaky tests

Wait for the condition, not for a guessed time:

```typescript
// Guessing
await new Promise((r) => setTimeout(r, 50));

// Waiting for the thing itself
async function waitFor<T>(condition: () => T | undefined | null | false, what: string, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const result = condition();
    if (result !== undefined && result !== null && result !== false) return result;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
```

A fixed delay is right only when the timing itself is under test; then say why in a comment.

## Red Flags - STOP and return to Phase 1

- "Quick fix for now, investigate later", "just try changing X"
- Several changes at once
- "It's probably X, let me fix that"
- Listing fixes before tracing the data
- "One more fix attempt" after two have failed

## In the report

Name the root cause, the evidence for it, and the fix. If it turns out to be environmental, timing or external, say what you investigated and how the code now handles it (a retry, a timeout, a clear error).
