import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import userEvent from "@testing-library/user-event";
import { StrictMode, type ReactNode } from "react";
import AgentRolesSection, { AGENT_ROLES_CHANGED_EVENT } from "@/components/AgentRolesSection";
import AppStore from "@/components/AppStore";
import HermesSkillsStore from "@/components/HermesSkillsStore";
import { OPEN_AGENT_ROLE_CHAT_EVENT, type AgentRoleListing, type OpenAgentRoleChatDetail } from "@/lib/agent-roles";
import { translations } from "@/lib/translations";

// The copy asserted below is the real English table's.
vi.mock("@/lib/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/i18n")>();
  return {
    ...actual,
    useT: () => ({
      locale: "en" as const,
      localeResolved: true,
      setLocale: () => {},
      t: (key: string, params?: Record<string, string | number>) => {
        let str = translations.en[key] ?? key;
        for (const [k, v] of Object.entries(params ?? {})) str = str.replaceAll(`{${k}}`, String(v));
        return str;
      },
    }),
    I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  };
});

/**
 * The store's "Agent roles" section (TASK-3711), inside BOTH stores: the
 * OpenClaw App Store (a tab beside Installed) and the Hermes Skills store (a
 * third tab) — the Hermes edition has no App Store window. The box behind it
 * is a fake of the three routes in src/lib/agent-roles.ts.
 */

const SUPPORT: AgentRoleListing = {
  id: "customer-support",
  version: 1,
  name: "Customer support",
  tagline: "Answers your customers by e-mail.",
  description: "Reads the support inbox.\nDrafts the replies for you to approve.",
  icon: "support_agent",
  persona: { name: "Sam", instructions: "You are Sam, a calm support agent." },
  skills: [
    { openclaw: "himalaya", hermes: "himalaya", why: "reads and drafts e-mail" },
    { openclaw: "summarize", why: "sums up long threads", optional: true },
  ],
  connections: [
    { id: "email", why: "to read the support inbox" },
    { id: "shopify", why: "to look up orders" },
  ],
  firstTask: "Read the last five support e-mails and draft a reply to each.",
  agentId: "clawbox-role-customer-support",
  installed: false,
  needs: {
    skills: [
      { name: "himalaya", why: "reads and drafts e-mail", present: false, optional: false },
      { name: "summarize", why: "sums up long threads", present: true, optional: true },
    ],
    connections: [
      { id: "email", why: "to read the support inbox", connected: true },
      { id: "shopify", why: "to look up orders", connected: false },
    ],
  },
};

const RESEARCH: AgentRoleListing = {
  id: "research",
  version: 1,
  name: "Research",
  tagline: "Finds and sums up what you need to know.",
  description: "Searches, reads and reports back with sources.",
  icon: "travel_explore",
  persona: { name: "Rhea", instructions: "You are Rhea." },
  skills: [],
  connections: [],
  firstTask: "Find three recent reviews of the Jetson Orin Nano and sum them up.",
  agentId: "clawbox-role-research",
  installed: true,
  needs: { skills: [], connections: [] },
};

type Reply = { ok: boolean; status: number; json: () => Promise<unknown> };
const reply = (status: number, body: unknown): Reply => ({ ok: status >= 200 && status < 300, status, json: async () => body });

let roles: AgentRoleListing[];
let listReads: number;
let posts: Array<{ url: string; body: unknown }>;
/** What the next install/uninstall answers; null = the ordinary success. */
let actionReply: ((kind: "install" | "uninstall", id: string) => Promise<Reply> | Reply | null) | null;

function installBox() {
  roles = [structuredClone(SUPPORT), structuredClone(RESEARCH)];
  listReads = 0;
  posts = [];
  actionReply = null;
  vi.stubGlobal("IntersectionObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/setup-api/agent-roles") {
      listReads += 1;
      return reply(200, { runtime: "openclaw", roles: structuredClone(roles) });
    }
    const action = /^\/setup-api\/agent-roles\/(install|uninstall)$/.exec(url);
    if (action && init?.method === "POST") {
      const kind = action[1] as "install" | "uninstall";
      const body = JSON.parse(String(init.body)) as { id: string };
      posts.push({ url, body });
      const custom = actionReply?.(kind, body.id);
      if (custom) return custom;
      roles = roles.map((r) => (r.id === body.id ? { ...r, installed: kind === "install" } : r));
      return kind === "install"
        ? reply(200, { ok: true, id: body.id, agentId: `clawbox-role-${body.id}`, needs: { skills: [], connections: [] } })
        : reply(200, { ok: true, id: body.id, removed: true });
    }
    if (url.startsWith("/setup-api/apps/store")) return reply(200, { total: 0, categories: [], apps: [] });
    if (url.includes("/skills/installed")) return reply(200, { skills: [], counts: { total: 0 }, categories: [] });
    return reply(200, {});
  }));
}

