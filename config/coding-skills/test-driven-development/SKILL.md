---
name: test-driven-development
description: Use when adding or changing the behavior of code (a feature or a bug fix), before writing the implementation; not for styling, text, configuration or prototypes - write the test first, watch it fail, then write the minimal code that passes
---

# Test-Driven Development (TDD)

Write the test first. Watch it fail. Write minimal code to pass.

**Core principle:** If you didn't watch the test fail, you don't know if it tests the right thing.

```
NO PRODUCTION CODE WITHOUT A FAILING TEST FIRST
```

## When to Use

New features, bug fixes and behavior changes. Not for throwaway prototypes, generated code, configuration, styling or plain text.

**How this fits the run:**

- Tests only for the behavior you change, in the files you touch. Adding tests to code the task does not name is not part of it.
- Use the project's own test runner and the place its tests already live. The project has none: do not add a framework. Write the test with what the language ships (`node --test`, `python3 -m unittest`).
- The task names exactly which files to deliver and a test is not one of them: keep the test in `$CLAWBOX_RUN_ARTIFACTS_DIR`, importing the project's code by its absolute path, and say so. The project's runner finds no test there: copy it into the project's test folder to run it, and delete that copy after the last run, so that it is not delivered.
- Wrote code before its test? Take back what YOU wrote in this run and start from the test. Never delete code that was there before you.

## Red-Green-Refactor

### RED - write one failing test

One behavior, a name that says it, real code (no mocks unless unavoidable).

```typescript
// Good: a clear name, real behavior, one thing
test('retries failed operations 3 times', async () => {
  let attempts = 0;
  const operation = () => {
    attempts++;
    if (attempts < 3) throw new Error('fail');
    return 'success';
  };

  expect(await retryOperation(operation)).toBe('success');
  expect(attempts).toBe(3);
});

// Bad: a vague name, and it tests the mock
test('retry works', async () => {
  const mock = jest.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce('success');
  await retryOperation(mock);
  expect(mock).toHaveBeenCalledTimes(2);
});
```

### Verify RED - watch it fail

Mandatory. Run that one test file, not the suite.

- It fails, with the message you expected, because the behavior is missing: go on.
- It passes: you are testing what already exists. Fix the test.
- It errors (a typo, a wrong import): fix that and run it again until it fails for the right reason.

### GREEN - minimal code

The simplest code that passes. No options nobody asked for, no refactoring of other code, nothing beyond the test.

### Verify GREEN - watch it pass

Run the same file. It fails: fix the code, not the test.

### REFACTOR - clean up

Only when green: remove duplication, improve names, extract helpers. No new behavior. Then the next failing test for the next behavior.

## The end: one pass

After your last change, run the tests of the files you touched once more, together, or the check the task names. That is the run's one verification pass: once it passes, report and stop. Do not run it again to be sure. Run the project's full suite only when the task asks for it.

An existing test that expects the old behavior the task changes is part of the change: update that expectation and say so. A test that already failed before you started goes in the report by name: do not hide it, and fix it only when the task asks for that.

## Good Tests

**Name the break.** Before writing the body, say which production change would make this test fail, and that it would be a bug, not a decision. You cannot name one? Test something else.

- **Derive the expected value by hand.** An expectation computed by the code under test, or its helpers, always passes.
- **No change detectors.** Not `expect(MAX_RETRIES).toBe(5)` but "a failing call is retried 5 times and never a 6th".
- **Behavior, not text.** Asserting that a source file contains a line proves only that the file is the file.
- **Your code, not the framework.** Test what your code does at its boundaries. Trivial getters and forwarding earn no test.
- **Never assert on a mock's presence.** Mock the slow or external level, know its side effects, keep what the test depends on real, and give the mock the complete shape of the real answer.
- **Test-only code lives in test helpers,** never on a production class.

Before you finish, change the code in your head: a wrong constant, a wrong branch, a missing side effect, an empty return, missing validation of empty or malformed input. Each realistic one should break a test.

## Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "Too simple to test" | Simple code breaks. The test takes 30 seconds. |
| "I'll test after" | A test that passes at once proves nothing: you never saw it catch the bug. |
| "Already checked by hand" | No record, and nothing to run again when the code changes. |
| "Need to explore first" | Fine. Throw the exploration away, then start with the test. |
| "The test is hard to write" | Listen to it: hard to test is hard to use. Simplify the interface. |

## In the report

For each behavior: the test's name, that you saw it fail and why, and the pass at the end.
