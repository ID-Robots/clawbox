import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatEmptyState, ChatErrorStrip } from "@/components/ChatStates";
import { ChatMessageRow, NO_AUDIO_NOTES } from "@/components/ChatMessageRow";
import { ApprovalPrompt } from "@/lib/chat-approvals";
import { renderText } from "@/lib/chat-markdown";
import { CHAT_THEME_STORAGE_KEY, parseChatTheme, useChatTheme } from "@/lib/chat-theme";
import { toolCallRecord, useChatToolCalls } from "@/lib/chat-tool-events";
import { mergeRestoredTranscript } from "@/lib/chat-transcript-reconcile";
import type { ApprovalCard } from "@/lib/gateway-approvals";

const t = (key: string) => key;
const row = (msg: Parameters<typeof ChatMessageRow>[0]["msg"]) => render(
  <ChatMessageRow msg={msg} longKey="k" expanded={false} onToggleExpand={vi.fn()} served={null} t={t} onPreview={vi.fn()} onOpenEmail={vi.fn()} cloudSpoken={NO_AUDIO_NOTES} autoplayBlocked={NO_AUDIO_NOTES} />,
);

beforeEach(() => { window.localStorage.clear(); });
afterEach(() => { cleanup(); delete document.documentElement.dataset.chatTheme; });

