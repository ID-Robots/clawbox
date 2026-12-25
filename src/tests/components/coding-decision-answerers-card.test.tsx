import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import CodingDecisionAnswerersCard from "@/components/CodingDecisionAnswerersCard";

// Coding Agent settings → "Who else may answer decisions" (TASK-3892).

vi.mock("@/lib/i18n", () => ({ useT: () => ({ locale: "en", t: (key: string) => translations.en[key] ?? key }) }));

const CREATED = "2026-12-01T10:00:00.000Z";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const sw = (name: string) => screen.getByTestId(`coding-decision-answerer-${name}`);

afterEach(() => { vi.unstubAllGlobals(); });

describe("CodingDecisionAnswerersCard", () => {
  it("lists the box's users with a switch each, says it includes merging, and follows the box's answer", async () => {
    const posts: unknown[] = [];
    let status = 200;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return json({ users: [{ username: "alice", createdAt: CREATED, allowed: false }, { username: "bob", createdAt: CREATED, allowed: false }] });
      posts.push(JSON.parse(String(init.body)));
      return json(status === 200 ? { users: [{ username: "alice", createdAt: CREATED, allowed: true }, { username: "bob", createdAt: CREATED, allowed: false }] } : { code: "store_write_failed" }, status);
    }));
    render(<CodingDecisionAnswerersCard />);
    expect(await screen.findByTestId("coding-decision-answerers")).toHaveTextContent(/includes merging code/);
    expect(sw("alice")).toHaveAttribute("aria-checked", "false");
    fireEvent.click(sw("alice"));
    await waitFor(() => expect(sw("alice")).toHaveAttribute("aria-checked", "true"));
    expect(sw("bob")).toHaveAttribute("aria-checked", "false");
    expect(posts).toEqual([{ username: "alice", createdAt: CREATED, allowed: true }]);

    status = 500;
    fireEvent.click(sw("alice"));
    expect(await screen.findByText(translations.en["codingAgent.decisionAnswerers.failed"])).toBeInTheDocument();
    expect(sw("alice")).toHaveAttribute("aria-checked", "true");
  });

  it("draws nothing on a box with no other users, nor for anyone the route refuses", async () => {
    for (const res of [json({ users: [] }), json({ code: "owner_only" }, 403)]) {
      const fetched = vi.fn(async () => res);
      vi.stubGlobal("fetch", fetched);
      const { container, unmount } = render(<CodingDecisionAnswerersCard />);
      await waitFor(() => expect(fetched).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });

  it.each(["an error page", "no connection"])("says the list could not be read (%s), and Try again reads it", async (how) => {
    let broken = true;
    vi.stubGlobal("fetch", vi.fn(async () => {
      if (!broken) return json({ users: [{ username: "alice", createdAt: CREATED, allowed: true }] });
      if (how === "no connection") throw new TypeError("Failed to fetch");
      return json({ error: "boom" }, 500);
    }));
    render(<CodingDecisionAnswerersCard />);
    expect(await screen.findByTestId("coding-decision-answerers-unread")).toHaveTextContent(translations.en["codingAgent.decisionAnswerers.readFailed"]);
    broken = false;
    fireEvent.click(screen.getByTestId("coding-decision-answerers-retry"));
    await waitFor(() => expect(sw("alice")).toHaveAttribute("aria-checked", "true"));
    expect(screen.queryByTestId("coding-decision-answerers-unread")).toBeNull();
  });
});
