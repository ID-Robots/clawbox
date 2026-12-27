import { readFileSync } from "fs";
import { resolve } from "path";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import SettingsApp, { type UISettings } from "@/components/SettingsApp";
import { resetHarnessCache } from "@/lib/client-harness";
import { dispatchOpenSettingsSection } from "@/lib/ui-events";

// Every test in this file mounts the WHOLE settings app — every panel, every
// status fetch, and now the pet picker as well. On a Jetson under full-suite
// load that mount alone eats most of the default 5 s budget, so these tests
// were failing on the clock rather than on an assertion. The work is real and
// the assertions are cheap; the budget is what was wrong.
vi.setConfig({ testTimeout: 20_000 });

vi.mock("@/lib/i18n", () => ({
  LANGUAGES: [{ code: "en", name: "English" }],
  I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useT: () => ({
    t: (key: string) => key,
    locale: "en",
    setLocale: vi.fn(),
  }),
}));

vi.mock("next/image", () => ({
  default: () => null,
}));

// Settings owns the timeout consequences; the overlay's own readiness state
// machine has a dedicated component suite. This button exposes that one
// callback while keeping the full Settings form and request lifecycle real.
vi.mock("@/components/TelegramConfiguringOverlay", () => ({
  default: ({ onTimeout }: { onTimeout: () => void }) => (
    <button type="button" data-testid="telegram-force-timeout" onClick={onTimeout}>
      Force Telegram timeout
    </button>
  ),
}));

const defaultUi: UISettings = {
  wallpaperId: "default",
  wpFit: "fill",
  wpBgColor: "#000000",
  wpOpacity: 100,
  mascotHidden: false,
  wallpapers: [{ id: "default", name: "Default" }],
  customWallpapers: [],
  onWallpaperChange: vi.fn(),
  onWpFitChange: vi.fn(),
  onWpBgColorChange: vi.fn(),
  onWpOpacityChange: vi.fn(),
  onMascotToggle: vi.fn(),
  onWallpaperUpload: vi.fn(),
  onCustomWallpaperDelete: vi.fn(),
};

const statsResponse = {
  overview: {
    hostname: "clawbox-test",
    os: "TestOS",
    kernel: "6.8.0",
    uptime: "1h",
    arch: "arm64",
    platform: "linux",
  },
  cpu: {
    usage: 12,
    model: "Test CPU",
    cores: 4,
    loadAvg: ["0.10", "0.12", "0.14"],
    speed: 1800,
  },
  memory: {
    total: 8 * 1024 * 1024 * 1024,
    used: 2 * 1024 * 1024 * 1024,
    free: 6 * 1024 * 1024 * 1024,
    usedPercent: 25,
    swap: {
      used: 0,
      total: 0,
      percent: 0,
    },
  },
  temperature: {
    value: 42,
    display: "42C",
  },
  gpu: {
    usage: 0,
  },
  storage: [],
  network: [],
  processes: [],
  timestamp: Date.now(),
};

function jsonResponse(data: unknown) {
  return Promise.resolve({
    ok: true,
    json: () => Promise.resolve(data),
  });
}

