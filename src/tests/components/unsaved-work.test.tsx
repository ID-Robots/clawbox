import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import FilesApp from "@/components/FilesApp";
import { resetMobileBackForTests } from "@/lib/mobile-back";
import { unsavedIn, watchTyping } from "@/lib/unsaved-work";

// TASK-4062: what the assistant is told before it closes a window the owner
// typed in. (A Terminal's word: terminal-image-paste.test.tsx.)

let stop = () => {};
beforeEach(() => { resetMobileBackForTests(); stop = watchTyping(); });
afterEach(() => { stop(); vi.unstubAllGlobals(); });

const type = (id: string, value: string) => fireEvent.input(screen.getByTestId(id), { target: { value } });

describe("words typed into a window", () => {
  it("count while a box holds them, and not once it is empty", async () => {
    const { container } = render(<div><textarea data-testid="letter" /><input type="text" data-testid="name" defaultValue="from before" /></div>);
    // What was there before anybody typed is not somebody's work.
    await expect(unsavedIn(container)).resolves.toBeNull();
    type("letter", "Dear Maria");
    await expect(unsavedIn(container)).resolves.toBe("text");
    type("letter", "");
    await expect(unsavedIn(container)).resolves.toBeNull();
    type("name", "Ivan");
    await expect(unsavedIn(container)).resolves.toBe("text");
  });

  it("count in a box that takes plain text only", async () => {
    const { container } = render(<div><div data-testid="note" ref={(el) => el?.setAttribute("contenteditable", "plaintext-only")} /></div>);
    const note = screen.getByTestId("note");
    note.textContent = "half a letter";
    fireEvent.input(note);
    await expect(unsavedIn(container)).resolves.toBe("text");
    note.textContent = "";
    fireEvent.input(note);
    await expect(unsavedIn(container)).resolves.toBeNull();
  });

  it("do not count in a search, a password or a number, or in another window", async () => {
    render(<div><div data-testid="one"><input type="search" data-testid="search" /><input type="password" data-testid="secret" /><input type="number" data-testid="number" /></div><div data-testid="other"><textarea data-testid="letter" /></div></div>);
    type("search", "invoice"); type("secret", "test-placeholder"); type("number", "5"); type("letter", "Dear Maria");
    await expect(unsavedIn(screen.getByTestId("one"))).resolves.toBeNull();
    await expect(unsavedIn(screen.getByTestId("other"))).resolves.toBe("text");
  });
});

describe("a frame that says nothing", () => {
  it("counts once the person was in it, by a click straight from another frame too", async () => {
    render(<div><div data-testid="one"><iframe title="one" /></div><div data-testid="two"><iframe title="two" /></div><div data-testid="three"><iframe title="three" /></div></div>);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    screen.getByTitle("one").focus();
    fireEvent.blur(window);
    // From frame to frame this page is told nothing.
    screen.getByTitle("two").focus();
    vi.advanceTimersByTime(600);
    screen.getByTitle("two").blur();
    fireEvent.focus(window);
    vi.useRealTimers();
    await expect(unsavedIn(screen.getByTestId("one"))).resolves.toBe("unseen");
    await expect(unsavedIn(screen.getByTestId("two"))).resolves.toBe("unseen");
    await expect(unsavedIn(screen.getByTestId("three"))).resolves.toBeNull();
  });
});

describe("a PDF open in Files", () => {
  it("counts once the person was in it, and not before: its own form cannot be looked into", async () => {
    window.localStorage.setItem("clawbox.files.viewMode", "grid");
    const files = [{ name: "form.pdf", type: "file", size: 10, modified: "2026-09-01T10:00:00.000Z" }];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => (String(input).includes("?dir=") ? { files } : {}), text: async () => "{}" })));
    const { container } = render(<FilesApp />);
    fireEvent.doubleClick(await screen.findByTitle("form.pdf"));
    const frame = await waitFor(() => { const found = container.querySelector("iframe"); expect(found).not.toBeNull(); return found!; });
    await expect(unsavedIn(container)).resolves.toBeNull();
    frame.focus();
    fireEvent.blur(window);
    frame.blur();
    fireEvent.focus(window);
    await expect(unsavedIn(container)).resolves.toBe("unseen");
  });
});

describe("the Files editor", () => {
  it("says so itself: a change not saved counts, a saved one does not", async () => {
    window.localStorage.setItem("clawbox.files.viewMode", "grid");
    const answer = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/setup-api/files/") && url.endsWith("/notes.txt") && !init?.method) return answer("saved text");
      if (url.includes("/setup-api/files?dir=")) return answer({ files: [{ name: "notes.txt", type: "file", size: 10, modified: "2026-09-01T10:00:00.000Z" }] });
      return answer({});
    }));
    const { container } = render(<FilesApp />);
    fireEvent.doubleClick(await screen.findByTitle("notes.txt"));
    const editor = await screen.findByRole("textbox", { name: "notes.txt" });
    await waitFor(() => expect(editor).toHaveValue("saved text"));
    await expect(unsavedIn(container)).resolves.toBeNull();
    fireEvent.input(editor, { target: { value: "half a letter" } });
    await expect(unsavedIn(container)).resolves.toBe("text");
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    await waitFor(async () => expect(await unsavedIn(container)).toBeNull());
    expect(editor).toHaveValue("half a letter");
  });
});
