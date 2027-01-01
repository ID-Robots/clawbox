/**
 * "My skills" (TASK-4110) as the owner sees it, in both Store apps: the list,
 * the screen with everything that would go public, and the button that waits
 * for a yes to each file. The box behind it is a fake of the one route,
 * /setup-api/apps/my-skills, whose own answers its route test holds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import AppStore from "@/components/AppStore";
import HermesSkillsStore from "@/components/HermesSkillsStore";
import MySkills from "@/components/store/MySkills";
import { render, screen, within } from "@/tests/helpers/test-utils";
import type { MySkills as List, SkillScreen } from "@/lib/my-skills";
import { translations } from "@/lib/translations";

vi.mock("@/lib/i18n", async (importOriginal) => {
  const t = (key: string, params?: Record<string, string | number>) => {
    let said = translations.en[key] ?? key;
    for (const [name, value] of Object.entries(params ?? {})) said = said.replaceAll(`{${name}}`, String(value));
    return said;
  };
  return { ...(await importOriginal<object>()), useT: () => ({ locale: "en" as const, localeResolved: true, setLocale: () => {}, t }), I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</> };
});

const who = vi.hoisted(() => ({ isOwner: true }));
vi.mock("@/lib/use-session-user", async (importOriginal) => ({ ...(await importOriginal<object>()), useSessionUser: () => ({ username: "someone", isOwner: who.isOwner, multiUser: true, openclawShared: false, orgMode: false }) }));

const LIST: List = {
  off: null,
  skills: [
    { id: "workspace/weekly", name: "Weekly report", description: "Writes the weekly report.", store: { slug: "weekly-report", version: "1.0.0", newer: true } },
    { id: "learned/orders", name: "Orders", description: "Reads the orders.", store: null },
  ],
};
const SCREEN: SkillScreen = {
  id: "workspace/weekly", name: "Weekly report", description: "Writes the weekly report.", slug: "weekly-report", version: "1.0.1", isNew: false, digest: "one", off: null,
  files: [
    { path: "SKILL.md", size: 40, text: "Send it to ivan@acme.example.", findings: [{ kind: "email", line: 1, text: "ivan@acme.example" }] },
    { path: "scripts/sum.py", size: 12, text: "print(1 + 1)", findings: [] },
  ],
  left: [{ path: "salaries.txt", why: "link" }],
};

let list: List;
let first: SkillScreen;
/** The route's next answer to an upload. */
let answer: { status: number; body: unknown };
let sent: Record<string, unknown>[];

