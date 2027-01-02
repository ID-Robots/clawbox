import { createRequire } from "module";
import { describe, expect, it } from "vitest";
import {
  INSTALLED_VAULT_APP_ID,
  nonOwnerVerdict,
  NON_OWNER_HOME,
  OPENCLAW_SHARED_KEY,
  OWNER_ONLY_APP_IDS,
  openclawSharedFrom,
  ownerOnlyAppIds,
  requestIntent,
  USER_CHAT_WS_PATH,
  type RequestIntent,
} from "@/lib/non-owner-scope";
import { apps } from "@/lib/desktop-apps";
import { LIVE_WALLPAPERS } from "@/lib/live-wallpapers";

// A ClawBox user who is not the owner gets the owner's desktop — every app and
// Settings — with four exceptions: the owner's chat (each user has their
// own), secrets in clear, the owner's account itself, and changing the box's
// AI settings.

function verdict(url: string, method = "GET", intent: RequestIntent = "fetch", username = "alice", openclawShared?: boolean) {
  const u = new URL(url, "http://clawbox.local");
  return nonOwnerVerdict({ pathname: u.pathname, method, searchParams: u.searchParams, intent, username, openclawShared });
}

/** The same judge, with the owner's "Share OpenClaw with all users" switch on. */
function sharedVerdict(url: string, method = "GET", intent: RequestIntent = "fetch") {
  return verdict(url, method, intent, "alice", true);
}

describe("nonOwnerVerdict — the owner's desktop for every signed-in user", () => {
  it.each([
    ["GET", "/setup-api/users"],
    ["POST", "/setup-api/users"],
    ["DELETE", "/setup-api/users"],
    ["GET", "/setup-api/preferences?all=1"],
    ["POST", "/setup-api/preferences"],
    ["GET", "/setup-api/files"],
    ["GET", "/setup-api/files/Documents/notes.txt"],
    ["GET", "/setup-api/kv?key=ui:pending-actions"],
    ["POST", "/setup-api/coding-agent/enable"],
    ["GET", "/setup-api/coding-agent/runs"],
    ["POST", "/setup-api/system/power"],
    ["GET", "/setup-api/wifi/status"],
    ["GET", "/setup-api/ai-models/status"],
    ["POST", "/setup-api/apps/install"],
    ["GET", "/setup-api/apps/store"],
    ["GET", "/setup-api/vnc"],
    ["GET", "/setup-api/browser"],
    ["GET", "/setup-api/clawkeep"],
    ["POST", "/setup-api/clawkeep/memory/index"],
    ["GET", "/setup-api/prime-radiant/status"],
    ["GET", "/setup-api/gateway/ws-config"],
    ["GET", "/setup-api/chat/tabs"],
    ["POST", "/setup-api/chat/tabs"],
    ["GET", "/setup-api/chat/history?sessionKey=desktop-user-alice"],
    ["POST", "/setup-api/hermes/chat"],
    ["POST", "/setup-api/tts/speak"],
    ["POST", "/setup-api/chat/transcribe"],
    ["POST", "/setup-api/install/run-step"],
    ["GET", "/setup-api/update/status"],
  ])("allows %s %s", (method, url) => {
    expect(verdict(url, method)).toBe("allow");
  });

  it("opens every ClawBox page, the standalone apps and installed web apps", () => {
    for (const url of ["/", "/updating", "/setup", "/app/terminal", "/app/settings", "/app/files", "/app/clawbox", "/app/coding", "/app/store", "/app/vnc", "/app/browser", "/app/prime-radiant", "/app/memory-shard", "/apps/notes/", "/?notice=owner-only"]) {
      expect(verdict(url, "GET", "navigation"), url).toBe("allow");
    }
  });

  it("draws the live wallpaper that is on, whose choice is the whole box's", () => {
    for (const orgMode of [false, true]) {
      for (const url of [...LIVE_WALLPAPERS.map((id) => `/live-wallpapers/${id}.html`), "/setup-api/live-wallpapers?id=abc"]) {
        const [pathname, query] = url.split("?");
        const ask = (method: string) => nonOwnerVerdict({ pathname, method, searchParams: new URLSearchParams(query), intent: "navigation", username: "alice", orgMode });
        expect(ask("GET"), url).toBe("allow");
        if (orgMode || !query) expect(ask("POST"), url).toBe("deny");
      }
    }
  });

  it("lets the desktop's own media and public files through", () => {
    for (const url of ["/clawbox-wallpaper.jpeg", "/pets/crab/sheet.png", "/fonts/geist.woff2", "/manifest.json", "/sw.js"]) {
      expect(verdict(url), url).toBe("allow");
      expect(verdict(url, "GET", "unknown"), url).toBe("allow");
    }
  });
});

