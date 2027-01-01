"use client";

import { useState, useEffect, useSyncExternalStore } from "react";
import Image from "next/image";
import { I18nProvider, useT } from "@/lib/i18n";
import { getDeskScreens, subscribeDeskScreens, updatingScreenRect } from "@/lib/desktop-screens";
import { useMonitorLayoutSync } from "@/lib/use-monitor-layout";
import {
  announceSessionSwitch,
  loginRedirectTarget,
  useFollowSessionSwitch,
  type SessionSwitchDestination,
} from "@/lib/session-switch";
import { newLook } from "@/lib/look";
import { loadTheme } from "@/lib/theme";
import { takeCarriedFromLocation } from "@/lib/use-box-switcher";

/**
 * Who may sign in here (GET /login-api/users, TASK-1256). `multiUser: false`
 * is a box with only its owner: the page is the single password field it has
 * always been. On a multi-user box the LAN gets the list for a picker, while
 * the remote-access tunnel gets `users: null` and a username field instead.
 */
interface LoginUsers {
  multiUser: boolean;
  users: Array<{ username: string; owner: boolean }> | null;
}

function parseLoginUsers(data: unknown): LoginUsers {
  if (typeof data !== "object" || data === null || (data as { multiUser?: unknown }).multiUser !== true) {
    return { multiUser: false, users: null };
  }
  const raw = (data as { users?: unknown }).users;
  if (!Array.isArray(raw)) return { multiUser: true, users: null };
  const users = raw.filter(
    (u): u is { username: string; owner: boolean } =>
      typeof u === "object" && u !== null && typeof (u as { username?: unknown }).username === "string",
  ).map((u) => ({ username: u.username, owner: u.owner === true }));
  return { multiUser: true, users: users.length ? users : null };
}

const DURATION_OPTIONS = [
  { value: 1200, labelKey: "login.20min" },
  { value: 21600, labelKey: "login.6h" },
  { value: 43200, labelKey: "login.12h" },
  { value: 86400, labelKey: "login.24h" },
];

/**
 * Another tab signed in (TASK-1247): this browser holds a session now, so this
 * tab goes where its own sign-in would have taken it. A sign-out elsewhere
 * leaves it here — it is already the page that asks for one.
 */
const followSignInElsewhere: SessionSwitchDestination = (change) =>
  change.kind === "login" ? loginRedirectTarget(window.location.search, window.location.origin) : null;

/**
 * The error line: a catalogue key, translated when it is DRAWN, or the
 * server's own text. Never a string translated when it was SET — the
 * catalogue is a lazy chunk, and a password submitted before it arrived froze
 * the raw key ("login.incorrectPassword") on screen for good, while every
 * other line re-rendered in English around it.
 */
type LoginError = { key: string; params?: Record<string, string> } | { text: string } | null;

/** The server's render, and the hydrating one, know no monitors: one screen. */
const noLayout = () => null;

