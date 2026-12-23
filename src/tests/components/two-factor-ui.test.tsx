import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import LoginPage from "@/app/login/page";
import TwoFactorCard from "@/components/TwoFactorCard";

// Two-factor sign-in (TASK-3114) in the browser: /login's second step, and
// the Settings card's turn-on and turn-off.

vi.mock("next/image", () => ({ default: () => null }));
// /login mounts its own I18nProvider, whose catalogue is a lazy chunk: whether
// it landed before an assertion depended on how warm the module cache was. An
// empty table keeps every line its key, whatever files ran before this one.
vi.mock("@/lib/translation-chunks", () => ({ loadLocaleTable: async () => ({}) }));

type Answer = { body: unknown; status?: number };

function answer({ body, status = 200 }: Answer) {
  return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("/login second step", () => {
  function stub(logins: Answer[]) {
    const posts: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/setup-api/setup/status") return answer({ body: { setup_complete: true, password_configured: true } });
      if (url === "/login-api/users") return answer({ body: { multiUser: false } });
      if (url === "/login-api" && init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        return answer(logins.shift() ?? { body: { code: "bad_credentials" }, status: 401 });
      }
      return answer({ body: {} });
    }));
    return posts;
  }

  /** The element once it is drawn (waitFor retries only on a throw). */
  function drawn(container: HTMLElement, selector: string): Promise<HTMLInputElement> {
    return waitFor(() => {
      const el = container.querySelector<HTMLInputElement>(selector);
      if (!el) throw new Error(`${selector} not drawn yet`);
      return el;
    });
  }

  async function submitPassword(container: HTMLElement) {
    const input = await drawn(container, "#login-password");
    fireEvent.change(input, { target: { value: "right" } });
    fireEvent.submit(input.closest("form")!);
  }

  it("asks for the code after the password and sends both", async () => {
    const posts = stub([{ body: { code: "code_required" }, status: 401 }, { body: { code: "bad_code" }, status: 401 }]);
    const { container } = render(<LoginPage />);
    expect(container.querySelector("#login-code")).toBeNull();
    await submitPassword(container);
    const code = await drawn(container, "#login-code");
    expect(posts[0]).toEqual({ password: "right", duration: 43200 });

    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.submit(code.closest("form")!);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toEqual({ password: "right", duration: 43200, code: "123456" });
    expect(await screen.findByText("login.incorrectCode")).toBeTruthy();

    // A new password starts over at step one.
    fireEvent.change(container.querySelector("#login-password")!, { target: { value: "other" } });
    expect(container.querySelector("#login-code")).toBeNull();
  });

  it("shows the on-box command when the box cannot read its two-factor state", async () => {
    stub([{ body: { code: "two_factor_unreadable", command: "sudo rm -f /data/two-factor.json" }, status: 503 }]);
    const { container } = render(<LoginPage />);
    await submitPassword(container);
    expect(await screen.findByText(/login\.twoFactorUnreadable/)).toBeTruthy();
  });
});

