"use client";

import { json, wait, type AppAsk, type AppBox } from "./app-boxes";
import { machine } from "./screen-line";

const OWN = "/home/you/.config/clawbox-browser";
const CHROME = "/opt/google/chrome/chrome";
const SIZES = ["1280x720", "1600x900", "1920x1080"];

/**
 * The pretend box's answers for the Agent Browser and Remote Desktop, over the
 * same pretend screen (screen-line.ts): on an ordinary day the one browser is
 * open and shared; `attention` has one of its own that the assistant is using
 * out of sight; `trouble` has lost its screen and gets it back by the repair;
 * a `new` box has no browser and starts with the first steps.
 */
export function browserBox({ state, person, locale, harness }: AppAsk): AppBox {
  const bg = locale === "bg";
  const say = (en: string, inBg: string) => (bg ? inBg : en);
  const owner = person !== "member" && person !== "staff";
  const hermes = harness === "hermes";
  const shared = state === "calm";
  const box = {
    installed: state !== "new", enabled: state !== "new" || hermes, running: shared, ready: shared, agent: state === "attention",
    setup: state !== "new", autoOpen: state === "new", start: "https://www.google.com", executable: null as string | null, profile: null as string | null, chrome: state === "attention", size: SIZES[0], refused: state === "trouble",
  };
  let screen: "on" | "off" | "repaired" = state === "trouble" ? "off" : "on";
  let backAt = 0;
  machine.bg = bg;
  machine.open = box.running;
  machine.away = screen !== "on";

  const isUp = () => { if (screen === "repaired" && backAt && Date.now() > backAt) { screen = "on"; machine.away = false; } return screen === "on"; };
  const status = () => ({
    chromium: box.installed ? { installed: true, path: box.executable ?? "/opt/clawbox/chromium/chrome", version: box.executable ? "Google Chrome 158.0" : "Chromium 158.0", serviceSafe: true } : { installed: false },
    browser: { running: box.running, pid: box.running ? 2841 : undefined, cdpReady: box.ready || box.agent, agentBrowsing: box.agent && !box.running, shared: shared && box.running },
    sharedWithAssistant: shared, enabled: box.enabled, alwaysOn: hermes, cdpPort: 18800, profileDir: box.profile ?? OWN, ownProfile: !box.profile, setupComplete: box.setup, autoOpen: box.autoOpen, startUrl: box.start,
    legacyAgentProfile: null,
  });
  const open = async () => {
    await wait(1600);
    if (box.refused) { box.refused = false; return json({ error: "The CDP port is still held.", code: "agent_holds_cdp" }, 409); }
    box.running = true; box.agent = false; machine.page = "start"; machine.typed = ""; machine.asked = "";
    setTimeout(() => { box.ready = true; machine.open = true; machine.changed(); }, 900);
    return json({ ok: true });
  };
  const shut = async () => { await wait(500); box.running = false; box.ready = false; machine.open = false; machine.changed(); return json({ ok: true }); };
  const session = (path: string | null, dir: string, name: string, kind: "default" | "found" | "custom", more: object = {}) => ({ path, dir, name, kind, usable: true, open: (box.profile ?? null) === path && box.running, debugPort: (box.profile ?? null) === path && box.running ? 18800 : null, inUse: (box.profile ?? null) === path, ...more });

  return async ({ method, url, body }) => {
    const path = url.pathname;
    const get = method === "GET";
    if (path === "/setup-api/browser/manage") {
      if (get) { await wait(200); return json(status()); }
      switch (body.action) {
        case "install-chromium": await wait(6000); box.installed = true; return json({ ok: true });
        case "install-chrome": await wait(6000); box.chrome = true; return json({ ok: true });
        case "enable": await wait(1800); box.enabled = true; return json({ ok: true });
        case "disable": await wait(1800); box.enabled = false; return json({ ok: true });
        case "open-browser": return open();
        case "close-browser": return shut();
        case "restart-browser": await shut(); return open();
        default: return json({ error: "Unknown action" }, 400);
      }
    }
    if (path === "/setup-api/browser/setup") {
      if (!owner) return json({ error: "The browser settings need the owner's signed-in browser session.", code: "owner_only" }, 403);
      if (get) {
        await wait(250);
        if (state === "trouble" && !isUp()) return json({ error: "Could not read the browsers on this box.", code: "read_failed" }, 500);
        return json({
          browsers: [
            { path: null, label: null, binary: "/opt/clawbox/chromium/chrome", version: "Chromium 158.0", usable: box.installed, ...(box.installed ? {} : { reason: "missing" }), branded: false, inUse: box.executable === null },
            ...(box.chrome ? [{ path: CHROME, label: "Google Chrome", binary: CHROME, version: "Google Chrome 158.0", usable: true, branded: true, inUse: box.executable === CHROME }] : []),
            ...(state === "attention" ? [{ path: "/snap/bin/chromium", label: "Chromium", binary: "/snap/bin/chromium", version: "Chromium 157.0", usable: false, reason: "snap", branded: false, inUse: false }] : []),
          ],
          sessions: [
            session(null, OWN, "clawbox-browser", "default"),
            ...(state === "new" ? [] : [session("/home/you/.config/chromium", "/home/you/.config/chromium", say("My old Chromium", "Старият ми Chromium"), "found"), session("/home/you/.config/google-chrome", "/home/you/.config/google-chrome", "Google Chrome", "found", { usable: false, reason: "chrome_default_profile", open: false, debugPort: null })]),
            ...(box.profile && !box.profile.startsWith("/home/you/.config/") ? [session(box.profile, box.profile, "custom", "custom")] : []),
          ],
          cdpPort: 18800, locked: { executable: false, profileDir: false, cdpPort: false }, startedByClawbox: box.running,
          chrome: { installed: box.chrome, archSupported: true, arch: "arm64", stepAvailable: true, defaultInstall: null }, vault: { extensionDir: "/opt/clawbox/vault/extension", extensionId: "demo", inProfile: false },
        });
      }
      await wait(500);
      if (typeof body.startUrl === "string") {
        const said = body.startUrl.trim() || "about:blank";
        if (said !== "about:blank" && !/^https?:\/\/\S+$/.test(said)) return json({ error: "The start page has to be about:blank or begin with http:// or https://.", code: "bad_start_url" }, 400);
        box.start = said;
      }
      if (typeof body.profileDir === "string" && !/^[/~][^\s"']*$/.test(body.profileDir)) return json({ error: "The profile has to be an absolute folder.", code: "bad_profile" }, 400);
      if (typeof body.setupComplete === "boolean") box.setup = body.setupComplete;
      if (typeof body.autoOpen === "boolean") box.autoOpen = body.autoOpen;
      const picked = body.executable !== undefined || body.profileDir !== undefined;
      if (body.executable !== undefined) box.executable = typeof body.executable === "string" ? body.executable : null;
      if (body.profileDir !== undefined) box.profile = typeof body.profileDir === "string" ? body.profileDir : null;
      return json({ setupComplete: box.setup, autoOpen: box.autoOpen, startUrl: box.start, ...(picked ? { restartOffered: box.running } : {}) });
    }

    if (path === "/setup-api/vnc") {
      await wait(350);
      if (!owner) return json({ error: "Only the owner may use the screen." }, 403);
      return isUp() ? json({ available: true, wsPort: 6080 }) : json({ available: false, error: "No VNC server detected on 127.0.0.1:5900. Is clawbox-vnc.service running?" });
    }
    if (path === "/setup-api/vnc/clipboard") {
      await wait(120);
      if (get) return json({ text: machine.clipboard });
      machine.clipboard = String(body.text ?? "");
      return json({ ok: true });
    }
    if (path === "/setup-api/vnc/resolution") {
      if (!get) {
        await wait(1400);
        if (!SIZES.includes(String(body.resolution))) return json({ error: "Unknown resolution" }, 400);
        box.size = String(body.resolution);
        [machine.width, machine.height] = box.size.split("x").map(Number);
        box.running = shared; box.ready = shared; machine.open = shared;
        machine.drop();
      }
      return json({ resolution: box.size });
    }
    if (path === "/setup-api/install/run-step" && body.step === "vnc_install") { await wait(5000); screen = "repaired"; return json({ ok: true }); }
    // Only after that repair: everywhere else the demo says that the box stays on.
    if (path === "/setup-api/system/power" && screen === "repaired") { await wait(500); backAt = Date.now() + 5000; return json({ ok: true }); }
    return null;
  };
}
