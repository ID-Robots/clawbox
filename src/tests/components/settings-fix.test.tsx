/**
 * Settings' Fix (TASK-4052, point 10): one click hands the warning, with its
 * figures, to the assistant as the person's own message. Once, on both
 * harnesses and in both chats; and where the chat cannot send it, it stands in
 * the message box.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import SettingsApp, { type UISettings } from "@/components/SettingsApp";
import ChatApp from "@/components/ChatApp";
import ChatPopup from "@/components/ChatPopup";
import FixButton from "@/components/settings/FixButton";
import type { SettingsState } from "@/components/settings/state";
import { settingsBox, type BoxState } from "@/tests/helpers/settings-box";
import { installHermesBox } from "@/tests/helpers/hermes-chat-box";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { CHAT_MESSAGE_EVENT, takeAskedInChat, type ChatMessageDetail } from "@/lib/ui-events";
import type { Locale } from "@/lib/i18n";
import { translations } from "@/lib/translations";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let locale: Locale = "en";
const T = (key: string, params?: Record<string, string | number>) => {
  let out = translations[locale]?.[key] ?? translations.en[key] ?? key;
  for (const [name, value] of Object.entries(params ?? {})) out = out.replaceAll(`{${name}}`, String(value));
  return out;
};
vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n")>()),
  I18nProvider: ({ children }: { children: React.ReactNode }) => children,
  useT: () => ({ locale, setLocale: () => {}, t: T }),
}));

const sends: string[] = [];
let gateway: "up" | "down" | "held" = "up";
let letGo: Array<() => void> = [];
const sockets: FakeGatewayWs[] = [];
let runs: string[] = [];
const methods: string[] = [];
class FakeGatewayWs {
  static readonly OPEN = 1;
  readyState = 1;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  constructor(public url: string) {
    sockets.push(this);
    const hello = () => this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "n" } });
    if (gateway === "held") letGo.push(hello); else setTimeout(hello, 0);
  }
  /** What `question.list` answers, and a hold on it. */
  static open: unknown[] = [];
  static heldLists: Array<(ok?: boolean) => void> | null = null;
  send(raw: string) {
    const frame = JSON.parse(raw) as { type: string; id: string; method: string; params: { message?: string; idempotencyKey?: string } };
    if (frame.type !== "req") return;
    methods.push(frame.method);
    if (frame.method === "chat.send") { sends.push(frame.params.message ?? ""); runs.push(frame.params.idempotencyKey ?? ""); }
    const payload = frame.method === "connect" ? { snapshot: { sessionDefaults: { mainSessionKey: "agent:main:main" } } }
      : frame.method === "chat.send" ? { runId: "r1", status: "started" } : { messages: [], questions: [] };
    const answer = (ok = true) => this.emit({ type: "res", id: frame.id, ok, ...(ok ? {} : { error: { code: "INTERNAL", message: "no" } }), payload: frame.method === "question.list" ? { questions: FakeGatewayWs.open } : payload });
    if (frame.method === "question.list" && FakeGatewayWs.heldLists) FakeGatewayWs.heldLists.push(answer); else setTimeout(() => answer(), 0);
  }
  close() { this.readyState = 3; }
  addEventListener() {}
  removeEventListener() {}
  emit(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent); }
}
function openclawBox() {
  vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes("/gateway/ws-config")) {
      if (gateway === "down") throw new TypeError("Failed to fetch");
      return { ok: true, json: async () => ({ token: "t", wsUrl: "ws://localhost/gw" }) };
    }
    if (url.includes("/harness/active")) return { ok: true, json: async () => ({ active: "openclaw", edition: "openclaw" }) };
    if (url.includes("/chat/model")) return { ok: true, json: async () => ({ options: [], activeOptionId: "" }) };
    if (url.includes("/spoken-history")) return { ok: true, json: async () => ({ items: [] }) };
    return { ok: true, json: async () => ({}) };
  }));
}

const GB = 1024 ** 3;
const state = { t: T, figures: { stats: {
  storage: [{ filesystem: "/dev/nvme0n1p1", size: "469G", used: "441G", avail: "28G", usePercent: 94, mountpoint: "/" }],
  memory: { total: 8 * GB, used: 7.5 * GB, free: 0.5 * GB, usedPercent: 94 }, cpu: { usage: 97 }, temperature: { value: 84.2 },
} } } as unknown as SettingsState;
const settle = (ms = 80) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });
/** The chat's own box: Settings is not on these pages, so it is the last one. */
const box = () => screen.getAllByRole("textbox").at(-1) as HTMLTextAreaElement;
const twice = () => { const fix = screen.getByTestId("settings-fix-disk"); fireEvent.click(fix); fireEvent.click(fix); };
const WARNING = /^The disk is nearly full \(94%\)[\s\S]*441[\s\S]*469[\s\S]*28[\s\S]*Ask me first, before you delete/;