describe("the chat's appearance", () => {
  it("is dark until chosen otherwise, kept by this browser, and set on the page only for light", () => {
    const { result } = renderHook(() => useChatTheme());
    expect(result.current[0]).toBe("dark");
    expect(document.documentElement.dataset.chatTheme).toBeUndefined();
    act(() => result.current[1]("light"));
    expect(result.current[0]).toBe("light");
    expect(document.documentElement.dataset.chatTheme).toBe("light");
    expect(window.localStorage.getItem(CHAT_THEME_STORAGE_KEY)).toBe("light");
    act(() => result.current[1]("dark"));
    expect(document.documentElement.dataset.chatTheme).toBeUndefined();
    expect(parseChatTheme("sepia")).toBe("dark");
  });

  it("stops listening to the device's setting when the last chat goes", () => {
    // A new query object per call, as a browser hands out.
    const queries: Array<{ addEventListener: ReturnType<typeof vi.fn>; removeEventListener: ReturnType<typeof vi.fn> }> = [];
    vi.stubGlobal("matchMedia", vi.fn(() => {
      const q = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
      queries.push(q);
      return q;
    }));
    try {
      const { unmount } = renderHook(() => useChatTheme());
      const added = queries.find((q) => q.addEventListener.mock.calls.length > 0);
      expect(added).toBeDefined();
      unmount();
      expect(added!.removeEventListener).toHaveBeenCalledWith("change", added!.addEventListener.mock.calls[0][1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("an empty chat", () => {
  it("hands an idea over unsent, and offers a user who is not the owner only what they can do", () => {
    const onSuggest = vi.fn();
    const { rerender } = render(<ChatEmptyState hermes={false} owner onSuggest={onSuggest} />);
    expect(screen.getAllByTestId("chat-suggestion")).toHaveLength(4);
    fireEvent.click(screen.getAllByTestId("chat-suggestion")[0]);
    expect(onSuggest).toHaveBeenCalledWith("What can you do on this box?");
    rerender(<ChatEmptyState hermes={false} owner={false} onSuggest={onSuggest} />);
    expect(screen.getAllByTestId("chat-suggestion")).toHaveLength(1);
  });
});

describe("what is said, by weight", () => {
  it("draws a stop and a confirmation as a whisper, a fact as information, a failure as a failure", () => {
    row({ role: "system", text: "Switched.", timestamp: 1, variant: "success" });
    expect(screen.getByText("Switched.").closest(".chat-whisper")).not.toBeNull();
    cleanup();
    row({ role: "system", text: "Another model answered.", timestamp: 1, variant: "notice" });
    expect(screen.getByText("Another model answered.").closest("[data-tone]")).toHaveAttribute("data-tone", "info");
    cleanup();
    row({ role: "system", text: "It did not go through.", timestamp: 1 });
    expect(screen.getByText("It did not go through.").closest("[data-tone]")).toHaveAttribute("data-tone", "bad");
  });

  it("draws the files a turn carried as files, apart from its words", () => {
    row({ role: "user", text: "📎 plan.pdf\n📎 list.csv\nWill it fit?", timestamp: 1 });
    expect(screen.getByText("plan.pdf")).toHaveClass("chat-chip-name");
    expect(screen.getByText("list.csv")).toHaveClass("chat-chip-name");
    expect(document.querySelector(".chat-user")?.textContent).not.toContain("📎");
    expect(document.querySelector(".chat-user")?.textContent).toContain("Will it fit?");
  });
});

describe("a connection that failed under a conversation", () => {
  it("is an alert with its way back, and none when the box signed this browser out", () => {
    const onRetry = vi.fn();
    const { rerender } = render(<ChatErrorStrip message="Could not connect" retryLabel="Retry" onRetry={onRetry} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not connect");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();
    rerender(<ChatErrorStrip message="Could not connect" retryLabel="Retry" />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("a quote", () => {
  it("is a quote with what is in it, and leaves a comparison alone", () => {
    const { container } = render(<div>{renderText("Before\n> It takes **40** minutes.\n> The box stays usable.\n\nAfter")}</div>);
    const quote = container.querySelector("blockquote");
    expect(quote?.textContent).toBe("It takes 40 minutes.The box stays usable.");
    expect(quote?.querySelector("strong")?.textContent).toBe("40");
    cleanup();
    expect(render(<div>{renderText(">500 kB is too much")}</div>).container.querySelector("blockquote")).toBeNull();
  });

  it("folds a quoted disclosure inside the quote", () => {
    const { container } = render(<div>{renderText("> <details><summary>Note</summary>Body</details>", undefined, "Details")}</div>);
    const quote = container.querySelector("blockquote");
    expect(quote?.querySelector('[data-testid="chat-markdown-details-toggle"]')?.textContent).toContain("Note");
    expect(container.textContent).not.toContain(">");
  });

  it("keeps every marker of a quoted code line", () => {
    const code = "> ".repeat(11) + "x";
    const { container } = render(<div>{renderText(["> ```", `> ${code}`, "> ```"].join("\n"))}</div>);
    expect(container.querySelector("blockquote pre, blockquote code")?.textContent).toContain(code);
  });
});

describe("the steps a live turn took", () => {
  const steps = toolCallRecord("run-1", [{ id: "a", name: "exec", detail: "ls", prettyName: "exec", phase: "done", startedAt: 1 }]);
  it("are kept on the reply of their own run, and only there", () => {
    expect(steps).toEqual({ toolCalls: [{ name: "exec", detail: "ls" }] });
    expect(toolCallRecord(undefined, [])).toEqual({});
    const shown = [{ role: "assistant" as const, text: "Done.", timestamp: 5, idempotencyKey: "run-1", ...steps }];
    // The gateway's own history of the same reply has no record of them.
    const read = mergeRestoredTranscript(shown, [{ role: "assistant", text: "Earlier.", timestamp: 1, idempotencyKey: "run-0" }, { role: "assistant", text: "Done.", timestamp: 6, idempotencyKey: "run-1" }]);
    expect(read.map((m) => m.toolCalls?.length ?? 0)).toEqual([0, 1]);
  });
});

describe("a live turn's steps as the final frame saves them", () => {
  const event = (toolCallId: string, phase: string, more = {}) => ({ toolCallId, name: "exec", phase, ...more });

  it("have the one applied just before it, drawn or not", () => {
    const { result } = renderHook(() => useChatToolCalls());
    act(() => {
      result.current.applyToolEvent(event("a", "start", { detail: "ls" }));
      expect(toolCallRecord("run-1", result.current.toolCallsRef.current)).toEqual({ toolCalls: [{ name: "exec", detail: "ls" }] });
    });
  });

  it("say which one failed, in either harness' words", () => {
    const { result } = renderHook(() => useChatToolCalls());
    act(() => {
      for (const id of ["a", "b", "c"]) result.current.applyToolEvent(event(id, "start"));
      result.current.applyToolEvent(event("a", "result", { isError: true }));
      result.current.applyToolEvent(event("b", "result", { status: "error" }));
      result.current.applyToolEvent(event("c", "result", { isError: false, status: "completed" }));
    });
    expect(toolCallRecord("run-1", result.current.toolCalls).toolCalls?.map((c) => c.status)).toEqual(["error", "error", undefined]);
  });
});

describe("a decided approval", () => {
  it("is one line that says what became of it, with no heading that still waits", () => {
    const card = { id: "a", kind: "exec", headline: "", detail: "rm notes.txt", context: ["this box"], decisions: ["allow-once", "deny"], severity: "warning", createdAtMs: 0, expiresAtMs: Number.POSITIVE_INFINITY, status: "denied" } as unknown as ApprovalCard;
    render(<ApprovalPrompt card={card} nowMs={1} onDecide={vi.fn()} />);
    const line = screen.getByTestId("chat-approval");
    expect(line).toHaveClass("chat-decided");
    expect(screen.getByTestId("chat-approval-result")).toHaveTextContent("chat.approval.denied");
    expect(screen.getByTestId("chat-approval-detail")).toHaveTextContent("rm notes.txt");
    expect(line.textContent).not.toContain("chat.approval.title");
    expect(line.querySelector("button")).toBeNull();
  });
});
