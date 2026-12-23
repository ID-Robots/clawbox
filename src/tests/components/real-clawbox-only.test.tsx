import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import SettingsApp, { type UISettings } from "@/components/SettingsApp";
import LocalAiPanel from "@/components/LocalAiPanel";
import WhisperSizesCard from "@/components/local-ai/WhisperSizesCard";
import SystemProfilePanel from "@/components/SystemProfilePanel";
import VoiceOutputPanel from "@/components/VoiceOutputPanel";
import { RealClawBoxOnlyDialog } from "@/components/RealClawBoxOnlyDialog";
import { CLAWBOX_BUY_URL } from "@/lib/trial-banner";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

/**
 * "Available only on the real ClawBox" (TASK-3232, docs/agents/trial-vm.md):
 * on a trial box (/users/me `trial: true`) every hardware-only function opens
 * the one shared pop-up INSTEAD of acting — WiFi and the hotspot in Settings →
 * Network, Local AI's on-device models (and the Voice tab's repair, which is
 * the same Kokoro install), Desktop & power's two switches — and sends the box
 * nothing; on any other box each acts exactly as before.
 */

// Mounts the whole Settings app for the Network cases.
vi.setConfig({ testTimeout: 20_000 });

// One `t` for every render: a new one each call re-runs every effect keyed on it.
vi.mock("@/lib/i18n", () => {
  const i18n = { t: (key: string) => key, locale: "en", localeResolved: true, setLocale: () => {} };
  return {
    LANGUAGES: [{ code: "en", name: "English" }],
    I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
    useT: () => i18n,
  };
});

vi.mock("next/image", () => ({ default: () => null }));

const OWNER = { username: "clawbox", isOwner: true, multiUser: false };

let trial = false;
let posts: { url: string; body: unknown }[] = [];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** /users/me answers per `trial`; `get` answers the panel's own reads; every POST is recorded and answered ok. */
function stubFetch(get: (url: string) => unknown) {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url.startsWith("/setup-api/users/me")) return json(trial ? { ...OWNER, trial: true } : OWNER);
    if (init?.method === "POST") {
      let body: unknown = null;
      try { body = JSON.parse(String(init.body)); } catch { body = init.body ?? null; }
      posts.push({ url, body });
      return json({ ok: true, success: true });
    }
    const answer = get(url);
    return answer === undefined ? json({ error: "unexpected" }, 404) : json(answer);
  }));
}