beforeEach(() => {
  locale = "en"; gateway = "up"; letGo = []; sockets.length = 0; FakeGatewayWs.open = []; FakeGatewayWs.heldLists = null; runs = []; methods.length = 0; sends.length = 0;
  resetHarnessCache(); _resetSessionUserForTest(); window.localStorage.clear(); window.sessionStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); resetHarnessCache(); });

const question = () => ({
  id: "q1", questions: [{ questionId: "where", header: "Where", question: "Where should it go?", options: [{ label: "Here", description: "" }, { label: "There", description: "" }], isOther: true }],
  agentId: "main", sessionKey: "agent:main:main", runId: "r0", createdAtMs: Date.now(), expiresAtMs: Date.now() + 900_000, status: "pending",
});
const kept = () => screen.getAllByRole("textbox").filter((one) => WARNING.test((one as HTMLTextAreaElement).value));

const CHATS = [["the popup", () => <ChatPopup isOpen onClose={() => {}} />], ["the full page", () => <ChatApp />]] as const;

it("a double click asks once, and its second press brings the chat forward again with nothing to send", () => {
  const heard: { text: string; keep?: true }[] = [];
  const hear = (event: Event) => heard.push((event as CustomEvent).detail);
  window.addEventListener("clawbox:chat-message", hear);
  render(<FixButton warning="disk" state={state} />);
  twice();
  window.removeEventListener("clawbox:chat-message", hear);
  expect(heard).toEqual([{ text: expect.stringMatching(WARNING), keep: true }, { text: "", keep: true }]);
});

describe.each(CHATS)("Fix, into %s", (_name, chat) => {
  const show = () => render(<><FixButton warning="disk" state={state} />{chat()}</>);

  it("sends the warning exactly once on a double click, and leaves what was being written", async () => {
    openclawBox();
    show();
    await waitFor(() => expect(box()).not.toBeDisabled());
    fireEvent.change(box(), { target: { value: "half a thought" } });
    twice();
    await waitFor(() => expect(sends).toHaveLength(1));
    await settle();
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatch(WARNING);
    expect(box().value).toBe("half a thought");
  });

  it("sends it once on Hermes too", async () => {
    const hermes = installHermesBox();
    show();
    await waitFor(() => expect(box()).not.toBeDisabled());
    twice();
    await waitFor(() => expect(hermes.chatPosts).toHaveLength(1));
    await settle();
    expect(hermes.chatPosts).toHaveLength(1);
    expect(hermes.chatPosts[0].message).toMatch(WARNING);
  });

  it("keeps it in the message box of a chat that cannot send", async () => {
    gateway = "down";
    openclawBox();
    show();
    await settle();
    twice();
    await settle(300);
    expect(sends).toHaveLength(0);
    expect(box().value).toMatch(WARNING);
  });

  it("shows it in the box while the chat connects, and sends it once connected", async () => {
    gateway = "held";
    openclawBox();
    show();
    await waitFor(() => expect(letGo.length).toBeGreaterThan(0));
    twice();
    await waitFor(() => expect(box().value).toMatch(WARNING));
    expect(sends).toHaveLength(0);
    await act(async () => { letGo.forEach((go) => go()); });
    await waitFor(() => expect(sends).toHaveLength(1));
    await settle();
    expect(sends).toHaveLength(1);
    expect(box().value).toBe("");
  });

  it("sends two different warnings asked for while it connects, each once, and keeps the draft", async () => {
    gateway = "held";
    openclawBox();
    render(<><FixButton warning="disk" state={state} /><FixButton warning="memory" state={state} />{chat()}</>);
    await waitFor(() => expect(letGo.length).toBeGreaterThan(0));
    twice();
    await waitFor(() => expect(box().value).toMatch(WARNING));
    fireEvent.click(screen.getByTestId("settings-fix-memory"));
    await waitFor(() => expect(box().value).toMatch(/disk[\s\S]*Memory is nearly full/));
    await act(async () => { letGo.forEach((go) => go()); });
    await waitFor(() => expect(sends).toHaveLength(1));
    await settle();
    expect(sends[0]).toMatch(WARNING);
    expect(sends[0]).not.toContain("Memory is nearly full");
    // The second goes when the first is answered.
    act(() => sockets.at(-1)!.emit({ type: "event", event: "chat", payload: { sessionKey: "agent:main:main", runId: runs[0], state: "final", message: { role: "assistant", content: [{ type: "text", text: "Done." }], timestamp: Date.now() } } }));
    await waitFor(() => expect(sends).toHaveLength(2));
    await settle();
    expect(sends).toHaveLength(2);
    expect(sends[1]).toMatch(/^Memory is nearly full/);
    expect(box().value).toBe("");
  });

  it("does not take back a question the assistant is waiting on: it stands in the box", async () => {
    openclawBox();
    show();
    await waitFor(() => expect(box()).not.toBeDisabled());
    act(() => sockets.at(-1)!.emit({ type: "event", event: "question.requested", payload: question() }));
    await screen.findByTestId("chat-ask-user");
    twice();
    await settle(300);
    expect(sends).toHaveLength(0);
    expect(screen.getByTestId("chat-ask-user")).toBeInTheDocument();
    expect(screen.getAllByRole("textbox").some((one) => WARNING.test((one as HTMLTextAreaElement).value))).toBe(true);
  });
});

