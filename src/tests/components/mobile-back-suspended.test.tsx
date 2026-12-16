import { useState } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { act, render } from "@/tests/helpers/test-utils";
import { MobileBackSuspended, mobileBackDepth, resetMobileBackForTests, runMobileBack, useMobileBack } from "@/lib/mobile-back";

// TASK-3385: a phone window kept mounted off screen suspends its Back levels.
// They keep their place in the stack and are only skipped, so when it comes
// back the deepest screen is still first — re-registering them would order
// them by effect order, the child's before the parent's, and the first Back
// would run the folder's goUp() behind the Files editor.

const calls: string[] = [];
let openChild: () => void = () => {};

function Child() {
  useMobileBack(true, () => calls.push("child"));
  return null;
}

function Parent() {
  const [child, setChild] = useState(false);
  openChild = () => setChild(true);
  useMobileBack(true, () => calls.push("parent"));
  return child ? <Child /> : null;
}

beforeEach(() => {
  resetMobileBackForTests();
  calls.length = 0;
});

describe("a suspended window's Back levels", () => {
  it("keep their order across suspend and resume", () => {
    const tree = (suspended: boolean) => (
      <MobileBackSuspended value={suspended}>
        <Parent />
      </MobileBackSuspended>
    );
    const { rerender } = render(tree(false));
    act(() => openChild());
    expect(mobileBackDepth()).toBe(2);

    rerender(tree(true));
    expect(mobileBackDepth()).toBe(0);
    expect(runMobileBack()).toBe(false);
    expect(calls).toEqual([]);

    rerender(tree(false));
    expect(mobileBackDepth()).toBe(2);
    expect(runMobileBack()).toBe(true);
    expect(calls).toEqual(["child"]);
  });

  it("are passed over for the window on screen, whichever registered last", () => {
    const tree = (firstHidden: boolean) => (
      <>
        <MobileBackSuspended value={firstHidden}><Parent /></MobileBackSuspended>
        <MobileBackSuspended value={!firstHidden}><Child /></MobileBackSuspended>
      </>
    );
    const { rerender } = render(tree(true));
    expect(mobileBackDepth()).toBe(1);
    runMobileBack();
    expect(calls).toEqual(["child"]);

    rerender(tree(false));
    expect(mobileBackDepth()).toBe(1);
    runMobileBack();
    expect(calls).toEqual(["child", "parent"]);
  });
});