const dialog = () => screen.findByTestId("real-clawbox-only-dialog");
const postedTo = (prefix: string) => posts.filter((p) => p.url.startsWith(prefix));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  _resetSessionUserForTest();
  posts = [];
  trial = false;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the pop-up itself", () => {
  it("says it is the real ClawBox's, one line why, links to the shop in a new tab, and closes", () => {
    const onClose = vi.fn();
    render(<RealClawBoxOnlyDialog feature="network" onClose={onClose} />);
    const panel = screen.getByRole("dialog", { name: "desktop.trial.onlyRealTitle" });
    expect(panel).toHaveTextContent("desktop.trial.onlyRealNetwork");
    const buy = within(panel).getByRole("link", { name: "desktop.trial.getClawBox" });
    expect(buy).toHaveAttribute("href", CLAWBOX_BUY_URL);
    expect(buy).toHaveAttribute("target", "_blank");
    fireEvent.click(within(panel).getByRole("button", { name: "desktop.trial.close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("gives each kind of function its own reason", () => {
    const { rerender } = render(<RealClawBoxOnlyDialog feature="localAi" onClose={() => {}} />);
    expect(screen.getByRole("dialog")).toHaveTextContent("desktop.trial.onlyRealLocalAi");
    rerender(<RealClawBoxOnlyDialog feature="device" onClose={() => {}} />);
    expect(screen.getByRole("dialog")).toHaveTextContent("desktop.trial.onlyRealDevice");
  });
});

describe("Settings → Network", () => {
  const ui: UISettings = {
    wallpaperId: "default", wpFit: "fill", wpBgColor: "#000000", wpOpacity: 100, mascotHidden: false,
    wallpapers: [{ id: "default", name: "Default" }], customWallpapers: [],
    onWallpaperChange: vi.fn(), onWpFitChange: vi.fn(), onWpBgColorChange: vi.fn(), onWpOpacityChange: vi.fn(),
    onMascotToggle: vi.fn(), onWallpaperUpload: vi.fn(), onCustomWallpaperDelete: vi.fn(),
  };

  // The hotspot as the box reports it: its name and password fields show only
  // while it is on, "Stop it now" only while it is off but still broadcasting.
  let hotspot = { enabled: false, active: false };

  beforeEach(() => {
    hotspot = { enabled: false, active: false };
    stubFetch((url) => {
      if (url === "/setup-api/system/hotspot") return { ssid: "ClawBox-Setup", hasPassword: true, blockedBy: null, ...hotspot };
      if (url === "/setup-api/wifi/ethernet") return { connected: true, iface: "eth0" };
      if (url === "/setup-api/wifi/status") return { connected: false, ssid: null };
      if (url === "/setup-api/wifi/saved") return { profiles: [{ name: "HomeNet", device: null }] };
      if (url.startsWith("/setup-api/wifi/scan")) return [];
      if (url === "/setup-api/setup/status") return { setup_complete: true };
      return {};
    });
  });

  async function openNetwork() {
    const { container } = render(<SettingsApp ui={ui} />);
    const nav = container.querySelector("nav");
    const network = [...(nav?.querySelectorAll("button") ?? [])].find((b) => (b.textContent ?? "").includes("set.wifi"));
    if (!network) throw new Error("Network nav entry did not render");
    fireEvent.click(network);
    const hotspot = await screen.findByRole("switch", { name: "settings.hotspot" });
    // Let /users/me settle, as it has long before anyone reaches this pane.
    await wait(50);
    return hotspot;
  }

  it("on a trial box, the hotspot switch and the WiFi scan open the pop-up and send nothing", async () => {
    trial = true;
    const hotspot = await openNetwork();
    fireEvent.click(hotspot);
    expect((await dialog()).dataset.feature).toBe("network");
    fireEvent.click(screen.getByTestId("real-clawbox-only-close"));
    await waitFor(() => expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: /settings\.availableNetworks/ }));
    expect((await dialog()).dataset.feature).toBe("network");
    await wait(50);
    expect(postedTo("/setup-api/system/hotspot")).toEqual([]);
    expect(postedTo("/setup-api/wifi/")).toEqual([]);
  });

  it("on any other box, they act as before", async () => {
    const hotspot = await openNetwork();
    fireEvent.click(hotspot);
    await waitFor(() => expect(postedTo("/setup-api/system/hotspot")).toEqual([{ url: "/setup-api/system/hotspot", body: { ssid: "ClawBox-Setup", enabled: true } }]));
    fireEvent.click(screen.getByRole("button", { name: /settings\.availableNetworks/ }));
    await waitFor(() => expect(postedTo("/setup-api/wifi/scan")).toHaveLength(1));
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
  });

  /** The manual join form, reached through the scan's "Other network". */
  async function fillJoinForm() {
    fireEvent.click(await screen.findByRole("button", { name: /settings\.otherNetwork/ }));
    fireEvent.change(screen.getByPlaceholderText("settings.enterNetworkName"), { target: { value: "Cafe" } });
    const password = screen.getByPlaceholderText("settings.enterPassword");
    fireEvent.change(password, { target: { value: "cafe-pass-1" } });
    return password;
  }

  // The join form only opens from a scan's answer, and a settled trial box
  // never scans: the one way to it is a scan pressed before /users/me answered.
  it("on a trial box, Connect (button or Enter) opens the pop-up and sends no join", async () => {
    trial = true;
    let answerMe!: () => void;
    const meHeld = new Promise<void>((resolve) => { answerMe = resolve; });
    const fetchMock = vi.mocked(fetch);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (input.toString().startsWith("/setup-api/users/me")) await meHeld;
      return base(input, init);
    });
    await openNetwork();
    fireEvent.click(screen.getByRole("button", { name: /settings\.availableNetworks/ }));
    const password = await fillJoinForm();
    answerMe();
    await wait(50);

    fireEvent.click(screen.getByRole("button", { name: /settings\.connect$/ }));
    expect((await dialog()).dataset.feature).toBe("network");
    fireEvent.click(screen.getByTestId("real-clawbox-only-close"));
    await waitFor(() => expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull());
    fireEvent.keyDown(password, { key: "Enter" });
    expect((await dialog()).dataset.feature).toBe("network");
    await wait(50);
    expect(postedTo("/setup-api/wifi/connect")).toEqual([]);
  });

  it("on any other box, Connect sends the join as before", async () => {
    await openNetwork();
    fireEvent.click(screen.getByRole("button", { name: /settings\.availableNetworks/ }));
    await fillJoinForm();
    fireEvent.click(screen.getByRole("button", { name: /settings\.connect$/ }));
    await waitFor(() => expect(postedTo("/setup-api/wifi/connect")).toEqual([{ url: "/setup-api/wifi/connect", body: { ssid: "Cafe", password: "cafe-pass-1" } }]));
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
  });

  /** A saved network's new password, typed and saved. */
  async function saveNewPassword() {
    fireEvent.click(await screen.findByRole("button", { name: "settings.editPasswordFor" }));
    fireEvent.change(screen.getByPlaceholderText("settings.security.newPassword"), { target: { value: "new-secret-1" } });
    fireEvent.click(screen.getByRole("button", { name: "save" }));
  }

  it("on a trial box, a saved network's new password and Forget open the pop-up and send nothing", async () => {
    trial = true;
    await openNetwork();
    await saveNewPassword();
    expect((await dialog()).dataset.feature).toBe("network");
    fireEvent.click(screen.getByTestId("real-clawbox-only-close"));
    await waitFor(() => expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "settings.forgetNetworkFor" }));
    expect((await dialog()).dataset.feature).toBe("network");
    await wait(50);
    // Gated before its "are you sure": nothing to confirm for a function that is not here.
    expect(screen.queryByRole("button", { name: "set.wifi.forget" })).toBeNull();
    expect(postedTo("/setup-api/wifi/update")).toEqual([]);
  });

  it("on any other box, a saved network's new password and Forget act as before", async () => {
    await openNetwork();
    await saveNewPassword();
    await waitFor(() => expect(postedTo("/setup-api/wifi/update")).toEqual([{ url: "/setup-api/wifi/update", body: { ssid: "HomeNet", password: "new-secret-1", action: "update" } }]));
    await waitFor(() => expect(screen.getByRole("button", { name: "settings.forgetNetworkFor" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "settings.forgetNetworkFor" }));
    // Asked in the box's own dialog, not the browser's.
    fireEvent.click(await screen.findByRole("button", { name: "set.wifi.forget" }));
    await waitFor(() => expect(postedTo("/setup-api/wifi/update")).toContainEqual({ url: "/setup-api/wifi/update", body: { ssid: "HomeNet", action: "forget" } }));
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
  });

  /** The hotspot's name field and the Save beside it. */
  async function hotspotName() {
    const input = await screen.findByPlaceholderText("ClawBox-Setup");
    return { input, save: within(input.closest<HTMLElement>(".k-join")!).getByRole("button", { name: "settings.save" }) };
  }

  /** The hotspot's password field and the Save beside it (past the show/hide eye). */
  function hotspotPassword() {
    const input = screen.getByPlaceholderText("••••••••");
    return { input, save: within(input.closest<HTMLElement>(".k-join")!).getByRole("button", { name: "settings.save" }) };
  }

  it("on a trial box, saving the hotspot's name or password opens the pop-up and sends nothing", async () => {
    trial = true;
    hotspot = { enabled: true, active: true };
    await openNetwork();
    const name = await hotspotName();
    fireEvent.change(name.input, { target: { value: "MyClawBox" } });
    fireEvent.click(name.save);
    expect((await dialog()).dataset.feature).toBe("network");
    fireEvent.click(screen.getByTestId("real-clawbox-only-close"));
    await waitFor(() => expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull());

    const password = hotspotPassword();
    fireEvent.change(password.input, { target: { value: "new-secret-1" } });
    fireEvent.click(password.save);
    expect((await dialog()).dataset.feature).toBe("network");
    await wait(50);
    expect(postedTo("/setup-api/system/hotspot")).toEqual([]);
  });

  it("on any other box, saving the hotspot's password and name acts as before", async () => {
    hotspot = { enabled: true, active: true };
    await openNetwork();
    const password = hotspotPassword();
    fireEvent.change(password.input, { target: { value: "new-secret-1" } });
    fireEvent.click(password.save);
    await waitFor(() => expect(postedTo("/setup-api/system/hotspot")).toEqual([{ url: "/setup-api/system/hotspot", body: { ssid: "ClawBox-Setup", password: "new-secret-1", enabled: true } }]));

    const name = await hotspotName();
    fireEvent.change(name.input, { target: { value: "MyClawBox" } });
    fireEvent.click(name.save);
    await waitFor(() => expect(postedTo("/setup-api/system/hotspot")).toContainEqual({ url: "/setup-api/system/hotspot", body: { ssid: "MyClawBox", enabled: true } }));
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
  });

  it("on a trial box, \"Stop it now\" under a hotspot still broadcasting opens the pop-up and sends nothing", async () => {
    trial = true;
    hotspot = { enabled: false, active: true };
    await openNetwork();
    fireEvent.click(await screen.findByRole("button", { name: "Stop it now" }));
    expect((await dialog()).dataset.feature).toBe("network");
    await wait(50);
    expect(postedTo("/setup-api/system/hotspot")).toEqual([]);
  });

  it("on any other box, \"Stop it now\" stops it as before", async () => {
    hotspot = { enabled: false, active: true };
    await openNetwork();
    fireEvent.click(await screen.findByRole("button", { name: "Stop it now" }));
    await waitFor(() => expect(postedTo("/setup-api/system/hotspot")).toEqual([{ url: "/setup-api/system/hotspot", body: { ssid: "ClawBox-Setup", enabled: false } }]));
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
  });
});

