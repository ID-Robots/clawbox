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
import ApprovalsApp from "@/components/ApprovalsApp";
import { notifyCodingDecisionChanged } from "@/lib/ui-events";
import CodingDecisionInbox, { CodingDecisionNotice, readApprovalList, readClock, type DecisionNoticeView } from "@/components/CodingDecisionInbox";
import type { ApprovalRow, DecisionEntry } from "@/lib/coding-decision-state";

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
  vi.restoreAllMocks();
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
      translations.en["codingAgent.decisions.reason.reviewClean"].replace("{prNumber}", "12").replace("{run}", "run-k3x9q2ab"),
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
    expect(screen.getByText("Task run-k3x9q2ab asks you:")).toBeInTheDocument();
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

  it("opens the answered ones for each new answer, and stays shut when they were shut in between", async () => {
    const both = [entry(), entry({ id: "dec-aaaa0002", key: "review:run-b", createdAt: NOW - 90_000 })];
    for (const [at, one] of [[NOW, both[0]], [NOW + 1_000, both[1]]] as const) {
      answers.push(() => json({ decision: { ...one, status: "closed", closedAt: at, closedReason: "answered", answer: { choiceId: "leave", text: null, by: "owner", via: "app", name: null, at } }, already: false }));
    }
    const { rerender } = render(<CodingDecisionInbox decisions={both} />);
    const answer = async () => { fireEvent.click(screen.getAllByTestId("coding-decision-choice-leave")[0]); };
    const fold = () => within(screen.getByTestId("coding-decision-closed")).getAllByRole("button")[0];
    await answer();
    await waitFor(() => expect(fold()).toHaveAttribute("aria-expanded", "true"));
    fireEvent.click(fold());
    rerender(<CodingDecisionInbox decisions={[...both]} />);
    expect(fold()).toHaveAttribute("aria-expanded", "false");
    await answer();
    await waitFor(() => expect(posts).toHaveLength(2));
    await waitFor(() => expect(fold()).toHaveAttribute("aria-expanded", "true"));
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
    expect(within(superseded).getByTestId("coding-decision-superseded")).toHaveTextContent("No longer waiting for you: something else settled it · 3d ago");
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

  it("a capped card after the assistant's help says how often it helped, what it tried and what is open, and recommends it where another try cannot help (TASK-4088)", () => {
    const capped = entry({
      kind: "capped", reason: "fixRoundsOut", effect: "resumeRun", params: { round: 2, maxRounds: 2, help: 3, nothingToFix: 1 },
      choices: [{ id: "assistant", label: "Leave it to the assistant", recommended: true }, { id: "anotherRound", label: "One more round" }, { id: "leave", label: "Leave it to me" }],
      tried: ["Mount the route.", "Read the port."], stillOpen: "GET /health answers 404.",
    });
    render(<CodingDecisionInbox decisions={[capped]} canAnswer onAnswered={() => {}} />);
    expect(screen.getByTestId("coding-decision-ask").textContent).toBe("Your assistant has helped with run-k3x9q2ab 3 times, and it is still not right. It keeps trying; this is only so you know.");
    expect(screen.getByTestId("coding-decision-help").textContent).toBe("What your assistant triedMount the route.Read the port.Still openGET /health answers 404.");
    expect(screen.getByTestId("coding-decision-unblocks").textContent).toBe("The work itself says there is nothing to fix or that a check cannot be met, so another try would not help.");
    expect(screen.getByTestId("coding-decision-choice-assistant").getAttribute("data-recommended")).toBe("true");
    expect(screen.getByTestId("coding-decision-choice-anotherRound").getAttribute("data-recommended")).toBeNull();
  });
});

// ── The Approvals app's rows (TASK-3701) ─────────────────────────────────────

function approval(over: Partial<ApprovalRow> = {}): ApprovalRow {
  return {
    source: "openclaw-exec",
    id: "appr-0f1e2d3c",
    agent: "main",
    action: "rm -rf ./build &&\n  npm run build   --prod",
    detail: "Working folder: the site project",
    createdAt: NOW - 120_000,
    expiresAt: null,
    ...over,
  };
}

const MAIL = approval({ source: "email-send", id: "mail-7a6b5c4d", action: "To a friend: the trip on Friday", detail: "Shall we leave at nine?", createdAt: NOW - 30_000 });

