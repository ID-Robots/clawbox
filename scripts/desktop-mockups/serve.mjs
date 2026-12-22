#!/usr/bin/env node
/**
 * Serves the desktop mockups (TASK-3837) from this checkout's own build:
 *
 *   GATEWAY_URL=http://127.0.0.1:9 bun run build
 *   node scripts/desktop-mockups/serve.mjs [port]     → /desktop-mockups
 *
 * On loopback, with an environment made from nothing: throwaway HOME and
 * CLAWBOX_ROOT, no boot jobs, no session secret, no gateway. The page answers
 * the desktop's requests itself (src/components/desk-mockup/mock-box.ts); the
 * two sample apps' pictures are the only thing it takes from the data folder.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const checkout = path.resolve(here, "../..");
const port = String(Number(process.argv[2] ?? 4361) || 4361);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-desktop-mockups-"));
fs.mkdirSync(path.join(root, "home"));
fs.cpSync(path.join(here, "icons"), path.join(root, "data", "icons"), { recursive: true });

const child = spawn(process.execPath, [path.join(checkout, ".next/standalone/server.js")], {
  cwd: root,
  stdio: "inherit",
  env: {
    PATH: process.env.PATH ?? "",
    NODE_ENV: "production",
    HOSTNAME: "127.0.0.1",
    PORT: port,
    HOME: path.join(root, "home"),
    CLAWBOX_ROOT: root,
    CLAWBOX_HOME_DIR: path.join(root, "home"),
    CLAWBOX_DESKTOP_MOCKUPS: "1",
    CLAWBOX_SKIP_BOOT_JOBS: "1",
    CLAWBOX_TEST_MODE: "1",
    GATEWAY_URL: "http://127.0.0.1:9",
  },
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code) => {
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(code ?? 0);
});