describe("Settings → Local AI", () => {
  const absent = (id: string, name: string, kind: string) => ({
    id, name, kind, runtime: "x", installed: false, enabled: null, running: "not-installed",
    diskBytes: null, memoryBytes: null, control: "none", detail: "Not installed.",
  });
  const MODELS = [
    absent("llamacpp", "Gemma 4", "llm"),
    absent("kokoro", "Kokoro", "tts"),
    absent("whisper", "Whisper", "stt"),
    absent("embedding", "Memory embeddings", "embedding"),
  ];
  // Installed and wired to nothing: Gemma offers Enable and Make primary,
  // Kokoro (unit off) Enable and Make primary, Whisper (unit on, not running)
  // Turn on, Make primary, Disable and Uninstall.
  const here = (id: string, name: string, kind: string, over: Record<string, unknown>) =>
    ({ ...absent(id, name, kind), installed: true, running: "idle", detail: "Installed.", ...over });
  const INSTALLED = [
    here("llamacpp", "Gemma 4", "llm", { managedBy: "localAi" }),
    here("kokoro", "Kokoro", "tts", { control: "user-unit", enabled: false }),
    here("whisper", "Whisper", "stt", { control: "user-unit", enabled: true }),
    absent("embedding", "Memory embeddings", "embedding"),
  ];
  let models = MODELS;

  beforeEach(() => {
    models = MODELS;
    stubFetch((url) => {
      if (url.startsWith("/setup-api/local-models")) return { models, unavailable: [] };
      if (url.startsWith("/setup-api/providers/status")) return { harness: "openclaw", degraded: false, defaultProvider: "clawai", providers: [] };
      if (url.startsWith("/setup-api/whisper")) return { installed: false, running: false, active: null, sizes: [], freeBytes: 0, reserveBytes: 0 };
      if (url.startsWith("/setup-api/embed/status")) return { installed: false, binaryAvailable: true, modelAvailable: false, modelBytes: null, model: "qwen3-embedding-0.6b", engine: "llama.cpp" };
      if (url.startsWith("/setup-api/tts")) return { choice: "auto", engines: [{ id: "cloud", configured: true }] };
      if (url.startsWith("/setup-api/stt")) return { primary: "cloud", engines: { cloud: { configured: true, label: "c" } }, chain: ["cloud"] };
      if (url.startsWith("/setup-api/local-ai/exclusive")) return { enabled: false };
      if (url.startsWith("/setup-api/local-ai/external")) return { configured: false, activeHarness: "openclaw", localOnlyMode: false, hermesMinContextWindow: 64000, unsupported: [] };
      if (url.startsWith("/setup-api/background-jobs/tasks")) return { tasks: [] };
      return undefined;
    });
  });

  async function install(id: string) {
    fireEvent.click(await screen.findByTestId(`local-model-action-${id}-install`));
  }

  it("on a trial box, installing Gemma, Kokoro or Whisper opens the pop-up and starts nothing", async () => {
    trial = true;
    render(<LocalAiPanel active edition="openclaw" />);
    await wait(50);
    for (const id of ["llamacpp", "kokoro", "whisper"]) {
      await install(id);
      expect((await dialog()).dataset.feature, id).toBe("localAi");
      fireEvent.click(screen.getByTestId("real-clawbox-only-close"));
      await waitFor(() => expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull());
    }
    expect(posts).toEqual([]);
  });

  it("on a trial box, the memory embedder still installs (it runs on any processor)", async () => {
    trial = true;
    render(<LocalAiPanel active edition="openclaw" />);
    await wait(50);
    await install("embedding");
    await waitFor(() => expect(postedTo("/setup-api/embed/install")).toHaveLength(1));
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
  });

  it("on any other box, Install starts the install as before", async () => {
    render(<LocalAiPanel active edition="openclaw" />);
    await install("whisper");
    await waitFor(() => expect(postedTo("/setup-api/whisper")).toEqual([{ url: "/setup-api/whisper", body: { action: "install-engine" } }]));
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
  });

  it("on a trial box, re-attaching to an install already running follows it and opens no pop-up", async () => {
    trial = true;
    const fetchMock = vi.mocked(fetch);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = input.toString();
      if (url === "/setup-api/background-jobs/tasks") return json({ tasks: [{ id: "t1", kind: "whisper-engine-install", state: "running" }] });
      return base(input, init);
    });
    render(<LocalAiPanel active edition="openclaw" />);
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith("/setup-api/background-jobs/tasks/follow?id=t1"))).toBe(true));
    await wait(50);
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
    expect(posts).toEqual([]);
  });

  // [row, verb, behind the row's "more" menu, what a box that has it is sent]
  const STARTS: [string, string, boolean, { url: string; body: unknown }][] = [
    ["llamacpp", "enable", false, { url: "/setup-api/llamacpp/install", body: { scope: "local" } }],
    ["llamacpp", "primary", true, { url: "/setup-api/llamacpp/install", body: { scope: "local", activate: true } }],
    ["kokoro", "enable", false, { url: "/setup-api/local-models", body: { id: "kokoro", enabled: true } }],
    ["kokoro", "primary", true, { url: "/setup-api/tts", body: { action: "select", choice: "local" } }],
    ["whisper", "turn-on", true, { url: "/setup-api/local-models", body: { id: "whisper", enabled: true } }],
    ["whisper", "primary", true, { url: "/setup-api/stt", body: { primary: "local" } }],
  ];

  async function press(id: string, verb: string, inMenu: boolean) {
    // A row's buttons ignore a press while an action of its own is in flight.
    await waitFor(() => expect(screen.getByTestId(`local-model-${id}`)).toHaveAttribute("aria-busy", "false"));
    if (inMenu) fireEvent.click(screen.getByTestId(`local-model-menu-${id}`));
    fireEvent.click(await screen.findByTestId(`local-model-action-${id}-${verb}`));
  }

  it("on a trial box, Enable, Turn on and Make primary on an installed model open the pop-up and start nothing", async () => {
    trial = true;
    models = INSTALLED;
    render(<LocalAiPanel active edition="openclaw" />);
    await screen.findByTestId("local-model-llamacpp");
    await wait(50);
    for (const [id, verb, inMenu] of STARTS) {
      await press(id, verb, inMenu);
      expect((await dialog()).dataset.feature, `${id} ${verb}`).toBe("localAi");
      fireEvent.click(screen.getByTestId("real-clawbox-only-close"));
      await waitFor(() => expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull());
    }
    expect(posts).toEqual([]);
  });

  it("on any other box, Enable, Turn on and Make primary send their requests as before", async () => {
    models = INSTALLED;
    render(<LocalAiPanel active edition="openclaw" />);
    await screen.findByTestId("local-model-llamacpp");
    for (const [id, verb, inMenu, sent] of STARTS) {
      await press(id, verb, inMenu);
      await waitFor(() => expect(posts, `${id} ${verb}`).toContainEqual(sent));
    }
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
  });

  it("on a trial box, Disable and Uninstall still send their requests and open no pop-up", async () => {
    trial = true;
    models = INSTALLED;
    const fetchMock = vi.mocked(fetch);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      // Gemma wired as the fallback: its row offers Disable.
      if (input.toString().startsWith("/setup-api/providers/status")) {
        return json({ harness: "openclaw", degraded: false, defaultProvider: "clawai", providers: [{ id: "llamacpp", section: "localAi", state: "connected", isDefault: false }] });
      }
      return base(input, init);
    });
    render(<LocalAiPanel active edition="openclaw" />);
    await screen.findByTestId("local-model-action-llamacpp-disable");
    await wait(50);

    await press("llamacpp", "disable", false);
    await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/local-ai", body: { action: "disable" } }));
    await press("whisper", "disable", false);
    await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/local-models", body: { id: "whisper", enabled: false } }));
    await press("whisper", "uninstall", false);
    fireEvent.click(await screen.findByRole("button", { name: "localModels.uninstall.confirm" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u, init]) => String(u) === "/setup-api/whisper?scope=engine" && init?.method === "DELETE")).toBe(true));
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
  });
});

