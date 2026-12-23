/**
 * The decision inbox's face in the Coding Agent app
 * (src/components/CodingDecisionInbox.tsx): what waits on the owner, open
 * entries first, the choices as buttons with the recommended one first and
 * marked, one POST per click, and a closed entry's who and when — with the
 * real English strings, so a missing key fails here rather than on screen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import CodingDecisionInbox, { CodingDecisionNotice, type DecisionNoticeView } from "@/components/CodingDecisionInbox";
import type { DecisionEntry } from "@/lib/coding-decision-state";

const t = (key: string, params?: Record<string, string | number>) => {
  let str = translations.en[key] ?? key;
  if (params) for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{${k}}`, String(v));
  return str;
};
vi.mock("@/lib/i18n", () => ({
  useT: () => ({ locale: "en", t }),
}));

const NOW = Date.now();

function entry(over: Partial<DecisionEntry> = {}): DecisionEntry {
  return {
    id: "dec-aaaa0001",
    key: "review:run-k3x9q2ab",
    kind: "merge",
    reason: "reviewClean",
    params: { prNumber: 12, round: 1, maxRounds: 3 },
    runId: "run-k3x9q2ab",
    teamId: null,
    taskId: null,
    projectId: "site",
    ask: "The pull request #12 of run run-k3x9q2ab is green and nothing on it is unresolved. Merge it now?",
    unblocks: "Merging lands the run's work on its base branch.",
    askedBy: "box",
    choices: [{ id: "mergeNow", label: "Merge now", recommended: true }, { id: "leave", label: "Leave it open" }],
    freeText: false,
    status: "open",
    createdAt: NOW - 60_000,
    closedAt: null,
    closedReason: null,
    answer: null,
    outcome: null,
    effect: "reviewLoop",
    ...over,
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** The answers the stub gives, in order; each POST takes the next. */
let answers: (() => Response | Promise<Response>)[];
let posts: unknown[];