describe("nonOwnerVerdict — what stays the owner's", () => {
  it.each([
    ["GET", "/setup-api/system/credentials"],
    ["POST", "/setup-api/system/credentials"],
    ["POST", "/setup-api/system/credentials/verify"],
    ["POST", "/setup-api/setup/reset"],
  ])("the owner's account: refuses %s %s", (method, url) => {
    expect(verdict(url, method)).toBe("deny");
  });

  it("the owner's cluster (TASK-2670): refuses every method, however the path is spelled — and an organisation box's member too", () => {
    for (const method of ["GET", "HEAD", "POST", "PUT", "DELETE"]) {
      for (const url of [
        "/setup-api/system/cluster",
        "/setup-api/system/cluster?availability=1",
        "/setup-api/system/cluster/",
        "/setup-api/system//cluster",
        "/setup-api/System/Cluster",
        "/setup-api/system/%63luster",
      ]) {
        expect(verdict(url, method), `${method} ${url}`).toBe("deny");
      }
    }
    const u = new URL("/setup-api/system/cluster", "http://clawbox.local");
    expect(
      nonOwnerVerdict({ pathname: u.pathname, method: "GET", searchParams: u.searchParams, intent: "fetch", username: "alice", orgMode: true }),
    ).toBe("deny");
  });

  it("leaves the rest of System to every user: the device's own figures are not the cluster", () => {
    expect(verdict("/setup-api/system/stats")).toBe("allow");
    expect(verdict("/setup-api/system/info")).toBe("allow");
  });

  it.each([
    // The model the whole box chats on — a user's first desktop load moved it.
    ["POST", "/setup-api/chat/model"],
    ["POST", "/setup-api/ai-models/configure"],
    ["POST", "/setup-api/ai-models/model-fallback"],
    ["POST", "/setup-api/ai-models/clawai/start"],
    ["POST", "/setup-api/ai-models/clawai/poll"],
    ["POST", "/setup-api/ai-models/oauth/exchange"],
    ["POST", "/setup-api/providers/default"],
    ["POST", "/setup-api/providers/enabled"],
    // Signing the box out of a provider is the owner's; so is ClawBox AI's.
    ["POST", "/setup-api/providers/sign-out"],
    ["POST", "/setup-api/ai-models/clawai/sign-out"],
    ["POST", "/setup-api/anthropic/accounts"],
    ["POST", "/setup-api/harness/swap"],
    ["POST", "/setup-api/harness/select"],
    ["POST", "/setup-api/hermes/models"],
    ["POST", "/setup-api/hermes/provider-key"],
    ["POST", "/setup-api/hermes/oauth/start"],
    ["DELETE", "/setup-api/hermes/oauth/cancel"],
    ["POST", "/setup-api/local-ai"],
    ["POST", "/setup-api/local-ai/exclusive"],
    // Revoking an app's key to the local AI (TASK-3509).
    ["POST", "/setup-api/local-ai/app-keys"],
    ["POST", "/setup-api/local-models"],
    ["POST", "/setup-api/ollama/pull"],
    ["DELETE", "/setup-api/llamacpp/models"],
    ["POST", "/setup-api/whisper"],
    ["POST", "/setup-api/ai-cloud-defaults"],
    ["POST", "/setup-api/tts"],
    ["POST", "/setup-api/tts/install"],
    ["POST", "/setup-api/stt"],
  ])("the box's AI settings: refuses %s %s", (method, url) => {
    expect(verdict(url, method)).toBe("deny");
  });

  it("the box's AI settings: every user still READS them, however they are spelled", () => {
    for (const url of ["/setup-api/chat/model", "/setup-api/ai-models/status", "/setup-api/ai-models/catalog", "/setup-api/providers/status", "/setup-api/tts", "/setup-api/stt", "/setup-api/local-ai/exclusive"]) {
      expect(verdict(url, "GET")).toBe("allow");
    }
    for (const url of ["/setup-api/chat/model/", "/setup-api//chat/model", "/setup-api/Chat/Model", "/setup-api/chat%2Fmodel"]) {
      expect(verdict(url, "POST")).toBe("deny");
    }
  });

  it("the box's switches (TASK-4318): only the owner changes them, and every user still reads them", () => {
    for (const url of ["/setup-api/harness/mcp", "/setup-api/settings/path-guard", "/setup-api/background-jobs", "/setup-api/background-jobs/tasks"]) {
      expect(verdict(url, "POST"), url).toBe("deny");
      expect(verdict(`${url}/`, "POST"), url).toBe("deny");
      expect(verdict(url, "GET"), url).toBe("allow");
    }
    expect(verdict("/setup-api/background-jobs/tasks/follow", "GET")).toBe("allow");
  });

  it("the box's AI settings: a user's own chat, its speech and the local engines' inference stay theirs", () => {
    for (const url of [
      "/setup-api/chat/tabs",
      "/setup-api/chat/transcribe",
      "/setup-api/hermes/chat",
      "/setup-api/tts/speak",
      "/setup-api/tts/sample",
      "/setup-api/tts/warm",
      "/setup-api/local-ai/llamacpp/v1/chat/completions",
      "/setup-api/local-ai/ollama/api/chat",
      "/setup-api/local-ai/embed/v1/embeddings",
      // A web app on their desktop asking for its key to the local AI (TASK-3509).
      "/setup-api/local-ai/app-keys/issue",
    ]) {
      expect(verdict(url, "POST")).toBe("allow");
    }
    expect(verdict("/setup-api/local-ai/app-keys", "GET")).toBe("allow");
  });

  it("the gateway token: refuses the Control UI page that carries it", () => {
    expect(verdict("/setup-api/gateway")).toBe("deny");
    expect(verdict("/setup-api/gateway", "GET", "navigation")).toBe("deny");
  });

  it("is not dodged by spelling: a trailing slash, doubled slashes, escapes or case", () => {
    // Middleware never strips an API path's trailing slash, and the router
    // serves `/setup-api/gateway/` from the same handler.
    for (const url of [
      "/setup-api/gateway/",
      "/setup-api/gateway//",
      "/setup-api//gateway",
      "/setup-api/gatew%61y",
      "/setup-api/Gateway",
      "/setup-api/system/credentials/",
      "/setup-api/system%2Fcredentials",
      "/setup-api/setup/reset/",
      "/API/chat",
      "/api%2Fchat",
      "/app/OpenClaw",
    ]) {
      expect(verdict(url, "GET", "fetch"), url).toBe("deny");
    }
    expect(verdict("/setup-api/%zz")).toBe("deny");
    // …while an ordinary path with a slash at the end still opens.
    expect(verdict("/setup-api/gateway/ws-config")).toBe("allow");
    expect(verdict("/setup-api/users/")).toBe("allow");
  });

  it("the harnesses' consoles (every conversation on the box): sends their pages to the desktop", () => {
    for (const url of ["/app/openclaw", "/app/hermes", "/chat", "/sessions", "/settings", "/overview"]) {
      expect(verdict(url, "GET", "navigation"), url).toBe("redirect-home");
      expect(verdict(url, "GET", "unknown"), url).toBe("redirect-home");
      expect(verdict(url, "GET", "fetch"), url).toBe("deny");
      expect(verdict(url, "POST", "navigation"), url).toBe("deny");
    }
  });

  it("the gateway's HTTP trees, however the path ends", () => {
    for (const url of ["/api/chat", "/api/sessions", "/assets/index.js", "/assets/logo.png", "/__openclaw__/plugin-icon/x.png", "/avatar/main", "/control-ui-config.json", "/something.js"]) {
      expect(verdict(url), url).toBe("deny");
    }
    for (const intent of ["navigation", "unknown", "fetch"] as const) {
      expect(verdict("/api/chat", "GET", intent), intent).toBe("deny");
    }
  });

  it("the gateway's own /plugins — while a user's call may leave its offer at ClawBox's route there, as typed (TASK-4077)", () => {
    const OFFER = "/plugins/openai/realtime/calls";
    expect(verdict(OFFER, "POST")).toBe("allow");
    for (const [method, path] of [
      ["GET", OFFER], ["PUT", OFFER], ["POST", `${OFFER}/`], ["POST", `${OFFER}/x`], ["POST", "/Plugins/openai/realtime/calls"],
      ["POST", "/plugins/openai/realtime/call%73"], ["POST", "/plugins/openai/realtime"], ["POST", "/plugins/other/calls"],
    ]) expect(verdict(path, method), `${method} ${path}`).toBe("deny");
    expect(nonOwnerVerdict({ pathname: OFFER, method: "POST", searchParams: new URLSearchParams(), intent: "fetch", username: "alice", orgMode: true })).toBe("deny");
  });

  it("the owner's chat media — while a user's own chat reaches the pictures sent to THEM", () => {
    const own = `/api/chat/media/outgoing/${encodeURIComponent("agent:main:clawbox-user-alice")}/1b2c/full`;
    const tab = `/api/chat/media/outgoing/${encodeURIComponent("agent:main:clawbox-utab-0123456789ab-alice")}/1b2c/full`;
    const owners = `/api/chat/media/outgoing/${encodeURIComponent("agent:main:main")}/1b2c/full`;
    const bobs = `/api/chat/media/outgoing/${encodeURIComponent("agent:main:clawbox-user-bob")}/1b2c/full`;
    expect(verdict(own)).toBe("allow");
    expect(verdict(tab)).toBe("allow");
    expect(verdict(owners)).toBe("deny");
    expect(verdict(bobs)).toBe("deny");
    expect(verdict(own, "POST")).toBe("deny");
    expect(verdict(own, "GET", "fetch", "bob")).toBe("deny");
  });

  it("lands a redirected user on the desktop with the owner-only notice", () => {
    expect(NON_OWNER_HOME).toBe("/?notice=owner-only");
  });
});