describe("a question the chat does not know of yet", () => {
  it.each(CHATS)("in %s: what was asked for while it connects waits until the open questions are read, and is no answer to one", async (_name, chat) => {
    gateway = "held"; FakeGatewayWs.open = [question()]; FakeGatewayWs.heldLists = [];
    openclawBox();
    render(<><FixButton warning="disk" state={state} />{chat()}</>);
    await waitFor(() => expect(letGo.length).toBeGreaterThan(0));
    twice();
    await act(async () => { letGo.forEach((go) => go()); });
    await waitFor(() => expect(FakeGatewayWs.heldLists!.length).toBeGreaterThan(0));
    await settle(200);
    expect(sends).toHaveLength(0);
    await act(async () => { FakeGatewayWs.heldLists!.forEach((go) => go()); });
    await screen.findByTestId("chat-ask-user");
    await settle(200);
    expect(sends).toHaveLength(0);
    expect(kept()).toHaveLength(1);
  });

  it("asked by a running turn after Fix was queued in the popup, it is not taken back", async () => {
    openclawBox();
    render(<><FixButton warning="disk" state={state} /><ChatPopup isOpen onClose={() => {}} /></>);
    await waitFor(() => expect(box()).not.toBeDisabled());
    fireEvent.change(box(), { target: { value: "hello" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(sends).toEqual(["hello"]));
    twice();
    await settle();
    act(() => sockets.at(-1)!.emit({ type: "event", event: "question.requested", payload: { ...question(), runId: runs[0] } }));
    await screen.findByTestId("chat-ask-user");
    await settle(300);
    expect(screen.getByTestId("chat-ask-user")).toBeInTheDocument();
    expect(methods).not.toContain("question.resolve");
    expect(sends).toEqual(["hello"]);
  });

  it("asked for again after a switch to another tab and back, a failed older read lets no Fix out in the popup", async () => {
    FakeGatewayWs.open = [question()]; FakeGatewayWs.heldLists = [];
    openclawBox();
    render(<><FixButton warning="disk" state={state} /><ChatPopup isOpen onClose={() => {}} /></>);
    await waitFor(() => expect(FakeGatewayWs.heldLists!.length).toBeGreaterThan(0));
    const lists = () => FakeGatewayWs.heldLists!.length;
    fireEvent.click(screen.getByTestId("chat-new-tab"));
    await waitFor(() => expect(screen.getAllByTestId("chat-tab").length).toBeGreaterThan(1));
    await settle();
    const before = lists();
    fireEvent.click(screen.getAllByTestId("chat-tab").find((one) => one.getAttribute("data-session-key") === "agent:main:main")!);
    await waitFor(() => expect(lists()).toBeGreaterThan(before));
    fireEvent.click(screen.getByTestId("settings-fix-disk"));
    await settle();
    await act(async () => { FakeGatewayWs.heldLists!.slice(0, before).forEach((go) => go(false)); });
    await settle(300);
    expect(sends).toHaveLength(0);
    await act(async () => { FakeGatewayWs.heldLists!.slice(before).forEach((go) => go()); });
    await screen.findByTestId("chat-ask-user");
    await settle(200);
    expect(sends).toHaveLength(0);
    expect(kept()).toHaveLength(1);
  });

  it("found after a reconnect, it gets no Fix that was queued in the popup before the drop", async () => {
    openclawBox();
    render(<><FixButton warning="disk" state={state} /><ChatPopup isOpen onClose={() => {}} /></>);
    await waitFor(() => expect(box()).not.toBeDisabled());
    fireEvent.change(box(), { target: { value: "hello" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(sends).toEqual(["hello"]));
    twice();
    await settle();
    FakeGatewayWs.open = [question()]; FakeGatewayWs.heldLists = [];
    await act(async () => { const gone = sockets.at(-1)!; gone.readyState = 3; gone.onclose?.(); });
    await waitFor(() => expect(FakeGatewayWs.heldLists!.length).toBeGreaterThan(0), { timeout: 15_000 });
    const fixes = () => sends.filter((one) => WARNING.test(one));
    // The turn is over, so the queue is free to go; what is open is not known yet.
    act(() => sockets.at(-1)!.emit({ type: "event", event: "chat", payload: { sessionKey: "agent:main:main", runId: runs[0], state: "final", message: { role: "assistant", content: [{ type: "text", text: "Done." }], timestamp: Date.now() } } }));
    await settle(400);
    expect(fixes()).toHaveLength(0);
    await act(async () => { FakeGatewayWs.heldLists!.forEach((go) => go()); });
    await screen.findByTestId("chat-ask-user");
    await settle(300);
    expect(fixes()).toHaveLength(0);
    // Answered elsewhere: now it goes, once.
    act(() => sockets.at(-1)!.emit({ type: "event", event: "question.resolved", payload: { id: "q1", status: "answered", answers: { where: { answers: ["Here"] } } } }));
    await waitFor(() => expect(fixes()).toHaveLength(1));
  });
});

it.each(CHATS)("words of the person's own that quote the warning stay as they were in %s", async (_name, chat) => {
  const asked: string[] = [];
  const hear = (event: Event) => asked.push((event as CustomEvent<ChatMessageDetail>).detail.text);
  window.addEventListener(CHAT_MESSAGE_EVENT, hear);
  openclawBox();
  render(<><FixButton warning="disk" state={state} />{chat()}</>);
  await waitFor(() => expect(box()).not.toBeDisabled());
  twice();
  await waitFor(() => expect(sends).toHaveLength(1));
  window.removeEventListener(CHAT_MESSAGE_EVENT, hear);
  act(() => sockets.at(-1)!.emit({ type: "event", event: "chat", payload: { sessionKey: "agent:main:main", runId: runs[0], state: "final", message: { role: "assistant", content: [{ type: "text", text: "Done." }], timestamp: Date.now() } } }));
  await settle();
  const draft = `It says "${asked[0]}" and I do not get it.`;
  fireEvent.change(box(), { target: { value: draft } });
  const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
  fireEvent.click(screen.getByTestId("settings-fix-disk"));
  later.mockRestore();
  await waitFor(() => expect(sends).toHaveLength(2));
  await settle();
  expect(box().value).toBe(draft);
});

it.each(CHATS)("Fix pressed again later, with the warning still unsent in %s, does not write it twice", async (_name, chat) => {
  gateway = "down";
  openclawBox();
  render(<><FixButton warning="disk" state={state} />{chat()}</>);
  await settle();
  fireEvent.click(screen.getByTestId("settings-fix-disk"));
  await settle(300);
  const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
  fireEvent.click(screen.getByTestId("settings-fix-disk"));
  later.mockRestore();
  await settle(200);
  expect(box().value.split("The disk is nearly full")).toHaveLength(2);
});

describe("what Settings' own page left for the chat's own page", () => {
  const leave = (at = Date.now()) => window.sessionStorage.setItem("clawbox-ask-in-chat", JSON.stringify({ text: "The disk is nearly full (94%)", at }));

  it("is sent once by OpenClaw's chat", async () => {
    openclawBox(); leave();
    render(<ChatApp />);
    await waitFor(() => expect(sends).toEqual(["The disk is nearly full (94%)"]));
    await settle();
    expect(sends).toHaveLength(1);
  });

  it("is sent once by Hermes' chat", async () => {
    const hermes = installHermesBox(); leave();
    render(<ChatApp />);
    await waitFor(() => expect(hermes.chatPosts).toHaveLength(1));
    await settle();
    expect(hermes.chatPosts).toHaveLength(1);
  });

  it("is dropped when it was left long ago", async () => {
    openclawBox(); leave(Date.now() - 5 * 60_000);
    render(<ChatApp />);
    await waitFor(() => expect(box()).not.toBeDisabled());
    await settle(300);
    expect(sends).toHaveLength(0);
    expect(box().value).toBe("");
  });
});

const ui: UISettings = {
  wallpaperId: "default", wpFit: "fill", wpBgColor: "#000000", wpOpacity: 100, mascotHidden: false, wallpapers: [{ id: "default", name: "Default" }], customWallpapers: [],
  onWallpaperChange: vi.fn(), onWpFitChange: vi.fn(), onWpBgColorChange: vi.fn(), onWpOpacityChange: vi.fn(), onMascotToggle: vi.fn(), onWallpaperUpload: vi.fn(), onCustomWallpaperDelete: vi.fn(),
};
function serve(boxState: BoxState) {
  const answer = settingsBox({ state: boxState, person: "owner", locale: "en", harness: "openclaw", monitors: false });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) =>
    await answer((init?.method ?? "GET").toUpperCase(), new URL(String(input), "http://box.test"), {}) ?? Response.json({})));
}

describe("Fix in Settings", () => {
  const asked: ChatMessageDetail[] = [];
  const listen = (e: Event) => { asked.push((e as CustomEvent<ChatMessageDetail>).detail); };
  beforeEach(() => { asked.length = 0; window.addEventListener(CHAT_MESSAGE_EVENT, listen); });
  afterEach(() => window.removeEventListener(CHAT_MESSAGE_EVENT, listen));

  it("stands on Home for the disk and the memory, and on Health's verdict", async () => {
    serve("attention");
    render(<SettingsApp ui={ui} />);
    const disk = await screen.findByTestId("settings-need-disk");
    expect(within(disk).getAllByRole("button")).toHaveLength(1);
    expect(within(await screen.findByTestId("settings-need-memory")).getByRole("button")).toHaveTextContent("Fix");
    fireEvent.click(within(disk).getByRole("button", { name: /Fix/ }));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ keep: true });
    expect(asked[0].text).toMatch(WARNING);
    fireEvent.click(screen.getByTestId("settings-nav-system"));
    const verdict = await screen.findByTestId("settings-health-verdict");
    await waitFor(() => expect(within(verdict).getByRole("button", { name: /Fix/ })).toBeInTheDocument());
  });

  it("is not there while all is calm", async () => {
    serve("calm");
    render(<SettingsApp ui={ui} />);
    await waitFor(() => expect(screen.getByTestId("settings-home-verdict")).toHaveAttribute("data-tone", "good"));
    fireEvent.click(screen.getByTestId("settings-nav-system"));
    await waitFor(() => expect(screen.getByTestId("settings-health-verdict")).toHaveAttribute("data-tone", "good"));
    expect(screen.queryByText("Fix")).toBeNull();
  });

  it.each(Object.keys(translations) as Locale[])("speaks %s, with the figures, for every warning", (language) => {
    locale = language;
    for (const [warning, figure] of [["disk", "94"], ["memory", "94"], ["heat", "84"], ["cpu", "97"]] as const) {
      const view = render(<FixButton warning={warning} state={state} />);
      fireEvent.click(screen.getByTestId(`settings-fix-${warning}`));
      const { text } = asked.at(-1)!;
      expect(text, warning).toContain(figure);
      expect(text, warning).toContain(translations[language]["set.fix.ask"]);
      expect(text, warning).not.toMatch(/set\.|settings\.|\{/);
      view.unmount();
    }
    if (language !== "en") expect(translations[language]["set.fix.ask"]).not.toBe(translations.en["set.fix.ask"]);
  });

  it("opens the chat's own page from Settings' own page, and is taken there once", () => {
    window.history.replaceState(null, "", "/app/settings");
    render(<FixButton warning="disk" state={state} />);
    fireEvent.click(screen.getByTestId("settings-fix-disk"));
    window.history.replaceState(null, "", "/");
    expect(asked).toHaveLength(0);
    expect(takeAskedInChat()).toMatch(WARNING);
    expect(takeAskedInChat()).toBeNull();
  });
});