describe("Settings → Local AI → Whisper sizes", () => {
  beforeEach(() => {
    stubFetch((url) => {
      if (url.startsWith("/setup-api/whisper")) {
        return {
          installed: true, running: true, active: "base", freeBytes: 10e9, reserveBytes: 0,
          sizes: [
            { id: "base", bytes: 1e8, cached: true, diskBytes: 1e8 },
            { id: "small", bytes: 5e8, cached: false, diskBytes: null },
            { id: "tiny", bytes: 7e7, cached: true, diskBytes: 7e7 },
          ],
        };
      }
      if (url.startsWith("/setup-api/background-jobs/tasks")) return { tasks: [] };
      return undefined;
    });
  });

  it("on a trial box, Download and Use open the pop-up and send nothing; Remove still works", async () => {
    trial = true;
    render(<WhisperSizesCard />);
    const download = await screen.findByTestId("local-ai-whisper-use-small");
    await wait(50);
    fireEvent.click(download);
    expect((await dialog()).dataset.feature).toBe("localAi");
    fireEvent.click(screen.getByTestId("real-clawbox-only-close"));
    await waitFor(() => expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull());
    fireEvent.click(screen.getByTestId("local-ai-whisper-use-tiny"));
    expect((await dialog()).dataset.feature).toBe("localAi");
    fireEvent.click(screen.getByTestId("real-clawbox-only-close"));
    await wait(50);
    expect(postedTo("/setup-api/whisper")).toEqual([]);

    fireEvent.click(screen.getByTestId("local-ai-whisper-remove-tiny"));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([u, init]) => String(u) === "/setup-api/whisper?size=tiny" && init?.method === "DELETE")).toBe(true));
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
  });

  it("on a trial box, re-attaching to a size download already running follows it and opens no pop-up", async () => {
    trial = true;
    const fetchMock = vi.mocked(fetch);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = input.toString();
      if (url === "/setup-api/background-jobs/tasks") return json({ tasks: [{ id: "s1", kind: "whisper-size-download", state: "running", meta: { size: "small" } }] });
      return base(input, init);
    });
    render(<WhisperSizesCard />);
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith("/setup-api/background-jobs/tasks/follow?id=s1"))).toBe(true));
    await wait(50);
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
    expect(posts).toEqual([]);
  });

  it("on any other box, Download fetches the size as before", async () => {
    render(<WhisperSizesCard />);
    fireEvent.click(await screen.findByTestId("local-ai-whisper-use-small"));
    await waitFor(() => expect(postedTo("/setup-api/whisper")).toEqual([{ url: "/setup-api/whisper", body: { size: "small" } }]));
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
  });
});