describe("the desktop apps that stay the owner's", () => {
  it("are the harnesses' own consoles, System Update and ClawBox Vault — every other built-in app is every signed-in user's", () => {
    // System Update: updating the box is the owner's on every box (TASK-2435).
    // ClawBox Vault: the owner's passwords (TASK-2524).
    // Live activity: every run on the box, with Stop (TASK-3702).
    // Approvals: every agent's waiting exec and e-mail, answered as the owner (TASK-3701).
    expect(OWNER_ONLY_APP_IDS).toEqual(["openclaw", "hermes", "system_update", "vault", "clawbox-vault", "live-activity", "approvals"]);
    const ids = apps.map((a) => a.id);
    // All built in but the older installed Vault app (TASK-4121).
    for (const id of OWNER_ONLY_APP_IDS.filter((x) => x !== INSTALLED_VAULT_APP_ID)) expect(ids, id).toContain(id);
    // Their standalone pages are the owner's too.
    for (const id of OWNER_ONLY_APP_IDS) expect(verdict(`/app/${id}`, "GET", "navigation"), id).toBe("redirect-home");
    for (const id of ids.filter((x) => !OWNER_ONLY_APP_IDS.includes(x))) {
      expect(verdict(`/app/${id}`, "GET", "navigation"), id).toBe("allow");
    }
  });

  it("keeps ClawBox Vault's own page and API the owner's, though every other /apps/<id> is every user's", () => {
    // The page: a person is sent home with the notice, code is answered 403.
    for (const page of ["/apps/clawbox-vault", "/apps/clawbox-vault/", "/apps/CLAWBOX-VAULT/", "/apps//clawbox-vault/"]) {
      expect(verdict(page, "GET", "navigation"), page).toBe("redirect-home");
      expect(verdict(page, "GET", "fetch"), page).toBe("deny");
      expect(verdict(page, "POST", "navigation"), page).toBe("deny");
    }
    // Its files and its API, however they are asked for and whatever the owner shares.
    for (const path of [
      "/apps/clawbox-vault/app.js",
      "/apps/clawbox-vault/api/health",
      "/apps/clawbox-vault/api/ui/status",
      "/apps/clawbox-vault/api/ui/unlock",
      "/apps/clawbox-vault/api/ui/reveal",
      "/apps/clawbox-vault/api/agent/entries",
      "/apps/clawbox-vault/api/pair/auto",
      "/apps/clawbox-vault/%61pi/ui/entries",
    ]) {
      for (const method of ["GET", "POST", "DELETE"]) {
        for (const intent of ["navigation", "fetch", "unknown"] as const) {
          expect(verdict(path, method, intent), `${method} ${path} ${intent}`).toBe("deny");
          expect(verdict(path, method, intent, "alice", true), `${method} ${path} ${intent} shared`).toBe("deny");
        }
      }
    }
    // An organisation box's member of staff as well.
    expect(nonOwnerVerdict({ pathname: "/apps/clawbox-vault/", method: "GET", searchParams: new URLSearchParams(), intent: "navigation", username: "alice", orgMode: true })).toBe("redirect-home");
    expect(nonOwnerVerdict({ pathname: "/apps/clawbox-vault/api/ui/status", method: "GET", searchParams: new URLSearchParams(), intent: "fetch", username: "alice", orgMode: true })).toBe("deny");
    // A neighbour that only starts the same way is somebody's own app, as before.
    expect(verdict("/apps/clawbox-vault-notes/", "GET", "navigation")).toBe("allow");
    expect(verdict("/apps/my-app/", "GET", "navigation")).toBe("allow");
  });
});