describe("the inbox's approval rows", () => {
  it("draws one row per approval, newest first, above the entries: source, agent, what it wants whole, detail folded, and when", () => {
    render(<CodingDecisionInbox decisions={[entry()]} approvals={[approval(), MAIL]} approvalsFailed={[]} />);
    const rows = screen.getAllByTestId("approval-row");
    expect(rows.map((r) => r.getAttribute("data-source"))).toEqual(["email-send", "openclaw-exec"]);
    const exec = rows[1];
    expect(within(exec).getByTestId("approval-source")).toHaveTextContent("OpenClaw");
    expect(within(rows[0]).getByTestId("approval-source")).toHaveTextContent(translations.en["codingAgent.approvals.source.email"]);
    expect(within(exec).getByTestId("approval-agent")).toHaveTextContent("main");
    // The command whole, line breaks and spacing kept, in monospace.
    const action = within(exec).getByTestId("approval-action");
    expect(action.tagName).toBe("PRE");
    expect(action.className).toContain("co-whole");
    expect(action.textContent).toBe("rm -rf ./build &&\n  npm run build   --prod");
    // An e-mail's line is a sentence, not code.
    expect(within(rows[0]).getByTestId("approval-action").className).not.toContain("co-whole");
    // The detail is folded until opened.
    const detail = within(exec).getByTestId("approval-detail");
    expect(detail.tagName).toBe("DETAILS");
    expect(detail.hasAttribute("open")).toBe(false);
    expect(detail).toHaveTextContent("Working folder: the site project");
    expect(within(exec).getByTestId("approval-when")).toHaveTextContent(/^Asked /);
    // Coding entries are drawn as they always were, below.
    expect(entries()).toHaveLength(1);
    expect(screen.queryByTestId("coding-decision-none")).toBeNull();
  });

  it("shows an approval, and a source that could not be read, in the quiet inbox too when no decision is open", () => {
    const { rerender } = render(<CodingDecisionInbox quiet decisions={[]} approvals={[approval()]} />);
    expect(screen.getByTestId("approval-row")).toBeInTheDocument();
    rerender(<CodingDecisionInbox quiet decisions={[]} approvals={[]} approvalsFailed={["email-send"]} />);
    expect(screen.getByTestId("approvals-read-failed")).toBeInTheDocument();
    rerender(<CodingDecisionInbox quiet decisions={[]} approvals={[]} />);
    expect(screen.queryByTestId("coding-decision-inbox")).toBeNull();
  });

  it("draws a detail unfolded when an approve covers what it says", () => {
    const pay = approval({ id: "plugin-pay", kind: "plugin", action: "Pay an invoice", detail: "Pay an invoice\nScope: 1250.00 EUR Acme Ltd", detailOpen: true });
    render(<CodingDecisionInbox decisions={[]} approvals={readApprovalList([pay])} approvalsFailed={[]} />);
    const detail = screen.getByTestId("approval-detail");
    expect(detail.hasAttribute("open")).toBe(true);
    expect(detail).toHaveTextContent("Scope: 1250.00 EUR Acme Ltd");
  });

  it("shows an OpenClaw plugin's or system agent's request as the request it is, never as a command; OpenClaw and Hermes execs keep the command label", () => {
    const plugin = approval({ id: "plugin-1", kind: "plugin", action: "Post to the team channel: Send the weekly summary", createdAt: NOW - 10_000 });
    const system = approval({ id: "system-1", kind: "system-agent", action: "Restart the gateway: apply the new model", createdAt: NOW - 20_000 });
    const openclawExec = approval({ id: "exec-1", kind: "exec", createdAt: NOW - 30_000 });
    const hermesExec = approval({ source: "hermes-exec", id: "h1", action: "rm -rf ./tmp", createdAt: NOW - 40_000 });
    // As the route hands them over: the kind survives the defensive read, an unknown one does not.
    const rows = readApprovalList([plugin, system, openclawExec, hermesExec, { ...plugin, id: "odd-1", kind: "shell", createdAt: NOW - 50_000 }]);
    expect(rows.map((r) => r.kind ?? null)).toEqual(["plugin", "system-agent", "exec", null, null]);
    render(<CodingDecisionInbox decisions={[]} approvals={rows.slice(0, 4)} approvalsFailed={[]} />);
    const [p, s, oc, h] = screen.getAllByTestId("approval-row");
    for (const row of [p, s]) {
      expect(row).toHaveTextContent(translations.en["codingAgent.approvals.wants.request"]);
      expect(row).not.toHaveTextContent(translations.en["codingAgent.approvals.wants.exec"]);
      const action = within(row).getByTestId("approval-action");
      expect(action.tagName).not.toBe("PRE");
      expect(action.className).not.toContain("co-whole");
    }
    expect(within(p).getByTestId("approval-action")).toHaveTextContent("Post to the team channel: Send the weekly summary");
    for (const row of [oc, h]) {
      expect(row).toHaveTextContent(translations.en["codingAgent.approvals.wants.exec"]);
      const action = within(row).getByTestId("approval-action");
      expect(action.tagName).toBe("PRE");
      expect(action.className).toContain("co-whole");
    }
  });

  it("offers only Reject for a row the owner could not be shown whole", () => {
    const unread = approval({ source: "email-draft", id: "card.unread", action: "Send an e-mail draft", detail: "ClawBox could not read this draft", approvable: false });
    render(<CodingDecisionInbox decisions={[]} approvals={[unread, MAIL]} approvalsFailed={[]} />);
    const [mail, draft] = screen.getAllByTestId("approval-row");
    expect(within(draft).queryByTestId("approval-approve")).toBeNull();
    expect(within(draft).getByTestId("approval-reject")).toBeInTheDocument();
    expect(within(mail).getByTestId("approval-approve")).toBeInTheDocument();
  });

  it("approves with one POST of { source, id, choice }, holds both buttons while it is on its way, and the row goes", async () => {
    let release: (r: Response) => void = () => {};
    answers.push(() => new Promise<Response>((resolve) => { release = resolve; }));
    const onApprovalAnswered = vi.fn();
    render(<CodingDecisionInbox decisions={[]} approvals={[approval()]} approvalsFailed={[]} onApprovalAnswered={onApprovalAnswered} />);
    fireEvent.click(screen.getByTestId("approval-approve"));
    fireEvent.click(screen.getByTestId("approval-approve"));
    await waitFor(() => expect(screen.getByTestId("approval-approve")).toBeDisabled());
    expect(screen.getByTestId("approval-reject")).toBeDisabled();
    expect(screen.getByTestId("approval-approve")).toHaveTextContent(translations.en["codingAgent.approvals.approving"]);
    expect(posts).toEqual([{ source: "openclaw-exec", id: "appr-0f1e2d3c", choice: "approve" }]);
    await act(async () => { release(json({ answered: true, already: false })); });
    expect(screen.queryByTestId("approval-row")).toBeNull();
    expect(screen.getByTestId("approval-done")).toHaveTextContent(translations.en["codingAgent.approvals.approved"]);
    expect(onApprovalAnswered).toHaveBeenCalledWith(expect.objectContaining({ id: "appr-0f1e2d3c" }), { choice: "approve", already: false });
    expect(posts).toHaveLength(1);
  });

  it("rejects with { choice: reject }", async () => {
    answers.push(() => json({ answered: true, already: false }));
    render(<CodingDecisionInbox decisions={[]} approvals={[MAIL]} approvalsFailed={[]} />);
    fireEvent.click(screen.getByTestId("approval-reject"));
    await waitFor(() => expect(screen.getByTestId("approval-done")).toHaveTextContent(translations.en["codingAgent.approvals.rejected"]));
    expect(posts).toEqual([{ source: "email-send", id: "mail-7a6b5c4d", choice: "reject" }]);
  });

  it("takes a row answered elsewhere first away with a note saying so — and a later read still listing it does not bring it back", async () => {
    answers.push(() => json({ answered: true, already: true }));
    const { rerender } = render(<CodingDecisionInbox decisions={[]} approvals={[approval()]} approvalsFailed={[]} />);
    fireEvent.click(screen.getByTestId("approval-approve"));
    await waitFor(() => expect(screen.getByTestId("approval-already")).toHaveTextContent(translations.en["codingAgent.approvals.answeredElsewhere"]));
    expect(screen.queryByTestId("approval-row")).toBeNull();
    rerender(<CodingDecisionInbox decisions={[]} approvals={[approval()]} approvalsFailed={[]} />);
    expect(screen.queryByTestId("approval-row")).toBeNull();
  });

  it("draws a row again that was put back in its queue: gone from a read after the answer, then listed once more", async () => {
    answers.push(() => json({ answered: true, already: true }));
    const { rerender } = render(<CodingDecisionInbox decisions={[]} approvals={[MAIL]} approvalsFailed={[]} />);
    fireEvent.click(screen.getByTestId("approval-approve"));
    await waitFor(() => expect(screen.getByTestId("approval-already")).toBeInTheDocument());
    // The send another view started holds it off the queue: a read without it, its line stays.
    rerender(<CodingDecisionInbox decisions={[]} approvals={[]} approvalsFailed={[]} approvalsReadAt={readClock()} />);
    expect(screen.getByTestId("approval-already")).toBeInTheDocument();
    // The mail server refused that send: the same draft is waiting again, and can be answered here.
    rerender(<CodingDecisionInbox decisions={[]} approvals={[MAIL]} approvalsFailed={[]} approvalsReadAt={readClock()} />);
    expect(screen.getByTestId("approval-approve")).not.toBeDisabled();
    expect(screen.queryByTestId("approval-already")).toBeNull();
  });

  it("draws a draft again that was back in its queue before any read missed it: by a read issued after the answer, never by an older one", async () => {
    // A clock too coarse to tell the read from the answer.
    vi.spyOn(performance, "now").mockReturnValue(1_000);
    const reads: ((r: Response) => void)[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL, init?: RequestInit) =>
      init?.method === "POST" ? json({ answered: true, already: true }) : new Promise<Response>((resolve) => { reads.push(resolve); })));
    const listed = () => json({ decisions: [], approvals: [MAIL], approvalsFailed: [] });
    render(<ApprovalsApp />);
    await act(async () => { reads[0](listed()); });
    // A read already on its way when the owner answers.
    act(() => notifyCodingDecisionChanged());
    await waitFor(() => expect(reads).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 5));
    fireEvent.click(screen.getByTestId("approval-approve"));
    await waitFor(() => expect(screen.getByTestId("approval-already")).toBeInTheDocument());
    await waitFor(() => expect(reads).toHaveLength(3));
    await act(async () => { reads[1](listed()); });
    expect(screen.queryByTestId("approval-row")).toBeNull();
    // The send another view started was refused: the read issued after the answer lists the draft.
    await act(async () => { reads[2](listed()); });
    expect(screen.getByTestId("approval-approve")).not.toBeDisabled();
    expect(screen.queryByTestId("approval-already")).toBeNull();
  });

  it("calls a question's run by its name, in quotes, with its subtitle under it (TASK-4089)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ decisions: [entry()], names: { "run-k3x9q2ab": { title: "Login remembers you", subtitle: "Nobody types a password" } }, approvals: [], approvalsFailed: [] })));
    render(<ApprovalsApp />);
    expect(await screen.findByTestId("coding-decision-ask")).toHaveTextContent("“Login remembers you”");
    expect(screen.getByTestId("coding-decision-about").textContent).toBe("Nobody types a password");
    expect(screen.getByTestId("coding-decision-inbox")).not.toHaveTextContent("run-k3x9q2ab");
  });

  it("names a question of a team's run by the team, as its notice does (TASK-4089)", async () => {
    const names = { "run-k3x9q2ab": { title: "One part of it", subtitle: "The part" }, "team-k3x9q2ab": { title: "The shop opens", subtitle: "People can buy" } };
    vi.stubGlobal("fetch", vi.fn(async () => json({ decisions: [entry({ kind: "question", reason: "teamQuestion", params: {}, teamId: "team-k3x9q2ab", askedBy: "agent", effect: "team", ask: "Dark or light?" })], names, approvals: [], approvalsFailed: [] })));
    render(<ApprovalsApp />);
    expect((await screen.findByTestId("coding-decision-agent-words")).parentElement).toHaveTextContent("“The shop opens” asks:");
    expect(screen.getByTestId("coding-decision-about").textContent).toBe("People can buy");
  });

  it("says the team's subtitle, not its run's, where the box asks about the team (TASK-4089)", async () => {
    const names = { "run-k3x9q2ab": { title: "One part of it", subtitle: "The part" }, "team-k3x9q2ab": { title: "The shop opens", subtitle: "People can buy" } };
    vi.stubGlobal("fetch", vi.fn(async () => json({ decisions: [entry({ kind: "merge", reason: "teamUnlanded", params: {}, teamId: "team-k3x9q2ab", effect: "team" })], names, approvals: [], approvalsFailed: [] })));
    render(<ApprovalsApp />);
    expect(await screen.findByTestId("coding-decision-ask")).toHaveTextContent("Team “The shop opens” is done");
    expect(screen.getByTestId("coding-decision-about").textContent).toBe("People can buy");
  });

  it("calls a run whose brief holds only ids a coding task, as the other pages do (TASK-4089)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ decisions: [entry()], names: { "run-k3x9q2ab": { title: "" } }, approvals: [], approvalsFailed: [] })));
    render(<ApprovalsApp />);
    expect(await screen.findByTestId("coding-decision-ask")).toHaveTextContent(`“${translations.en["codingAgent.untitled"]}”`);
  });

  it.each([
    ["issued before the answer", false],
    ["that could not reach its source", true],
  ])("does not take a row as gone from its queue by a read %s: listed again, it stays answered", async (_what, afterAnswer) => {
    answers.push(() => json({ answered: true, already: false }));
    const before = readClock();
    const { rerender } = render(<CodingDecisionInbox decisions={[]} approvals={[approval()]} approvalsFailed={[]} approvalsReadAt={before} />);
    fireEvent.click(screen.getByTestId("approval-approve"));
    await waitFor(() => expect(screen.getByTestId("approval-done")).toBeInTheDocument());
    rerender(<CodingDecisionInbox decisions={[]} approvals={[]} approvalsFailed={afterAnswer ? ["openclaw-exec"] : []} approvalsReadAt={afterAnswer ? readClock() : before} />);
    rerender(<CodingDecisionInbox decisions={[]} approvals={[approval()]} approvalsFailed={[]} approvalsReadAt={afterAnswer ? readClock() : before} />);
    expect(screen.queryByTestId("approval-row")).toBeNull();
    expect(screen.getByTestId("approval-done")).toBeInTheDocument();
  });

  it("says when an answer did not go through, with the route's reason, and lets it be tried again", async () => {
    answers.push(() => json({ error: "Only the box owner can do this.", code: "owner_only" }, 403));
    answers.push(() => json({ answered: true, already: false }));
    render(<CodingDecisionInbox decisions={[]} approvals={[approval()]} approvalsFailed={[]} />);
    fireEvent.click(screen.getByTestId("approval-approve"));
    const failed = await screen.findByTestId("approval-failed");
    expect(failed).toHaveTextContent(translations.en["codingAgent.approvals.answerFailed"]);
    expect(failed).toHaveTextContent("Only the box owner can do this.");
    expect(screen.getByTestId("approval-row")).toBeInTheDocument();
    expect(screen.getByTestId("approval-approve")).not.toBeDisabled();
    fireEvent.click(screen.getByTestId("approval-approve"));
    await waitFor(() => expect(screen.getByTestId("approval-done")).toBeInTheDocument());
    expect(screen.queryByTestId("approval-failed")).toBeNull();
  });

  it.each([
    ["never got an answer", "send_unconfirmed", "Handed to the mail server, and the answer never came back."],
    ["was refused after the account changed", "send_not_kept", "Not sent: the draft was not put back in the queue."],
  ])("keeps an e-mail whose send %s on screen once it left the queue: whole text, no buttons", async (_what, code, error) => {
    answers.push(() => json({ error, code }, 502));
    const { rerender } = render(<CodingDecisionInbox decisions={[]} approvals={[MAIL]} approvalsFailed={[]} />);
    fireEvent.click(screen.getByTestId("approval-approve"));
    await screen.findByTestId("approval-failed");
    rerender(<CodingDecisionInbox decisions={[]} approvals={[]} approvalsFailed={[]} />);
    const kept = screen.getByTestId("approval-row");
    expect(within(kept).getByTestId("approval-detail")).toHaveAttribute("open");
    expect(kept).toHaveTextContent("Shall we leave at nine?");
    // The desktop turns text selection off around its windows; this text is there to be copied.
    expect(within(kept).getByTestId("approval-detail").closest(".select-text")).not.toBeNull();
    expect(within(kept).getByTestId("approval-failed")).toHaveTextContent(error);
    expect(within(kept).queryByTestId("approval-approve")).toBeNull();
    expect(within(kept).queryByTestId("approval-reject")).toBeNull();
  });

  it("says an answer whose result never came back may have gone through, with its own headline, never that it failed", async () => {
    answers.push(() => json({ error: "The OpenClaw gateway did not confirm the answer in time. Check the list again.", code: "unconfirmed" }, 504));
    answers.push(() => json({ error: "Handed to the mail server, and the answer never came back — check your Sent folder before sending it again.", code: "send_unconfirmed" }, 502));
    answers.push(() => json({ error: "ClawBox lost the mail service's answer, so this draft may or may not have been sent. Check the Sent folder before trying again.", code: "send_uncertain" }, 502));
    const draft = approval({ source: "email-draft", id: "card-1.abc", action: "Send e-mail draft to a friend — Friday", createdAt: NOW - 60_000 });
    render(<CodingDecisionInbox decisions={[]} approvals={[approval(), MAIL, draft]} approvalsFailed={[]} />);
    const [mail, draftRow, exec] = screen.getAllByTestId("approval-row");
    fireEvent.click(within(exec).getByTestId("approval-approve"));
    fireEvent.click(within(mail).getByTestId("approval-approve"));
    fireEvent.click(within(draftRow).getByTestId("approval-approve"));
    for (const [row, reason] of [[exec, "did not confirm the answer in time"], [mail, "check your Sent folder"], [draftRow, "may or may not have been sent"]] as const) {
      const said = await within(row).findByTestId("approval-failed");
      expect(said).toHaveTextContent(translations.en["codingAgent.approvals.answerUnconfirmed"]);
      expect(said).not.toHaveTextContent(translations.en["codingAgent.approvals.answerFailed"]);
      expect(said).toHaveTextContent(reason);
    }
  });

  it("says a source could not be read — and then never says nothing is waiting", () => {
    const { rerender } = render(<CodingDecisionInbox decisions={[]} approvals={[]} approvalsFailed={["openclaw-exec", "email-draft"]} />);
    const line = screen.getByTestId("approvals-read-failed");
    expect(line).toHaveTextContent(translations.en["codingAgent.approvals.sourceName.openclawExec"]);
    expect(line).toHaveTextContent(translations.en["codingAgent.approvals.sourceName.emailDraft"]);
    expect(screen.queryByTestId("coding-decision-none")).toBeNull();
    rerender(<CodingDecisionInbox decisions={[]} approvals={[]} approvalsFailed={[]} />);
    expect(screen.queryByTestId("approvals-read-failed")).toBeNull();
    expect(screen.getByTestId("coding-decision-none")).toHaveTextContent(translations.en["codingAgent.approvals.noneOpen"]);
  });

  it("says it is loading while the first read runs, and never over rows it already has", () => {
    const { rerender } = render(<CodingDecisionInbox decisions={[]} readState="pending" />);
    expect(screen.getByTestId("coding-decision-loading")).toHaveTextContent(translations.en["loading"]);
    expect(screen.queryByTestId("coding-decision-none")).toBeNull();
    rerender(<CodingDecisionInbox decisions={[]} approvals={[MAIL]} readState="pending" />);
    expect(screen.queryByTestId("coding-decision-loading")).toBeNull();
    rerender(<CodingDecisionInbox decisions={[]} approvals={[]} readState="ok" />);
    expect(screen.queryByTestId("coding-decision-loading")).toBeNull();
  });

  it("leaves the Coding Agent's own inbox as it was when it is given no approvals", () => {
    render(<CodingDecisionInbox decisions={[]} />);
    expect(screen.queryByTestId("approval-row")).toBeNull();
    expect(screen.queryByTestId("approvals-read-failed")).toBeNull();
    expect(screen.getByTestId("coding-decision-none")).toHaveTextContent(translations.en["codingAgent.decisions.noneOpen"]);
  });
});
