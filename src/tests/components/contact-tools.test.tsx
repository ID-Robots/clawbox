import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import ContactTools from "@/components/settings/pages/ContactTools";

// Settings → a chat app → "Commands and files" (TASK-4226).

const t = (key: string, params?: Record<string, string | number>) => (translations.en[key] ?? key).replace(/\{(\w+)\}/g, (all, name: string) => String(params?.[name] ?? all));
const CONTACTS = [
  { channel: "telegram", id: "1001", name: "Owner Person", tools: "owner" },
  { channel: "telegram", id: "1002", name: "Иван Иванов", tools: "off" },
  { channel: "telegram", id: "1003", tools: "off" },
  { channel: "telegram", id: "1004", tools: "custom" },
  { channel: "whatsapp", id: "359888000002", tools: "off" },
];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const sw = (name: string) => screen.getByRole("switch", { name: `Commands and files for ${name}` });

afterEach(() => { vi.unstubAllGlobals(); });

describe("ContactTools", () => {
  it("gives every contact of this app a switch that is off, and changes one of them", async () => {
    const posts: unknown[] = [];
    let status = 200;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return json({ contacts: CONTACTS });
      posts.push(JSON.parse(String(init.body)));
      return status === 200 ? json({ contacts: CONTACTS.map((one) => (one.id === "1002" ? { ...one, tools: "on" } : one)) }) : json({}, status);
    }));
    render(<ContactTools t={t} channel="telegram" people="1001,1002" />);
    expect(await screen.findByTestId("contact-tools")).toHaveTextContent(/your chats among them/);
    expect(screen.getAllByRole("switch")).toHaveLength(2);
    expect(screen.getByText(translations.en["set.contactTools.owner"])).toBeInTheDocument();
    expect(screen.getByText(translations.en["set.contactTools.custom"])).toBeInTheDocument();
    expect(sw("Иван Иванов")).toHaveAttribute("aria-checked", "false");
    fireEvent.click(sw("Иван Иванов"));
    await waitFor(() => expect(sw("Иван Иванов")).toHaveAttribute("aria-checked", "true"));
    expect(sw("1003")).toHaveAttribute("aria-checked", "false");
    expect(posts).toEqual([{ channel: "telegram", id: "1002", allowed: true }]);

    status = 500;
    fireEvent.click(sw("1003"));
    expect(await screen.findByText(translations.en["set.contactTools.unsaved"])).toBeInTheDocument();
    expect(sw("1003")).toHaveAttribute("aria-checked", "false");
  });

  it("names a person by what the page knows when the box has only an id", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ contacts: [{ channel: "discord", id: "44", tools: "off" }] })));
    render(<ContactTools t={t} channel="discord" people="1" names={{ "44": "Example Person" }} />);
    expect(await screen.findByRole("switch", { name: "Commands and files for Example Person" })).toBeInTheDocument();
    expect(screen.getByText("44")).toBeInTheDocument();
  });

  it("is not there for an app with nobody but the owner, or for somebody who is not the owner", async () => {
    const fetch = vi.fn(async () => json({ contacts: CONTACTS.slice(0, 1) }));
    vi.stubGlobal("fetch", fetch);
    const { rerender } = render(<ContactTools t={t} channel="telegram" people="1001" />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    fetch.mockResolvedValue(json({ code: "owner_only" }, 403));
    rerender(<ContactTools t={t} channel="telegram" people="1001,1002" />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("contact-tools")).toBeNull();
  });

  it("says so when the contacts cannot be read, and tries again", async () => {
    const fetch = vi.fn(async () => json({}, 500));
    vi.stubGlobal("fetch", fetch);
    render(<ContactTools t={t} channel="whatsapp" people="" />);
    expect(await screen.findByTestId("contact-tools-failed")).toHaveTextContent(translations.en["set.contactTools.unread"]);
    fetch.mockResolvedValue(json({ contacts: CONTACTS }));
    fireEvent.click(screen.getByRole("button", { name: translations.en["set.tryAgain"] }));
    expect(await screen.findByRole("switch", { name: "Commands and files for +359888000002" })).toBeInTheDocument();
  });
});
