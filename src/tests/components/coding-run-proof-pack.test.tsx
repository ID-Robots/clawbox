/**
 * The proof pack in the Coding Agent app: a settled run's card
 * (CodingRunProofPack) shows every section with its status, the reason for
 * each one that is missing or not applicable, the finish-step and acceptance
 * results, the diff, the box's screenshots as thumbnails, the custom proof's
 * result and output, the pull request when there is one and a link to
 * proof-pack.md; and a project's settings card (CodingProjectProofPackCard)
 * reads the defaults, takes the choices as buttons and the command only after
 * the owner taps Change.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import type { ProofPack, ProofPackMissing } from "@/lib/coding-proof-pack";
import CodingRunProofPack, { PROOF_REFRESH_MS } from "@/components/CodingRunProofPack";
import CodingProjectProofPackCard from "@/components/CodingProjectProofPackCard";

const t = (key: string, params?: Record<string, string | number>) => {
  let str = translations.en[key] ?? key;
  if (params) for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{${k}}`, String(v));
  return str;
};
vi.mock("@/lib/i18n", () => ({ useT: () => ({ locale: "en", t }) }));

const RUN = "run-done0001";
const art = (name: string) => `/setup-api/coding-agent/artifacts?runId=${RUN}&file=${encodeURIComponent(name)}`;

/** A complete pack with every section present, and a pull request. */
const FULL: ProofPack = {
  version: 1,
  runId: RUN,
  writtenAt: 1_760_000_000_000,
  complete: true,
  reason: null,
  finishSteps: {
    status: "present", reason: null, verdict: "failed",
    steps: [
      { id: "node-lint", name: "Lint (eslint)", command: "npm run lint", result: "pass", reason: null, durationMs: 2_000, output: "" },
      { id: "node-test", name: "Tests (vitest)", command: "npm test", result: "fail", reason: "exited 1", durationMs: 9_000, output: "1 failed" },
    ],
  },
  acceptance: {
    status: "present", reason: null, state: "failed",
    checks: [
      { id: "c1", text: "npm test passes", result: "pass", evidence: "12 passed" },
      { id: "c2", text: "The header shows the toggle", result: "fail", evidence: "no toggle on the page" },
    ],
  },
  diff: {
    status: "present", reason: null,
    files: [{ path: "index.html", added: 12, removed: 3 }, { path: "app.js", added: 40, removed: 0 }],
    totals: { files: 2, added: 52, removed: 3, commits: 1 },
    commits: [{ sha: "abc1234", subject: "Add a dark mode toggle" }],
  },
  screens: {
    status: "present", reason: null,
    shots: [{ name: "proof-screen-1-desktop.png", page: "/", viewport: "desktop" }, { name: "proof-screen-1-phone.png", page: "/", viewport: "phone" }],
  },
  custom: {
    status: "present", reason: null, command: "./prove.sh", exitCode: 0, timedOut: false, durationMs: 3_000,
    output: "proved: 3 checks answered", files: ["proof-file-result.txt"],
  },
  pr: { number: 12, url: "https://github.com/owner/site/pull/12" },
};