describe("requestIntent", () => {
  const intent = (h: Record<string, string>) => requestIntent(new Headers(h));

  it("trusts Fetch Metadata when the browser sends it", () => {
    for (const dest of ["document", "iframe", "frame", "embed", "object"]) {
      expect(intent({ "sec-fetch-dest": dest, accept: "*/*" }), dest).toBe("navigation");
    }
    for (const dest of ["empty", "image", "script", "style", "font"]) {
      expect(intent({ "sec-fetch-dest": dest, accept: "text/html" }), dest).toBe("fetch");
    }
  });

  it("reads a browser navigation over plain HTTP (no Sec-Fetch-*) from its Accept", () => {
    expect(intent({ accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" })).toBe("navigation");
  });

  it("reads the Next router's RSC requests and JSON callers as code", () => {
    expect(intent({ rsc: "1", accept: "*/*" })).toBe("fetch");
    expect(intent({ "next-router-prefetch": "1" })).toBe("fetch");
    expect(intent({ accept: "application/json" })).toBe("fetch");
  });

  it("calls a request that says nothing unknown", () => {
    expect(intent({})).toBe("unknown");
    expect(intent({ accept: "*/*" })).toBe("unknown");
  });
});

describe("nonOwnerVerdict — the owner shares OpenClaw with every user", () => {
  it("opens OpenClaw's app page, its Control UI pages and the page that carries the token", () => {
    for (const url of ["/app/openclaw", "/App/OpenClaw", "/chat", "/sessions", "/settings", "/overview"]) {
      for (const intent of ["navigation", "unknown", "fetch"] as const) {
        expect(sharedVerdict(url, "GET", intent), `${url} ${intent}`).toBe("allow");
      }
    }
    expect(sharedVerdict("/setup-api/gateway")).toBe("allow");
    expect(sharedVerdict("/setup-api/gateway/")).toBe("allow");
  });

  it("opens the gateway's HTTP trees and the Control UI's own files — every method the owner's Control UI uses", () => {
    for (const url of ["/api/chat", "/api/sessions", "/assets/index.js", "/__openclaw__/plugin-icon/x.png", "/avatar/main", "/control-ui-config.json", "/something.js"]) {
      expect(sharedVerdict(url), url).toBe("allow");
    }
    expect(sharedVerdict("/api/sessions", "POST")).toBe("allow");
    const owners = `/api/chat/media/outgoing/${encodeURIComponent("agent:main:main")}/1b2c/full`;
    expect(sharedVerdict(owners)).toBe("allow");
  });

  it("keeps the Hermes dashboard and the owner's account the owner's", () => {
    expect(sharedVerdict("/app/hermes", "GET", "navigation")).toBe("redirect-home");
    expect(sharedVerdict("/app/hermes", "GET", "fetch")).toBe("deny");
    for (const [method, url] of [
      ["GET", "/setup-api/system/credentials"],
      ["POST", "/setup-api/system/credentials"],
      ["POST", "/setup-api/system/credentials/verify"],
      ["POST", "/setup-api/setup/reset"],
    ]) {
      expect(sharedVerdict(url, method), `${method} ${url}`).toBe("deny");
    }
  });

  it("changes nothing while the switch is off or absent — exactly today's table", () => {
    for (const shared of [undefined, false]) {
      expect(verdict("/app/openclaw", "GET", "navigation", "alice", shared)).toBe("redirect-home");
      expect(verdict("/chat", "GET", "navigation", "alice", shared)).toBe("redirect-home");
      expect(verdict("/setup-api/gateway", "GET", "fetch", "alice", shared)).toBe("deny");
      expect(verdict("/api/sessions", "GET", "fetch", "alice", shared)).toBe("deny");
      expect(verdict("/something.js", "GET", "fetch", "alice", shared)).toBe("deny");
    }
  });

  it("hides Hermes (and System Update, and ClawBox Vault) from a non-owner's desktop while OpenClaw is shared", () => {
    expect(ownerOnlyAppIds(false)).toEqual(OWNER_ONLY_APP_IDS);
    expect(ownerOnlyAppIds(true)).toEqual(["hermes", "system_update", "vault", "clawbox-vault", "live-activity", "approvals"]);
  });

  it("hides the older installed Vault app from a non-owner, with OpenClaw shared or not", () => {
    for (const shared of [false, true]) {
      expect(ownerOnlyAppIds(shared), String(shared)).toContain("clawbox-vault");
      // Its own page as well, asked for by a browser that sends no Sec-Fetch-Dest.
      for (const intent of ["navigation", "unknown"] as const) {
        expect(verdict("/app/installed-clawbox-vault", "GET", intent, "alice", shared), `${intent} ${shared}`).toBe("redirect-home");
      }
    }
    expect(verdict("/app/installed-weather", "GET", "navigation")).toBe("allow");
  });

  it("shares only on a literal true", () => {
    expect(openclawSharedFrom(true)).toBe(true);
    for (const value of [undefined, null, false, "true", 1, {}]) expect(openclawSharedFrom(value), String(value)).toBe(false);
  });

  it("names the switch and the user-chat socket path exactly as production-server.js reads them", () => {
    const mirror = createRequire(import.meta.url)("../../../scripts/openclaw-sharing.js") as {
      OPENCLAW_SHARED_KEY: string;
      USER_CHAT_WS_PATH: string;
      openclawSharedFrom: (value: unknown) => boolean;
    };
    expect(mirror.OPENCLAW_SHARED_KEY).toBe(OPENCLAW_SHARED_KEY);
    expect(mirror.USER_CHAT_WS_PATH).toBe(USER_CHAT_WS_PATH);
    for (const value of [true, false, "true", 1, null]) {
      expect(mirror.openclawSharedFrom(value), String(value)).toBe(openclawSharedFrom(value));
    }
  });
});
