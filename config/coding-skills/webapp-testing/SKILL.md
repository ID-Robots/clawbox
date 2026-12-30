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
  no  -> did this run start its server?
           no  -> start it (below)
           yes -> look, then act (below)
The task gives the address of a server that is already up? Use it, and say in the report that you did not start it.
```

## The server

Start it as a background child in the project folder, on a port that is free now (another run may have its own server up), keep its process group, and wait until YOUR server answers there instead of a fixed time:

```bash
NAME=web   # a second server: NAME=api, so that each has its own log and its own group to stop
RUN="$CLAWBOX_RUN_ARTIFACTS_DIR/$NAME"; rm -f "$RUN.pid"
PORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
setsid sh -c 'echo $$ > "$0"; exec "$@"' "$RUN.pid" npm run dev -- --port $PORT --host 127.0.0.1 > "$RUN.log" 2>&1 &
# `mine.sh NAME PORT`: true when every process that holds the port belongs to the server of that name
cat > "$CLAWBOX_RUN_ARTIFACTS_DIR/mine.sh" <<'END'
GROUP=$(cat "${0%/*}/$1.pid") && LIST=$(ss -ltnHp "sport = :$2") && [ -n "$GROUP" ] && [ -n "$LIST" ] || exit 1
while read -r LINE; do
  PIDS=$(grep -oE 'pid=[0-9]+' <<< "$LINE" | cut -d= -f2); [ -n "$PIDS" ] || exit 1
  for PID in $PIDS; do [ "$(ps -o pgid= -p "$PID" | tr -d ' ')" = "$GROUP" ] || exit 1; done
done <<< "$LIST"
END
up() { [ -s "$RUN.pid" ] && bash "$CLAWBOX_RUN_ARTIFACTS_DIR/mine.sh" $NAME $PORT && curl -s -m 2 -o /dev/null http://127.0.0.1:$PORT; }
for i in $(seq 60); do up && break; sleep 0.5; done
up && echo "up: http://127.0.0.1:$PORT" || { tail -n 40 "$RUN.log"; kill -- -$(cat "$RUN.pid"); }
```

A backend and a frontend: the same twice with two names, backend first, and both are stopped at the end. The page never answers: read the log, do not wait longer. Another program took the port first, or the server moved to another one (Vite does): run the block again, never test what answers on a port that is not yours. Give the server that port the way its framework takes it (a flag or the `PORT` variable). When the check is done, stop it with `kill -- -$(cat "$CLAWBOX_RUN_ARTIFACTS_DIR/web.pid")`: the minus reaches the whole group that `setsid` made, while `npm`'s PID alone would leave the server behind. `$!` is not that group in every shell, so the server writes it down itself. Stop only what you started, never by name.

## Look, then act

1. **Look:** open the page and take a screenshot. A dynamic page needs its scripts to have run; when it still shows a loading state, look again before you decide anything.
2. **Find the selectors** in what rendered, not in what you expect from the source: visible text, roles, labels, ids.
3. **Act:** fill fields and click with the browser tools, or with the project's own Playwright specs. Never drive a page key by key. A run that has neither only looks: the rendered HTML and a picture from Chrome, and the report says that the interaction was not checked.
4. **Look again:** the result on screen is the evidence, not the click.

On a server this run started, run `bash "$CLAWBOX_RUN_ARTIFACTS_DIR/mine.sh" web PORT` (its name and its port) before the first of these steps and after the last screenshot, with the browser tools too. When it fails, the page may have been another program's: report what you saw since the last time it passed as not checked.

Spend the browser on ONE pass, one screenshot per state that matters: the normal case, the empty or error state, a phone width when the layout changed. Logic (parsing, sums, validation) is quicker and surer in a small script.

## The console and the rendered HTML

The tools show the picture. Chrome from the shell shows the rest:

```bash
NAME=web; PORT=12345   # the server started above; NAME= for a static page or an address the task gave
URL=http://127.0.0.1:$PORT/   # or file:///absolute/path/index.html
CHROME=$(command -v google-chrome-stable || command -v google-chrome); T=$(mktemp -d)
PICTURE="$CLAWBOX_RUN_ARTIFACTS_DIR/page.png"; rm -f "$PICTURE"
# a profile of its own for every load, so that each one is a first visit
load() { timeout 60 "$CHROME" --headless=new --user-data-dir=$(mktemp -d -p $T) --virtual-time-budget=5000 "$@" "$URL"; }
# asked before and after a load: what answered is your server, not another program that took its port
ours() { [ -z "$NAME" ] || bash "$CLAWBOX_RUN_ARTIFACTS_DIR/mine.sh" $NAME $PORT; }

# one load: the HTML after the scripts ran, and the console
{ ours && load --enable-logging=stderr --v=0 --dump-dom; } > $T/dom 2> $T/log
# a page that did not open leaves no HTML, or Chrome's own error page
if ! ours; then echo "NOT CHECKED: your server is not the one on port $PORT"
elif grep -qi '<html' $T/dom && ! grep -q 'main-frame-error' $T/dom; then
  grep CONSOLE $T/log || echo "console: nothing"
  grep -n 'data-testid\|<button\|<input' $T/dom
  # a picture, when there are no browser tools
  load --window-size=1280,900 --screenshot="$PICTURE" 2> $T/log; ours || rm -f "$PICTURE"
  [ -s "$PICTURE" ] || { echo "NO PICTURE"; tail -n 5 $T/log; }
else echo "NOT CHECKED: the page did not open"; grep -oE 'ERR_[A-Z_]+' $T/log || tail -n 5 $T/log; fi

rm -rf "$T"
```

`--virtual-time-budget` lets timers and loading finish before Chrome answers. Always give it its own `--user-data-dir`: the owner's browser and its profile are not yours. `NOT CHECKED` is not a pass: find out why, or say it in the report.

These commands load the page fresh, signed out, and do nothing on it. A clean console here says nothing about errors that come after a click or a sign-in: report those as not checked, unless a spec of the project covers them.

An error in the console is a finding even when the page looks right.

## Common mistakes

- Reading the page before its scripts have run
- Guessing selectors from the source
- Testing a static copy instead of the page with its real API
- Fixed sleeps where the port or the element can be waited for
- Leaving the server running

## In the report

What you did on the page, what it showed, the screenshots' names, and any console error. One pass that covers the task's requirements is enough: once it passes, report and stop. Say what you did not check.