/** What a run in a plain folder with no project settings leaves: most sections not there, each saying why. */
const SPARSE: ProofPack = {
  ...FULL,
  finishSteps: { status: "not_applicable", reason: "the box found no finish steps for this project", verdict: null, steps: [] },
  acceptance: { status: "not_applicable", reason: "the run had no acceptance checks", state: null, checks: [] },
  diff: { status: "missing", reason: "the commit the run started from is not known", files: [], totals: { files: 0, added: 0, removed: 0, commits: 0 }, commits: [] },
  screens: { status: "missing", reason: "No screenshots: the project has no page the box could serve", shots: [] },
  custom: { status: "not_applicable", reason: "the project set no proof command", command: null, exitCode: null, timedOut: false, durationMs: 0, output: "", files: [] },
  pr: null,
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a settled run's proof pack card", () => {
  it("shows every section with its status, the results, the diff, the screenshots, the custom proof, the pull request and proof-pack.md", () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "unexpected" }, 404)));
    render(<CodingRunProofPack runId={RUN} pack={FULL} />);
    const card = screen.getByTestId("coding-run-proof-pack");
    expect(card).toHaveAttribute("data-state", "complete");
    expect(card).toHaveTextContent(t("codingAgent.proof.title"));
    for (const key of ["finishSteps", "acceptance", "diff", "screens", "custom"]) {
      expect(within(card).getByTestId(`coding-run-proof-section-${key}`)).toHaveAttribute("data-status", "present");
      expect(within(card).queryByTestId(`coding-run-proof-reason-${key}`)).toBeNull();
    }
    // The finish steps' and acceptance checks' results.
    const steps = within(card).getByTestId("coding-run-proof-finish-steps");
    expect(steps).toHaveTextContent("Lint (eslint)");
    expect(steps.querySelector('[data-result="fail"]')).toHaveTextContent("exited 1");
    const checks = within(card).getByTestId("coding-run-proof-checks");
    expect(checks).toHaveTextContent("The header shows the toggle");
    expect(checks).toHaveTextContent("no toggle on the page");
    // The diff's totals, files and commits.
    expect(within(card).getByTestId("coding-run-proof-diff-totals")).toHaveTextContent("Files: 2 · Lines: +52 −3 · Commits: 1");
    expect(within(card).getByTestId("coding-run-proof-diff-files")).toHaveTextContent("index.html+12−3");
    expect(within(card).getByTestId("coding-run-proof-diff-commits")).toHaveTextContent("abc1234 Add a dark mode toggle");
    // The box's screenshots as thumbnails from the run's evidence.
    const shot = within(card).getByTestId("coding-run-proof-shot-proof-screen-1-desktop.png");
    expect(shot).toHaveAttribute("src", art("proof-screen-1-desktop.png"));
    expect(shot).toHaveAttribute("alt", `/ · ${t("codingAgent.proof.viewportDesktop")}`);
    expect(within(card).getByTestId("coding-run-proof-shots").querySelectorAll("img")).toHaveLength(2);
    // The custom proof: its command, result, output and files.
    const custom = within(card).getByTestId("coding-run-proof-custom");
    expect(custom).toHaveTextContent("./prove.sh");
    expect(within(custom).getByTestId("coding-run-proof-custom-outcome")).toHaveTextContent(t("codingAgent.proof.checkPass"));
    expect(within(custom).getByTestId("coding-run-proof-custom-output")).toHaveTextContent("proved: 3 checks answered");
    expect(within(custom).getByText("proof-file-result.txt").closest("a")).toHaveAttribute("href", art("proof-file-result.txt"));
    // The pull request, and the whole pack.
    expect(within(card).getByTestId("coding-run-proof-pack-pr")).toHaveAttribute("href", "https://github.com/owner/site/pull/12");
    expect(within(card).getByTestId("coding-run-proof-pack-pr")).toHaveTextContent("#12");
    expect(within(card).getByTestId("coding-run-proof-pack-md")).toHaveAttribute("href", art("proof-pack.md"));
    expect(card.querySelectorAll("input, textarea, select")).toHaveLength(0);
  });

  it("shows a commit count git could not give past the listed fifty as at least that many (CodeRabbit 4990274467)", () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "unexpected" }, 404)));
    const commits = Array.from({ length: 50 }, (_, i) => ({ sha: `abc${String(i).padStart(4, "0")}`, subject: `c${i}` }));
    const capped: ProofPack = { ...FULL, diff: { ...FULL.diff, reason: "git could not count the run's commits: at least 50", totals: { ...FULL.diff.totals, commits: 50 }, commits } };
    render(<CodingRunProofPack runId={RUN} pack={capped} />);
    expect(screen.getByTestId("coding-run-proof-diff-totals")).toHaveTextContent("Files: 2 · Lines: +52 −3 · Commits: at least 50");
  });

  it("shows a missing or not applicable section with its reason, and no pull request where there is none", () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "unexpected" }, 404)));
    render(<CodingRunProofPack runId={RUN} pack={SPARSE} />);
    const card = screen.getByTestId("coding-run-proof-pack");
    const expected: Record<string, [string, string]> = {
      finishSteps: ["not_applicable", "the box found no finish steps for this project"],
      acceptance: ["not_applicable", "the run had no acceptance checks"],
      diff: ["missing", "the commit the run started from is not known"],
      screens: ["missing", "No screenshots: the project has no page the box could serve"],
      custom: ["not_applicable", "the project set no proof command"],
    };
    for (const [key, [status, reason]] of Object.entries(expected)) {
      const section = within(card).getByTestId(`coding-run-proof-section-${key}`);
      expect(section).toHaveAttribute("data-status", status);
      expect(section).toHaveTextContent(status === "missing" ? t("codingAgent.proof.statusMissing") : t("codingAgent.proof.statusNotApplicable"));
      expect(within(card).getByTestId(`coding-run-proof-reason-${key}`)).toHaveTextContent(reason);
    }
    expect(within(card).queryByTestId("coding-run-proof-shots")).toBeNull();
    expect(within(card).queryByTestId("coding-run-proof-pack-pr")).toBeNull();
    expect(within(card).getByTestId("coding-run-proof-pack-md")).toBeInTheDocument();
  });

  it("says a settled run has no pack, and why", () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "unexpected" }, 404)));
    const none: ProofPackMissing = { complete: false, reason: "the box wrote no proof pack for this run (it settled before proof packs existed, or its pack could not be written)" };
    render(<CodingRunProofPack runId={RUN} pack={none} />);
    const card = screen.getByTestId("coding-run-proof-pack");
    expect(card).toHaveAttribute("data-state", "none");
    expect(card).toHaveTextContent(t("codingAgent.proof.none"));
    expect(screen.getByTestId("coding-run-proof-pack-none-reason")).toHaveTextContent("settled before proof packs existed");
    // Shown at once: the next read waits a refresh.
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps reading a run with no pack yet until the box writes one, then stops", async () => {
    vi.useFakeTimers();
    const none: ProofPackMissing = { complete: false, reason: "the box wrote no proof pack for this run" };
    const answers = [none, FULL];
    const fetchMock = vi.fn(async () => json({ run: { id: RUN, status: "completed", proofPack: answers.shift() ?? FULL } }));
    vi.stubGlobal("fetch", fetchMock);
    render(<CodingRunProofPack runId={RUN} pack={none} />);
    expect(screen.getByTestId("coding-run-proof-pack")).toHaveAttribute("data-state", "none");
    await act(async () => { await vi.advanceTimersByTimeAsync(PROOF_REFRESH_MS); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("coding-run-proof-pack")).toHaveAttribute("data-state", "none");
    await act(async () => { await vi.advanceTimersByTimeAsync(PROOF_REFRESH_MS); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("coding-run-proof-pack")).toHaveAttribute("data-state", "complete");
    await act(async () => { await vi.advanceTimersByTimeAsync(PROOF_REFRESH_MS * 4); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("tries again after a read that failed, answered an error or carried no pack", async () => {
    vi.useFakeTimers();
    const pending: ProofPack = { ...SPARSE, complete: false, reason: "the run's chain is still going" };
    const answers: (() => Promise<Response>)[] = [
      async () => { throw new TypeError("network down"); },
      async () => json({ error: "busy" }, 503),
      async () => new Response("not json", { status: 200 }),
      async () => json({ run: { id: RUN, status: "completed" } }),
      async () => json({ run: { id: RUN, status: "completed", proofPack: FULL } }),
    ];
    const fetchMock = vi.fn(() => (answers.shift() ?? (async () => json({ run: { proofPack: FULL } })))());
    vi.stubGlobal("fetch", fetchMock);
    render(<CodingRunProofPack runId={RUN} pack={pending} />);
    for (let n = 1; n <= 5; n += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(PROOF_REFRESH_MS); });
      expect(fetchMock).toHaveBeenCalledTimes(n);
    }
    expect(screen.getByTestId("coding-run-proof-pack")).toHaveAttribute("data-state", "complete");
    await act(async () => { await vi.advanceTimersByTimeAsync(PROOF_REFRESH_MS * 4); });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("reads the run's pack when the page holds none (the slim poll carries none)", async () => {
    const fetchMock = vi.fn(async () => json({ run: { id: RUN, status: "completed", proofPack: FULL } }));
    vi.stubGlobal("fetch", fetchMock);
    render(<CodingRunProofPack runId={RUN} />);
    await screen.findByTestId("coding-run-proof-pack");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]).toEqual([`/setup-api/coding-agent/runs?id=${RUN}`, { cache: "no-store" }]);
  });

  it("keeps what it read with the run it read it for: another run's card reads that run's own (CodeRabbit 4992854870)", async () => {
    const OTHER = "run-done0002";
    const none: ProofPackMissing = { complete: false, reason: "the box wrote no proof pack for this run" };
    const fetchMock = vi.fn(async (input: string) => json({ run: { proofPack: input.endsWith(RUN) ? FULL : none } }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<CodingRunProofPack runId={RUN} />);
    await waitFor(() => expect(screen.getByTestId("coding-run-proof-pack")).toHaveAttribute("data-state", "complete"));
    rerender(<CodingRunProofPack runId={OTHER} />);
    expect(screen.queryByTestId("coding-run-proof-pack")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("coding-run-proof-pack")).toHaveAttribute("data-state", "none"));
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([`/setup-api/coding-agent/runs?id=${RUN}`, `/setup-api/coding-agent/runs?id=${OTHER}`]);
  });

  it("keeps the page's complete pack when a later poll carries none, and reads nothing", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => json({ error: "unexpected" }, 404));
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<CodingRunProofPack runId={RUN} pack={FULL} />);
    expect(screen.getByTestId("coding-run-proof-pack")).toHaveAttribute("data-state", "complete");
    rerender(<CodingRunProofPack runId={RUN} />);
    expect(screen.getByTestId("coding-run-proof-pack")).toHaveAttribute("data-state", "complete");
    await act(async () => { await vi.advanceTimersByTimeAsync(PROOF_REFRESH_MS * 2); });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads a pack that is not complete again until the box completes it, then stops", async () => {
    vi.useFakeTimers();
    const pending: ProofPack = { ...SPARSE, complete: false, reason: "the run's chain is still going", custom: { ...SPARSE.custom, status: "missing", reason: "not taken yet: the box takes it once the run's chain is over" } };
    const answers = [pending, FULL];
    const fetchMock = vi.fn(async () => json({ run: { id: RUN, status: "completed", proofPack: answers.shift() ?? FULL } }));
    vi.stubGlobal("fetch", fetchMock);
    render(<CodingRunProofPack runId={RUN} pack={pending} />);
    expect(screen.getByTestId("coding-run-proof-pack")).toHaveAttribute("data-state", "pending");
    expect(screen.getByTestId("coding-run-proof-pack-pending")).toHaveTextContent("the run's chain is still going");
    expect(screen.getByTestId("coding-run-proof-reason-custom")).toHaveTextContent("not taken yet");
    await act(async () => { await vi.advanceTimersByTimeAsync(PROOF_REFRESH_MS); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("coding-run-proof-pack")).toHaveAttribute("data-state", "pending");
    await act(async () => { await vi.advanceTimersByTimeAsync(PROOF_REFRESH_MS); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("coding-run-proof-pack")).toHaveAttribute("data-state", "complete");
    await act(async () => { await vi.advanceTimersByTimeAsync(PROOF_REFRESH_MS * 4); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("a project's proof pack settings card", () => {
  type Stored = { publish: string; screens: boolean; command: string | null; timeoutSec: number };
  function stubSettings(initial: Partial<Stored> = {}) {
    const stored: Stored = { publish: "summary", screens: true, command: null, timeoutSec: 300, ...initial };
    const view = () => ({ projectProofPack: { project: "site", ...stored, publishModes: ["summary", "detailed", "none"], minTimeoutSec: 10, maxTimeoutSec: 900, maxCommandChars: 300 } });
    const posts: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === "/setup-api/coding-agent/settings?project=site&kind=folder") return json(view());
      if (url === "/setup-api/coding-agent/settings" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { projectProofPack: Partial<Stored> & { project: string; kind: string } };
        posts.push(body);
        const { project: _project, kind: _kind, ...change } = body.projectProofPack;
        Object.assign(stored, change);
        return json({ changed: ["projectProofPack"], settings: view() });
      }
      return json({ error: "unexpected" }, 404);
    }));
    return posts;
  }

  async function unfold() {
    const card = screen.getByTestId("coding-project-proof-pack");
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(card.querySelector("summary")!);
    // jsdom does not fire `toggle` on a click: open it the way a browser would.
    (card as HTMLDetailsElement).open = true;
    fireEvent(card, new Event("toggle"));
    await within(card).findByTestId("coding-project-proof-pack-state");
    return card;
  }

  it("reads only when unfolded and shows the defaults: the safe summary, screenshots on, no command, its time limit", async () => {
    stubSettings();
    render(<CodingProjectProofPackCard project="site" kind="folder" />);
    const card = await unfold();
    expect(within(card).getByTestId("coding-project-proof-pack-state")).toHaveTextContent(`${t("codingAgent.projectProof.publishSummary")} · ${t("codingAgent.projectProof.screensOn")}`);
    expect(within(card).getByTestId("coding-project-proof-publish-summary")).toHaveAttribute("aria-pressed", "true");
    expect(within(card).getByTestId("coding-project-proof-screens-on")).toHaveAttribute("aria-pressed", "true");
    expect(within(card).getByTestId("coding-project-proof-command-none")).toHaveTextContent(t("codingAgent.projectProof.noCommand"));
    expect(within(card).getByTestId("coding-project-proof-timeout")).toHaveTextContent("300 s");
    expect(card).toHaveTextContent(t("codingAgent.projectProof.publishHint"));
    // Choices are buttons: no field until Change.
    expect(card.querySelectorAll("input, textarea, select")).toHaveLength(0);
  });

  it("changes what is published and the screenshots with a tap each", async () => {
    const posts = stubSettings();
    render(<CodingProjectProofPackCard project="site" kind="folder" />);
    const card = await unfold();
    fireEvent.click(within(card).getByTestId("coding-project-proof-publish-none"));
    await waitFor(() => expect(within(card).getByTestId("coding-project-proof-publish-none")).toHaveAttribute("aria-pressed", "true"));
    fireEvent.click(within(card).getByTestId("coding-project-proof-screens-off"));
    await waitFor(() => expect(within(card).getByTestId("coding-project-proof-screens-off")).toHaveAttribute("aria-pressed", "true"));
    expect(posts).toEqual([
      { projectProofPack: { project: "site", kind: "folder", publish: "none" } },
      { projectProofPack: { project: "site", kind: "folder", screens: false } },
    ]);
  });

  it("takes the command and its time limit in fields only after Change, and saves what changed", async () => {
    const posts = stubSettings();
    render(<CodingProjectProofPackCard project="site" kind="folder" />);
    const card = await unfold();
    fireEvent.click(within(card).getByTestId("coding-project-proof-command-change"));
    expect(card.querySelectorAll("input")).toHaveLength(2);
    fireEvent.change(within(card).getByTestId("coding-project-proof-command-input"), { target: { value: "  ./prove.sh --quick " } });
    fireEvent.change(within(card).getByTestId("coding-project-proof-timeout-input"), { target: { value: "120" } });
    fireEvent.click(within(card).getByTestId("coding-project-proof-command-save"));
    await within(card).findByTestId("coding-project-proof-command-text");
    expect(posts).toEqual([{ projectProofPack: { project: "site", kind: "folder", command: "./prove.sh --quick", timeoutSec: 120 } }]);
    expect(within(card).getByTestId("coding-project-proof-command-text")).toHaveTextContent("./prove.sh --quick");
    expect(within(card).getByTestId("coding-project-proof-timeout")).toHaveTextContent("120 s");
    expect(card.querySelectorAll("input")).toHaveLength(0);
  });

  it("removes a command, and shows the box's refusal in its own words", async () => {
    const posts = stubSettings({ command: "./prove.sh" });
    render(<CodingProjectProofPackCard project="site" kind="folder" />);
    const card = await unfold();
    fireEvent.click(within(card).getByTestId("coding-project-proof-command-change"));
    fireEvent.click(within(card).getByTestId("coding-project-proof-command-remove"));
    await within(card).findByTestId("coding-project-proof-command-none");
    expect(posts).toEqual([{ projectProofPack: { project: "site", kind: "folder", command: null } }]);

    vi.mocked(fetch).mockResolvedValueOnce(json({ error: "timeoutSec is a whole number of seconds from 10 to 900.", kind: "invalid" }, 400));
    fireEvent.click(within(card).getByTestId("coding-project-proof-command-change"));
    fireEvent.change(within(card).getByTestId("coding-project-proof-timeout-input"), { target: { value: "5" } });
    fireEvent.click(within(card).getByTestId("coding-project-proof-command-save"));
    expect(await within(card).findByTestId("coding-project-proof-pack-error")).toHaveTextContent("from 10 to 900");
  });
});