describe("SettingsApp factory reset overlay", () => {
  /** The whole settings app mounts here, so every panel's status call needs an
   *  answer. A test that wants one route to behave differently wraps this. */
  function defaultFetch(input: string | URL, init?: RequestInit) {
      const url = input.toString();

      if (url === "/setup-api/preferences" && init?.method === "POST") return jsonResponse({ ok: true });
      if (url.startsWith("/setup-api/system/stats")) return jsonResponse(statsResponse);
      if (url === "/setup-api/update/status") return jsonResponse({ phase: "idle", steps: [] });
      if (url === "/setup-api/update/versions") {
        return jsonResponse({
          clawbox: { current: "v1.0.0", target: null },
          openclaw: { current: "v1.0.0", target: null },
        });
      }
      if (url === "/setup-api/system/update-branch") return jsonResponse({ branch: "" });
      if (url === "/setup-api/wifi/status") return jsonResponse({ connected: false, ssid: null });
      if (url === "/setup-api/system/hotspot") return jsonResponse({ enabled: true, ssid: "ClawBox-Setup" });
      if (url === "/setup-api/ai-models/status") {
        return jsonResponse({
          connected: false,
          provider: null,
          providerLabel: null,
          mode: null,
          model: null,
        });
      }
      if (url === "/setup-api/ai-models/oauth/providers") return jsonResponse({ providers: [] });
      if (url === "/setup-api/providers/status") {
        return jsonResponse({
          harness: "openclaw",
          defaultProvider: "clawai",
          degraded: false,
          providers: [
            { id: "clawai", label: "ClawBox AI", state: "connected", isDefault: true, section: "ai" },
            { id: "anthropic", label: "Anthropic Claude", state: "disconnected", isDefault: false, section: "ai" },
          ],
        });
      }
      if (url === "/setup-api/setup/status") return jsonResponse({ setup_complete: false });
      if (url === "/setup-api/llamacpp/status") return jsonResponse({ installed: false });
      if (url === "/setup-api/ollama/status") return jsonResponse({ installed: false });
      if (url === "/setup-api/telegram/status") return jsonResponse({ configured: false });
      if (url === "/setup-api/setup/reset") return jsonResponse({ ok: true });

      return jsonResponse({});
  }

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(defaultFetch));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders the factory reset loading screen in a portal with progress steps", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);

    const { container } = render(<SettingsApp ui={defaultUi} />, { container: root });

    fireEvent.click(screen.getByTestId("settings-nav-power"));
    fireEvent.click(await screen.findByRole("button", { name: /factoryReset/ }));

    const confirmButton = screen.getByRole("button", { name: "settings.reset" });
    // TASK-443: the wipe cannot start on the dialog opening alone.
    expect(confirmButton).toBeDisabled();

    fireEvent.change(document.getElementById("factory-reset-password")!, { target: { value: "hunter2" } });
    fireEvent.change(document.getElementById("factory-reset-confirm")!, { target: { value: "RESET" } });
    expect(confirmButton).toBeEnabled();

    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith("/setup-api/setup/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "hunter2", confirm: "RESET" }),
      });
    });

    const overlay = await screen.findByRole("status");
    const progressDialog = screen.getByRole("dialog", { name: /settings\.resetting/ });
    expect(overlay).toBeInTheDocument();
    expect(overlay).toHaveAttribute("aria-live", "polite");
    expect(progressDialog).toHaveFocus();
    expect(document.body).toContainElement(overlay);
    expect(container).not.toContainElement(overlay);
    expect(root).toHaveAttribute("inert");
    expect(root).toHaveAttribute("aria-hidden", "true");
    fireEvent.keyDown(progressDialog, { key: "Escape" });
    expect(progressDialog).toBeInTheDocument();
    expect(progressDialog).toHaveFocus();
    expect(within(overlay).getAllByText("settings.erasingSettings")).toHaveLength(1);
    expect(within(overlay).getByText("settings.waitingOnline")).toBeInTheDocument();
    expect(within(overlay).getByText("settings.startingSetup")).toBeInTheDocument();
  });

  it("renders custom wallpaper removal beside, not inside, the selection control", async () => {
    render(<SettingsApp ui={{ ...defaultUi, customWallpapers: ["data:image/png;base64,AA=="] }} />);
    fireEvent.click(screen.getByRole("button", { name: /set\.look/ }));

    // Keys, not copy: the two names are `t()`-resolved now (they used to be
    // English template literals) and this suite stubs `t` with identity.
    const select = await screen.findByRole("button", { name: "settings.customWallpaper" });
    const remove = screen.getByRole("button", { name: "settings.removeCustomWallpaper" });
    expect(select).not.toContainElement(remove);
    // Always in sight, not only under a pointer: a phone has none.
    expect(remove).toBeVisible();
  });

  it("keeps the dialog up and shows why when the box refuses the reset", async () => {
    vi.stubGlobal("fetch", vi.fn((input: string | URL, init?: RequestInit) => {
      if (input.toString() === "/setup-api/setup/reset") {
        return Promise.resolve(new Response(JSON.stringify({ error: "Incorrect password" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }));
      }
      return defaultFetch(input, init);
    }));

    render(<SettingsApp ui={defaultUi} />);

    fireEvent.click(screen.getByTestId("settings-nav-power"));
    fireEvent.click(await screen.findByRole("button", { name: /factoryReset/ }));
    fireEvent.change(document.getElementById("factory-reset-password")!, { target: { value: "wrong" } });
    fireEvent.change(document.getElementById("factory-reset-confirm")!, { target: { value: "RESET" } });
    fireEvent.click(screen.getByRole("button", { name: "settings.reset" }));

    // The old flow went straight to the "erasing..." overlay without reading
    // the response, so a refusal was indistinguishable from a wipe in progress.
    expect(await screen.findByRole("alert")).toHaveTextContent("Incorrect password");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(document.getElementById("factory-reset-confirm")).toBeInTheDocument();
  });

  it("does not enter reconnect polling when the reset request never reaches the box", async () => {
    vi.stubGlobal("fetch", vi.fn((input: string | URL, init?: RequestInit) => {
      if (input.toString() === "/setup-api/setup/reset") {
        return Promise.reject(new TypeError("network offline"));
      }
      return defaultFetch(input, init);
    }));

    render(<SettingsApp ui={defaultUi} />);
    fireEvent.click(screen.getByTestId("settings-nav-power"));
    fireEvent.click(await screen.findByRole("button", { name: /factoryReset/ }));
    fireEvent.change(document.getElementById("factory-reset-password")!, { target: { value: "hunter2" } });
    fireEvent.change(document.getElementById("factory-reset-confirm")!, { target: { value: "RESET" } });
    fireEvent.click(screen.getByRole("button", { name: "settings.reset" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("settings.connectionFailed");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(document.getElementById("factory-reset-confirm")).toBeInTheDocument();
  });

  it("hard timeout aborts and invalidates a late successful reset-status response", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let acceptedAt = 0;
    let lateResolve: ((response: Response) => void) | null = null;
    let lateSignal: AbortSignal | undefined;
    try {
      vi.stubGlobal("fetch", vi.fn((input: string | URL, init?: RequestInit) => {
        const url = input.toString();
        if (url === "/setup-api/setup/reset") {
          acceptedAt = Date.now();
          return jsonResponse({ success: true });
        }
        if (url === "/setup-api/setup/status" && acceptedAt > 0) {
          // Polls normally answer "not back yet". The final poll starts one
          // second before the five-minute hard deadline and deliberately
          // ignores abort, like a cache/transport that has already received
          // the response bytes but has not resolved its promise yet.
          if (Date.now() - acceptedAt >= 299_000) {
            lateSignal = init?.signal as AbortSignal | undefined;
            return new Promise<Response>((resolve) => { lateResolve = resolve; });
          }
          return Promise.resolve(new Response("{}", { status: 503 }));
        }
        return defaultFetch(input, init);
      }));

      render(<SettingsApp ui={defaultUi} />);
      fireEvent.click(screen.getByTestId("settings-nav-power"));
      fireEvent.click(await screen.findByRole("button", { name: /factoryReset/ }));
      fireEvent.change(document.getElementById("factory-reset-password")!, { target: { value: "hunter2" } });
      fireEvent.change(document.getElementById("factory-reset-confirm")!, { target: { value: "RESET" } });
      fireEvent.click(screen.getByRole("button", { name: "settings.reset" }));
      await screen.findByRole("status");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(Math.max(0, acceptedAt + 299_100 - Date.now()));
      });
      await waitFor(() => expect(lateResolve).not.toBeNull());

      await act(async () => {
        await vi.advanceTimersByTimeAsync(Math.max(0, acceptedAt + 300_100 - Date.now()));
      });
      expect(lateSignal?.aborted).toBe(true);
      expect(await screen.findByRole("dialog", { name: "settings.factoryResetTitle" })).toBeInTheDocument();
      expect(screen.queryByRole("status")).toBeNull();

      const timersBeforeLateSuccess = vi.getTimerCount();
      await act(async () => {
        lateResolve?.(new Response("{}", { status: 200 }));
        await Promise.resolve();
      });

      // The stale success neither re-enters the progress UI nor schedules the
      // 1.5 s redirect; settling its own request timeout removes one timer.
      expect(screen.getByRole("dialog", { name: "settings.factoryResetTitle" })).toBeInTheDocument();
      expect(screen.queryByRole("status")).toBeNull();
      expect(vi.getTimerCount()).toBeLessThan(timersBeforeLateSuccess);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes the reset dialog on Escape and clears what was typed", async () => {
    render(<SettingsApp ui={defaultUi} />);

    fireEvent.click(screen.getByTestId("settings-nav-power"));
    const trigger = await screen.findByRole("button", { name: /factoryReset/ });
    trigger.focus();
    fireEvent.click(trigger);
    const password = document.getElementById("factory-reset-password")!;
    const cancel = screen.getByRole("button", { name: "cancel" });

    expect(password).toHaveFocus();
    fireEvent.keyDown(password, { key: "Tab", shiftKey: true });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(password).toHaveFocus();

    fireEvent.change(password, { target: { value: "hunter2" } });

    fireEvent.keyDown(password, { key: "Escape" });

    await waitFor(() => {
      expect(document.getElementById("factory-reset-confirm")).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();

    // Reopening must not hand the next caller the last password typed.
    fireEvent.click(screen.getByRole("button", { name: /factoryReset/ }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(document.getElementById("factory-reset-password")).toHaveValue("");
  });

  it("aborts an active Telegram configure request on readiness timeout and enables retry", async () => {
    let configureSignal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn((input: string | URL, init?: RequestInit) => {
      if (input.toString() === "/setup-api/telegram/configure") {
        configureSignal = init?.signal as AbortSignal | undefined;
        return new Promise((_resolve, reject) => {
          configureSignal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          }, { once: true });
        });
      }
      return defaultFetch(input, init);
    }));

    const { container } = render(<SettingsApp ui={defaultUi} />);
    const nav = container.querySelector("nav");
    if (!nav) throw new Error("desktop sidebar nav did not render");
    const channels = [...nav.querySelectorAll("button")]
      .find((button) => (button.textContent ?? "").includes("set.channels"));
    if (!channels) throw new Error("Messaging Channels nav entry did not render");
    fireEvent.click(channels);
    fireEvent.click(await screen.findByTestId("settings-channel-telegram"));

    const token = await screen.findByLabelText("settings.botToken");
    fireEvent.change(token, { target: { value: "123456789:test-token" } });
    fireEvent.click(screen.getByRole("button", { name: /settings\.connect$/ }));

    await waitFor(() => expect(configureSignal).toBeDefined());
    fireEvent.click(await screen.findByTestId("telegram-force-timeout"));

    await waitFor(() => expect(configureSignal?.aborted).toBe(true));
    const retry = await screen.findByRole("button", { name: /settings\.connect$/ });
    expect(retry).toBeEnabled();
    expect(await screen.findByText("settings.connectionFailed")).toBeInTheDocument();
  });

  /** Render, open Messaging Channels → Telegram, type a token, press Connect. */
  async function submitTelegramToken() {
    const { container } = render(<SettingsApp ui={defaultUi} />);
    const nav = container.querySelector("nav");
    if (!nav) throw new Error("desktop sidebar nav did not render");
    const channels = [...nav.querySelectorAll("button")]
      .find((button) => (button.textContent ?? "").includes("set.channels"));
    if (!channels) throw new Error("Messaging Channels nav entry did not render");
    fireEvent.click(channels);
    fireEvent.click(await screen.findByTestId("settings-channel-telegram"));
    const token = await screen.findByLabelText("settings.botToken");
    fireEvent.change(token, { target: { value: "123456789:test-token" } });
    fireEvent.click(screen.getByRole("button", { name: /settings\.connect$/ }));
  }

  /**
   * The 502 exception this branch gave the token save is for the ROUTE's own
   * pending answer — `success` plus the warning that explains it. A cloudflared
   * or nginx 502 has an HTML body and may never have reached the box, so it
   * stays the failure it is, and says so in the card's own words: an unguarded
   * `res.json()` used to throw and put its parse error in front of the owner
   * instead.
   */
  it("does not accept a bare proxy 502 as a saved Telegram token", async () => {
    vi.stubGlobal("fetch", vi.fn((input: string | URL, init?: RequestInit) => {
      if (input.toString() === "/setup-api/telegram/configure") {
        return Promise.resolve(new Response("<html>502 Bad Gateway</html>", { status: 502 }));
      }
      return defaultFetch(input, init);
    }));

    await submitTelegramToken();

    expect(await screen.findByText("settings.failedSave")).toBeInTheDocument();
    expect(screen.queryByText("settings.telegramConfigured")).not.toBeInTheDocument();
    expect(screen.queryByText(/is not valid JSON/)).not.toBeInTheDocument();
  });

  it("does not accept a 502 that carries no warning as a saved Telegram token", async () => {
    // A JSON 502 whose body has `success` but no sentence is not the route's
    // pending answer — it only ever sends that 502 WITH the warning. Taking the
    // status alone would flip the card to configured and clear the token over a
    // save nothing has confirmed.
    vi.stubGlobal("fetch", vi.fn((input: string | URL, init?: RequestInit) => {
      if (input.toString() === "/setup-api/telegram/configure") {
        return Promise.resolve(new Response(JSON.stringify({ success: true }), {
          status: 502,
          headers: { "content-type": "application/json" },
        }));
      }
      return defaultFetch(input, init);
    }));

    await submitTelegramToken();

    expect(await screen.findByText("settings.failedSave")).toBeInTheDocument();
    expect(screen.queryByText("settings.telegramConfigured")).not.toBeInTheDocument();
  });

  /**
   * The hostname save takes a 502 as "renamed, but the gateway has not come
   * back with the new allowed origins", and goes straight on to the reboot
   * that completes the rename. That exception belongs to the ROUTE's own
   * pending answer, which sends `success: true` — and `res.json()` is an open
   * record, so a body whose `success` is a truthy STRING must not buy the
   * reboot. Taking it would restart the box over a rename that never landed
   * and bring it back on a name nothing serves, with a green "restarting"
   * message in front of the owner. Same strict form the Telegram saves above
   * and /setup-api/providers/default already use.
   */
  it("does not take a 502 whose success is a truthy non-boolean as a rename", async () => {
    const posted: string[] = [];
    vi.stubGlobal("fetch", vi.fn((input: string | URL, init?: RequestInit) => {
      const url = input.toString();
      if (init?.method === "POST") posted.push(url);
      if (url === "/setup-api/system/hostname" && init?.method === "POST") {
        return Promise.resolve(new Response(JSON.stringify({ success: "false" }), {
          status: 502,
          headers: { "content-type": "application/json" },
        }));
      }
      return defaultFetch(input, init);
    }));

    const { container } = render(<SettingsApp ui={defaultUi} />);
    const nav = container.querySelector("nav");
    if (!nav) throw new Error("desktop sidebar nav did not render");
    const network = [...nav.querySelectorAll("button")]
      .find((button) => (button.textContent ?? "").includes("set.wifi"));
    if (!network) throw new Error("Network nav entry did not render");
    fireEvent.click(network);

    fireEvent.click(await screen.findByTestId("settings-rename"));
    const field = await screen.findByPlaceholderText("clawbox");
    fireEvent.change(field, { target: { value: "newbox" } });
    const card = field.closest(".k-plate");
    if (!card) throw new Error("Local URL card did not render");
    fireEvent.click(within(card as HTMLElement).getByRole("button", { name: "settings.save" }));
    fireEvent.click(await screen.findByRole("button", { name: "settings.saveAndRestart" }));

    await waitFor(() => expect(posted).toContain("/setup-api/system/hostname"));
    // The save settles into exactly one of its two messages, and the reboot is
    // requested in the same synchronous block as the success one — so once a
    // message is on screen the reboot has either gone out or been skipped.
    await screen.findByText(/^settings\.hostname(SaveFailed|Restarting)$/);
    expect(posted).not.toContain("/setup-api/system/power");
    expect(screen.getByText("settings.hostnameSaveFailed")).toBeInTheDocument();
  });

  it.each([
    ["with its reason", { error: "An update is running." }, "An update is running."],
    ["with none", null, "tray.powerFailed"],
  ])("stays where it is when the box refuses the restart that a new name needs, and says why (%s)", async (_how, refusal, says) => {
    vi.stubGlobal("fetch", vi.fn((input: string | URL, init?: RequestInit) => {
      const url = input.toString();
      const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
      if (url === "/setup-api/system/hostname" && init?.method === "POST") return json({ success: true, hostname: "newbox" });
      if (url === "/setup-api/system/power" && init?.method === "POST") return json(refusal, 409);
      return defaultFetch(input, init);
    }));
    const { container } = render(<SettingsApp ui={defaultUi} />);
    fireEvent.click([...container.querySelectorAll("nav button")].find((button) => (button.textContent ?? "").includes("set.wifi"))!);
    fireEvent.click(await screen.findByTestId("settings-rename"));
    const field = await screen.findByPlaceholderText("clawbox");
    fireEvent.change(field, { target: { value: "newbox" } });
    fireEvent.click(within(field.closest(".k-plate") as HTMLElement).getByRole("button", { name: "settings.save" }));
    fireEvent.click(await screen.findByRole("button", { name: "settings.saveAndRestart" }));
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(screen.queryByText("settings.hostnameRestarting")).toBeNull();
    expect(within(field.closest(".k-plate") as HTMLElement).getByRole("button", { name: "settings.save" })).toBeEnabled();
  });

  it("kicks off the ClawBox AI device-auth handshake when the desktop deep-link event is fired", async () => {
    const pendingWindow = window as Window & {
      __clawboxPendingSettingsSection?: string;
      __clawboxPendingClawAiOffer?: boolean;
    };
    pendingWindow.__clawboxPendingSettingsSection = "ai";
    pendingWindow.__clawboxPendingClawAiOffer = true;

    render(<SettingsApp ui={defaultUi} />);

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        "/setup-api/ai-models/clawai/start",
        expect.objectContaining({ method: "POST" }),
      );
    });
    // The legacy "Paste your token here" dialog has been retired in
    // favour of the device-code flow; assert it stays gone so a
    // regression that re-mounts it would fail loudly here.
    expect(screen.queryByRole("dialog", { name: /ClawBox AI token setup/i })).not.toBeInTheDocument();
  });

  it("selects ClawBox AI when the desktop provider deep-link is fired", async () => {
    const pendingWindow = window as Window & {
      __clawboxPendingSettingsSection?: string;
      __clawboxPendingAiProvider?: string;
    };
    pendingWindow.__clawboxPendingSettingsSection = "ai";
    pendingWindow.__clawboxPendingAiProvider = "clawai";

    render(<SettingsApp ui={defaultUi} />);

    // Straight on its own page, with nothing else of the AI page around it.
    expect(await screen.findByTestId("ai-connect-clawai")).toBeInTheDocument();
    expect(screen.queryByTestId("settings-ai-tabs")).not.toBeInTheDocument();
  });

});