function LoginForm() {
  const { t, locale } = useT();
  useFollowSessionSwitch(followSignInElsewhere);
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [duration, setDuration] = useState(43200);
  const [error, setError] = useState<LoginError>(null);
  const [loading, setLoading] = useState(false);
  const [ready, setReady] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const [loginUsers, setLoginUsers] = useState<LoginUsers>({ multiUser: false, users: null });
  // The picked (or typed) user. Empty means the owner, which is also what a
  // single-user box sends by sending no name at all.
  const [username, setUsername] = useState("");
  // Two-factor sign-in (TASK-3114): the password was right and the box asks
  // for the 6-digit code (or a recovery code) as a second step.
  const [needCode, setNeedCode] = useState(false);
  const [code, setCode] = useState("");

  // A Ctrl+Shift+<n> switch from another ClawBox lands here first when this
  // box is not signed in yet: keep the numbering it carried (the address's
  // fragment) for the desktop the sign-in leads to (src/lib/use-box-switcher.ts).
  useEffect(() => {
    takeCarriedFromLocation();
  }, []);

  useEffect(() => {
    let live = true;
    fetch("/login-api/users", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!live) return;
        const parsed = parseLoginUsers(data);
        setLoginUsers(parsed);
        const owner = parsed.users?.find((u) => u.owner);
        if (owner) setUsername(owner.username);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(id);
  }, []);

  // Incomplete setups resume on the dedicated setup route — but only while the
  // device has no owner password. Once `password_configured` is set, /setup is
  // behind the session gate (middleware's WIZARD_PAGE_PREFIX), so bouncing an
  // unauthenticated browser there just 307s straight back to
  // /login?redirect=%2Fsetup and the two redirects chase each other forever —
  // the form never renders and the owner can never log in. Show the form
  // instead; the post-login redirect lands back on the wizard.
  useEffect(() => {
    fetch("/setup-api/setup/status")
      .then((r) => r.ok ? r.json() : null)
      .then((data) => {
        if (data && !data.setup_complete && !data.password_configured) {
          window.location.replace("/setup");
          return;
        }
        setReady(true);
      })
      .catch(() => setReady(true));
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password.trim()) {
      setError({ key: "login.passwordRequired" });
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const res = await fetch("/login-api", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(loginUsers.multiUser && username.trim() ? { username: username.trim() } : {}),
          password,
          duration,
          ...(needCode && code.trim() ? { code: code.trim() } : {}),
        }),
      });

      if (!res.ok) {
        let message: LoginError = { text: `Login failed (${res.status})` };
        try {
          const data = await res.json();
          if (data?.code === "bad_credentials") {
            message = { key: loginUsers.multiUser ? "login.incorrectCredentials" : "login.incorrectPassword" };
          } else if (data?.code === "code_required") {
            setNeedCode(true);
            setLoading(false);
            return;
          } else if (data?.code === "bad_code") {
            message = { key: "login.incorrectCode" };
            setCode("");
          } else if (data?.code === "two_factor_write_failed") {
            message = { key: "login.twoFactorWriteFailed" };
          } else if (data?.code === "two_factor_unreadable" && typeof data?.command === "string") {
            message = { key: "login.twoFactorUnreadable", params: { command: data.command } };
          } else if (data?.code === "locked") {
            message = { key: "login.tooManyAttempts" };
          } else if (data?.code === "signin_unavailable") {
            // The box could not check the password at all: its root-owned
            // helper is missing (src/lib/clawbox-users.ts). Not "incorrect".
            message = { key: "login.signinUnavailable" };
          } else if (typeof data?.error === "string") {
            message = { text: data.error };
          }
        } catch {
          const text = await res.text().catch(() => "");
          if (text) message = { text };
        }
        setError(message);
        setLoading(false);
        return;
      }

      // Redirect to the original page or home (same-origin only — see
      // loginRedirectTarget). Every other open tab is told first, so the
      // desktops, Terminals and /login tabs it left behind move to this
      // session too instead of waiting for a manual reload (TASK-1247).
      // `replace`: this form belongs to the moment before the session, and
      // Back must not land on it again.
      const target = loginRedirectTarget(window.location.search, window.location.origin);
      announceSessionSwitch("login");
      // The theme of whoever just signed in, so their desktop does not open in
      // the last person's; a box slow to answer is not waited for.
      await Promise.race([loadTheme(), new Promise((done) => setTimeout(done, 600))]);
      window.location.replace(target);
    } catch {
      setError({ key: "login.connectionFailed" });
      setLoading(false);
    }
  };

  // Over a row of monitors the page — its spinner too — is drawn on the main
  // one only and the others are plain ground, as on /updating. Signed out, the
  // layout comes from /login-api/monitors (TASK-2850). One screen, a phone or a
  // browser tab: no box at all (`contents`), and the page is as it always was.
  useMonitorLayoutSync(true, { url: "/login-api/monitors" });
  const on = updatingScreenRect(useSyncExternalStore(subscribeDeskScreens, getDeskScreens, noLayout));
  const frame = (page: React.ReactNode) => (
    <div className={`look-plain ${on ? "relative h-dvh w-full overflow-hidden" : "contents"}`} style={on ? { background: "var(--bg-deep)" } : undefined}>
      <div
        className={on ? "absolute overflow-y-auto" : "contents"}
        style={on ? { left: on.x, top: on.y, width: on.width, height: on.height } : undefined}
        data-testid="login-main-screen"
      >
        {page}
      </div>
    </div>
  );

  if (!ready) {
    return frame(
      <div className={`${on ? "min-h-full" : "min-h-screen"} flex items-center justify-center`} style={{ background: "var(--bg-deep)" }}>
        <div className="spinner" role="status" aria-label={t("loading")} />
      </div>
    );
  }

  const timeStr = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const dateStr = now.toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long" });

  return frame(
    <div
      className="flex flex-col items-center justify-between sm:justify-center px-5 py-6 sm:py-12 relative overflow-hidden"
      style={{
        minHeight: on ? "100%" : "100dvh",
        background: newLook ? "var(--ground)" : "radial-gradient(ellipse at top, rgba(249,115,22,0.15), transparent 60%), radial-gradient(ellipse at bottom, rgba(249,115,22,0.08), transparent 50%), var(--bg-deep)",
      }}
    >
      {/* Mobile clock — hidden on desktop where the card is centered */}
      <div className="flex flex-col items-center gap-1 pt-8 sm:hidden" aria-hidden="true">
        <div className="text-[64px] font-light text-white tabular-nums leading-none" suppressHydrationWarning>{timeStr}</div>
        <div className="text-sm text-white/60 capitalize" suppressHydrationWarning>{dateStr}</div>
      </div>

      <div className="w-full max-w-[380px] flex flex-col items-center gap-6">
        <div className="flex flex-col items-center gap-3">
          <Image src="/clawbox-crab.png" alt="ClawBox" width={62} height={62} className="w-[50px] h-[50px] sm:w-[62px] sm:h-[62px] object-contain animate-welcome-powerup" priority />
          <h1 className="text-2xl font-bold font-display text-white">ClawBox</h1>
          <p className="text-sm text-white/50 text-center">{t("login.subtitle")}</p>
        </div>

        <form onSubmit={handleSubmit} className="w-full flex flex-col gap-4">
          {loginUsers.multiUser && loginUsers.users && (
            <div>
              <span className="block text-[11px] font-semibold text-white/40 uppercase tracking-widest mb-2">
                {t("login.chooseUser")}
              </span>
              <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t("login.chooseUser")} data-testid="login-user-picker">
                {loginUsers.users.map((u) => {
                  const active = username === u.username;
                  return (
                    <button
                      key={u.username}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => {
                        setUsername(u.username);
                        setError(null);
                        setNeedCode(false);
                        setCode("");
                      }}
                      className={`flex items-center gap-2 h-11 pl-1.5 pr-3.5 rounded-full text-sm transition-colors cursor-pointer border ${
                        active
                          ? "bg-[var(--coral-bright)]/20 text-white border-[var(--coral-bright)]/50"
                          : "bg-white/[0.04] text-white/70 border-white/[0.08] hover:bg-white/[0.08] hover:text-white"
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className="w-8 h-8 rounded-full flex items-center justify-center text-sm font-semibold text-white"
                        style={{ backgroundColor: u.owner ? "var(--q-person, #fe6e00)" : "var(--q-person, #6366f1)" }}
                      >
                        {u.username.charAt(0).toUpperCase()}
                      </span>
                      <span className="font-medium">{u.username}</span>
                      {u.owner && (
                        <span className="text-[10px] uppercase tracking-wider text-white/50">{t("users.ownerBadge")}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {loginUsers.multiUser && !loginUsers.users && (
            <div>
              <label htmlFor="login-username" className="sr-only">{t("login.username")}</label>
              <input
                id="login-username"
                type="text"
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value);
                  setNeedCode(false);
                  setCode("");
                }}
                placeholder={t("login.usernamePlaceholder")}
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                className="w-full h-12 px-4 bg-white/[0.06] border border-white/10 rounded-xl text-base text-white outline-none focus:border-[var(--coral-bright)] focus:bg-white/[0.08] transition-colors placeholder-white/30"
              />
            </div>
          )}
          <div>
            <label htmlFor="login-password" className="sr-only">{t("login.password")}</label>
            <div className="relative">
              <input
                id="login-password"
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setNeedCode(false);
                  setCode("");
                }}
                // "System password" is the owner's word for a single-user box;
                // where several people sign in, each types their own password.
                placeholder={t(loginUsers.multiUser ? "login.password" : "login.passwordPlaceholder")}
                autoFocus
                autoComplete="current-password"
                className="w-full h-12 px-4 pr-12 bg-white/[0.06] border border-white/10 rounded-xl text-base text-white outline-none focus:border-[var(--coral-bright)] focus:bg-white/[0.08] transition-colors placeholder-white/30"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? t("login.hidePassword") : t("login.showPassword")}
                className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center justify-center w-10 h-10 text-white/40 hover:text-white bg-transparent border-none cursor-pointer"
              >
                <span className="material-symbols-rounded" style={{ fontSize: 20 }}>
                  {showPassword ? "visibility_off" : "visibility"}
                </span>
              </button>
            </div>
          </div>

          {needCode && (
            <div data-testid="login-code-step">
              <label htmlFor="login-code" className="block text-xs text-white/60 mb-2 leading-relaxed">
                {t("login.codeHint")}
              </label>
              <input
                id="login-code"
                type="text"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder={t("login.codePlaceholder")}
                autoFocus
                autoComplete="one-time-code"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={32}
                className="w-full h-12 px-4 bg-white/[0.06] border border-white/10 rounded-xl text-base text-white tracking-widest outline-none focus:border-[var(--coral-bright)] focus:bg-white/[0.08] transition-colors placeholder-white/30 placeholder:tracking-normal"
              />
            </div>
          )}

          <div>
            <span className="block text-[11px] font-semibold text-white/40 uppercase tracking-widest mb-2">
              {t("login.duration")}
            </span>
            <div className="grid grid-cols-4 gap-1.5" role="radiogroup" aria-label={t("login.duration")}>
              {DURATION_OPTIONS.map((opt) => {
                const active = duration === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setDuration(opt.value)}
                    className={`h-10 rounded-lg text-xs font-medium transition-colors cursor-pointer border ${
                      active
                        ? "bg-[var(--coral-bright)]/20 text-[var(--coral-bright)] border-[var(--coral-bright)]/40"
                        : "bg-white/[0.04] text-white/60 border-white/[0.08] hover:bg-white/[0.08] hover:text-white/80"
                    }`}
                  >
                    {t(opt.labelKey)}
                  </button>
                );
              })}
            </div>
          </div>

          {error && (
            <div className="px-3.5 py-2.5 rounded-lg text-xs bg-red-500/10 text-red-400 border border-red-500/20">
              {"key" in error ? t(error.key, error.params) : error.text}
            </div>
          )}

          <button
            type="submit"
            disabled={loading || !password.trim() || (needCode && !code.trim())}
            className="w-full h-12 btn-gradient text-white rounded-xl text-base font-semibold transition transform active:scale-[0.98] hover:scale-[1.02] shadow-lg shadow-[rgba(249,115,22,0.25)] disabled:opacity-50 disabled:hover:scale-100 cursor-pointer flex items-center justify-center gap-2"
          >
            {loading && (
              <span aria-hidden="true" className="inline-block w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
            )}
            {loading ? t("login.loggingIn") : t("login.logIn")}
          </button>
        </form>
      </div>

      {/* Spacer for mobile bottom alignment */}
      <div className="sm:hidden" aria-hidden="true" />
    </div>
  );
}

export default function LoginPage() {
  return (
    <I18nProvider>
      <LoginForm />
    </I18nProvider>
  );
}