beforeEach(() => {
  who.isOwner = true;
  [list, first, answer, sent] = [LIST, SCREEN, { status: 200, body: { ok: true, created: false, version: "1.0.1", storeUrl: "https://store.example/weekly-report" } }, []];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const say = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (!url.includes("/apps/my-skills")) return say({ apps: [], categories: [], total: 0, skills: [] });
    if (init?.method === "POST") {
      sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return say(answer.body, answer.status);
    }
    return say(url.includes("?id=") ? { ok: true, screen: first } : { ok: true, ...list });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const open = async (name = "my-skill-workspace/weekly") => { await userEvent.click(await screen.findByTestId(name)); await screen.findByTestId("my-skill-screen"); };
const button = () => screen.getByRole("button", { name: /^upload\s*Upload (?:to the Store|version )|^Upload (?:to the Store|version )/ });

describe("My skills", () => {
  it.each([
    ["the App Store", <AppStore key="a" installedAppIds={[]} onInstall={() => {}} onUninstall={() => {}} />],
    ["Hermes Skills", <HermesSkillsStore key="h" />],
  ])("%s has the page for the owner and for nobody else", async (_, store) => {
    const owners = render(store);
    await userEvent.click((await screen.findAllByRole("button", { name: "My skills" }))[0]);
    expect(await screen.findByText("Weekly report")).toBeInTheDocument();
    owners.unmount();

    who.isOwner = false;
    render(store);
    expect((await screen.findAllByRole("button", { name: "Agent roles" })).length).toBeGreaterThan(0);
    expect(screen.queryAllByRole("button", { name: "My skills" })).toEqual([]);
  });

  it("says of each what it does, whether it is in the Store, and whether it is newer here", async () => {
    render(<MySkills />);
    const weekly = await screen.findByTestId("my-skill-workspace/weekly");
    for (const said of ["Weekly report", "Writes the weekly report.", "In the Store, 1.0.0", "Newer here"]) expect(weekly).toHaveTextContent(said);
    const orders = screen.getByTestId("my-skill-learned/orders");
    expect(orders).toHaveTextContent("Not in the Store");
    expect(orders).not.toHaveTextContent("Newer here");
  });

  it("shows every file with its text, and sends only after a yes to what was found", async () => {
    render(<MySkills />);
    await open();
    for (const file of SCREEN.files) expect(screen.getByTestId(`my-skill-file-${file.path}`)).toHaveTextContent(file.text!);
    expect(screen.getByTestId("my-skill-file-SKILL.md")).toHaveTextContent("Mail addressivan@acme.exampleLine 1");
    expect(screen.getByTestId("my-skill-left")).toHaveTextContent("salaries.txt");
    expect(button()).toBeDisabled();
    expect(screen.getByTestId("my-skill-why")).toHaveTextContent("Files that still need your yes: 1");
    expect(screen.queryByTestId("my-skill-yes-scripts/sum.py")).toBeNull();

    await userEvent.click(screen.getByTestId("my-skill-yes-SKILL.md"));
    await userEvent.click(button());
    expect(await screen.findByTestId("my-skill-done")).toHaveTextContent("Weekly report 1.0.1 is in the Store");
    expect(sent).toEqual([{ id: "workspace/weekly", digest: "one", version: "1.0.1", slug: "weekly-report", confirmed: ["SKILL.md"] }]);
  });

  it("shows the screen again, without the yes, when a file changed after it", async () => {
    answer = { status: 409, body: { ok: false, code: "changed", screen: { ...SCREEN, digest: "two", files: [{ ...SCREEN.files[0], text: "Send it to maria@acme.example." }] } } };
    render(<MySkills />);
    await open();
    await userEvent.click(screen.getByTestId("my-skill-yes-SKILL.md"));
    await userEvent.click(button());
    expect(await screen.findByTestId("my-skill-refusal")).toHaveTextContent("It changed after you opened it");
    expect(screen.getByTestId("my-skill-file-SKILL.md")).toHaveTextContent("maria@acme.example");
    expect(screen.getByTestId("my-skill-yes-SKILL.md")).not.toBeChecked();
    expect(button()).toBeDisabled();
  });

  it.each([["unanswered", "the skill may already be in it"], ["token_rejected", "Sign in to ClawBox AI in Settings first"], ["store_unavailable", "The Store does not answer right now"], ["invalid", "It did not work"]])("says what happened to an upload refused with %s", async (code, text) => {
    answer = { status: 409, body: { ok: false, code } };
    render(<MySkills />);
    await open();
    await userEvent.click(screen.getByTestId("my-skill-yes-SKILL.md"));
    await userEvent.click(button());
    expect(await screen.findByTestId("my-skill-refusal")).toHaveTextContent(text);
    // The same upload can be sent again.
    expect(button()).toBeEnabled();
  });

  it("shows what else needs a yes when the box finds more than the screen did", async () => {
    answer = { status: 409, body: { ok: false, code: "confirm", files: ["scripts/sum.py"], screen: { ...SCREEN, files: SCREEN.files.map((file) => ({ ...file, findings: [{ kind: "name", line: 1, text: "Maria" }] })) } } };
    render(<MySkills />);
    await open();
    await userEvent.click(screen.getByTestId("my-skill-yes-SKILL.md"));
    await userEvent.click(button());
    expect(await screen.findByTestId("my-skill-refusal")).toHaveTextContent("here it is again");
    for (const file of SCREEN.files) expect(screen.getByTestId(`my-skill-yes-${file.path}`)).not.toBeChecked();
  });

  it("names the files a password, key or token is in, and offers no yes for them", async () => {
    first = { ...SCREEN, files: [{ ...SCREEN.files[0], findings: [{ kind: "secret", line: 3, text: null }] }] };
    render(<MySkills />);
    await open();
    expect(within(screen.getByTestId("my-skill-secret")).getByText("SKILL.md")).toBeInTheDocument();
    expect(screen.queryByTestId("my-skill-yes-SKILL.md")).toBeNull();
    expect(button()).toBeDisabled();
  });

  it("says plainly that uploading is off while the Store takes no skills", async () => {
    list = { ...LIST, off: "skills_not_taken" };
    first = { ...SCREEN, off: "skills_not_taken", files: [SCREEN.files[1]] };
    render(<MySkills />);
    expect(await screen.findByTestId("my-skills-off")).toHaveTextContent("The ClawBox Store does not take skills yet.");
    await open();
    expect(button()).toBeDisabled();
    expect(screen.getByTestId("my-skill-why")).toHaveTextContent("The ClawBox Store does not take skills yet.");
  });
});