describe("SettingsApp desktop nav overflow contract", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn((input: string | URL) => {
      const url = input.toString();
      if (url.startsWith("/setup-api/system/stats")) return jsonResponse(statsResponse);
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // The sidebar grew past the window once (Email/Discord/WhatsApp were added)
  // and painted its last sections outside the Settings frame. The contract is
  // structural, not a height keyed to today's list: the nav owns a scrollport,
  // the row clips, and no item may be squashed to make the list fit.
  function renderDesktop() {
    const { container } = render(<SettingsApp ui={defaultUi} />);
    const nav = container.querySelector("nav");
    if (!nav) throw new Error("desktop sidebar nav did not render");
    const row = nav.closest(".k-frame");
    if (!row) throw new Error("sidebar has no layout row");
    const side = nav.closest(".k-side");
    const content = side?.nextElementSibling;
    if (!side || !content) throw new Error("content pane did not render");
    return { row, nav, content };
  }

  /** The kit's own stylesheet: jsdom lays nothing out, so the rules themselves are what is held. */
  const css = readFileSync(resolve(process.cwd(), "src/components/kit/kit.css"), "utf8");
  const rule = (selector: string) => css.split("\n").find((line) => line.startsWith(`${selector} {`)) ?? "";

  it("gives the sidebar its own scrollport so a long section list scrolls", () => {
    const { nav } = renderDesktop();
    expect(nav).toHaveClass("k-nav");
    // Without min-height 0 a flex child refuses to shrink below its content height.
    expect(rule(".k-nav")).toMatch(/min-height: 0;.*overflow-y: auto/);
  });

  it("clips the layout row so the nav can never paint outside the window", () => {
    const { row } = renderDesktop();
    expect(row).toHaveClass("k-frame");
    expect(rule(".k-frame")).toMatch(/height: 100%;.*overflow: hidden/);
  });

  it("lets the content pane fill its column and scroll independently", () => {
    const { content } = renderDesktop();
    expect(content).toHaveClass("k-main");
    expect(rule(".k-main")).toMatch(/flex: 1; min-width: 0; min-height: 0; overflow-y: auto/);
  });
});

/**
 * TASK follow-up: the AI section's own "Status" card duplicated the AI
 * Providers hero — same provider, same model, same "connected", stacked
 * directly above it. It was suppressed on hermes only because that was the one
 * edition with a hero; now that the OpenClaw panel opens with the same hero,
 * the reason applies on every edition and the card is gone from all of them.
 */
describe("SettingsApp — the AI section never doubles the provider hero", () => {
  function stubForEdition(edition: "hermes" | "openclaw") {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = input.toString();
        if (url === "/setup-api/harness/active") {
          return jsonResponse({ active: edition, edition });
        }
        if (url.startsWith("/setup-api/system/stats")) return jsonResponse(statsResponse);
        if (url === "/setup-api/setup/status") {
          return jsonResponse({ setup_complete: true, ai_model_configured: true });
        }
        if (url === "/setup-api/ai-models/status") {
          return jsonResponse({
            connected: true,
            provider: edition === "hermes" ? "anthropic" : "clawai",
            providerLabel: edition === "hermes" ? "Anthropic" : "ClawBox AI",
            mode: null,
            model: edition === "hermes" ? "claude-fable-5" : "deepseek-v4-flash",
            clawaiTier: null,
          });
        }
        if (url === "/setup-api/ai-models/oauth/providers") return jsonResponse({ providers: [] });
        if (url === "/setup-api/providers/status") {
          return jsonResponse({
            harness: edition,
            defaultProvider: edition === "hermes" ? "anthropic" : "clawai",
            degraded: false,
            providers: [
              {
                id: edition === "hermes" ? "anthropic" : "clawai",
                label: edition === "hermes" ? "Anthropic" : "ClawBox AI",
                state: "connected",
                isDefault: true,
                section: "ai",
              },
            ],
          });
        }
        // HermesProviderConfig's own reads (only exercised on the hermes path).
        if (url === "/setup-api/hermes/clawai") {
          return jsonResponse({ hasToken: false, tier: "flash", tierStored: null, active: false, model: "" });
        }
        if (url === "/setup-api/hermes/oauth") return jsonResponse({ providers: [] });
        if (url.startsWith("/setup-api/hermes/models")) {
          return jsonResponse({ provider: "anthropic", current: "claude-fable-5", models: [] });
        }
        if (url === "/setup-api/llamacpp/status") return jsonResponse({ installed: false });
        if (url === "/setup-api/ollama/status") return jsonResponse({ installed: false });
        return jsonResponse({});
      }),
    );
  }

  beforeEach(() => {
    resetHarnessCache();
    const pending = window as Window & { __clawboxPendingSettingsSection?: string };
    pending.__clawboxPendingSettingsSection = "ai";
  });

  afterEach(() => {
    resetHarnessCache();
    vi.unstubAllGlobals();
  });

  /** The connect panel is behind one press now; the accounts in use stand over it. */
  const openConnect = async () => fireEvent.click(await screen.findByTestId("settings-ai-connect"));

  it.each(["hermes", "openclaw"] as const)("says once which AI answers, on %s", async (edition) => {
    stubForEdition(edition);
    render(<SettingsApp ui={defaultUi} />);
    await openConnect();
    // The line at the top of the page says it: the page to connect one does not repeat it.
    expect(screen.queryByTestId("provider-default-hero")).not.toBeInTheDocument();
    expect(screen.queryByText("settings.status")).not.toBeInTheDocument();
    expect(screen.queryByTestId("settings-ai-now")).not.toBeInTheDocument();
  });
});

