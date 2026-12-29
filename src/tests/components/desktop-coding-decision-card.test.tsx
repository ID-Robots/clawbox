import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { CODING_DECISION_CHANGED_EVENT } from "@/lib/ui-events";

// The desktop's card for an entry of the Coding Agent's decision inbox
// (src/lib/coding-decision-notify.ts writes a `coding_decision` notice to the
// owner-notice ring when an entry opens and again, under the SAME ring id,
// when it closes). One card per entry, its choices answered from the card,
// Open to the app's inbox; an entry the run asked carries no words of the
// run's on the desktop.

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({
  default: () => null,
  CHAT_PANEL_GAP: 12,
}));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));
// The Open button opens the Coding Agent window; what it draws is its own test's business.
vi.mock("@/components/CodingAgentApp", () => ({ default: () => <div data-testid="coding-agent-app-mock" /> }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const OWNER = { username: "clawbox", isOwner: true, multiUser: false };
let viewer = OWNER;
/** What GET /setup-api/coding-agent/decisions says of the viewer. */
let canAnswer = true;
/** Holds that GET's answer back until it settles. */
let readHeld: Promise<void> | null = null;

/** The owner-notice ring (`ui:pending-actions`) the desktop polls. */
let ring: unknown[] = [];
/** What POST /setup-api/coding-agent/decisions answers. */
let answer: { status: number; body: unknown } = { status: 200, body: {} };

function reply(body: unknown, statusCode = 200) {
  return {
    ok: statusCode >= 200 && statusCode < 300,
    status: statusCode,
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/setup-api/coding-agent/decisions") && (init?.method ?? "GET").toUpperCase() === "POST") return reply(answer.body, answer.status);
    if (url.includes("/setup-api/coding-agent/decisions")) { const body = { decisions: [], canAnswer }; await readHeld; return reply(body); }
    if (url.includes("/setup-api/kv?key=ui:pending-actions")) return reply({ value: JSON.stringify(ring) });
    if (url.includes("/setup-api/users/me")) return reply(viewer);
    if (url.includes("/setup-api/setup/status")) return reply({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return reply({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return reply({});
  }));
  fetchStub = vi.mocked(fetch);
}

// The desktop wraps `fetch` while it is mounted (src/lib/session-expiry.ts),
// so the stub is read through its own reference.
let fetchStub = vi.mocked(fetch);

/** The answers the desktop POSTed, by body. */
function answersPosted(): unknown[] {
  return fetchStub.mock.calls
    .filter(([input, init]) => String(input).includes("/setup-api/coding-agent/decisions") && (init?.method ?? "GET").toUpperCase() === "POST")
    .map(([, init]) => JSON.parse(String(init?.body ?? "null")));
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The desktop is drawn (Files is there) and its copy has loaded. */
async function desktopDrawn(): Promise<void> {
  await waitFor(() => expect(document.querySelector('[data-desktop-icon-id="desktop-files"] button')).not.toBeNull());
  await waitFor(() => expect(document.body.textContent ?? "").not.toMatch(/app\.[a-z][A-Za-z]+/));
}

const ENTRY = {
  type: "coding_decision",
  decisionId: "dec-merge001",
  kind: "merge",
  reason: "reviewClean",
  params: { prNumber: 12, round: 1, maxRounds: 3 },
  runId: "run-k3x9q2ab",
  teamId: null,
  projectId: "site",
  askedBy: "box",
  choices: [{ id: "mergeNow", label: "Merge now", recommended: true }, { id: "leave", label: "Leave it open" }],
  message: "The pull request #12 of run run-k3x9q2ab is green and nothing on it is unresolved. Merge it now?",
};

let ts = Date.now();
/** One ring write, as pushPendingAction makes it: the id `coding-decision:<id>`, a new stamp each time. */
function notice(phase: "opened" | "closed", over: Record<string, unknown> = {}) {
  ts += 1_000;
  const body = { ...ENTRY, ...over };
  return { id: `coding-decision:${body.decisionId}`, ts, phase, ...body, ...(phase === "closed" ? { closedReason: "answered" } : {}) };
}

const cards = () => screen.queryAllByTestId("coding-decision-notice");

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  ring = [];
  answer = { status: 200, body: {} };
  viewer = OWNER;
  canAnswer = true;
  readHeld = null;
  ts = Date.now();
  localStorage.clear();
  installFetch();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
});

afterEach(async () => {
  // The preference writer's debounced flush, so it lands in this case.
  await wait(650);
  delete (window as Window & { __clawboxPendingCodingDecision?: unknown }).__clawboxPendingCodingDecision;
  vi.unstubAllGlobals();
});

describe("the desktop's decision card", () => {
  it("draws one card per entry with its choices, the recommended first and marked, and answers once from the desktop", async () => {
    render(<ChromeDesktop />);
    await desktopDrawn();
    // The same entry announced twice (opened, then opened again after a failed answer): one card.
    ring = [notice("opened"), notice("opened")];
    const card = await screen.findByTestId("coding-decision-notice", {}, { timeout: 6_000 });
    await wait(2_500);
    expect(cards()).toHaveLength(1);
    expect(card).toHaveAttribute("data-decision-id", "dec-merge001");
    expect(within(card).getByTestId("coding-decision-notice-line")).toHaveTextContent(
      "Pull request #12 of task run-k3x9q2ab passed every check, and nobody has an open remark on it. Merge it now?",
    );
    const choices = within(card).getAllByRole("button").filter((b) => b.getAttribute("data-testid")?.startsWith("coding-decision-notice-choice-"));
    expect(choices.map((b) => b.getAttribute("data-testid"))).toEqual(["coding-decision-notice-choice-mergeNow", "coding-decision-notice-choice-leave"]);
    expect(within(choices[0]).getByTestId("coding-decision-recommended")).toHaveTextContent("Recommended");

    answer = { status: 200, body: { decision: { ...ENTRY, id: "dec-merge001", key: "review:run-k3x9q2ab", taskId: null, ask: ENTRY.message, unblocks: "", freeText: false, status: "closed", createdAt: ts, closedAt: ts, closedReason: "answered", answer: { choiceId: "mergeNow", text: null, by: "owner", via: "desktop", name: null, at: ts }, outcome: { ok: true, detail: null, at: ts }, effect: "reviewLoop" }, already: false } };
    const changed = vi.fn();
    window.addEventListener(CODING_DECISION_CHANGED_EVENT, changed);
    try {
      fireEvent.click(choices[0]);
      fireEvent.click(choices[0]);
      await waitFor(() => expect(cards()).toHaveLength(0));
      expect(answersPosted()).toEqual([{ id: "dec-merge001", choice: "mergeNow", text: null, via: "desktop" }]);
      // An open Coding Agent window is told to re-read its inbox.
      expect(changed).toHaveBeenCalled();
    } finally {
      window.removeEventListener(CODING_DECISION_CHANGED_EVENT, changed);
    }
  });

  it("a team stopped at the fix-round cap: worded from its ids and counts, with One more round and Leave (TASK-3449)", async () => {
    render(<ChromeDesktop />);
    await desktopDrawn();
    ring = [notice("opened", {
      decisionId: "dec-capped01",
      kind: "capped",
      reason: "teamFixRoundsOut",
      params: { round: 2, maxRounds: 2, taskId: "t2" },
      runId: null,
      teamId: "team-k3x9q2ab",
      choices: [{ id: "anotherRound", label: "One more round", recommended: true }, { id: "leave", label: "Leave it to me" }],
      message: "Coding team team-k3x9q2ab stopped at the fix-round cap: task t2 used 2 fix rounds of 2 and still was not accepted. Give it one more round?",
    })];
    const card = await screen.findByTestId("coding-decision-notice", {}, { timeout: 6_000 });
    await within(card).findByTestId("coding-decision-notice-choice-leave");
    expect(within(card).getByTestId("coding-decision-notice-line")).toHaveTextContent(
      "Team team-k3x9q2ab used 2 of 2 tries on part t2, and it is still not accepted. Give it one more?",
    );
    expect(within(card).getAllByTestId(/coding-decision-notice-choice-/).map((b) => b.getAttribute("data-testid")))
      .toEqual(["coding-decision-notice-choice-anotherRound", "coding-decision-notice-choice-leave"]);
    fireEvent.click(within(card).getByTestId("coding-decision-notice-choice-anotherRound"));
    await waitFor(() => expect(answersPosted()).toEqual([{ id: "dec-capped01", choice: "anotherRound", text: null, via: "desktop" }]));
  });

  it("takes the card away when the entry closes elsewhere — the closing notice reuses the opening one's ring id", async () => {
    render(<ChromeDesktop />);
    await desktopDrawn();
    ring = [notice("opened")];
    await screen.findByTestId("coding-decision-notice", {}, { timeout: 6_000 });
    // pushPendingAction replaces the entry of the same id: the ring now holds only the close.
    ring = [notice("closed")];
    await waitFor(() => expect(cards()).toHaveLength(0), { timeout: 6_000 });
    expect(answersPosted()).toEqual([]);
  });

  it("shows the answer on record when the entry was answered before the click", async () => {
    render(<ChromeDesktop />);
    await desktopDrawn();
    ring = [notice("opened")];
    const card = await screen.findByTestId("coding-decision-notice", {}, { timeout: 6_000 });
    answer = { status: 200, body: { decision: { ...ENTRY, id: "dec-merge001", key: "review:run-k3x9q2ab", taskId: null, ask: ENTRY.message, unblocks: "", freeText: false, status: "closed", createdAt: ts, closedAt: ts, closedReason: "answered", answer: { choiceId: "leave", text: null, by: "assistant", via: "assistant", name: null, at: ts }, outcome: null, effect: "reviewLoop" }, already: true } };
    fireEvent.click(await within(card).findByTestId("coding-decision-notice-choice-mergeNow"));
    expect(await screen.findByText("Already answered: Leave it to me")).toBeInTheDocument();
    expect(cards()).toHaveLength(0);
    expect(screen.queryByTestId("coding-decision-notice-failed")).toBeNull();
  });

  it("follows the server's word, not the page's: a picked user gets the choices, and taken off, the refusal and no buttons (TASK-3892)", async () => {
    viewer = { username: "alice", isOwner: false, multiUser: true };
    render(<ChromeDesktop />);
    await desktopDrawn();
    ring = [notice("opened")];
    const card = await screen.findByTestId("coding-decision-notice", {}, { timeout: 6_000 });
    const merge = await within(card).findByTestId("coding-decision-notice-choice-mergeNow");
    expect(within(card).queryByTestId("coding-decision-notice-owner-answers")).toBeNull();
    answer = { status: 403, body: { error: "Only the box owner can do this.", code: "owner_only" } };
    fireEvent.click(merge);
    expect(await within(card).findByTestId("coding-decision-notice-failed")).toHaveTextContent("the box's owner has not let you answer decisions");
    expect(within(card).getByTestId("coding-decision-notice-owner-answers")).toBeInTheDocument();
    expect(within(card).queryByTestId("coding-decision-notice-choice-mergeNow")).toBeNull();
  });

  it("a read that left before a refused answer does not bring the buttons back (TASK-3892)", async () => {
    viewer = { username: "alice", isOwner: false, multiUser: true };
    render(<ChromeDesktop />);
    await desktopDrawn();
    ring = [notice("opened")];
    const merge = await screen.findByTestId("coding-decision-notice-choice-mergeNow", {}, { timeout: 6_000 });
    // A second card starts a new read, which still says yes and is slow to land.
    let land = () => {};
    readHeld = new Promise<void>((r) => { land = r; });
    const reads = () => fetchStub.mock.calls.filter(([u, i]) => String(u).includes("decisions?limit=1") && !i?.method).length;
    const before = reads();
    ring = [...ring, notice("opened", { id: "n-later", decisionId: "dec-later001" })];
    await waitFor(() => expect(reads()).toBe(before + 1), { timeout: 6_000 });
    answer = { status: 403, body: { error: "Only the box owner can do this.", code: "owner_only" } };
    fireEvent.click(merge);
    await waitFor(() => expect(screen.queryByTestId("coding-decision-notice-choice-mergeNow")).toBeNull());
    await act(async () => { land(); await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.queryByTestId("coding-decision-notice-choice-mergeNow")).toBeNull();
    expect(screen.getAllByTestId("coding-decision-notice-owner-answers").length).toBeGreaterThan(0);
  });

  it("a user who is not picked gets no choices, and the line that the owner answers", async () => {
    viewer = { username: "alice", isOwner: false, multiUser: true };
    canAnswer = false;
    render(<ChromeDesktop />);
    await desktopDrawn();
    ring = [notice("opened")];
    expect(await screen.findByTestId("coding-decision-notice-owner-answers", {}, { timeout: 6_000 })).toBeInTheDocument();
    expect(screen.queryByTestId("coding-decision-notice-choice-mergeNow")).toBeNull();
  });

  it("keeps the card and says so when the answer could not be sent", async () => {
    render(<ChromeDesktop />);
    await desktopDrawn();
    ring = [notice("opened")];
    const card = await screen.findByTestId("coding-decision-notice", {}, { timeout: 6_000 });
    answer = { status: 500, body: { error: "boom" } };
    fireEvent.click(await within(card).findByTestId("coding-decision-notice-choice-leave"));
    expect(await within(card).findByTestId("coding-decision-notice-failed")).toBeInTheDocument();
    expect(within(card).getByTestId("coding-decision-notice-choice-leave")).not.toBeDisabled();
  });

  it("calls the run by its own title, in quotes, over its id (TASK-4089)", async () => {
    render(<ChromeDesktop />);
    await desktopDrawn();
    ring = [notice("opened", { title: "Login remembers you" })];
    const card = await screen.findByTestId("coding-decision-notice", {}, { timeout: 6_000 });
    expect(within(card).getByTestId("coding-decision-notice-line")).toHaveTextContent("Pull request #12 of task “Login remembers you” passed every check");
    expect(card).toHaveTextContent("run-k3x9q2ab");
  });

  it("calls the team by its title where the box asks about a team and names a run of it too (TASK-4089)", async () => {
    render(<ChromeDesktop />);
    await desktopDrawn();
    ring = [notice("opened", { kind: "merge", reason: "teamUnlanded", params: {}, teamId: "team-k3x9q2ab", title: "The shop opens", choices: [{ id: "leave", label: "I will look at it myself", recommended: true }] })];
    const card = await screen.findByTestId("coding-decision-notice", {}, { timeout: 6_000 });
    expect(within(card).getByTestId("coding-decision-notice-line")).toHaveTextContent("Team “The shop opens” is done, but its work was not added to the project.");
    expect(card).toHaveTextContent("team-k3x9q2ab");
    expect(card).not.toHaveTextContent("run-k3x9q2ab");
  });

  it("calls it by its title too where the card says the assistant helped with it (TASK-4089)", async () => {
    render(<ChromeDesktop />);
    await desktopDrawn();
    ring = [notice("opened", { kind: "capped", reason: "teamFixRoundsOut", params: { round: 3, maxRounds: 3, help: 3 }, runId: null, teamId: "team-k3x9q2ab", title: "The shop opens" })];
    const card = await screen.findByTestId("coding-decision-notice", {}, { timeout: 6_000 });
    const line = within(card).getByTestId("coding-decision-notice-line");
    expect(line).toHaveTextContent("“The shop opens”");
    expect(line).toHaveTextContent("assistant");
    expect(line).not.toHaveTextContent("team-k3x9q2ab");
  });

  it.each([["run", { id: "coding:run-k3x9q2ab", type: "coding_agent", runId: "run-k3x9q2ab" }], ["team", { id: "coding-team:team-k3x9q2ab", type: "coding_team", phase: "settled", teamId: "team-k3x9q2ab" }]])("a finished %s's card says what it is called (TASK-4089)", async (_kind, entry) => {
    render(<ChromeDesktop />);
    await desktopDrawn();
    ring = [{ ...entry, ts: ts + 1_000, status: "completed", projectId: null, message: "", title: "Login remembers you" }];
    const card = await screen.findByTestId("coding-agent-notice", {}, { timeout: 6_000 });
    expect(within(card).getByTestId("coding-agent-notice-name")).toHaveTextContent("Login remembers you");
  });

  it("for a question the run asked: the fixed line and Open only, never the run's words; Open hands off to the inbox", async () => {
    render(<ChromeDesktop />);
    await desktopDrawn();
    ring = [notice("opened", {
      decisionId: "dec-asked001",
      kind: "question",
      reason: "runQuestion",
      params: {},
      askedBy: "agent",
      choices: [{ id: "reply", label: "Reply", recommended: true }, { id: "leave", label: "Leave it" }],
      message: "Coding run run-k3x9q2ab asks you something. Read it and answer in the Coding Agent's inbox.",
    })];
    const card = await screen.findByTestId("coding-decision-notice", {}, { timeout: 6_000 });
    expect(within(card).getByTestId("coding-decision-notice-line")).toHaveTextContent(
      "Task run-k3x9q2ab asks you something. Read it and answer in the Coding Agent.",
    );
    expect(within(card).queryAllByTestId(/coding-decision-notice-choice-/)).toEqual([]);

    fireEvent.click(within(card).getByTestId("coding-decision-notice-open"));
    expect((window as Window & { __clawboxPendingCodingDecision?: unknown }).__clawboxPendingCodingDecision).toBe("dec-asked001");
    expect(await screen.findByTestId("chrome-window-coding")).toBeInTheDocument();
    expect(cards()).toHaveLength(0);
    expect(answersPosted()).toEqual([]);
  });
});
