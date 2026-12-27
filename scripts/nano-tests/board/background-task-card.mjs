// Runs ON the board, for scripts/nano-tests/tests/66-background-task-card.sh:
// the flow the background-task card exists for, through the board's own
// desktop in a browser of the test's own.
//
//   1. A headless Chromium of its own (its own profile and DevTools port —
//      never the kiosk's or the shared browser) opens the desktop at
//      http://127.0.0.1/ signed in as the owner (the cookie the test minted
//      from the box's session secret, set through DevTools, never on a
//      command line).
//   2. Settings → Local AI: the memory-search model download is started the
//      way the owner starts it — the embeddings row's Install, or the card's
//      "Download again" when the model is already here — and Settings must
//      draw it inline (steps, percentage, log).
//   3. The Settings window is CLOSED.
//   4. Every second until it ends: the desktop's corner card for the task (its
//      state, percentage, time left, headline) and the box's own record of it
//      (GET /setup-api/background-jobs/tasks). The work must keep running with
//      Settings closed, the card must move with it, and both must end
//      `succeeded`.
//
// Prints `RESULT ok - …` / `RESULT not ok - …` / `RESULT skip - …` lines the
// test turns into TAP, and `NOTE …` lines for the log.
//
// Env: OWNER_COOKIE, CHROME (the browser binary), PROFILE_DIR (an empty
// folder it may use), FORCE ("1": the model is here, use "Download again"),
// DEADLINE_S (how long the download may take before the end is not waited
// for), NO_SANDBOX ("1": start Chromium without its sandbox at once; it is
// otherwise tried only when the sandbox refuses to start).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { connectTarget, listTargets } from "../../bench/lib/cdp.mjs";

const BASE = "http://127.0.0.1";
const KIND = "embed-model-download";
const env = process.env;
const deadlineMs = Number(env.DEADLINE_S || 600) * 1000;
const force = env.FORCE === "1";