/**
 * The Messaging Channels hub — one sidebar entry for every outside service the assistant
 * can be reached through, in the shape of GNOME's Online Accounts. The four
 * connectors keep their own panes (and their deep links); what changed is that
 * the sidebar stopped carrying four near-identical rows.
 */
describe("SettingsApp messaging channels hub", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn((input: string | URL) => {
      const url = input.toString();
      if (url.startsWith("/setup-api/system/stats")) return jsonResponse(statsResponse);
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function navButtons(container: HTMLElement): HTMLElement[] {
    const nav = container.querySelector("nav");
    if (!nav) throw new Error("desktop sidebar nav did not render");
    return [...nav.querySelectorAll("button")] as HTMLElement[];
  }

  it("carries one Messaging Channels entry instead of a row per channel", () => {
    const { container } = render(<SettingsApp ui={defaultUi} />);
    const labels = navButtons(container).map((b) => b.textContent ?? "");

    // Each row's text carries its label plus an sr-only status line, so these
    // are substring checks rather than exact matches.
    expect(labels.some((l) => l.includes("set.channels"))).toBe(true);
    for (const gone of ["settings.telegram", "settings.email", "settings.whatsapp", "settings.discord"]) {
      expect(labels.some((l) => l.includes(gone))).toBe(false);
    }
  });

  it("lists every channel on the hub page, each opening its own settings", async () => {
    const { container } = render(<SettingsApp ui={defaultUi} />);
    const accounts = navButtons(container).find((b) => (b.textContent ?? "").includes("set.channels"));
    if (!accounts) throw new Error("Messaging Channels nav entry did not render");
    fireEvent.click(accounts);

    const list = await screen.findByTestId("settings-channels-list");
    for (const id of ["telegram", "email", "whatsapp", "discord"]) {
      expect(within(list).getByTestId(`settings-channel-${id}`)).toBeInTheDocument();
    }

    // A row opens that connector's pane, and the pane offers the way back —
    // the sidebar no longer has a row of its own to return to.
    fireEvent.click(screen.getByTestId("settings-channel-telegram"));
    expect(await screen.findByTestId("settings-channels-back")).toBeInTheDocument();
    expect(screen.queryByTestId("settings-channels-list")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("settings-channels-back"));
    expect(await screen.findByTestId("settings-channels-list")).toBeInTheDocument();
  });

  it("keeps the entry lit while a channel pane is open", async () => {
    const { container } = render(<SettingsApp ui={defaultUi} />);
    const accountsButton = () =>
      navButtons(container).find((b) => (b.textContent ?? "").includes("set.channels"))!;
    fireEvent.click(accountsButton());
    fireEvent.click(await screen.findByTestId("settings-channel-discord"));

    await waitFor(() => expect(screen.getByTestId("settings-channels-back")).toBeInTheDocument());
    expect(accountsButton()).toHaveAttribute("aria-current", "page");
  });
});

/**
 * Providers and Local AI are neighbouring sidebar entries, each with its own
 * provider list on top: cloud sign-ins on Providers, the on-device model and
 * the inventory of everything on the box on Local AI. The old "localModels"
 * section id survives as a deep link that lands on Local AI.
 */
describe("SettingsApp providers and Local AI pages", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn((input: string | URL) => {
      const url = input.toString();
      if (url.startsWith("/setup-api/system/stats")) return jsonResponse(statsResponse);
      if (url.startsWith("/setup-api/providers/status")) {
        return jsonResponse({ harness: "openclaw", providers: [], defaultProvider: null, degraded: false });
      }
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function navButtons(container: HTMLElement): HTMLElement[] {
    const nav = container.querySelector("nav");
    if (!nav) throw new Error("desktop sidebar nav did not render");
    return [...nav.querySelectorAll("button")] as HTMLElement[];
  }

  it("carries one AI entry for the online AI and the one on the box, and no Local Models or AI Provider rows", () => {
    const { container } = render(<SettingsApp ui={defaultUi} />);
    const labels = navButtons(container).map((b) => b.textContent ?? "");
    expect(labels.some((l) => l.includes("set.ai"))).toBe(true);
    expect(labels.some((l) => l.includes("settings.localModels"))).toBe(false);
    expect(labels.some((l) => l.includes("settings.aiProvider"))).toBe(false);
    // The AI on this box is the second tab of the same page.
    fireEvent.click(navButtons(container).find((b) => (b.textContent ?? "").includes("set.ai"))!);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["set.ai.online", "set.ai.onBox"]);
  });

  it("keeps the engine and the assistant's own work on pages of their own under Advanced, and off System", async () => {
    // Both used to sit at the top of System, where their switches pushed the
    // device's own figures off the screen (the owner's request, 2026-09-07).
    // The background-jobs panel draws nothing until its status answers, so
    // the stub answers it here.
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => (
      input.toString() === "/setup-api/background-jobs"
        ? jsonResponse({ harness: "openclaw", degraded: false, jobs: [{ id: "checkIns", enabled: false, supported: true, key: "agents.defaults.heartbeat.every" }] })
        : input.toString() === "/setup-api/harness/mcp"
          ? jsonResponse({ enabled: true, registered: { openclaw: true, hermes: null } })
          : inner(input, init)
    )));
    const { container } = render(<SettingsApp ui={defaultUi} />);
    // Rare and technical: shut until asked for.
    expect(navButtons(container).some((b) => (b.textContent ?? "").includes("set.harness"))).toBe(false);
    fireEvent.click(screen.getByTestId("settings-nav-more"));
    expect(navButtons(container).some((b) => (b.textContent ?? "").includes("set.harness"))).toBe(true);

    window.dispatchEvent(new CustomEvent("clawbox:open-settings-section", { detail: { section: "harness" } }));
    const page = await screen.findByTestId("settings-harness-page");
    expect(within(page).getByText("settings.harnessTitle")).toBeInTheDocument();
    // The assistant's device tools switch stands under the picker (owner's request, 2026-09-15).
    expect(await within(page).findByTestId("clawbox-mcp-panel")).toBeInTheDocument();

    window.dispatchEvent(new CustomEvent("clawbox:open-settings-section", { detail: { section: "jobs" } }));
    expect(await screen.findByTestId("settings-background-jobs")).toBeInTheDocument();

    window.dispatchEvent(new CustomEvent("clawbox:open-settings-section", { detail: { section: "system" } }));
    await waitFor(() => expect(screen.queryByTestId("settings-harness-page")).toBeNull());
    expect(screen.queryByText("settings.harnessTitle")).toBeNull();
    expect(screen.queryByTestId("settings-background-jobs")).toBeNull();
    expect(screen.queryByTestId("clawbox-mcp-panel")).toBeNull();
  });

  it("carries no Coding Agent section — its settings live in the Coding Agent app now", async () => {
    // The switch, folder, effort and GitHub card moved back into the app at
    // the owner's request; the sidebar must not offer a dead entry, and the
    // old section id must not open a panel here.
    const { container } = render(<SettingsApp ui={defaultUi} />);
    const labels = navButtons(container).map((b) => b.textContent ?? "");
    expect(labels.some((l) => l.includes("settings.codingAgent"))).toBe(false);

    window.dispatchEvent(new CustomEvent("clawbox:open-settings-section", { detail: { section: "codingAgent" } }));
    expect(screen.queryByTestId("coding-agent-settings-panel")).toBeNull();
  });

  it("opens on Home, not on the list of AI credentials", async () => {
    // Settings used to land on Providers, so the first thing it showed was a
    // list of AI credentials. Home says how the box is and what waits for the owner.
    const { container } = render(<SettingsApp ui={defaultUi} />);
    expect(within(container.querySelector("nav")!).getByTestId("settings-nav-home")).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("settings-home-verdict")).toBeInTheDocument();
    expect(screen.queryByTestId("ai-provider-list")).toBeNull();
  });

  it("names the language picker after its heading, so a screen reader hears both", () => {
    // A <label> headed this card and pointed at nothing: htmlFor only binds to
    // form controls, and the control here is a button. Naming the button after
    // the heading ALONE would be the other half-fix — it would take away the
    // one thing the button already said, which language is on it.
    const { container } = render(<SettingsApp ui={defaultUi} />);
    fireEvent.click(screen.getByTestId("settings-nav-appearance"));
    const button = container.querySelector<HTMLButtonElement>("#settings-language-button");
    if (!button) throw new Error("the language picker did not render");
    expect([...container.querySelectorAll("label")].some((label) => label.textContent?.includes("settings.language"))).toBe(false);
    expect(button.getAttribute("aria-labelledby")).toBe("settings-language-label settings-language-button");
    expect(container.querySelector("#settings-language-label")?.textContent).toBe("settings.language");
    expect(button.getAttribute("aria-haspopup")).toBe("listbox");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
  });

  it("shows the accounts on AI, and the grouped on-device page on its second tab", async () => {
    const { container } = render(<SettingsApp ui={defaultUi} />);
    const providers = navButtons(container).find((b) => (b.textContent ?? "").includes("set.ai"));
    if (!providers) throw new Error("Providers nav entry did not render");
    fireEvent.click(providers);
    expect(await screen.findByTestId("ai-provider-list")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("settings-ai-tab-box"));
    // One grouped page for everything on the box (it loads its inventory first).
    expect(await screen.findByTestId("local-ai-loading")).toBeInTheDocument();
    expect(screen.queryByTestId("settings-local-ai-step")).not.toBeInTheDocument();
  });

  it("lands the old Local Models deep link on Local AI and keeps that entry lit", async () => {
    const { container } = render(<SettingsApp ui={defaultUi} />);
    window.dispatchEvent(new CustomEvent("clawbox:open-settings-section", { detail: { section: "localModels" } }));
    expect(await screen.findByTestId("local-ai-loading")).toBeInTheDocument();
    expect(navButtons(container).find((b) => (b.textContent ?? "").includes("set.ai"))).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("settings-ai-tab-box")).toHaveAttribute("aria-selected", "true");
  });

  // The dispatcher cannot know whether Settings is up, so it always does both:
  // leaves the cold-open handoff on `window` AND fires the event. When Settings
  // IS up this path applies it, and the handoff has to be taken here too —
  // left behind, the NEXT cold open of Settings silently lands on whatever
  // section some earlier deep link asked for.
  it("takes the cold-open handoff when the event path is the one that applied it", async () => {
    const pending = window as Window & { __clawboxPendingSettingsSection?: string };
    delete pending.__clawboxPendingSettingsSection;
    const { container } = render(<SettingsApp ui={defaultUi} />);
    pending.__clawboxPendingSettingsSection = "localModels";
    window.dispatchEvent(new CustomEvent("clawbox:open-settings-section", { detail: { section: "localModels" } }));
    expect(await screen.findByTestId("local-ai-loading")).toBeInTheDocument();
    expect(navButtons(container).find((b) => (b.textContent ?? "").includes("set.ai"))).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("settings-ai-tab-box")).toHaveAttribute("aria-selected", "true");
    expect(pending.__clawboxPendingSettingsSection).toBeUndefined();
  });

  // TASK-2379, the state found on the board that failed nano tests 66/99: the
  // owner's saved desktop held a Settings window, so the desktop brought it
  // back on load — mounted, on Appearance — before anything asked for a
  // section. The test then left only the COLD-open handoff on `window` and
  // opened the app, which for a window already up is a focus: Settings stayed
  // on Appearance, and Local AI's memory-search row was never drawn although
  // the box's inventory carried it. The box's own links send the event as well
  // (dispatchOpenSettingsSection), and that reaches the window that is up.
  it("moves a Settings window the desktop brought back to Local AI and its memory-search row, through the event the box's links send", async () => {
    const memoryRow = {
      id: "embeddings", name: "Memory search", nameCode: "memorySearch", kind: "embedding",
      runtime: "Qwen 3 via llama.cpp", runtimeCode: "modelVia", installed: false, enabled: null,
      running: "not-installed", diskBytes: null, memoryBytes: null, control: "none", managedBy: "clawkeep",
      detailCode: "embeddingsNotInstalled", detail: "Not installed. Set it up in Memory Shard.",
      params: { model: "Qwen 3", via: "llama.cpp" },
    };
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => (
      input.toString() === "/setup-api/local-models"
        ? jsonResponse({ models: [memoryRow], unavailable: [] })
        : inner(input, init)
    )));
    const pending = window as Window & { __clawboxPendingSettingsSection?: string };
    delete pending.__clawboxPendingSettingsSection;
    // The window the saved desktop restored: up, on its default page, so the
    // box's memory-search row is nowhere on screen.
    const { container } = render(<SettingsApp ui={defaultUi} />);
    const local = navButtons(container).find((b) => (b.textContent ?? "").includes("set.ai"))!;
    expect(local).not.toHaveAttribute("aria-current");
    expect(screen.queryByTestId("local-ai-loading")).toBeNull();
    expect(screen.queryByTestId("local-model-embeddings")).toBeNull();

    // The box's own link: the same window moves to Local AI, which draws the
    // memory-search row with its Install.
    act(() => dispatchOpenSettingsSection("localAi"));
    const row = await screen.findByTestId("local-model-embeddings");
    expect(within(row).getByTestId("local-model-action-embeddings-install")).toBeInTheDocument();
    expect(local).toHaveAttribute("aria-current", "page");
    expect(pending.__clawboxPendingSettingsSection).toBeUndefined();
  });
});

