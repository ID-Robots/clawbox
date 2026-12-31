/**
 * The first page's third tab (TASK-4158): the pull requests of all projects.
 * What is in the list is held in routes/coding-agent/prs.test.ts; here it is
 * what the page draws of it, and where a line leads.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import CodingAgentApp from "@/components/CodingAgentApp";
import { PRS_POLL_MS } from "@/components/coding/PullRequests";

const t = (key: string, params?: Record<string, string | number>) => {
  let str = translations.en[key] ?? key;
  if (params) for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{${k}}`, String(v));
  return str;
};
vi.mock("@/lib/i18n", () => ({ useT: () => ({ locale: "en", t }) }));
vi.mock("@/components/TerminalApp", () => ({ default: () => null }));
vi.mock("@/components/VNCApp", () => ({ default: () => null }));

type Json = Record<string, unknown>;
const HOUR = 3600_000;
const row = (number: number, standing: string | null, more: Json = {}) => ({
  repo: "acme/shop", number, title: `Change ${number}`, url: `https://github.com/acme/shop/pull/${number}`, at: Date.now() - number * HOUR, standing, ...more,
});
const LIST = { signedOut: false, repos: 1, open: [] as Json[], merged: [] as Json[], unread: [] as Json[], cut: [] as string[] };

/** The box; `prs` is asked anew for every read of the list, null for a box that does not answer. */
function stubBox(prs: () => Json | null) {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const reads = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
    const path = new URL(input.toString(), "http://box").pathname.replace("/setup-api/coding-agent/", "");
    if (path === "prs") { reads(); const list = prs(); return list ? json(list) : json({}, 500); }
    if (path === "status") return json({ enabled: true, ready: true, readiness: { ready: true, wrapperInstalled: true, claudeInstalled: true, clawaiConnected: true, problems: [] }, running: 0, setupComplete: true, defaultDirectory: "/srv/projects", effortLevels: ["low", "high"], effort: "high" });
    if (path === "runs") return json({ runs: [] });
    if (path === "team") return json({ teams: [] });
    if (path === "projects") return json({ directory: "/srv/projects", projects: [] });
    if (path === "decisions") return json({ decisions: [] });
    if (path === "git") return json({ installed: true, connected: false });
    return json({});
  }));
  return reads;
}
async function openTab() {
  render(<CodingAgentApp />);
  fireEvent.click(await screen.findByTestId("coding-tab-prs"));
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("the pull requests tab", () => {
  it("is the third, and asks GitHub nothing until it is opened", async () => {
    const reads = stubBox(() => LIST);
    render(<CodingAgentApp />);
    await screen.findByTestId("coding-tab-prs");
    expect(screen.getAllByRole("tab").map((x) => x.textContent)).toEqual(["Running now", "Projects", "Pull requests"]);
    expect(reads).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("coding-tab-prs"));
    expect(await screen.findByTestId("coding-prs-none")).toHaveTextContent("No open pull requests");
    expect(screen.getByRole("heading", { name: "Pull requests" })).toBeInTheDocument();
  });

  it("says of each what it is, where it is, how it stands and when it changed, and the whole line leads to it", async () => {
    stubBox(() => ({ ...LIST, open: [row(2, "ready"), row(3, "draft"), row(4, "running"), row(5, "failed"), row(6, "asked")] }));
    await openTab();
    const lines = await screen.findAllByTestId("coding-pr");
    expect(lines.map((l) => within(l).getByText(/^(Draft|Checks running|Checks failed|Changes asked|Ready)$/).textContent)).toEqual(["Ready", "Draft", "Checks running", "Checks failed", "Changes asked"]);
    expect(lines[0]).toHaveTextContent(/Change 2.*acme\/shop #2.*Changed 2/);
    for (const line of lines) {
      expect(line.tagName).toBe("A");
      expect(line).toHaveAttribute("target", "_blank");
      expect(line.getAttribute("rel")?.split(" ")).toContain("noreferrer");
    }
    expect(lines[0]).toHaveAttribute("href", "https://github.com/acme/shop/pull/2");
    // To read here, to work on there.
    expect(within(screen.getByTestId("coding-prs")).queryAllByRole("button")).toHaveLength(0);
  });

  it.each(["http://github.com/acme/shop/pull/2", "https://github.com.evil.example/acme/shop/pull/2", "javascript:alert(1)"])("links to no other address: %s", async (url) => {
    stubBox(() => ({ ...LIST, open: [row(2, "ready", { url })] }));
    await openTab();
    const line = await screen.findByTestId("coding-pr");
    expect(line.tagName).toBe("DIV");
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("keeps the merged ones shut below, and shows a long list a page at a time", async () => {
    stubBox(() => ({ ...LIST, merged: Array.from({ length: 25 }, (_, i) => row(i + 1, null)) }));
    await openTab();
    const fold = await screen.findByTestId("coding-prs-merged-open");
    expect(fold).toHaveTextContent("Merged in the last 7 days (25)");
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryAllByTestId("coding-pr")).toHaveLength(0);
    fireEvent.click(fold);
    expect(screen.getAllByTestId("coding-pr")).toHaveLength(20);
    expect(screen.getAllByTestId("coding-pr")[1]).toHaveTextContent(/Merged 2/);
    fireEvent.click(screen.getByTestId("coding-prs-merged-list-more"));
    expect(screen.getAllByTestId("coding-pr")).toHaveLength(25);
  });

  it("names what could not be read beside what could, and then never says there are none", async () => {
    const unread = [{ name: "globex/a", why: "rate" }, { name: "globex/b", why: "noAnswer" }, { name: "globex/c", why: "refused" }];
    let open: Json[] = [row(2, "ready")];
    stubBox(() => ({ ...LIST, repos: 4, open, unread, cut: ["acme/shop"] }));
    await openTab();
    expect(await screen.findAllByTestId("coding-pr")).toHaveLength(1);
    expect(screen.getByTestId("coding-prs-unread-rate")).toHaveTextContent("globex/a");
    expect(screen.getByTestId("coding-prs-unread-noAnswer")).toHaveTextContent("globex/b");
    expect(screen.getByTestId("coding-prs-unread-refused")).toHaveTextContent("globex/c");
    expect(screen.getByTestId("coding-prs-cut")).toHaveTextContent("acme/shop");
    open = [];
    fireEvent.click(screen.getByTestId("coding-prs-again"));
    await waitFor(() => expect(screen.queryAllByTestId("coding-pr")).toHaveLength(0));
    expect(screen.queryByTestId("coding-prs-none")).toBeNull();
  });

  it("says that nobody is signed in, and leads to the GitHub settings", async () => {
    stubBox(() => ({ ...LIST, signedOut: true }));
    await openTab();
    expect(await screen.findByTestId("coding-prs-signed-out")).toHaveTextContent("Not signed in to GitHub");
    expect(screen.queryByTestId("coding-prs-none")).toBeNull();
    fireEvent.click(screen.getByTestId("coding-prs-settings"));
    expect(await screen.findByTestId("coding-agent-embedded-settings")).toBeInTheDocument();
  });

  it("says that the box did not answer, asks again on a press, and keeps the old list under a later failure", async () => {
    let list: Json | null = null;
    stubBox(() => list);
    await openTab();
    expect(await screen.findByTestId("coding-prs-unread")).toBeInTheDocument();
    expect(screen.queryByTestId("coding-prs-none")).toBeNull();
    list = { ...LIST, open: [row(2, "ready")] };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    fireEvent.click(screen.getByTestId("coding-prs-again"));
    expect(await screen.findByTestId("coding-pr")).toBeInTheDocument();
    // The tab opened anew, so that its clock is the played one.
    fireEvent.click(screen.getByTestId("coding-tab-now"));
    fireEvent.click(screen.getByTestId("coding-tab-prs"));
    await screen.findByTestId("coding-pr");
    list = null;
    await act(async () => { vi.advanceTimersByTime(PRS_POLL_MS); });
    expect(await screen.findByTestId("coding-prs-stale")).toBeInTheDocument();
    expect(screen.getByTestId("coding-pr")).toBeInTheDocument();
  });
});