beforeEach(() => {
  answers = [];
  posts = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url === "/setup-api/coding-agent/decisions" && init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      const next = answers.shift();
      return next ? next() : json({ error: "unexpected" }, 500);
    }
    return json({ error: "unexpected" }, 404);
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const entries = () => screen.getAllByTestId("coding-decision-entry");

describe("the decision inbox", () => {
  it("lists the open entries first and the closed ones below, newest first in each", () => {
    render(
      <CodingDecisionInbox
        decisions={[
          entry({ id: "dec-closed01", status: "closed", closedAt: NOW - 1_000, closedReason: "answered", answer: { choiceId: "leave", text: null, by: "owner", via: "app", name: null, at: NOW - 1_000 } }),
          entry({ id: "dec-older001", createdAt: NOW - 600_000 }),
          entry({ id: "dec-newer001", createdAt: NOW - 5_000 }),
        ]}
      />,
    );
    expect(entries().map((e) => [e.getAttribute("data-decision-id"), e.getAttribute("data-status")])).toEqual([
      ["dec-newer001", "open"],
      ["dec-older001", "open"],
      ["dec-closed01", "closed"],
    ]);
    expect(within(screen.getByTestId("coding-decision-open")).getAllByTestId("coding-decision-entry")).toHaveLength(2);
    expect(within(screen.getByTestId("coding-decision-closed")).getAllByTestId("coding-decision-entry")).toHaveLength(1);
  });

  it("draws the choices in the entry's order, the recommended one first and marked Recommended", () => {
    render(
      <CodingDecisionInbox
        decisions={[entry({
          reason: "reviewUnvouched",
          kind: "approval",
          choices: [{ id: "leave", label: "Leave it open", recommended: true }, { id: "mergeNow", label: "Merge it anyway" }],
        })]}
      />,
    );
    const card = entries()[0];
    const buttons = within(card).getAllByRole("button").filter((b) => b.getAttribute("data-testid")?.startsWith("coding-decision-choice-"));
    expect(buttons.map((b) => b.getAttribute("data-testid"))).toEqual(["coding-decision-choice-leave", "coding-decision-choice-mergeNow"]);
    expect(within(buttons[0]).getByTestId("coding-decision-recommended")).toHaveTextContent("Recommended");
    expect(within(buttons[1]).queryByTestId("coding-decision-recommended")).toBeNull();
    // Worded through the catalogue, by id.
    expect(buttons[0]).toHaveTextContent(translations.en["codingAgent.decisions.choice.leave"]);
    expect(buttons[1]).toHaveTextContent(translations.en["codingAgent.decisions.choice.mergeNow"]);
  });

  it("words a box-authored entry from its reason and params, and opens its run, team and project", () => {
    const onOpenRun = vi.fn();
    const onOpenProject = vi.fn();
    render(<CodingDecisionInbox decisions={[entry()]} onOpenRun={onOpenRun} onOpenProject={onOpenProject} />);
    expect(screen.getByTestId("coding-decision-ask")).toHaveTextContent(
      "Pull request #12 of run run-k3x9q2ab is green and nothing on it is unresolved. Merge it now?",
    );
    expect(screen.getByTestId("coding-decision-unblocks")).toHaveTextContent(translations.en["codingAgent.decisions.unblocks.reviewClean"]);
    fireEvent.click(screen.getByTestId("coding-decision-open-run"));
    expect(onOpenRun).toHaveBeenCalledWith("run-k3x9q2ab");
    fireEvent.click(screen.getByTestId("coding-decision-open-project"));
    expect(onOpenProject).toHaveBeenCalledWith("site");
  });

  it("falls back to the entry's own English for a reason the catalogue has no sentence for, or one whose slots it cannot fill", () => {
    render(
      <CodingDecisionInbox
        decisions={[
          entry({ id: "dec-other001", reason: "anotherModuleWaits", ask: "Another module waits on you for this.", unblocks: "It goes on once you answer." }),
          // reviewClean's sentence names {prNumber}; this entry carries none.
          entry({ id: "dec-noparam1", params: {}, ask: "Merge the run's pull request now?", createdAt: NOW - 120_000 }),
        ]}
      />,
    );
    const asks = screen.getAllByTestId("coding-decision-ask").map((el) => el.textContent);
    expect(asks).toEqual(["Another module waits on you for this.", "Merge the run's pull request now?"]);
    expect(screen.getAllByTestId("coding-decision-unblocks")[0]).toHaveTextContent("It goes on once you answer.");
    expect(document.body.textContent).not.toMatch(/codingAgent\.decisions\./);
    expect(document.body.textContent).not.toMatch(/\{prNumber\}/);
  });

  it("shows a question the run asked as the run's own words, marked so, with a reply box", async () => {
    const asked = entry({
      id: "dec-question",
      kind: "question",
      reason: "runQuestion",
      params: {},
      askedBy: "agent",
      freeText: true,
      effect: "tellRun",
      ask: "Should the dark mode follow the system setting?\nOr default to light?",
      unblocks: "Your answer goes to run run-k3x9q2ab as its next message.",
      choices: [{ id: "reply", label: "Reply", recommended: true }, { id: "leave", label: "Leave it" }],
    });
    answers.push(() => json({ decision: { ...asked, status: "closed", closedAt: NOW, closedReason: "answered", answer: { choiceId: "reply", text: "Follow the system.", by: "owner", via: "app", name: null, at: NOW } }, already: false }));
    render(<CodingDecisionInbox decisions={[asked]} />);
    const words = screen.getByTestId("coding-decision-agent-words");
    expect(words).toHaveTextContent(translations.en["codingAgent.decisions.agentWords"]);
    expect(words).toHaveTextContent("Should the dark mode follow the system setting?");
    expect(screen.getByText("Run run-k3x9q2ab asks you:")).toBeInTheDocument();
    // Never worded as the box's own sentence.
    expect(screen.queryByTestId("coding-decision-ask")).toBeNull();

    const reply = screen.getByTestId("coding-decision-choice-reply");
    expect(reply).toBeDisabled();
    fireEvent.change(screen.getByTestId("coding-decision-reply"), { target: { value: "  Follow the system.  " } });
    expect(reply).not.toBeDisabled();
    fireEvent.click(reply);
    await waitFor(() => expect(posts).toEqual([{ id: "dec-question", choice: "reply", text: "Follow the system.", via: "app" }]));
    // Closed now: the reply is shown with who answered.
    await waitFor(() => expect(entries()[0]).toHaveAttribute("data-status", "closed"));
    expect(screen.getByTestId("coding-decision-answer")).toHaveTextContent("Follow the system.");
  });

  it("POSTs once per click, holds every button while the answer is on its way, and hands the caller the answered entry", async () => {
    let release: (r: Response) => void = () => {};
    const open = entry();
    const closed: DecisionEntry = { ...open, status: "closed", closedAt: NOW, closedReason: "answered", answer: { choiceId: "mergeNow", text: null, by: "owner", via: "app", name: null, at: NOW } };
    answers.push(() => new Promise<Response>((resolve) => { release = resolve; }));
    const onAnswered = vi.fn();
    render(<CodingDecisionInbox decisions={[open]} onAnswered={onAnswered} />);
    const merge = screen.getByTestId("coding-decision-choice-mergeNow");
    fireEvent.click(merge);
    fireEvent.click(merge);
    await waitFor(() => expect(screen.getByTestId("coding-decision-choice-mergeNow")).toBeDisabled());
    expect(screen.getByTestId("coding-decision-choice-leave")).toBeDisabled();
    fireEvent.click(screen.getByTestId("coding-decision-choice-leave"));
    expect(posts).toEqual([{ id: "dec-aaaa0001", choice: "mergeNow", text: null, via: "app" }]);

    await act(async () => { release(json({ decision: closed, already: false })); });
    await waitFor(() => expect(onAnswered).toHaveBeenCalledTimes(1));
    expect(onAnswered.mock.calls[0][0]).toMatchObject({ id: "dec-aaaa0001", status: "closed" });
    // The list the caller still holds says open; the answer here is what is drawn.
    expect(entries()[0]).toHaveAttribute("data-status", "closed");
    expect(screen.getByTestId("coding-decision-answer")).toHaveTextContent("Answer: Merge now");
    expect(posts).toHaveLength(1);
  });

  it("shows the answer on record, not an error, when the entry was already answered", async () => {
    const open = entry();
    answers.push(() => json({
      decision: { ...open, status: "closed", closedAt: NOW - 2_000, closedReason: "answered", answer: { choiceId: "leave", text: null, by: "assistant", via: "assistant", name: null, at: NOW - 2_000 } },
      already: true,
    }));
    render(<CodingDecisionInbox decisions={[open]} />);
    fireEvent.click(screen.getByTestId("coding-decision-choice-mergeNow"));
    expect(await screen.findByTestId("coding-decision-already")).toHaveTextContent(translations.en["codingAgent.decisions.already"]);
    expect(screen.getByTestId("coding-decision-answer")).toHaveTextContent("Answer: Leave it to me");
    expect(screen.getByTestId("coding-decision-answered-by")).toHaveTextContent("Answered by the assistant");
    expect(screen.queryByTestId("coding-decision-failed")).toBeNull();
  });

  it("draws open again an entry a later failed outcome re-opened — the local answer hides only OLDER reads", async () => {
    const open = entry();
    const claimedAt = NOW - 2_000;
    answers.push(() => json({
      decision: { ...open, status: "closed", closedAt: claimedAt, closedReason: "answered", answer: { choiceId: "mergeNow", text: null, by: "owner", via: "app", name: null, at: claimedAt } },
      already: true,
    }));
    const { rerender } = render(<CodingDecisionInbox decisions={[open]} />);
    fireEvent.click(screen.getByTestId("coding-decision-choice-mergeNow"));
    await screen.findByTestId("coding-decision-already");
    // An older read still listing it open: the local answer stands.
    rerender(<CodingDecisionInbox decisions={[open]} />);
    expect(entries()[0]).toHaveAttribute("data-status", "closed");
    // The first answer's effect failed after that, and the entry was re-opened with it.
    const reopened = { ...open, answer: { choiceId: "mergeNow" as const, text: null, by: "owner" as const, via: "app" as const, name: null, at: claimedAt }, outcome: { ok: false, detail: "GitHub did not answer.", at: claimedAt + 1_000 } };
    rerender(<CodingDecisionInbox decisions={[reopened]} />);
    expect(entries()[0]).toHaveAttribute("data-status", "open");
    expect(screen.getByTestId("coding-decision-choice-mergeNow")).not.toBeDisabled();
  });

  it("marks and brings on screen a handed-off entry that is already closed, as an open one", () => {
    const scrolled = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrolled;
    try {
      render(<CodingDecisionInbox decisions={[entry({ id: "dec-closed99", status: "closed", closedAt: NOW - 1_000, closedReason: "superseded" })]} focusId="dec-closed99" />);
      expect(entries()[0]).toHaveAttribute("data-focused", "true");
      expect(scrolled).toHaveBeenCalled();
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it("says so when the answer could not be sent, and lets the owner try again", async () => {
    answers.push(() => json({ error: "boom" }, 500));
    render(<CodingDecisionInbox decisions={[entry()]} />);
    fireEvent.click(screen.getByTestId("coding-decision-choice-mergeNow"));
    expect(await screen.findByTestId("coding-decision-failed")).toHaveTextContent(translations.en["codingAgent.decisions.answerFailed"]);
    expect(screen.getByTestId("coding-decision-choice-mergeNow")).not.toBeDisabled();
    expect(entries()[0]).toHaveAttribute("data-status", "open");
  });

  it("a user who may not answer sees the entry without buttons or reply box, and one line that the owner answers it (TASK-3886)", () => {
    render(<CodingDecisionInbox decisions={[entry(), entry({ id: "dec-aaaa0002", key: "question:run-k3x9q2ab", reason: "runQuestion", askedBy: "agent", freeText: true, choices: [{ id: "reply", label: "Reply" }, { id: "leave", label: "Leave it" }], effect: "tellRun" })]} canAnswer={false} />);
    expect(entries()).toHaveLength(2);
    expect(screen.queryByTestId("coding-decision-choice-mergeNow")).toBeNull();
    expect(screen.queryByTestId("coding-decision-reply")).toBeNull();
    const lines = screen.getAllByTestId("coding-decision-owner-answers");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toHaveTextContent(translations.en["codingAgent.decisions.ownerAnswers"]);
  });

  it("a refused answer says why: owner only, no longer open, or the general text (TASK-3886)", async () => {
    answers.push(() => json({ error: "Only the box owner can do this.", code: "owner_only" }, 403));
    answers.push(() => json({ error: "There is no such decision in the inbox.", code: "not_found" }, 404));
    answers.push(() => json({ error: "boom" }, 500));
    const onRefused = vi.fn();
    render(<CodingDecisionInbox decisions={[entry()]} onRefused={onRefused} />);
    fireEvent.click(screen.getByTestId("coding-decision-choice-mergeNow"));
    expect(await screen.findByTestId("coding-decision-failed")).toHaveTextContent(translations.en["codingAgent.decisions.answerOwnerOnly"]);
    expect(onRefused).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("coding-decision-choice-mergeNow"));
    await waitFor(() => expect(screen.getByTestId("coding-decision-failed")).toHaveTextContent(translations.en["codingAgent.decisions.answerNotOpen"]));
    fireEvent.click(screen.getByTestId("coding-decision-choice-mergeNow"));
    await waitFor(() => expect(screen.getByTestId("coding-decision-failed")).toHaveTextContent(translations.en["codingAgent.decisions.answerFailed"]));
  });

  it("the desktop card of a user who may not answer has no buttons and says the owner answers it; a refusal shows its reason (TASK-3886)", async () => {
    const view: DecisionNoticeView = {
      decisionId: "dec-aaaa0001", reason: "reviewClean", params: { prNumber: 12, round: 1, maxRounds: 3 }, runId: "run-k3x9q2ab", teamId: null, projectId: "site",
      askedBy: "box", choices: [{ id: "mergeNow", label: "Merge now", recommended: true }, { id: "leave", label: "Leave it open" }], message: "Merge it now?",
    };
    const { unmount } = render(<CodingDecisionNotice notice={view} canAnswer={false} onAnswered={() => {}} onOpen={() => {}} onDismiss={() => {}} />);
    expect(screen.queryByTestId("coding-decision-notice-choice-mergeNow")).toBeNull();
    expect(screen.getByTestId("coding-decision-notice-owner-answers")).toHaveTextContent(translations.en["codingAgent.decisions.ownerAnswers"]);
    unmount();
    answers.push(() => json({ error: "Only the box owner can do this.", code: "owner_only" }, 403));
    render(<CodingDecisionNotice notice={view} onAnswered={() => {}} onOpen={() => {}} onDismiss={() => {}} />);
    fireEvent.click(screen.getByTestId("coding-decision-notice-choice-mergeNow"));
    expect(await screen.findByTestId("coding-decision-notice-failed")).toHaveTextContent(translations.en["codingAgent.decisions.answerOwnerOnly"]);
  });

  it("a closed entry names the picked user who answered it (TASK-3892)", () => {
    render(<CodingDecisionInbox decisions={[entry({ status: "closed", closedAt: NOW, closedReason: "answered", answer: { choiceId: "mergeNow", text: null, by: "user", via: "app", name: "alice", at: NOW } })]} />);
    expect(screen.getByTestId("coding-decision-answered-by")).toHaveTextContent("alice");
    expect(screen.getByTestId("coding-decision-answered-by")).not.toHaveTextContent("owner");
  });

  it("the desktop card of an entry the box closed meanwhile goes, and says why (TASK-3886)", async () => {
    const view: DecisionNoticeView = {
      decisionId: "dec-aaaa0001", reason: "reviewClean", params: { prNumber: 12, round: 1, maxRounds: 3 }, runId: "run-k3x9q2ab", teamId: null, projectId: "site",
      askedBy: "box", choices: [{ id: "mergeNow", label: "Merge now", recommended: true }], message: "Merge it now?",
    };
    const onAnswered = vi.fn();
    const toasts: string[] = [];
    const onToast = (e: Event) => toasts.push((e as CustomEvent<{ message: string }>).detail.message);
    window.addEventListener("clawbox:toast", onToast);
    answers.push(() => json({ decision: { ...entry(), status: "closed", closedAt: NOW, closedReason: "superseded" }, already: true }));
    render(<CodingDecisionNotice notice={view} onAnswered={onAnswered} onOpen={() => {}} onDismiss={() => {}} />);
    fireEvent.click(screen.getByTestId("coding-decision-notice-choice-mergeNow"));
    await waitFor(() => expect(onAnswered).toHaveBeenCalledWith("dec-aaaa0001"));
    window.removeEventListener("clawbox:toast", onToast);
    expect(toasts).toEqual([translations.en["codingAgent.decisions.answerNotOpen"]]);
  });

  it("an entry the box closed (nobody can act on it) is said as that when the answer arrives late, not as someone's answer (TASK-3886)", async () => {
    const open = entry();
    answers.push(() => json({ decision: { ...open, status: "closed", closedAt: NOW, closedReason: "superseded" }, already: true }));
    render(<CodingDecisionInbox decisions={[open]} />);
    fireEvent.click(screen.getByTestId("coding-decision-choice-mergeNow"));
    expect(await screen.findByTestId("coding-decision-not-open")).toHaveTextContent(translations.en["codingAgent.decisions.answerNotOpen"]);
    expect(screen.queryByTestId("coding-decision-already")).toBeNull();
  });

  it("shows a closed entry's choice, who answered and where, and when; a superseded one says so", () => {
    render(
      <CodingDecisionInbox
        decisions={[
          entry({ id: "dec-desktop1", status: "closed", closedAt: NOW - 3 * 60_000, closedReason: "answered", answer: { choiceId: "mergeNow", text: null, by: "owner", via: "desktop", name: "boxadmin", at: NOW - 3 * 60_000 } }),
          entry({ id: "dec-telegram", status: "closed", closedAt: NOW - 2 * 3600_000, closedReason: "answered", answer: { choiceId: "leave", text: null, by: "owner", via: "telegram", name: null, at: NOW - 2 * 3600_000 } }),
          entry({ id: "dec-overtook", status: "closed", closedAt: NOW - 3 * 86_400_000, closedReason: "superseded" }),
        ]}
      />,
    );
    const [desktop, telegram, superseded] = entries();
    expect(within(desktop).getByTestId("coding-decision-answer")).toHaveTextContent("Answer: Merge now");
    expect(within(desktop).getByTestId("coding-decision-answered-by")).toHaveTextContent("Answered by boxadmin · on the desktop · 3m ago");
    expect(within(telegram).getByTestId("coding-decision-answered-by")).toHaveTextContent("Answered by the owner · in Telegram · 2h ago");
    expect(within(superseded).getByTestId("coding-decision-superseded")).toHaveTextContent("No longer waiting on you: this decision was overtaken · 3d ago");
    // No buttons on a closed entry.
    expect(screen.queryByTestId("coding-decision-choice-mergeNow")).toBeNull();
  });

  it("says nothing waits when nothing is open", () => {
    render(<CodingDecisionInbox decisions={[]} />);
    expect(screen.getByTestId("coding-decision-none")).toHaveTextContent(translations.en["codingAgent.decisions.noneOpen"]);
    expect(screen.queryByTestId("coding-decision-closed")).toBeNull();
  });

  it("says nothing waits only after a read that worked: a failed read says so with a Retry, one still on its way says nothing", () => {
    const onRetry = vi.fn();
    const { rerender } = render(<CodingDecisionInbox decisions={[]} readState="failed" onRetry={onRetry} />);
    expect(screen.getByTestId("coding-decision-read-failed")).toHaveTextContent(translations.en["codingAgent.decisions.readFailed"]);
    expect(screen.queryByTestId("coding-decision-none")).toBeNull();
    fireEvent.click(screen.getByTestId("coding-decision-retry"));
    expect(onRetry).toHaveBeenCalledTimes(1);
    rerender(<CodingDecisionInbox decisions={[]} readState="pending" onRetry={onRetry} />);
    expect(screen.queryByTestId("coding-decision-read-failed")).toBeNull();
    expect(screen.queryByTestId("coding-decision-none")).toBeNull();
    rerender(<CodingDecisionInbox decisions={[]} readState="ok" onRetry={onRetry} />);
    expect(screen.getByTestId("coding-decision-none")).toBeInTheDocument();
  });
});
