import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANSWER_WAIT_MS, HIDDEN_GRACE_MS, LINE_GRACE_MS, LINE_HOLD_MS,
  askDesktop, holdLine, leaveLine, resetDesktopLines, type LineHello,
} from "@/lib/desktop-line";

// TASK-4062: the book of open desktops. A command reaches one page of the
// person who asked, and what comes back is that page's word.

const hello = (desk: string, more: Partial<LineHello> = {}): LineHello => ({ desk, name: desk, phone: false, hidden: false, idleMs: 0, ...more });
const open = (user: string | null, desk: string, more: Partial<LineHello> = {}) => holdLine(user, hello(desk, more), new AbortController().signal);
const did = (words: string) => ({ ok: true as const, did: words });

beforeEach(() => { vi.useFakeTimers(); resetDesktopLines(); });
afterEach(() => { resetDesktopLines(); vi.useRealTimers(); });

describe("the desktops of this box", () => {
  it("hands a command to the open page at once and returns what the page says", async () => {
    const page = open(null, "desk-one");
    const asked = askDesktop(null, { action: "chat_open" });
    const handed = await page;
    expect(handed).toMatchObject({ command: { action: "chat_open" } });
    void open(null, "desk-one", { done: { id: handed!.id, result: did("The chat is open.") } });
    await expect(asked).resolves.toEqual({ heard: true, result: did("The chat is open."), desktop: { name: "desk-one", phone: false }, others: [] });
  });

  it("asks the one used last, that one alone, and names the others", async () => {
    const quiet = open(null, "desk-old", { idleMs: 60_000 });
    const used = open(null, "desk-new", { idleMs: 500 });
    let moved = false;
    void quiet.then((command) => { moved = command !== null; });
    const asked = askDesktop(null, { action: "minimize_all" });
    const handed = await used;
    void open(null, "desk-new", { done: { id: handed!.id, result: did("Done.") } });
    await expect(asked).resolves.toMatchObject({ desktop: { name: "desk-new" }, others: [{ name: "desk-old" }] });
    expect(moved).toBe(false);
  });

  it("never reaches another person's desktop, and lets no page answer for one", async () => {
    const maria = open("maria", "desk-maria");
    let reached = false;
    void maria.then((command) => { reached = command !== null; });
    await expect(askDesktop(null, { action: "window_close" })).resolves.toEqual({ heard: false, reason: "no_desktop" });
    await expect(askDesktop("ivan", { action: "window_close" })).resolves.toEqual({ heard: false, reason: "no_desktop" });
    // The owner's page that says it is Maria's desktop gets nothing of hers.
    await expect(open(null, "desk-maria")).resolves.toBeNull();
    expect(reached).toBe(false);
    void askDesktop("maria", { action: "chat_open" });
    await expect(maria).resolves.toMatchObject({ command: { action: "chat_open" } });
  });

  it("is not kept off the box by another person's many tabs", async () => {
    for (let tab = 0; tab < 24; tab++) void open("maria", `desk-maria-${tab}`, { hidden: true });
    const page = open(null, "desk-one");
    void askDesktop(null, { action: "chat_open" });
    await expect(page).resolves.toMatchObject({ command: { action: "chat_open" } });
  });

  it("says when no desktop is open, and when it is open only in the background", async () => {
    await expect(askDesktop(null, { action: "look" })).resolves.toEqual({ heard: false, reason: "no_desktop" });
    await expect(open(null, "desk-one", { hidden: true })).resolves.toBeNull();
    await expect(askDesktop(null, { action: "look" })).resolves.toEqual({ heard: false, reason: "in_background" });
    vi.advanceTimersByTime(HIDDEN_GRACE_MS + 1);
    await expect(askDesktop(null, { action: "look" })).resolves.toEqual({ heard: false, reason: "no_desktop" });
  });

  it("forgets a page that went away", async () => {
    const gone = new AbortController();
    const page = holdLine(null, hello("desk-one"), gone.signal);
    gone.abort();
    await expect(page).resolves.toBeNull();
    vi.advanceTimersByTime(LINE_GRACE_MS + 1);
    await expect(askDesktop(null, { action: "look" })).resolves.toEqual({ heard: false, reason: "no_desktop" });
  });

  it("says nothing is known when the page does not answer, and never does it late", async () => {
    const page = open(null, "desk-one");
    const asked = askDesktop(null, { action: "chat_close" });
    await page;
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    await expect(asked).resolves.toEqual({ heard: false, reason: "no_answer" });
    const again = open(null, "desk-one");
    await vi.advanceTimersByTimeAsync(LINE_HOLD_MS);
    await expect(again).resolves.toBeNull();
  });

  it("does not call a desktop closed that is still busy with what it was asked", async () => {
    const page = open(null, "desk-one");
    const slow = askDesktop(null, { action: "grid" });
    const handed = await page;
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    await expect(slow).resolves.toEqual({ heard: false, reason: "no_answer" });
    await vi.advanceTimersByTimeAsync(LINE_GRACE_MS + 1);
    const next = askDesktop(null, { action: "look" });
    const after = await open(null, "desk-one", { done: { id: handed!.id, result: did("Four windows.") } });
    expect(after).toMatchObject({ command: { action: "look" } });
    void open(null, "desk-one", { done: { id: after!.id, result: did("") } });
    await expect(next).resolves.toMatchObject({ heard: true });
  });

  // A browser runs six requests at a time: on a box that answers slowly the
  // page's next one stands behind the others for longer than the usual moment.
  it("does not call a desktop closed whose next request is only late", async () => {
    const page = open(null, "desk-one");
    await vi.advanceTimersByTimeAsync(LINE_HOLD_MS);
    await expect(page).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(6_000);
    const asked = askDesktop(null, { action: "look" });
    await vi.advanceTimersByTimeAsync(3_000);
    const late = await Promise.race([open(null, "desk-one"), asked]);
    expect(late).toMatchObject({ command: { action: "look" } });
    void open(null, "desk-one", { done: { id: (late as { id: string }).id, result: did("") } });
    await expect(asked).resolves.toMatchObject({ heard: true });
  });

  it("forgets at once, for all that, a page that goes away with its request open", async () => {
    const page = open(null, "desk-one");
    await vi.advanceTimersByTimeAsync(LINE_HOLD_MS);
    await expect(page).resolves.toBeNull();
    const gone = new AbortController();
    const next = holdLine(null, hello("desk-one"), gone.signal);
    gone.abort();
    await expect(next).resolves.toBeNull();
    vi.advanceTimersByTime(LINE_GRACE_MS + 1);
    await expect(askDesktop(null, { action: "look" })).resolves.toEqual({ heard: false, reason: "no_desktop" });
  });

  it("says at once that it was closed when its page goes away with a command out, or with one still to come", async () => {
    const page = open(null, "desk-one");
    const asked = [askDesktop(null, { action: "chat_open" }), askDesktop(null, { action: "look" })];
    await page;
    leaveLine(null, "desk-one");
    for (const answer of asked) await expect(answer).resolves.toEqual({ heard: false, reason: "closed_meanwhile" });
  });

  it("hands a command again to a page that dropped the request it went out on", async () => {
    const page = open(null, "desk-one");
    const asked = askDesktop(null, { action: "chat_open" });
    const first = await page;
    const again = await open(null, "desk-one");
    expect(again).toEqual(first);
    void open(null, "desk-one", { done: { id: again!.id, result: did("Open.") } });
    await expect(asked).resolves.toMatchObject({ heard: true });
  });

  // The page does a command once and says again what became of it: with an id
  // it had seen before the restart it would answer the new one with the old word.
  it("never gives a command the id of an earlier one, not even after the server restarted", async () => {
    const ids: string[] = [];
    for (let start = 0; start < 2; start++) {
      vi.resetModules();
      Reflect.deleteProperty(globalThis, Symbol.for("clawbox.desktop-line"));
      const server = await import("@/lib/desktop-line");
      const page = server.holdLine(null, hello("desk-one"), new AbortController().signal);
      void server.askDesktop(null, { action: "chat_open" });
      ids.push((await page)!.id);
      server.resetDesktopLines();
    }
    expect(new Set(ids).size).toBe(2);
  });

  it("gives a page one command at a time, in the order they were asked", async () => {
    const page = open(null, "desk-one");
    const one = askDesktop(null, { action: "chat_open" });
    const two = askDesktop(null, { action: "chat_close" });
    const first = await page;
    const second = await open(null, "desk-one", { done: { id: first!.id, result: did("Open.") } });
    expect([first!.command.action, second!.command.action]).toEqual(["chat_open", "chat_close"]);
    void open(null, "desk-one", { done: { id: second!.id, result: did("Closed.") } });
    await expect(one).resolves.toMatchObject({ result: did("Open.") });
    await expect(two).resolves.toMatchObject({ result: did("Closed.") });
  });
});