describe("Settings → Voice: the channel voice repair", () => {
  beforeEach(() => {
    stubFetch(() => ({
      choice: "auto", activeProviderId: "openai", activeEngine: "cloud", preferredEngine: "cloud", drifted: false,
      engines: [
        { id: "local", providerId: "tts-local-cli", label: "On this box", configured: false, detail: "x" },
        { id: "cloud", providerId: "openai", label: "ClawBox cloud", configured: true, detail: "y" },
      ],
      warning: null, disclosure: { kind: "uses-cloud", providers: ["ClawBox AI"], primaryIsLocal: false },
      language: "en", voice: { local: "af_heart", cloud: "alloy" },
      channels: { supportedOnEdition: true, voiceNoteReady: false }, autoReply: true,
    }));
  });

  it("on a trial box opens the pop-up instead of installing the box's voice", async () => {
    trial = true;
    render(<VoiceOutputPanel active />);
    const fix = await screen.findByTestId("voice-channel-voice-notes-fix");
    await wait(50);
    fireEvent.click(fix);
    expect((await dialog()).dataset.feature).toBe("localAi");
    expect(postedTo("/setup-api/tts/install")).toEqual([]);
  });

  it("on any other box repairs it as before", async () => {
    render(<VoiceOutputPanel active />);
    fireEvent.click(await screen.findByTestId("voice-channel-voice-notes-fix"));
    await waitFor(() => expect(postedTo("/setup-api/tts/install")).toHaveLength(1));
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
  });
});

