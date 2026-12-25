---
name: webapp-testing
description: Use when checking a local web app or page in a browser - start its server, look before acting, exercise the interface, take screenshots and read the browser's console, with the browser this ClawBox already has
---

<!-- Adapted for ClawBox coding runs from Anthropic's skill of the same name. Source, licence and changes: NOTICE. -->

# Web Application Testing

Prove that the page works by using it: look at what renders, act on it, and read what the browser says.

## The browser

Use what the box has, in this order:

1. **Your browser tools** (`browser_open`, `browser_screenshot`, `browser_click`, `browser_fill`, `browser_view_local`), when this run has them.
2. **Google Chrome from the shell**, for the console, the rendered HTML, or when the run has no browser tools: `google-chrome-stable` (or `google-chrome`).

Never install a browser and never download or launch Playwright's Chromium. A project whose own tests use Playwright runs the spec files for what you changed on the installed Chrome: `channel: 'chrome'` in its launch options. If neither way is there, test the logic with a script and report the page itself as not checked.

## Choosing the approach

```
Is it one static HTML file?
  yes -> browser_view_local, or Chrome on file://<absolute path>
  no  -> is its server running?
           no  -> start it (below)
           yes -> look, then act (below)
```

## The server

Start it as a background child in the project folder, on a port that is free now (another run may have its own server up), keep its PID, and wait for the port instead of a fixed time:

```bash
PORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
setsid npm run dev -- --port $PORT --host 127.0.0.1 > "$CLAWBOX_RUN_ARTIFACTS_DIR/server.log" 2>&1 & SERVER=$!
for i in $(seq 60); do curl -s -o /dev/null http://127.0.0.1:$PORT && break; sleep 0.5; done
curl -s -o /dev/null http://127.0.0.1:$PORT && echo "up: http://127.0.0.1:$PORT pid $SERVER" || { tail -n 40 "$CLAWBOX_RUN_ARTIFACTS_DIR/server.log"; kill -- -$SERVER; }
```

A backend and a frontend: the same twice, backend first. The page never answers: read `server.log`, do not wait longer. Give the server that port the way its framework takes it (a flag or the `PORT` variable). When the check is done, stop it with `kill -- -<pid>`: the minus reaches the whole group that `setsid` made, while `npm`'s PID alone would leave the server behind. Stop only what you started, never by name.

## Look, then act

1. **Look:** open the page and take a screenshot. A dynamic page needs its scripts to have run; when it still shows a loading state, look again before you decide anything.
2. **Find the selectors** in what rendered, not in what you expect from the source: visible text, roles, labels, ids.
3. **Act:** fill fields and click with the tools. Never drive a page key by key.
4. **Look again:** the result on screen is the evidence, not the click.

Spend the browser on ONE pass, one screenshot per state that matters: the normal case, the empty or error state, a phone width when the layout changed. Logic (parsing, sums, validation) is quicker and surer in a small script.

## The console and the rendered HTML

The tools show the picture. Chrome from the shell shows the rest:

```bash
PROFILE=$(mktemp -d)
CHROME="google-chrome-stable --headless=new --user-data-dir=$PROFILE --virtual-time-budget=5000"

# console messages and script errors
$CHROME --enable-logging=stderr --v=0 --dump-dom "$URL" 2>&1 >/dev/null | grep CONSOLE

# the HTML after the scripts ran
$CHROME --dump-dom "$URL" 2>/dev/null | grep -n 'data-testid\|<button\|<input'

# a picture, when there are no browser tools
$CHROME --window-size=1280,900 --screenshot="$CLAWBOX_RUN_ARTIFACTS_DIR/page.png" "$URL" 2>/dev/null

rm -rf "$PROFILE"
```

`--virtual-time-budget` lets timers and loading finish before Chrome answers. Always give it its own `--user-data-dir`: the owner's browser and its profile are not yours.

An error in the console is a finding even when the page looks right.

## Common mistakes

- Reading the page before its scripts have run
- Guessing selectors from the source
- Testing a static copy instead of the page with its real API
- Fixed sleeps where the port or the element can be waited for
- Leaving the server running

## In the report

What you did on the page, what it showed, the screenshots' names, and any console error. One pass that covers the task's requirements is enough: once it passes, report and stop. Say what you did not check.
