import type { NextConfig } from "next";
import { execSync } from "child_process";
import { readFileSync } from "fs";
import { createRequire } from "module";
import path from "path";
// A RELATIVE import, and of a module that imports nothing: this file is loaded
// by Next's own config loader before any alias or bundler exists, so `@/…`
// does not resolve here and a dependency of that module would have to load
// the same way. The constant is derived from the iframe attribute both
// framing pages use, so the header below and the attribute cannot drift.
import { WEBAPP_DOCUMENT_CSP } from "./src/lib/webapp-sandbox";
import { OWN_LIVE_WALLPAPER_CSP } from "./src/lib/live-wallpapers";

const isDev = process.env.NODE_ENV === "development";
const GATEWAY_URL = process.env.GATEWAY_URL || "http://127.0.0.1:18789";
// LAN origins the box can reappear at after a network/hostname change —
// shared by connect-src (fetch probes) and img-src (the handoff overlays'
// <img> probes) so the two CSP directives can't drift apart.
const LOCAL_LAN_SOURCES = "http://*.local http://*.local:* https://*.local https://*.local:*";
// The build's own version, "v4.6.0": package.json's number with the "v" that
// `readClawboxVersion` (updater.ts) puts on it for /setup-api/update/versions.
// About falls back to this until that route answers, so the two must never
// name different releases. It used to be `git describe --tags`, which names
// the nearest tag that is an ANCESTOR of HEAD: beta does not contain v4.0.0,
// so a beta build called itself v3.x-<n>-g<sha> while System Update said
// v4.x. `git describe` is kept only for a package.json that cannot be read.
const APP_VERSION = (() => {
  try {
    const { version } = JSON.parse(readFileSync(path.join(__dirname, "package.json"), "utf-8")) as { version?: unknown };
    if (typeof version === "string" && version.trim()) {
      const v = version.trim();
      return v.startsWith("v") ? v : `v${v}`;
    }
  } catch {
    // Unreadable or not JSON: fall through to git.
  }
  try {
    return execSync("git describe --tags --always", { encoding: "utf-8" }).trim();
  } catch {
    return "unknown";
  }
})();

// CLAWBOX_BUILD_SKIP_TYPECHECK=1 as the build was STARTED with: `next build`
// loads the checkout's .env files into process.env before it reads this file,
// so process.env cannot tell the build command's own value from a line in one
// of them. @next/env keeps the environment from before that load
// (`initialEnv`, set by Next's first env load), and this reads it from the copy
// Next itself loaded, resolved from Next's own install. Anything that cannot be
// read keeps the check. An export in the account's login dotfiles, or a .env
// line a bun release may load before Next starts, is in that environment too:
// install.sh's run_next_build puts =0 or =1 on its own command, which outranks
// both, while a build started any other way sets nothing on its command and
// takes whatever reached its environment.
const SKIP_BUILD_TYPE_CHECK = (() => {
  try {
    const fromNext = createRequire(createRequire(__filename).resolve("next/package.json"));
    const { initialEnv } = fromNext("@next/env") as { initialEnv?: NodeJS.ProcessEnv };
    return initialEnv?.CLAWBOX_BUILD_SKIP_TYPECHECK === "1";
  } catch {
    return false;
  }
})();