describe("Settings → Desktop & power", () => {
  function stubProfile(supported: boolean) {
    stubFetch((url) => {
      if (url === "/setup-api/system/desktop") return { supported, enabled: true, active: true, rebootRequired: false, defaultTarget: "graphical.target", displayManager: "gdm3" };
      if (url === "/setup-api/system/power-profile") return { supported, mode: "balanced", nvpmodelId: supported ? 0 : null, nvpmodelName: supported ? "MAXN" : "", clocksPinned: false };
      return undefined;
    });
  }

  it("on a trial box both switches open the pop-up, even where the box reads them as unsupported, and change nothing", async () => {
    trial = true;
    stubProfile(false);
    render(<SystemProfilePanel />);
    const perf = await screen.findByRole("switch", { name: "systemProfile.performanceLabel" });
    await waitFor(() => expect(perf).not.toBeDisabled());
    fireEvent.click(perf);
    expect((await dialog()).dataset.feature).toBe("device");
    fireEvent.click(screen.getByTestId("real-clawbox-only-close"));
    await waitFor(() => expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull());
    fireEvent.click(screen.getByRole("switch", { name: "systemProfile.desktopLabel" }));
    expect((await dialog()).dataset.feature).toBe("device");
    expect(posts).toEqual([]);
  });

  it("changes no boot target while /users/me could not be read, and asks again", async () => {
    trial = true;
    stubProfile(true);
    const fetchMock = vi.mocked(fetch);
    const base = fetchMock.getMockImplementation()!;
    let meDown = true;
    fetchMock.mockImplementation(async (input, init) => {
      if (input.toString().startsWith("/setup-api/users/me") && meDown) return json({ error: "down" }, 503);
      return base(input, init);
    });
    render(<SystemProfilePanel />);
    const desktop = await screen.findByRole("switch", { name: "systemProfile.desktopLabel" });
    await wait(50);
    meDown = false;
    fireEvent.click(desktop);
    await wait(50);
    expect(posts).toEqual([]);
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
    // Asked again on that press: now known to be a trial, the next press opens the pop-up.
    fireEvent.click(desktop);
    expect((await dialog()).dataset.feature).toBe("device");
    expect(posts).toEqual([]);
  });

  it("on any other box an unsupported switch stays greyed out, and a supported one acts as before", async () => {
    stubProfile(false);
    const { unmount } = render(<SystemProfilePanel />);
    const perf = await screen.findByRole("switch", { name: "systemProfile.performanceLabel" });
    await wait(50);
    expect(perf).toBeDisabled();
    unmount();

    stubProfile(true);
    render(<SystemProfilePanel />);
    fireEvent.click(await screen.findByRole("switch", { name: "systemProfile.performanceLabel" }));
    await waitFor(() => expect(postedTo("/setup-api/system/power-profile")).toEqual([{ url: "/setup-api/system/power-profile", body: { mode: "performance" } }]));
    expect(screen.queryByTestId("real-clawbox-only-dialog")).toBeNull();
  });
});