describe("TwoFactorCard", () => {
  function stub(routes: { get: Answer[]; post: Answer[] }) {
    const posts: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url !== "/setup-api/system/two-factor") return answer({ body: {} });
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        return answer(routes.post.shift()!);
      }
      return answer(routes.get.shift()!);
    }));
    return posts;
  }

  it("is hidden from anyone the route refuses", async () => {
    stub({ get: [{ body: { error: "Only the box owner" }, status: 403 }], post: [] });
    const { container } = render(<TwoFactorCard />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(container.querySelector("[data-testid=two-factor-card]")).toBeNull();
  });

  it("says a failed read of its state and tries again on a click", async () => {
    stub({ get: [{ body: {}, status: 500 }, { body: { enabled: false, unreadable: false } }], post: [] });
    render(<TwoFactorCard />);
    fireEvent.click(await screen.findByTestId("two-factor-retry"));
    expect(await screen.findByTestId("two-factor-turn-on")).toBeTruthy();
    expect(screen.queryByTestId("two-factor-retry")).toBeNull();
  });

  it("cannot be cancelled while a request is on its way, and shows the codes when it is on but the other sessions were not ended", async () => {
    stub({
      get: [{ body: { enabled: false, unreadable: false } }],
      post: [
        { body: { secret: "ABCDEFGHIJKLMNOP", uri: "otpauth://totp/ClawBox%3Aowner?secret=ABCDEFGHIJKLMNOP&issuer=ClawBox" } },
        { body: { code: "on_sessions_not_ended", recoveryCodes: ["aaaaa-bbbbb"] }, status: 500 },
      ],
    });
    const { container } = render(<TwoFactorCard />);
    fireEvent.click(await screen.findByTestId("two-factor-turn-on"));
    fireEvent.change(container.querySelector("#two-factor-password")!, { target: { value: "right" } });
    fireEvent.click(screen.getByText("settings.twoFactor.continue"));
    expect((screen.getByText("cancel") as HTMLButtonElement).disabled).toBe(true);
    await screen.findByTestId("two-factor-qr");
    fireEvent.change(container.querySelector("#two-factor-code")!, { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("two-factor-confirm"));
    expect(await screen.findByText("aaaaa-bbbbb")).toBeTruthy();
    expect(screen.getByText("settings.twoFactor.onNotEnded")).toBeTruthy();
    expect(screen.getByTestId("two-factor-state").textContent).toBe("settings.twoFactor.on");
  });

  it("starts over when the box dropped the setup because the other sessions could not be ended", async () => {
    stub({
      get: [{ body: { enabled: false, unreadable: false } }],
      post: [
        { body: { secret: "ABCDEFGHIJKLMNOP", uri: "otpauth://totp/ClawBox%3Aowner?secret=ABCDEFGHIJKLMNOP&issuer=ClawBox" } },
        { body: { code: "sessions_not_ended" }, status: 500 },
      ],
    });
    const { container } = render(<TwoFactorCard />);
    fireEvent.click(await screen.findByTestId("two-factor-turn-on"));
    fireEvent.change(container.querySelector("#two-factor-password")!, { target: { value: "right" } });
    fireEvent.click(screen.getByText("settings.twoFactor.continue"));
    await screen.findByTestId("two-factor-qr");
    fireEvent.change(container.querySelector("#two-factor-code")!, { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("two-factor-confirm"));
    expect(await screen.findByTestId("two-factor-turn-on")).toBeTruthy();
    expect(screen.getByText("settings.twoFactor.failed")).toBeTruthy();
    expect(screen.queryByTestId("two-factor-qr")).toBeNull();
  });

  it("shows it on when another tab turned it on meanwhile", async () => {
    stub({
      get: [{ body: { enabled: false, unreadable: false } }, { body: { enabled: true, unreadable: false, recoveryLeft: 10 } }],
      post: [{ body: { code: "already_on" }, status: 409 }],
    });
    const { container } = render(<TwoFactorCard />);
    fireEvent.click(await screen.findByTestId("two-factor-turn-on"));
    fireEvent.change(container.querySelector("#two-factor-password")!, { target: { value: "right" } });
    fireEvent.click(screen.getByText("settings.twoFactor.continue"));
    expect(await screen.findByTestId("two-factor-recovery-left")).toBeTruthy();
    expect(screen.getByTestId("two-factor-state").textContent).toBe("settings.twoFactor.on");
    expect(container.querySelector("#two-factor-password")).toBeNull();
  });

  it("offers no second turn-on while it reads the state again after another tab's", async () => {
    let gets = 0;
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return answer({ body: { code: "already_on" }, status: 409 });
      gets += 1;
      return gets === 1 ? answer({ body: { enabled: false, unreadable: false } }) : new Promise(() => {}); // the second read never lands
    }));
    const { container } = render(<TwoFactorCard />);
    fireEvent.click(await screen.findByTestId("two-factor-turn-on"));
    fireEvent.change(container.querySelector("#two-factor-password")!, { target: { value: "right" } });
    fireEvent.click(screen.getByText("settings.twoFactor.continue"));
    await waitFor(() => expect(gets).toBe(2));
    expect(screen.queryByTestId("two-factor-turn-on")).toBeNull();
    expect(screen.getByTestId("two-factor-state").textContent).toBe("settings.twoFactor.on");
  });

  it("turns on: password, QR code and key, one code, then the recovery codes once", async () => {
    const posts = stub({
      get: [{ body: { enabled: false, unreadable: false } }, { body: { enabled: true, unreadable: false, recoveryLeft: 10 } }],
      post: [
        { body: { secret: "ABCDEFGHIJKLMNOP", uri: "otpauth://totp/ClawBox%3Aowner?secret=ABCDEFGHIJKLMNOP&issuer=ClawBox" } },
        { body: { success: true, recoveryCodes: ["aaaaa-bbbbb", "ccccc-ddddd"] } },
      ],
    });
    const { container } = render(<TwoFactorCard />);
    fireEvent.click(await screen.findByTestId("two-factor-turn-on"));
    fireEvent.change(container.querySelector("#two-factor-password")!, { target: { value: "right" } });
    fireEvent.click(screen.getByText("settings.twoFactor.continue"));
    expect(await screen.findByTestId("two-factor-qr")).toBeTruthy();
    expect(screen.getByTestId("two-factor-key").textContent).toBe("ABCD EFGH IJKL MNOP");
    fireEvent.change(container.querySelector("#two-factor-code")!, { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("two-factor-confirm"));
    expect(await screen.findByText("aaaaa-bbbbb")).toBeTruthy();
    expect(posts).toEqual([{ action: "begin", password: "right" }, { action: "enable", code: "123456" }]);
    fireEvent.click(screen.getByTestId("two-factor-done"));
    expect(await screen.findByTestId("two-factor-recovery-left")).toBeTruthy();
    expect(screen.queryByText("aaaaa-bbbbb")).toBeNull();
    expect(screen.queryByTestId("two-factor-key")).toBeNull();
  });

  it("turns off with the password and a code, and says why a code was refused", async () => {
    const posts = stub({
      get: [{ body: { enabled: true, unreadable: false, recoveryLeft: 9 } }, { body: { enabled: false, unreadable: false } }],
      post: [{ body: { code: "bad_code" }, status: 400 }, { body: { success: true, enabled: false } }],
    });
    const { container } = render(<TwoFactorCard />);
    fireEvent.click(await screen.findByTestId("two-factor-turn-off"));
    fireEvent.change(container.querySelector("#two-factor-password")!, { target: { value: "right" } });
    fireEvent.change(container.querySelector("#two-factor-code")!, { target: { value: "000000" } });
    fireEvent.click(screen.getByTestId("two-factor-confirm-off"));
    expect(await screen.findByText("settings.twoFactor.badCode")).toBeTruthy();
    fireEvent.change(container.querySelector("#two-factor-code")!, { target: { value: "qwert-67890" } });
    fireEvent.click(screen.getByTestId("two-factor-confirm-off"));
    expect(await screen.findByText("settings.twoFactor.turnedOff")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("two-factor-turn-on")).toBeTruthy());
    expect(posts[1]).toEqual({ action: "disable", password: "right", code: "qwert-67890" });
  });

  it("offers Turn on right after turning off, before its state is read again", async () => {
    stub({ get: [{ body: { enabled: true, unreadable: false, recoveryLeft: 9 } }], post: [{ body: { success: true, enabled: false } }] });
    const answered = vi.mocked(fetch).getMockImplementation()!;
    const { container } = render(<TwoFactorCard />);
    fireEvent.click(await screen.findByTestId("two-factor-turn-off"));
    vi.mocked(fetch).mockImplementation((url, init) => (init?.method === "POST" ? answered(url, init) : new Promise(() => {})));
    fireEvent.change(container.querySelector("#two-factor-password")!, { target: { value: "right" } });
    fireEvent.change(container.querySelector("#two-factor-code")!, { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("two-factor-confirm-off"));
    expect(await screen.findByTestId("two-factor-turn-on")).toBeTruthy();
    expect(screen.queryByTestId("two-factor-turn-off")).toBeNull();
  });

  it.each([true, false])("goes back to its buttons when another tab changed it under an open form (on now: %s)", async (on) => {
    let land: (answer: unknown) => void = () => undefined;
    let gets = 0;
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return on ? answer({ body: { success: true, enabled: false } }) : answer({ body: { code: "already_on" }, status: 409 });
      gets += 1;
      return gets === 1 ? answer({ body: { enabled: on, unreadable: false } }) : new Promise((resolve) => { land = resolve; });
    }));
    const { container } = render(<TwoFactorCard />);
    const password = () => container.querySelector<HTMLInputElement>("#two-factor-password")!;
    fireEvent.click(await screen.findByTestId(on ? "two-factor-turn-off" : "two-factor-turn-on"));
    fireEvent.change(password(), { target: { value: "right" } });
    if (on) fireEvent.change(container.querySelector("#two-factor-code")!, { target: { value: "123456" } });
    fireEvent.click(on ? screen.getByTestId("two-factor-confirm-off") : screen.getByText("settings.twoFactor.continue"));
    // The other form is opened before the read lands, and the read says the other tab changed it back.
    fireEvent.click(await screen.findByTestId(on ? "two-factor-turn-on" : "two-factor-turn-off"));
    fireEvent.change(password(), { target: { value: "typed" } });
    land(await answer({ body: { enabled: on, unreadable: false } }));
    fireEvent.click(await screen.findByTestId(on ? "two-factor-turn-off" : "two-factor-turn-on"));
    expect(password().value).toBe("");
  });

  it("names the on-box command when its state cannot be read", async () => {
    stub({ get: [{ body: { enabled: true, unreadable: true, command: "sudo rm -f /data/two-factor.json" } }], post: [] });
    render(<TwoFactorCard />);
    expect(await screen.findByRole("alert")).toBeTruthy();
  });
});