/**
 * TASK-608. The Telegram progress-streaming switch keeps its new position when
 * the route answers "saved, but the gateway is not serving it yet" — which is
 * right, the setting IS on disk. What was missing is the half that says so: the
 * client read the status code and never the body, so the toggle moved and
 * nothing on screen explained that it was not live.
 */
describe("SettingsApp Telegram progress streaming — saved but not live yet", () => {
  function stubFetch(streamingPost: () => Response) {
    vi.stubGlobal("fetch", vi.fn((input: string | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.startsWith("/setup-api/system/stats")) return jsonResponse(statsResponse);
      if (url === "/setup-api/telegram/status") {
        return jsonResponse({ configured: true, username: "clawbot", firstName: "Claw", link: "https://t.me/clawbot" });
      }
      if (url === "/setup-api/telegram/streaming") {
        return init?.method === "POST" ? Promise.resolve(streamingPost()) : jsonResponse({ enabled: true });
      }
      return jsonResponse({});
    }));
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function openTelegramPane() {
    const { container } = render(<SettingsApp ui={defaultUi} />);
    const nav = container.querySelector("nav");
    if (!nav) throw new Error("desktop sidebar nav did not render");
    const accounts = [...nav.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").includes("set.channels"),
    ) as HTMLElement | undefined;
    if (!accounts) throw new Error("Messaging Channels nav entry did not render");
    fireEvent.click(accounts);
    fireEvent.click(await screen.findByTestId("settings-channel-telegram"));
    return screen.findByRole("switch", { name: "settings.telegramProgress" });
  }

  it("says the switch is not live yet when the gateway has not finished restarting", async () => {
    // 200 + warning: the route's answer for a restart that WAS taken and is
    // still binding. The switch must stay where the owner put it, and the
    // sentence must reach them.
    stubFetch(() => jsonResponse({
      success: true,
      restarted: false,
      warning: "Saved, but the gateway has not finished restarting — progress streaming applies once it is serving again.",
    }) as unknown as Response);

    const toggle = await openTelegramPane();
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    fireEvent.click(toggle);

    // waitFor on the TEXT: the region is mounted in every state, so finding the
    // node proves nothing.
    await waitFor(() =>
      expect(screen.getByTestId("telegram-streaming-notice")).toHaveTextContent(/has not finished restarting/));
    expect(toggle).toHaveAttribute("aria-checked", "false");
  });

  it("does not render a bare proxy 502 as a save", async () => {
    // cloudflared and nginx both answer 502 with an HTML body, which the
    // client's `.catch` turns into `{}`. That request may never have reached the
    // box, so the optimistic switch has to go back — the same guard
    // /setup-api/providers/default and ChatPopup apply to the same hazard.
    stubFetch(() => new Response("<html>502 Bad Gateway</html>", { status: 502 }));

    const toggle = await openTelegramPane();
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    fireEvent.click(toggle);

    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    // The region stays mounted; what must be absent is the SENTENCE. A bare
    // proxy 502 is an error, not a save that landed.
    expect(screen.getByTestId("telegram-streaming-notice").textContent).toBe("");
  });
});