const nextConfig: NextConfig = {
  output: "standalone",
  // The build's own type check runs over tsconfig.build.json: the project
  // WITHOUT its ~1,400 test files. Over tsconfig.json it held 2.45 GB of heap
  // (measured with `tsc --extendedDiagnostics`, 2026-10-03), and an 8 GB
  // Jetson Orin Nano building with Node's default heap died in "Running
  // TypeScript" with "JavaScript heap out of memory" once a branch grew the
  // program by 3% — beta itself was 74 MB under that edge. Without the tests it
  // is 0.96 GB and half the time, and a box never needed to type-check its
  // tests to build. The WHOLE program is still checked on every PR, by
  // src/tests/unit/build-typecheck.test.ts (tsconfig.json, its own 4 GB heap),
  // which is the gate that catches an error only the full program shows.
  // tsconfig.build.json repeats tsconfig.json's exclusions (`data/` above all —
  // see tsconfig-excludes-data.test.ts, which pins both files).
  //
  // CLAWBOX_BUILD_SKIP_TYPECHECK=1 on the build command (SKIP_BUILD_TYPE_CHECK
  // above) skips that check, and Next 16.4.2 then skips only the check: config
  // validation still runs. Only install.sh's run_next_build sets it to 1, and
  // only for a checkout ON beta or main at origin's fetched tip with nothing
  // changed, whose pull requests CI type-checked before they landed. On an
  // 8 GB board the check is 77 s of a 113 s build. CI, force-update.sh, the x64
  // rebuilds and a developer's build never set it on their command, so they
  // keep the check unless an export in the account's own environment says 1
  // (next-config-typecheck-flag.test.ts).
  typescript: {
    tsconfigPath: "tsconfig.build.json",
    ignoreBuildErrors: SKIP_BUILD_TYPE_CHECK,
  },
  // The build's root is this checkout, always. Left alone, Next infers it from
  // the lockfiles it finds walking UP from here, and one in a parent directory
  // makes that parent the root: all of it becomes the project the build can
  // glob and trace. Measured on 16.3.5 with a checkout nested in another, which
  // was built with the OUTER one as its root. Next sets outputFileTracingRoot
  // to the same value.
  turbopack: { root: __dirname },
  // Next's own trailing-slash redirect (`/x/` → 308 `/x`) is switched off
  // so `/apps/<id>/` — the base path a proxied app is served under, which
  // a Vite dev server insists on with the slash — reaches the proxy as
  // typed; the middleware keeps that redirect for every other path.
  skipTrailingSlashRedirect: true,
  // @vercel/blob (the ClawBox Store's large-package upload, src/lib/store-publish.ts)
  // is loaded from node_modules at run time, not bundled: it brings undici,
  // whose optional `node:sqlite` cache store Turbopack compiles into a
  // throwing stub, and scripts/check-bundled-builtins.sh refuses any build
  // that carries one.
  serverExternalPackages: ["better-sqlite3", "busboy", "sharp", "@vercel/blob"],
  // sharp's native addon dlopen()s libvips at runtime, so Next's file tracing
  // — which follows `require`/`import` — never sees the shared object and
  // leaves it out of `.next/standalone`. The addon itself IS traced, which is
  // what makes the failure look so odd: the .node file is right there, and
  // loading it dies on `libvips-cpp.so.8.18.3: cannot open shared object file`.
  //
  // Nothing imported sharp before, so nothing noticed. The pet thumbnail route
  // does, so name the .so explicitly. Both libc variants are listed because the
  // trace is resolved at build time and a musl image would need the other one.
  // Keep the runtime state under the project root out of the build — data/,
  // coding-run worktrees under .clawbox/, a build parked at .next-old — and
  // know that nothing on this page is what does it.
  //
  // data/ holds the owner's live state — config, code projects, built webapps,
  // the coding agent's evidence folders and stream files — and it CHANGES
  // WHILE THE BUILD RUNS. The build used to walk it and copy it: every
  // `path.join` onto a root unknown at build time (CLAWBOX_ROOT, DATA_DIR, a
  // request's folder) became a glob over the project, and `${file}.tmp` one
  // over every *.tmp in it. So a webapp deleted mid-build killed the
  // standalone copy with ENOENT (data/webapps/3d-shooter/index.html,
  // 2026-08-26), a stream file a live run rotated did the same, and a Python
  // venv in a run's evidence folder made Turbopack panic on its `bin/python`
  // link ("points out of the filesystem root", rig boards 2026-09-23,
  // TASK-1102). The instrumentation trace alone listed 6186 files on a box:
  // src/, scripts/, .git and, mid-update, the parked `.next-old` (TASK-725).
  //
  // `outputFileTracingExcludes` cannot close that. The walk happens while the
  // module graph is built, before any exclude is read; and Next applies the
  // excludes per ROUTE entry, while the middleware and instrumentation traces
  // are built separately and no key reaches them — measured on 16.3.3
  // (TASK-670: middleware data 27, instrumentation data 32 and .git 701 with
  // the key below in place) and again on 16.3.5, where "*" vs "**" vs
  // "middleware" changes nothing. Those two are also the traces Next copies
  // with no error handling.
  //
  // So it is closed at the source. Server code imports `path` from
  // src/lib/runtime-path.ts, which the build cannot see through, and wraps a
  // path built with a template in its `untraced()`; the few fs calls Turbopack
  // still flagged carry a `turbopackIgnore` comment. What the traces hold now
  // is the module graph and node_modules, and nothing read the rest: every
  // reader resolves data/ and scripts/ from the checkout (CONFIG_ROOT), never
  // from `.next/standalone`. scripts/check-build-isolation.sh proves it in CI:
  // it builds over a planted data/ — a venv, a dangling link, files that come
  // and go — and fails if any trace reaches it.
  //
  // The excludes below stay as a second line for the route traces, and
  // scripts/postbuild.sh still removes data/, .git, .env and a parked build
  // from the standalone tree should anything put them back.
  //
  // The checkout's own `.env` is the one copy with no switch at all: Next
  // copies `.env` and `.env.production` ITSELF, AFTER the trace, in
  // writeStandaloneDirectory() (next/dist/build/index.js) — nothing on that
  // path reads this config. On a box that file is 0600 and holds
  // GOOGLE_OAUTH_CLIENT_SECRET and, where install.sh was given one,
  // CLAWBOX_AI_API_KEY, so the copy is removed from the build artifact and its
  // survival fails the build. Nothing loses by it: systemd hands the real file
  // to clawbox-setup as an EnvironmentFile and @next/env never overwrites a
  // variable that is already in the environment.
  outputFileTracingExcludes: {
    // No "./" prefix: Next matches these globs relative to the tracing root,
    // and "./data/**" silently matched nothing — the build kept dying on
    // data/webapps/<app>/index.html whenever a webapp was created or removed
    // while it ran.
    "*": ["data/**", "**/data/webapps/**", "**/data/code-projects/**", ".git/**"],
  },
  outputFileTracingIncludes: {
    "/setup-api/pets/thumb": [
      "./node_modules/@img/sharp-libvips-linux*/lib/**",
      "./node_modules/@img/sharp-linux*/lib/**",
    ],
  },
  // CLAWBOX_DEV_ORIGINS: extra hostnames (comma-separated, wildcards allowed)
  // a `next dev` session may be opened from — e.g. "*.trycloudflare.com" for
  // a live-edit tunnel to a phone. Dev-only; production ignores the list.
  allowedDevOrigins: [
    "http://clawbox.local",
    ...(process.env.CLAWBOX_DEV_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean),
  ],
  devIndicators: false,
  compress: true,
  poweredByHeader: false,
  env: {
    NEXT_PUBLIC_APP_VERSION: APP_VERSION,
    // The appliance root is not always /home/clawbox/clawbox (a dev box runs the
    // app from another user's home). Baked at build time because the coding-agent
    // run page builds its terminal command in the browser, where a runtime
    // process.env read is not available. CLAWBOX_ROOT when the build is told
    // (install.sh, the in-app updater), else the checkout the build runs from:
    // a `bun run build` typed in a dev checkout used to bake the device path,
    // and the run page's Terminal then ran a script that was not there.
    NEXT_PUBLIC_CLAWBOX_ROOT: process.env.CLAWBOX_ROOT || process.cwd(),
    // The in-app updater's own copy of scripts/preserve-local-edits.sh, carried
    // IN the build (src/lib/local-edits.ts). Its restart step saves the owner's
    // edits just before resetting a tree that step 1 has already moved to the
    // update target — which, on a switch to main, a downgrade or an older
    // release, has no such script. Server-only: nothing in the browser reads
    // it, so it is inlined nowhere else. A missing file fails the build here
    // rather than an owner's update later.
    CLAWBOX_PRESERVE_LOCAL_EDITS_SH: readFileSync(path.join(__dirname, "scripts", "preserve-local-edits.sh"), "utf-8"),
  },
  async rewrites() {
    return {
      // /api/*, /assets/* and the two gateway favicons are NOT rewritten here
      // any more. Next's rewrite proxy stamps its own x-forwarded-* headers on
      // the hop, and OpenClaw 2 answers 403 proxy_attribution_required to
      // forwarded attribution from an address it was not told to trust — which
      // 403'd every Control UI asset and left the OpenClaw app a blank dark
      // panel. They are route handlers now (src/app/api, src/app/assets,
      // src/app/favicon.svg, src/app/favicon-32.png) which proxy through
      // proxyGatewayRequest() with that header family stripped, the same way
      // production-server.js already handled WebSocket upgrades.
      //
      // Middleware still runs first either way (it precedes beforeFiles
      // rewrites AND route handlers), so the Hermes 404 gate and the auth gate
      // on these paths are unchanged.
      beforeFiles: [],
      afterFiles: [],
      // Fallback: anything not matched by Next.js → proxy to gateway
      fallback: [
        {
          source: "/:path*",
          destination: `${GATEWAY_URL}/:path*`,
        },
      ],
    };
  },
  async headers() {
    // Origins allowed to embed this ClawBox in an iframe. The portal
    // (clawbox.com) mounts each linked device in an iframe on its
    // dashboard; extend via PORTAL_EMBED_ORIGINS=https://a,https://b.
    const portalEmbed = (process.env.PORTAL_EMBED_ORIGINS
      ?? "https://clawbox.com https://*.clawbox.com")
      .split(/[\s,]+/)
      .filter(Boolean);
    const frameAncestors = ["'self'", ...portalEmbed].join(" ");

    // The desktop policy, one directive per entry. Built once because the
    // webapp document entry below is this policy PLUS a sandbox directive: a
    // config header is a single value per path, so the second entry has to
    // restate the whole thing rather than add to it.
    const desktopPolicy = [
      "default-src 'self'",
      `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
      "style-src 'self' 'unsafe-inline'",
      // LOCAL_LAN_SOURCES in img-src: the WiFi/credentials handoff
      // overlays detect the box at its new address with an <img> probe
      // (fetch is CORS-blocked cross-origin), and without it the browser
      // CSP-blocks the probe before it leaves the page — the
      // auto-redirect never fires and users must follow the manual URL.
      // https://i.ytimg.com: the thumbnail of a YouTube card in the chat
      // (`[embed url=… /]`, src/lib/chat-markdown.tsx) — that one host only.
      // Its player frame is already covered by frame-src's https: below.
      // https://docs.clawbox.com: the update screen's "What's new" clips and
      // their posters (TASK-3164) — in img-src and media-src only, never
      // connect-src or script-src.
      `img-src 'self' data: blob: ${LOCAL_LAN_SOURCES} https://i.ytimg.com https://docs.clawbox.com`,
      "font-src 'self'",
      // media-src is not inherited from img-src: without it media
      // falls back to default-src 'self', and a blob: <audio> — the
      // Voice tab's sample clip, fetched as WAV and played from an
      // object URL — is refused by every browser ("Media load rejected
      // by URL safety check") while the request itself succeeded.
      "media-src 'self' blob: data: https://docs.clawbox.com",
      // `data:` in connect-src: the OpenClaw Control UI, served on
      // these paths through the gateway proxy, FETCHES its Font
      // Awesome icons as `data:image/svg+xml,…` rather than assigning
      // them to an <img>. connect-src is not covered by img-src's
      // `data:`, so every load of /chat/* and of the OpenClaw window
      // logged a pair of "Connecting to data:… violates the Content
      // Security Policy" errors. A data: URL is inert as a network
      // destination — it carries its own bytes and reaches nothing —
      // so allowing it opens no channel out of the box.
      // `blob:` likewise: the chat makes a spoken reply's clip itself and its
      // player FETCHES that object URL to draw the clip's waveform. Refused,
      // every such reply had a plain bar and a console error (TASK-3836).
      `connect-src 'self' data: blob: ws: wss: ${LOCAL_LAN_SOURCES}`,
      // Frames: code-server and the sandboxed webapp iframes are
      // same-origin, but an app the coding agent builds with its own
      // server (a Next.js app on :4199, a game with pointer lock) is
      // reached on the box's OWN HOST at that port — and that host is
      // whatever the owner typed: a LAN IP, clawbox.local, 10.42.0.1,
      // the tunnel. A static header cannot name it, and `'self'`
      // excludes every other port, so the desktop window showed
      // "This content is blocked" over a running app. The scheme
      // sources let those frames load; what protects the desktop is
      // the iframe sandbox (an opaque origin, no allow-same-origin —
      // src/lib/webapp-sandbox.ts), not this list.
      `frame-src 'self' blob: http: https:`,
      `frame-ancestors ${frameAncestors}`,
    ];

    return [
      {
        // Everything but /apps/<id>/…: a project's own server proxied there
        // (src/lib/app-proxy.ts) answers with its own headers plus the
        // sandbox the proxy adds, and the desktop's script-src would refuse
        // a dev server's eval'd source maps.
        source: "/((?!apps/).*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          // X-Frame-Options is obsoleted by CSP frame-ancestors and only
          // understands a single origin, which can't express "self + portal".
          // We rely on frame-ancestors below to gate iframe embedding.
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            // `microphone=(self)` and nothing wider. Voice input in the chat
            // composer is a first-party feature of this UI, and a policy of
            // `microphone=()` disables it for the document itself: the browser
            // then answers getUserMedia with NotAllowedError even in a secure
            // context with the permission already granted, so the mic button
            // is a control that can never work. `self` restores it for this
            // origin only — a cross-origin frame still gets nothing unless the
            // embedder delegates AND this list names it, which it does not.
            // Camera and geolocation stay off: nothing in the UI asks for them.
            key: "Permissions-Policy",
            value: "camera=(), microphone=(self), geolocation=()",
          },
          {
            key: "Content-Security-Policy",
            value: desktopPolicy.join("; "),
          },
        ],
      },
      {
        // The webapp DOCUMENT — HTML the agent wrote, served by
        // GET /setup-api/webapps?app=<id>[&file=…]. Framed, it is boxed by the
        // iframe attribute (src/lib/webapp-sandbox.ts); opened top-level —
        // `launch: "window"`, a chat link, a share link in a tab — it was a
        // first-class document on the authenticated origin, running the
        // agent's script with the owner's session cookie. The `sandbox`
        // directive gives it the frame's opaque origin wherever it is opened.
        //
        // WHY HERE and not in the route: a Content-Security-Policy set by a
        // route handler never reaches the wire in production. The entry above
        // matches this path too and is written onto the response BEFORE the
        // handler runs, and a handler's header for a key already present is
        // not appended (only set-cookie and the auth challenges may repeat) —
        // verified on a box against GET /setup-api/gateway, whose own CSP is
        // dropped the same way. Header entries are applied in order and a
        // later matching entry replaces the key, so this one, AFTER the
        // general entry, is what the document actually carries. The route
        // sets the same header for the record (src/app/setup-api/webapps/route.ts).
        //
        // On EVERY response of the path, not only text/html: the directive is
        // inert on a stylesheet or a picture, and an `&file=x.svg` navigated
        // top-level runs script too. nosniff is restated so this entry stays
        // whole on its own; frame-ancestors is inside the policy.
        //
        // `{/}?` — BOTH `/setup-api/webapps` and `/setup-api/webapps/`, and
        // nothing deeper. Next compiles a headers() source with path-to-regexp
        // `strict: true`, so the bare path would match only the slash-less
        // form, and the route handler answers the other one too: the
        // middleware's trailing-slash canonicaliser deliberately leaves an
        // API path as typed (src/proxy.ts, step 0), so `…/webapps/?app=x`
        // reached the handler under the desktop policy alone — the whole
        // exploit back with one extra character. A double slash is
        // 308-normalised and an encoded or re-cased path is a 404, so the
        // trailing slash is the one variant that has to be named here.
        // Pinned through Next's own matcher in desktop-csp-header.test.ts.
        source: "/setup-api/webapps{/}?",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          {
            key: "Content-Security-Policy",
            value: [...desktopPolicy, WEBAPP_DOCUMENT_CSP].join("; "),
          },
        ],
      },
      {
        // A live wallpaper the box's AI wrote (GET /setup-api/live-wallpapers?id=…):
        // its own strict policy instead of the desktop's, here for the reason
        // the webapp document's is.
        source: "/setup-api/live-wallpapers{/}?",
        headers: [
          { key: "Content-Security-Policy", value: `${OWN_LIVE_WALLPAPER_CSP}; frame-ancestors ${frameAncestors}` },
        ],
      },
      {
        // The wallpaper on the sign-in screen, which anybody may ask for
        // (TASK-4249). A live one is a page with a script: the same policy.
        source: "/login-api/wallpaper/file{/}?",
        headers: [
          { key: "Content-Security-Policy", value: `${OWN_LIVE_WALLPAPER_CSP}; frame-ancestors ${frameAncestors}` },
        ],
      },
      {
        // The wake phrase's worker (src/lib/call/wake-worker.ts) runs its
        // models as WebAssembly, which Chrome counts as eval: script-src needs
        // 'wasm-unsafe-eval', and that admits WebAssembly only, no string of
        // JavaScript. A worker goes by the policy of ITS OWN response and not
        // by its page's (checked in Chrome 159: on the desktop document the
        // keyword does nothing), so it stands here, on the file Turbopack
        // starts every worker from, and no document gets it.
        source: "/_next/static/chunks/turbopack-worker-:hash.js",
        headers: [
          {
            key: "Content-Security-Policy",
            value: desktopPolicy.map((directive) => (directive.startsWith("script-src ") ? `${directive} 'wasm-unsafe-eval'` : directive)).join("; "),
          },
        ],
      },
      {
        // The ClawBox app styles (public/fonts/app-styles/, src/lib/app-styles.ts).
        // A webapp runs with an opaque origin, so its font loads are CORS
        // requests with `Origin: null`: without this header the browser drops
        // every font and the page falls back to a system face. The tree is
        // public files only (fonts under their licences, the styles' CSS and
        // rules), already served without a session by proxy step 2a.
        source: "/fonts/app-styles/:path*",
        headers: [{ key: "Access-Control-Allow-Origin", value: "*" }],
      },
      {
        // The What's new clips and their pictures (TASK-4182). Chrome lets go
        // of a video that has stood hidden for a while and asks for it again
        // on its next turn, which on the update screen comes while this server
        // is down: with public/'s default `max-age=0` the clip was gone then.
        source: "/whats-new/:path*",
        headers: [{ key: "Cache-Control", value: "private, max-age=3600" }],
      },
    ];
  },
};

export default nextConfig;
