import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import AdminUsersCard from "@/components/AdminUsersCard";

// Settings → System → Users, "Admin" (TASK-3981).

vi.mock("@/lib/i18n", () => ({ useT: () => ({ locale: "en", t: (key: string) => translations.en[key] ?? key }) }));

const CREATED = "2026-12-01T10:00:00.000Z";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const sw = (name: string) => screen.getByTestId(`admin-user-${name}`);

afterEach(() => { vi.unstubAllGlobals(); });

describe("AdminUsersCard", () => {
  it("a switch per user, off by default, that follows the box's answer; a failed save changes nothing on screen", async () => {
    const posts: unknown[] = [];
    let status = 200;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return json({ users: [{ username: "alice", createdAt: CREATED, admin: false }] });
      posts.push(JSON.parse(String(init.body)));
      return json(status === 200 ? { users: [{ username: "alice", createdAt: CREATED, admin: true }] } : { code: "store_write_failed" }, status);
    }));
    render(<AdminUsersCard roster="a" />);
    expect(await screen.findByTestId("admin-users")).toHaveTextContent(translations.en["users.admin.hint"]);
    expect(sw("alice")).toHaveAttribute("aria-checked", "false");
    fireEvent.click(sw("alice"));
    await waitFor(() => expect(sw("alice")).toHaveAttribute("aria-checked", "true"));
    expect(posts).toEqual([{ username: "alice", createdAt: CREATED, admin: true }]);

    status = 500;
    fireEvent.click(sw("alice"));
    expect(await screen.findByText(translations.en["users.shareOpenclaw.failed"])).toBeInTheDocument();
    expect(sw("alice")).toHaveAttribute("aria-checked", "true");
  });

  it("draws nothing for an empty list or a refusal, and reads the list again when the roster changes", async () => {
    let answer = json({ code: "owner_only" }, 403);
    const fetched = vi.fn(async () => answer);
    vi.stubGlobal("fetch", fetched);
    const { container, rerender } = render(<AdminUsersCard roster="a" />);
    await waitFor(() => expect(fetched).toHaveBeenCalledTimes(1));
    answer = json({ users: [] });
    rerender(<AdminUsersCard roster="b" />);
    await waitFor(() => expect(fetched).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(container).toBeEmptyDOMElement();
    answer = json({ users: [{ username: "bob", createdAt: CREATED, admin: false }] });
    rerender(<AdminUsersCard roster="c" />);
    expect(await screen.findByTestId("admin-user-bob")).toBeInTheDocument();
  });

  it("a list asked for before a save and answered after it does not undo the switch; the list is read again", async () => {
    let saved = false;
    let reads = 0;
    let late: (res: Response) => void = () => {};
    const list = () => json({ users: [{ username: "alice", createdAt: CREATED, admin: saved }] });
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") saved = true;
      else if (++reads === 2) return new Promise<Response>((resolve) => { late = resolve; });
      return list();
    }));
    const { rerender } = render(<AdminUsersCard roster="a" />);
    await screen.findByTestId("admin-user-alice");
    const old = list();
    rerender(<AdminUsersCard roster="b" />);
    await waitFor(() => expect(reads).toBe(2));
    fireEvent.click(sw("alice"));
    await waitFor(() => expect(sw("alice")).toHaveAttribute("aria-checked", "true"));
    late(old);
    await waitFor(() => expect(reads).toBe(3));
    expect(sw("alice")).toHaveAttribute("aria-checked", "true");
  });

  it("a save answered after the list grew keeps the new user's switch", async () => {
    const alice = (admin: boolean) => ({ username: "alice", createdAt: CREATED, admin });
    const bob = { username: "bob", createdAt: CREATED, admin: false };
    let lists = [alice(false)];
    let answer: (res: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => (
      init?.method === "POST" ? new Promise<Response>((resolve) => { answer = resolve; }) : json({ users: lists }))));
    const { rerender } = render(<AdminUsersCard roster="a" />);
    fireEvent.click(await screen.findByTestId("admin-user-alice"));
    lists = [alice(false), bob];
    rerender(<AdminUsersCard roster="b" />);
    expect(await screen.findByTestId("admin-user-bob")).toBeInTheDocument();
    answer(json({ users: [alice(true)] }));
    await waitFor(() => expect(sw("alice")).toHaveAttribute("aria-checked", "true"));
    expect(sw("bob")).toBeInTheDocument();
  });

  it("says the list could not be read, and Try again reads it", async () => {
    let broken = true;
    vi.stubGlobal("fetch", vi.fn(async () => (broken ? json({ error: "boom" }, 500) : json({ users: [{ username: "alice", createdAt: CREATED, admin: true }] }))));
    render(<AdminUsersCard roster="a" />);
    expect(await screen.findByTestId("admin-users-unread")).toBeInTheDocument();
    broken = false;
    fireEvent.click(screen.getByTestId("admin-users-retry"));
    await waitFor(() => expect(sw("alice")).toHaveAttribute("aria-checked", "true"));
    expect(screen.queryByTestId("admin-users-unread")).toBeNull();
  });
});