const HOSTS = [
  {
    name: "the App Store (OpenClaw)",
    open: async () => {
      render(<AppStore installedAppIds={[]} onInstall={vi.fn()} onUninstall={vi.fn()} />);
      fireEvent.click(await screen.findByTestId("app-store-nav-AgentRoles"));
    },
  },
  {
    name: "the Skills store (Hermes)",
    open: async () => {
      render(<HermesSkillsStore />);
      fireEvent.click(await screen.findByTestId("hermes-skills-store-nav-roles"));
    },
  },
];

async function section() {
  const el = await screen.findByTestId("agent-roles-section");
  await within(el).findByTestId("agent-role-card-research");
  return el;
}

beforeEach(() => {
  installBox();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(HOSTS)("Agent roles in $name", ({ open }) => {
  it("lists every role with its icon, name and tagline, the installed ones first under Installed agents", async () => {
    await open();
    const el = await section();
    const installedGroup = within(el).getByTestId("agent-roles-installed");
    const availableGroup = within(el).getByTestId("agent-roles-available");
    expect(within(installedGroup).getByText("Installed agents")).toBeInTheDocument();
    expect(within(availableGroup).getByText("Available roles")).toBeInTheDocument();

    const research = within(installedGroup).getByTestId("agent-role-card-research");
    const support = within(availableGroup).getByTestId("agent-role-card-customer-support");
    // Installed first.
    expect(research.compareDocumentPosition(support) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(research).getByText("Installed")).toBeInTheDocument();
    expect(within(support).queryByText("Installed")).toBeNull();
    expect(within(support).getByText("Customer support")).toBeInTheDocument();
    expect(within(support).getByText("Answers your customers by e-mail.")).toBeInTheDocument();
    expect(within(support).getByText("support_agent")).toBeInTheDocument();
    // An installed role is chatted with; the others are installed from the card.
    expect(within(research).getByTestId("agent-role-chat-research")).toBeInTheDocument();
    expect(within(support).getByTestId("agent-role-install-customer-support")).toBeInTheDocument();
  });

  it("offers no Chat for a role whose removal was cut short, on its card and in its detail; Update and Uninstall stay", async () => {
    roles = roles.map((r) => (r.id === RESEARCH.id ? { ...r, removing: true } : r));
    await open();
    const el = await section();
    const card = within(el).getByTestId("agent-role-card-research");
    expect(within(card).queryByTestId("agent-role-chat-research")).toBeNull();
    expect(within(card).getByTestId("agent-role-update-research")).toBeEnabled();
    fireEvent.click(card);
    const detail = await screen.findByTestId("agent-role-detail-research");
    expect(within(detail).queryByTestId("agent-role-chat-research")).toBeNull();
    expect(within(detail).getByTestId("agent-role-update-research")).toBeEnabled();
    expect(within(detail).getByTestId("agent-role-uninstall-research")).toBeEnabled();
  });

  it("installs a role in one click: busy while the box works, then the box's own list, with Chat", async () => {
    let release!: () => void;
    actionReply = (kind) => kind === "install"
      ? new Promise<Reply>((resolve) => {
        release = () => {
          roles = roles.map((r) => (r.id === SUPPORT.id ? { ...r, installed: true } : r));
          resolve(reply(200, { ok: true, id: SUPPORT.id, agentId: SUPPORT.agentId, needs: SUPPORT.needs }));
        };
      })
      : null;
    await open();
    const el = await section();
    const readsBefore = listReads;
    const button = within(el).getByTestId("agent-role-install-customer-support");
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    expect(button).toHaveTextContent("Installing…");
    expect(posts).toEqual([{ url: "/setup-api/agent-roles/install", body: { id: "customer-support" } }]);
    // The card did not open its detail: the button keeps its click to itself.
    expect(within(el).queryByTestId("agent-role-detail-customer-support")).toBeNull();

    await act(async () => { release(); });
    const installedGroup = await within(el).findByTestId("agent-roles-installed");
    await waitFor(() => expect(within(installedGroup).getByTestId("agent-role-card-customer-support")).toBeInTheDocument());
    expect(listReads).toBeGreaterThan(readsBefore);
    expect(within(el).getByTestId("agent-role-chat-customer-support")).toBeInTheDocument();
    expect(within(el).queryByTestId("agent-role-install-customer-support")).toBeNull();
  });

  it("shows the route's own error when an install fails, and the role stays uninstalled", async () => {
    actionReply = () => reply(409, {
      ok: false,
      code: "profile_conflict",
      error: "A Hermes profile with that name exists that ClawBox did not make.",
      retryable: false,
    });
    await open();
    const el = await section();
    fireEvent.click(within(el).getByTestId("agent-role-install-customer-support"));
    const alert = await within(el).findByTestId("agent-role-error-customer-support");
    expect(alert).toHaveTextContent("A Hermes profile with that name exists that ClawBox did not make.");
    expect(alert).toHaveAttribute("role", "alert");
    const button = within(el).getByTestId("agent-role-install-customer-support");
    expect(button).not.toBeDisabled();
    expect(button).toHaveTextContent("Install");
  });

  it("opens the detail: description, persona, each skill and connection with what is present and what it needs, and the first task", async () => {
    await open();
    const el = await section();
    fireEvent.click(within(el).getByTestId("agent-role-card-customer-support"));
    const detail = await within(el).findByTestId("agent-role-detail-customer-support");
    expect(within(detail).getByRole("heading", { name: "Customer support" })).toHaveFocus();
    expect(within(detail).getByText(/Reads the support inbox\./)).toBeInTheDocument();
    expect(within(detail).getByText("Introduces itself as Sam.")).toBeInTheDocument();

    // Missing: said as a need, never as something the box has.
    const himalaya = within(detail).getByTestId("agent-role-skill-customer-support-himalaya");
    expect(himalaya).toHaveTextContent("Needs himalaya");
    expect(himalaya).toHaveTextContent("reads and drafts e-mail");
    const shopify = within(detail).getByTestId("agent-role-connection-customer-support-shopify");
    expect(shopify).toHaveTextContent("Needs Shopify");
    expect(shopify).toHaveTextContent("to look up orders");
    // Present: named as present, no "Needs".
    const summarize = within(detail).getByTestId("agent-role-skill-customer-support-summarize");
    expect(summarize).toHaveTextContent("summarize");
    expect(summarize).toHaveTextContent("on this box");
    expect(summarize).toHaveTextContent("optional");
    expect(summarize).not.toHaveTextContent("Needs");
    const email = within(detail).getByTestId("agent-role-connection-customer-support-email");
    expect(email).toHaveTextContent("Email");
    expect(email).toHaveTextContent("connected");
    expect(email).not.toHaveTextContent("Needs");

    expect(within(detail).getByTestId("agent-role-first-task-customer-support"))
      .toHaveTextContent("Read the last five support e-mails and draft a reply to each.");
    expect(within(detail).getByTestId("agent-role-install-customer-support")).toBeInTheDocument();
  });

  it("opens the detail from the keyboard with Enter or Space, and Back hands focus to the card again", async () => {
    const user = userEvent.setup();
    await open();
    const el = await section();
    const opener = () => el.querySelector<HTMLElement>('[data-role-open="research"]')!;

    opener().focus();
    await user.keyboard("{Enter}");
    let detail = await within(el).findByTestId("agent-role-detail-research");
    expect(within(detail).getByRole("heading", { name: "Research" })).toHaveFocus();
    await user.click(within(detail).getByRole("button", { name: /All agent roles/ }));
    await waitFor(() => expect(opener()).toHaveFocus());

    await user.keyboard(" ");
    detail = await within(el).findByTestId("agent-role-detail-research");
    expect(within(detail).getByText("This role needs no extra skills.")).toBeInTheDocument();
    expect(within(detail).getByText("This role works without any connection.")).toBeInTheDocument();
  });

  it("uninstalls only after a confirm, then reads the list again", async () => {
    await open();
    const el = await section();
    fireEvent.click(within(el).getByTestId("agent-role-card-research"));
    const detail = await within(el).findByTestId("agent-role-detail-research");

    fireEvent.click(within(detail).getByTestId("agent-role-uninstall-research"));
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Uninstall Research?")).toBeInTheDocument();
    // Cancel: nothing reaches the box.
    fireEvent.click(within(dialog).getAllByRole("button")[0]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posts).toEqual([]);

    fireEvent.click(within(detail).getByTestId("agent-role-uninstall-research"));
    dialog = await screen.findByRole("dialog");
    const readsBefore = listReads;
    fireEvent.click(within(dialog).getByRole("button", { name: "Uninstall" }));
    await waitFor(() => expect(posts).toEqual([{ url: "/setup-api/agent-roles/uninstall", body: { id: "research", runtime: "openclaw" } }]));
    // The box's answer: no longer installed, so the detail offers Install again.
    expect(await within(el).findByTestId("agent-role-install-research")).toBeInTheDocument();
    expect(within(el).queryByTestId("agent-role-uninstall-research")).toBeNull();
    expect(listReads).toBeGreaterThan(readsBefore);
  });

  it("updates an installed role from its detail: the same install again, so a skill or connection added since reaches it", async () => {
    await open();
    const el = await section();
    fireEvent.click(within(el).getByTestId("agent-role-card-research"));
    const detail = await within(el).findByTestId("agent-role-detail-research");
    const readsBefore = listReads;
    const update = within(detail).getByTestId("agent-role-update-research");
    expect(update).toHaveTextContent("Update");
    fireEvent.click(update);
    await waitFor(() => expect(posts).toEqual([{ url: "/setup-api/agent-roles/install", body: { id: "research" } }]));
    await waitFor(() => expect(within(el).getByTestId("agent-role-update-research")).not.toBeDisabled());
    expect(listReads).toBeGreaterThan(readsBefore);
    // Still installed: Chat and Uninstall stay.
    expect(within(el).getByTestId("agent-role-chat-research")).toBeInTheDocument();
    expect(within(el).getByTestId("agent-role-uninstall-research")).toBeInTheDocument();
  });

  it("says before the click that the role's files are kept, where, and that its chats are not; then names the folder", async () => {
    actionReply = (kind, id) => {
      if (kind !== "uninstall") return null;
      roles = roles.map((r) => (r.id === id ? { ...r, installed: false } : r));
      return reply(200, { ok: true, id, removed: true, kept: "Documents/Agent roles/Research 2026-12-23" });
    };
    await open();
    const el = await section();
    fireEvent.click(within(el).getByTestId("agent-role-card-research"));
    fireEvent.click(await within(el).findByRole("button", { name: "Uninstall" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("moved to “Documents/Agent roles” in the Files app first");
    expect(dialog).toHaveTextContent("Your chats with it are not kept");
    fireEvent.click(within(dialog).getByRole("button", { name: "Uninstall" }));
    expect(await within(el).findByTestId("agent-role-kept-research")).toHaveTextContent("The files Research made for you are in “Documents/Agent roles/Research 2026-12-23” in the Files app.");
    // The next action's answer replaces it.
    fireEvent.click(within(el).getByTestId("agent-role-install-research"));
    await waitFor(() => expect(within(el).queryByTestId("agent-role-kept-research")).toBeNull());
  });

  it("names the files that would be deleted for what is in them: Cancel changes nothing, a confirm sends exactly those, a changed list asks again", async () => {
    const lists = [["notes/meeting.md", "scripts/import.py"], ["notes/meeting.md", "scripts/import.py"], ["notes/late.md"]];
    actionReply = (kind) => {
      const files = kind === "uninstall" ? lists.shift() : undefined;
      return files ? reply(409, { ok: false, code: "files_to_confirm", error: "Confirm these files to go on.", retryable: false, files }) : null;
    };
    await open();
    const el = await section();
    fireEvent.click(within(el).getByTestId("agent-role-card-research"));
    const ask = async () => {
      fireEvent.click(await within(el).findByTestId("agent-role-uninstall-research"));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Uninstall" }));
      return screen.findByTestId("agent-role-delete-files-research");
    };
    const named = (list: HTMLElement) => within(list).getAllByRole("listitem").map((item) => item.textContent);

    expect(named(await ask())).toEqual(["notes/meeting.md", "scripts/import.py"]);
    expect(screen.getByRole("dialog")).toHaveTextContent("Uninstalling deletes them:");
    expect(within(el).queryByTestId("agent-role-error-research")).toBeNull();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posts.map((p) => p.body)).toEqual([{ id: "research", runtime: "openclaw" }]);
    expect(within(el).getByTestId("agent-role-uninstall-research")).not.toBeDisabled();

    posts = [];
    await ask();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete and uninstall" }));
    await waitFor(() => expect(named(screen.getByTestId("agent-role-delete-files-research"))).toEqual(["notes/late.md"]));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete and uninstall" }));
    expect(await within(el).findByTestId("agent-role-install-research")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(posts.map((p) => p.body)).toEqual([
      { id: "research", runtime: "openclaw" },
      { id: "research", runtime: "openclaw", deleteFiles: ["notes/meeting.md", "scripts/import.py"] },
      { id: "research", runtime: "openclaw", deleteFiles: ["notes/late.md"] },
    ]);
  });

  it("a confirmation names the install and runtime its dialog was shown for; one the box refuses is said, and the next is asked anew", async () => {
    roles = roles.map((r) => (r.id === "research" ? { ...r, install: 1000 } : r));
    const answers = [
      { code: "files_to_confirm", error: "Confirm.", files: ["notes/meeting.md"] },
      { code: "role_changed", error: "The role was installed again, so nothing was removed." },
    ];
    actionReply = (kind) => {
      const answer = kind === "uninstall" ? answers.shift() : undefined;
      // Installed again on another device while the dialog was open.
      if (answer) roles = roles.map((r) => (r.id === "research" ? { ...r, install: 2000 } : r));
      return answer ? reply(409, { ok: false, retryable: false, ...answer }) : null;
    };
    await open();
    const el = await section();
    fireEvent.click(within(el).getByTestId("agent-role-card-research"));
    const uninstall = async () => {
      fireEvent.click(await within(el).findByTestId("agent-role-uninstall-research"));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Uninstall" }));
    };
    await uninstall();
    fireEvent.click(await screen.findByRole("button", { name: "Delete and uninstall" }));
    expect(await within(el).findByTestId("agent-role-error-research")).toHaveTextContent("installed again");
    expect(screen.queryByRole("dialog")).toBeNull();
    await uninstall();
    expect(await within(el).findByTestId("agent-role-install-research")).toBeInTheDocument();
    expect(posts.map((p) => p.body)).toEqual([
      { id: "research", runtime: "openclaw", install: 1000 },
      { id: "research", runtime: "openclaw", deleteFiles: ["notes/meeting.md"], install: 1000 },
      { id: "research", runtime: "openclaw", install: 2000 },
    ]);
  });

  it("asks again without a list when none of the confirmed files is left", async () => {
    const lists = [["notes/meeting.md"], []];
    actionReply = (kind) => {
      const files = kind === "uninstall" ? lists.shift() : undefined;
      return files ? reply(409, { ok: false, code: "files_to_confirm", error: "Confirm.", retryable: false, files }) : null;
    };
    await open();
    const el = await section();
    fireEvent.click(within(el).getByTestId("agent-role-card-research"));
    fireEvent.click(await within(el).findByTestId("agent-role-uninstall-research"));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Uninstall" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete and uninstall" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Uninstall" }));
    expect(await within(el).findByTestId("agent-role-install-research")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(el).queryByTestId("agent-role-error-research")).toBeNull();
    expect(posts.map((p) => p.body)).toEqual([{ id: "research", runtime: "openclaw" }, { id: "research", runtime: "openclaw", deleteFiles: ["notes/meeting.md"] }, { id: "research", runtime: "openclaw" }]);
  });

  it("keeps the dialog that is open when another role's uninstall is refused too; that one asks after it", async () => {
    roles = roles.map((r) => ({ ...r, installed: true }));
    const answers: Record<string, (r: Reply) => void> = {};
    actionReply = (_kind, id) => new Promise<Reply>((resolve) => { answers[id] = resolve; });
    const refuse = (id: string) => answers[id](reply(409, { ok: false, code: "files_to_confirm", error: "Confirm.", retryable: false, files: [`${id}.md`] }));
    await open();
    const el = await section();
    // The last of the list first.
    const ids = roles.map((r) => r.id).reverse();
    for (const id of ids) {
      fireEvent.click(await within(el).findByTestId(`agent-role-card-${id}`));
      fireEvent.click(await within(el).findByTestId(`agent-role-uninstall-${id}`));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Uninstall" }));
      await waitFor(() => expect(answers[id]).toBeDefined());
      fireEvent.click(within(el).getByRole("button", { name: /All agent roles/ }));
    }
    refuse(ids[0]);
    await screen.findByTestId(`agent-role-delete-files-${ids[0]}`);
    const readsBefore = listReads;
    refuse(ids[1]);
    await waitFor(() => expect(listReads).toBeGreaterThan(readsBefore));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId(`agent-role-delete-files-${ids[0]}`)).toHaveTextContent(`${ids[0]}.md`);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByTestId(`agent-role-delete-files-${ids[1]}`)).toHaveTextContent(`${ids[1]}.md`);
  });

  it("shows the route's error when an uninstall fails", async () => {
    actionReply = (kind) => kind === "uninstall"
      ? reply(500, { ok: false, code: "uninstall_failed", error: "The agent could not be removed. Try again.", retryable: true })
      : null;
    await open();
    const el = await section();
    fireEvent.click(within(el).getByTestId("agent-role-card-research"));
    const detail = await within(el).findByTestId("agent-role-detail-research");
    fireEvent.click(within(detail).getByTestId("agent-role-uninstall-research"));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Uninstall" }));
    expect(await within(el).findByTestId("agent-role-error-research")).toHaveTextContent("The agent could not be removed. Try again.");
    expect(within(el).getByTestId("agent-role-uninstall-research")).not.toBeDisabled();
  });

  it("Chat with dispatches the role chat event the desktop opens the chat on", async () => {
    const seen: OpenAgentRoleChatDetail[] = [];
    const take = (e: Event) => {
      seen.push((e as CustomEvent<OpenAgentRoleChatDetail>).detail);
      e.preventDefault();
    };
    window.addEventListener(OPEN_AGENT_ROLE_CHAT_EVENT, take);
    try {
      await open();
      const el = await section();
      fireEvent.click(within(el).getByTestId("agent-role-chat-research"));
      expect(seen).toEqual([{
        agentId: "clawbox-role-research",
        roleId: "research",
        name: "Research",
        firstTask: "Find three recent reviews of the Jetson Orin Nano and sum them up.",
      }]);
      // The click was the button's: the card did not open its detail.
      expect(within(el).queryByTestId("agent-role-detail-research")).toBeNull();

      // From the detail too, by its full name.
      fireEvent.click(within(el).getByTestId("agent-role-card-research"));
      const detail = await within(el).findByTestId("agent-role-detail-research");
      const chat = within(detail).getByTestId("agent-role-chat-research");
      expect(chat).toHaveTextContent("Chat with Research");
      fireEvent.click(chat);
      expect(seen).toHaveLength(2);
      expect(within(el).queryByText(/Open the chat on the ClawBox desktop/)).toBeNull();
    } finally {
      window.removeEventListener(OPEN_AGENT_ROLE_CHAT_EVENT, take);
    }
  });

  it("says where to chat when no chat on the page takes the event", async () => {
    await open();
    const el = await section();
    fireEvent.click(within(el).getByTestId("agent-role-chat-research"));
    expect(await within(el).findByText("Open the chat on the ClawBox desktop (clawbox.local) to talk to Research."))
      .toBeInTheDocument();
  });
});

describe("Agent roles when the box cannot list them", () => {
  it("says so with the route's error and retries", async () => {
    let fail = true;
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (
      String(input) === "/setup-api/agent-roles" && fail
        ? reply(503, { ok: false, code: "runtime_unavailable", error: "The assistant is not running yet.", retryable: true })
        : base(input, init)
    )));
    render(<AppStore installedAppIds={[]} onInstall={vi.fn()} onUninstall={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("app-store-nav-AgentRoles"));
    const el = await screen.findByTestId("agent-roles-section");
    expect(await within(el).findByText("The agent roles could not be read.")).toBeInTheDocument();
    expect(within(el).getByText("The assistant is not running yet.")).toBeInTheDocument();
    fail = false;
    fireEvent.click(within(el).getByRole("button", { name: "Try again" }));
    expect(await within(el).findByTestId("agent-role-card-research")).toBeInTheDocument();
  });

  it("is not fetched until its tab is opened", async () => {
    render(<AppStore installedAppIds={[]} onInstall={vi.fn()} onUninstall={vi.fn()} />);
    await screen.findByTestId("app-store-nav-AgentRoles");
    expect(listReads).toBe(0);
  });
});

describe("Agent roles while the box answers late", () => {
  const OUTREACH: AgentRoleListing = { ...structuredClone(SUPPORT), id: "outreach", agentId: "clawbox-role-outreach", name: "Outreach" };

  /** List reads after the first are held until released, each answering what the box listed when it was asked. */
  function holdListReads() {
    const base = globalThis.fetch;
    const held: Array<() => void> = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => (
      String(input) === "/setup-api/agent-roles"
        ? new Promise((resolve) => {
          const answer = base(input, init);
          held.push(() => resolve(answer));
        })
        : base(input, init)
    )));
    return held;
  }

  it("an older list that arrives after a newer one does not undo it", async () => {
    roles.push(structuredClone(OUTREACH));
    render(<AgentRolesSection />);
    await screen.findByTestId("agent-role-card-outreach");
    const held = holdListReads();
    fireEvent.click(screen.getByTestId("agent-role-install-customer-support"));
    await waitFor(() => expect(held).toHaveLength(1));
    fireEvent.click(screen.getByTestId("agent-role-install-outreach"));
    await waitFor(() => expect(held).toHaveLength(2));
    // The newer read (both installed) answers first, the older one (only Customer support) last.
    await act(async () => { held[1](); });
    await act(async () => { held[0](); });
    await waitFor(() => expect(screen.getByTestId("agent-role-chat-customer-support")).not.toBeDisabled());
    expect(screen.getByTestId("agent-role-chat-outreach")).toBeInTheDocument();
    expect(screen.queryByTestId("agent-role-install-outreach")).toBeNull();
  });

  it("keeps the list when the re-read after an action fails, says so, and retries", async () => {
    render(<AgentRolesSection />);
    await screen.findByTestId("agent-role-card-research");
    const base = globalThis.fetch;
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (
      String(input) === "/setup-api/agent-roles" && fail
        ? reply(503, { ok: false, code: "runtime_unavailable", error: "The assistant is not running yet.", retryable: true })
        : base(input, init)
    )));
    fireEvent.click(screen.getByTestId("agent-role-install-customer-support"));
    const banner = await screen.findByTestId("agent-roles-refresh-error");
    expect(banner).toHaveTextContent("The agent roles could not be read.");
    expect(banner).toHaveTextContent("The assistant is not running yet.");
    // The last list read stays on screen.
    expect(screen.getByTestId("agent-role-install-customer-support")).toBeInTheDocument();
    fail = false;
    fireEvent.click(within(banner).getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("agent-role-chat-customer-support")).toBeInTheDocument();
    expect(screen.queryByTestId("agent-roles-refresh-error")).toBeNull();
  });

  it("tells the chat about an install that finished after the section was closed", async () => {
    let release: (r: Reply) => void = () => {};
    actionReply = () => new Promise<Reply>((resolve) => { release = resolve; });
    const changed = vi.fn();
    window.addEventListener(AGENT_ROLES_CHANGED_EVENT, changed);
    try {
      const { unmount } = render(<AgentRolesSection />);
      fireEvent.click(await screen.findByTestId("agent-role-install-customer-support"));
      await waitFor(() => expect(posts).toHaveLength(1));
      unmount();
      release(reply(200, { ok: true, id: "customer-support", agentId: "clawbox-role-customer-support", needs: { skills: [], connections: [] } }));
      await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    } finally {
      window.removeEventListener(AGENT_ROLES_CHANGED_EVENT, changed);
    }
  });
});

describe("Agent roles under StrictMode (next dev)", () => {
  it("shows the box's list after React's mount, unmount and mount again", async () => {
    render(
      <StrictMode>
        <AgentRolesSection />
      </StrictMode>,
    );
    expect(await screen.findByTestId("agent-role-card-research")).toBeInTheDocument();
    expect(screen.queryByText("Loading agent roles…")).toBeNull();
  });
});