const say = (line) => console.log(`RESULT ${line}`);
const note = (line) => console.log(`NOTE ${line}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(what, test, timeoutMs, everyMs = 500) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await test().catch(() => null);
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}

function startChrome(noSandbox) {
  const args = [
    "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu",
    "--disable-extensions", "--mute-audio", "--window-size=1600,1000",
    `--user-data-dir=${env.PROFILE_DIR}`,
    "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
    ...(noSandbox ? ["--no-sandbox"] : []),
    "about:blank",
  ];
  const child = spawn(env.CHROME, args, { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-2000); });
  return { child, stderr: () => stderr };
}

/** The port Chromium picked, from the file it writes into its profile. */
async function devtoolsPort(chrome) {
  const file = path.join(env.PROFILE_DIR, "DevToolsActivePort");
  return waitFor("Chromium's DevTools port", async () => {
    if (chrome.child.exitCode !== null) throw new Error(`Chromium exited: ${chrome.stderr().trim().split("\n").at(-1) ?? ""}`);
    const first = fs.readFileSync(file, "utf8").split("\n")[0];
    return Number(first) || null;
  }, 30_000);
}

/** What the desktop and the box say about the task, in one read from the page. */
const SAMPLE = `(async () => {
  const card = document.querySelector('[data-testid="background-task-card"][data-task-kind="${KIND}"]');
  const text = (id) => card?.querySelector('[data-testid="' + id + '"]')?.textContent?.trim() ?? null;
  const answer = await fetch("/setup-api/background-jobs/tasks?kind=${KIND}", { cache: "no-store" }).then((r) => r.json()).catch(() => null);
  const task = answer?.tasks?.[0] ?? null;
  return {
    settingsOpen: !!document.querySelector('[data-testid="chrome-window-settings"]'),
    card: card ? { state: card.dataset.taskState, headline: text("background-task-headline"), percent: text("background-task-percent"), eta: text("background-task-eta") } : null,
    task: task ? { id: task.id, state: task.state, percent: task.percent, completed: task.completed, total: task.total, eta: task.etaSeconds, status: task.status, error: task.error } : null,
  };
})()`;

const mb = (n) => (typeof n === "number" ? `${Math.round(n / 1e6)} MB` : "?");
const percentOf = (text) => {
  const m = /(\d+)%/.exec(text ?? "");
  return m ? Number(m[1]) : null;
};

/**
 * Drives steps 1-4 above against the board's desktop, printing the RESULT
 * and NOTE lines described above, and always closes its own Chromium.
 */
async function run() {
  let chrome = startChrome(env.NO_SANDBOX === "1");
  let page = null;
  try {
    let port;
    try {
      port = await devtoolsPort(chrome);
    } catch (err) {
      // A board whose kernel refuses Chromium's sandbox to this account: the
      // page it loads is this box's own loopback desktop, nothing else.
      if (env.NO_SANDBOX === "1" || !/sandbox/i.test(chrome.stderr())) throw err;
      note("Chromium's sandbox could not start here; trying again without it");
      fs.rmSync(path.join(env.PROFILE_DIR, "DevToolsActivePort"), { force: true });
      chrome = startChrome(true);
      port = await devtoolsPort(chrome);
    }
    const target = await waitFor("a page in Chromium", async () => (await listTargets(port)).find((t) => t.type === "page"), 15_000);
    page = await connectTarget(target.webSocketDebuggerUrl);
    await page.send("Network.enable");
    await page.send("Network.setCookie", { name: "clawbox_session", value: env.OWNER_COOKIE, url: `${BASE}/`, httpOnly: true });
    await page.send("Page.enable");
    await page.send("Page.navigate", { url: `${BASE}/` });

    try {
      await waitFor("the desktop", () => page.evaluate(`!!document.querySelector('[data-testid="desktop-root"]')`), 120_000, 1000);
    } catch {
      const where = await page.evaluate("location.pathname").catch(() => "?");
      say(`not ok - the desktop did not load for the owner (the page is at ${where})`);
      return;
    }
    say("ok - the board's desktop loads for the owner in a browser of the test's own");

    // The desktop holds its corner notices — the task card among them — behind
    // its "What's new" dialog, which a board that never dismissed it shows on
    // load and which leaves on its own after 30 s. Waited out, not dismissed:
    // a dismissal is recorded on the board.
    const whatsNew = `!!document.querySelector('[data-testid="whats-new-card"]')`;
    if (await waitFor("the What's new dialog", () => page.evaluate(whatsNew), 10_000).catch(() => false)) {
      await waitFor("the What's new dialog to leave", async () => !(await page.evaluate(whatsNew)), 60_000, 1000)
        .catch(() => note("the What's new dialog was still up after 60 s; it holds the corner card back"));
    }

    // 2. Settings -> Local AI, and the download as the owner starts it: the
    // row's Install, or the card's Download again where the model is here.
    // Whichever is offered, not what FORCE expected: once memory search is on
    // the box, clawbox-embed.service fetches a missing model itself the first
    // time a search wakes it.
    //
    // Opened the way the box's own links open a section
    // (dispatchOpenSettingsSection in src/lib/ui-events.ts): the cold-open
    // handoff on `window` AND the event an open Settings window listens for.
    // The handoff alone reaches only a Settings that mounts after it — and the
    // desktop brings back the windows its owner left open (TASK-1306), so on a
    // board whose saved desktop holds a Settings window, "open Settings" only
    // focused that window, still on Appearance: no Local AI page, so no
    // memory-search row to find (TASK-2379).
    const restoredSettings = await page.evaluate(`!!document.querySelector('[data-testid="chrome-window-settings"]')`).catch(() => false);
    if (restoredSettings) note("the owner's saved desktop brought a Settings window back on load; it is moved to AI on this box the way the box's own links move it");
    await page.evaluate(`window.__clawboxPendingSettingsSection = "localAi";
      delete window.__clawboxPendingSettingsFocus;
      window.dispatchEvent(new CustomEvent("clawbox:open-settings-section", { detail: { section: "localAi" } }));
      window.dispatchEvent(new CustomEvent("clawbox:open-app", { detail: { appId: "settings" } })); true`);
    // Local AI's page first (its skeleton while the inventory loads), so a
    // Settings that opened somewhere else says where rather than "no row".
    const localAiPage = `!!document.querySelector('[data-testid="chrome-window-settings"] :is([data-testid="local-ai-panel"], [data-testid="local-ai-loading"])')`;
    if (!(await waitFor("Settings -> AI -> AI on this box", () => page.evaluate(localAiPage), 30_000, 500).catch(() => false))) {
      const where = await page.evaluate(`(() => {
        const win = document.querySelector('[data-testid="chrome-window-settings"]');
        if (!win) return "Settings did not open";
        const heading = win.querySelector("h1, h2")?.textContent?.trim();
        return "Settings shows " + (heading ? JSON.stringify(heading) : "another page");
      })()`).catch(() => "the page could not be read");
      say(`not ok - Settings -> AI -> AI on this box did not open within 30 s (${where}${restoredSettings ? ", in the Settings window the saved desktop brought back" : ""})`);
      return;
    }
    const controls = force ? ["local-ai-embed-download", "local-model-action-embeddings-install"] : ["local-model-action-embeddings-install", "local-ai-embed-download"];
    let button;
    try {
      button = await waitFor("Settings -> AI -> AI on this box's memory-model download", () => page.evaluate(`${JSON.stringify(controls)}.find((id) => document.querySelector('[data-testid="' + id + '"]:not([disabled]):not([aria-disabled="true"])')) ?? null`), 90_000, 1000);
    } catch {
      // What the row said instead, so a board that offered nothing says why:
      // the row's words, or which rows the page drew without it.
      const seen = await page.evaluate(`(() => {
        const row = document.querySelector('[data-testid="local-model-embeddings"]');
        if (row) return "the row said: " + row.textContent.replace(/\\s+/g, " ").trim().slice(0, 200);
        if (!document.querySelector('[data-testid="local-ai-panel"]')) return "no memory-search row was drawn: the AI on this box page never loaded its inventory";
        const rows = [...document.querySelectorAll('[data-testid="local-ai-panel"] li[data-testid^="local-model-"]')].map((li) => li.getAttribute("data-testid").slice("local-model-".length));
        return "no memory-search row was drawn; the page drew " + (rows.length ? rows.join(", ") : "no rows");
      })()`).catch(() => "no memory-search row was drawn");
      say(`not ok - Settings -> AI -> AI on this box never offered the memory model: no Install on its row, no Download again on its card (${seen})`);
      return;
    }
    await page.evaluate(`document.querySelector('[data-testid="${button}"]').click(); true`);
    say(`ok - the download was started from Settings -> AI -> AI on this box (${button === "local-ai-embed-download" ? "the card's Download again: the model was already here" : "the memory-search row's Install"})`);

    const inline = await waitFor("Settings' inline progress", () => page.evaluate(`(() => {
      const view = document.querySelector('[data-testid="local-model-task-embeddings"], [data-testid="local-ai-embed-task"]');
      return view ? { id: view.getAttribute("data-testid"), text: view.textContent.replace(/\\s+/g, " ").trim().slice(0, 240) } : null;
    })()`), 30_000, 500).catch(() => null);
    if (inline) say(`ok - Settings draws the download inline under the control that started it (${inline.id}): ${inline.text}`);
    else say("not ok - Settings did not draw the download's progress inline within 30 s");

    // 3. Close Settings.
    await page.evaluate(`(() => {
      const win = document.querySelector('[data-testid="chrome-window-settings"]');
      const close = win && [...win.querySelectorAll("button")].find((b) => b.textContent.trim() === "close");
      close?.click();
      return !!close;
    })()`);
    try {
      await waitFor("Settings to close", () => page.evaluate(`!document.querySelector('[data-testid="chrome-window-settings"]')`), 15_000);
      say("ok - the Settings window was closed while the download ran");
    } catch {
      say("not ok - the Settings window did not close");
      return;
    }

    // 4. Follow the card and the record to the end.
    const started = Date.now();
    const samples = [];
    let endedAt = null;
    for (;;) {
      const s = await page.evaluate(SAMPLE).catch((err) => ({ error: err.message }));
      s.t = Math.round((Date.now() - started) / 1000);
      samples.push(s);
      const ended = s.task && s.task.state !== "running";
      if (ended && endedAt === null) endedAt = Date.now();
      // The card catches the ending at its next poll (2 s); a success then
      // stays for 30 s. Read until it has drawn it, or 25 s after the end.
      if (ended && (s.card?.state === s.task.state || Date.now() - endedAt > 25_000)) break;
      if (Date.now() - started > deadlineMs) break;
      // Every second: a lab link brings the 640 MB in about ten seconds, and
      // the card redraws every 2 s.
      await sleep(1_000);
    }

    for (const [i, s] of samples.entries()) {
      if (i % 5 !== 0 && i !== samples.length - 1) continue;
      const card = s.card ? `card=${s.card.state} "${s.card.percent ?? ""}" ${s.card.eta ?? ""} | ${s.card.headline ?? ""}` : "card=none";
      const task = s.task ? `task=${s.task.state} ${s.task.percent ?? "?"}% ${mb(s.task.completed)}/${mb(s.task.total)} eta=${s.task.eta ?? "-"}s` : "task=none";
      note(`t+${s.t}s settings=${s.settingsOpen ? "open" : "closed"} ${card} || ${task}`);
    }

    const first = samples[0];
    const last = samples.at(-1);
    if (first?.task?.state === "running" && first.settingsOpen === false) say(`ok - with Settings closed the download kept running (task ${first.task.id.slice(0, 8)})`);
    else say(`not ok - the first read after Settings closed found the task ${first?.task?.state ?? "missing"}`);

    const running = samples.filter((s) => s.card?.state === "running");
    const shown = running.map((s) => percentOf(s.card.percent)).filter((p) => p !== null);
    const rose = shown.length >= 2 && Math.max(...shown) > Math.min(...shown);
    if (running.length >= 2 && rose) say(`ok - the desktop's corner card drew the running download and its percentage rose from ${Math.min(...shown)}% to ${Math.max(...shown)}% over ${running.length} reads`);
    else say(`not ok - the corner card was seen running ${running.length} time(s), percentages ${JSON.stringify(shown)}`);

    const withEta = running.find((s) => s.card.eta);
    if (withEta) say(`ok - the card said how long was left ("${withEta.card.eta}")`);
    else note("the card never showed a time left (the download may have been too quick to have a rate)");

    if (!last?.task || last.task.state === "running") {
      say(`skip - the download had not finished after ${Math.round(deadlineMs / 1000)} s on this board's link (it runs on: ${last?.task?.percent ?? "?"}%)`);
      return;
    }
    if (last.task.state === "succeeded") say(`ok - the download ran to the end with Settings closed: ${mb(last.task.total)} in ${Math.round((endedAt - started) / 1000)} s`);
    else say(`not ok - the download ended ${last.task.state}: ${last.task.error ?? ""}`);
    if (last.card?.state === last.task.state) say(`ok - the corner card drew the ending: ${last.card.state}, "${last.card.headline}"`);
    else say(`not ok - the corner card did not draw the ending (it said ${last.card?.state ?? "nothing"})`);
  } finally {
    page?.close();
    chrome.child.kill("SIGTERM");
    await sleep(1000);
    if (chrome.child.exitCode === null) chrome.child.kill("SIGKILL");
  }
}

run().catch((err) => {
  say(`not ok - the card check could not run: ${err instanceof Error ? err.message : String(err)}`);
});
