"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { I18nProvider } from "@/lib/i18n";
import { useTr } from "@/lib/i18n-floor";
import { getDeskScreens, subscribeDeskScreens, updatingScreenRect } from "@/lib/desktop-screens";
import { useMonitorLayoutSync } from "@/lib/use-monitor-layout";
import { useFollowSessionSwitch } from "@/lib/session-switch";
import { useSessionExpiryGuard } from "@/hooks/useSessionExpiryGuard";
import {
  canResume,
  runHeadline,
  runStatus,
  UpdateRunView,
  useUpdateRun,
  type RunNotice,
  type VersionInfo,
} from "@/components/UpdateRunView";
import { UPDATE_RELEASE_BUSY_WAIT_FLAG } from "@/lib/update-constants";

/**
 * The screen the owner sees while an update owns the box.
 *
 * The middleware sends every desktop navigation here for as long as the update
 * lock is set (src/lib/update-lock.ts), so this is a lock and not a courtesy
 * banner: `updateClawBoxAndReboot` runs `git reset --hard` and `git clean -fd`
 * over the project, and an app left open on the desktop can write through
 * /setup-api into the tree being rewritten underneath it.
 *
 * It is drawn with the System Update app's own run view (UpdateRunView) and
 * follows the run with the same hook. It used to be a separate wait screen,
 * and the owner who started an update in Settings watched the run view for a
 * few seconds before the desktop's notice poll and the middleware moved them
 * here, onto the other screen, for the rest of the update (TASK-2111). One
 * screen, from the click to the desktop coming back. The app no longer draws a
 * live run at all: the click shows a short full-screen loader on this page's
 * ground and comes straight here (UpdateHandover, TASK-2146).
 *
 * Four things it must get right, in order of how badly each one bites:
 *
 *  1. FAIL CLOSED. Partway through, do_rebuild stops the web server and the box
 *     serves nothing for minutes. A poll failing is the NORMAL course of an
 *     update, not evidence it ended — so a failed poll must never take this
 *     screen down. It is the exact inverse of the usual rule. The first answer
 *     after such an outage reloads the page onto the build the box now serves
 *     (an "idle" answer does not: see the hook).
 *  2. NEVER TRAP THE OWNER. If the update dies, "no answer" would hold this
 *     screen for ever with no way back to Settings. After the rebuild's own
 *     budget plus a margin, it says so — and names the escape that actually
 *     works, which is a restart: at boot the updater finds no update to resume
 *     and releases the lock (resumeContinuation in src/lib/updater.ts). It does
 *     NOT offer a link to the desktop, because the middleware would redirect
 *     such a navigation straight back here. The same hint replaces "returning
 *     to the desktop" on a finished run whose lock is never released, and the
 *     clock starts again for a run the owner starts from here. A run that
 *     stops says so with its step and reason, Resume where the box can resume
 *     it, Try again (the update run again; a run the box lost continues where
 *     it stopped) on any other failure of the full update but a refused
 *     downgrade, which has its own override, and Dismiss, which clears
 *     the verdict and goes back to the desktop — or, when the box does not
 *     take it, keeps the verdict and says why (with no Try again beside it).
 *  3. LEAVE WHEN THE LOCK DOES. The lock is the middleware's to release, and
 *     the middleware marks every /setup-api answer while it is set
 *     (UPDATE_LOCK_HEADER). A finished run — or none — on an answer without
 *     that mark is the desktop open again: "Update complete" for a moment,
 *     then the desktop. While the mark is there the screen stays, so it never
 *     bounces between here and a desktop the middleware sends straight back.
 *  4. SAY WHAT IS TRUE. While the box answers, it names the step the server
 *     reports and the line that step last logged. While it does not, it says
 *     the device is restarting — and claims nothing about progress, because
 *     nothing is reporting.
 *
 * Beside the steps — after them on a phone — the "What's new" panel shows the
 * highlights of the version being installed (TASK-1205). It is secondary in
 * every sense: asked for on its own timer rather than inside the status poll,
 * held in memory across the outage once it has arrived, asked again of the
 * server that comes back, and never empty when it could not be read (see
 * `updateWhatsNewPanel`).
 *
 * The page is a client component, so the server renders the view's first
 * state — "Updates · Updating your device · Connecting…" and "Don't
 * power off" — in English. The owner arrives here by a redirect at about the
 * moment the update stops the web server, and a chunk request that loses that
 * race still leaves them those words rather than a blank page.
 */

/** The rebuild's own budget (REBUILD_TAKEOVER_TIMEOUT_MS) plus room to reboot. */
const STUCK_AFTER_MS = 25 * 60 * 1000;
/** How long "Update complete" stays up before the desktop replaces it. */
const RETURN_AFTER_COMPLETE_MS = 3_000;
/** The server's render, and the hydrating one, know no monitors: one screen. */
const noLayout = () => null;

function UpdatingScreen() {
  // Translated when the catalogue is there, English when it is not — never the
  // raw key. I18nProvider loads translations in an effect, through a dynamic
  // import, and this is the ONE screen guaranteed to be open while the box is
  // offline: i18n.tsx says so itself — "a chunk load can fail ... the device is
  // offline mid-update". Raw keys for the length of an outage is not an
  // acceptable answer here.
  const tr = useTr();
  const run = useUpdateRun({ hold: true });
  const [versions, setVersions] = useState<VersionInfo | null>(null);
  const [channel, setChannel] = useState<string | null>(null);
  // The run this page is timing: bumped when the owner starts one from here
  // (Resume, Try again, or "Back up and update anyway"), so a verdict that sat on screen
  // for half an hour does not greet the run after it with "restart it".
  const [runEpoch, setRunEpoch] = useState(0);
  const [stuckEpoch, setStuckEpoch] = useState<number | null>(null);
  const stuck = stuckEpoch === runEpoch;

  // Not Date.now() arithmetic across a reboot — this only ever measures how
  // long THIS page has been open (or this run been going), in one process, on
  // the viewer's device.
  useEffect(() => {
    const id = window.setTimeout(() => setStuckEpoch(runEpoch), STUCK_AFTER_MS);
    return () => window.clearTimeout(id);
  }, [runEpoch]);
  const startRun = (allowDowngrade = false) => {
    setRunEpoch((n) => n + 1);
    void run.trigger(allowDowngrade);
  };

  // The version row: what the box runs, what it is going to, and the channel.
  // Asked once, and again after an outage only if the first ask got nothing;
  // what arrived is kept, like the What's new panel, because the server that
  // comes back reports the build it now runs.
  const haveVersions = versions !== null;
  useEffect(() => {
    if (haveVersions) return;
    let stop = false;
    void (async () => {
      const read = async <T,>(url: string): Promise<T | null> => {
        try {
          const res = await fetch(url, { cache: "no-store" });
          return res.ok ? ((await res.json()) as T) : null;
        } catch {
          return null;
        }
      };
      const [v, b] = await Promise.all([
        read<VersionInfo>("/setup-api/update/versions"),
        read<{ branch?: unknown; effective?: { branch?: unknown } | null }>("/setup-api/system/update-branch"),
      ]);
      if (stop) return;
      if (v?.clawbox) setVersions(v);
      const followed = typeof b?.effective?.branch === "string" ? b.effective.branch : b?.branch;
      if (typeof followed === "string" && followed) setChannel(followed);
    })();
    return () => { stop = true; };
  }, [haveVersions, run.reconnects]);

  const status = runStatus(run.state, run.error);

  // Leave when the lock does (3, above). "completed" stays up a moment so the
  // owner sees how the run ended; "idle" is a run that is not this screen's
  // to show, and goes at once.
  const answer = run.answer;
  const leave = answer && !answer.locked && (answer.phase === "completed" || answer.phase === "idle")
    ? answer.phase
    : null;
  useEffect(() => {
    if (!leave) return;
    const id = window.setTimeout(
      () => window.location.replace("/"),
      leave === "completed" ? RETURN_AFTER_COMPLETE_MS : 0,
    );
    return () => window.clearTimeout(id);
  }, [leave]);

  // The run is holding a gateway stop back for agent runs it would cut short
  // (GitHub #1269): say so, with the owner's way out. Its own budget ends the
  // wait anyway, so the minutes left are part of what is true here — as the
  // box counts them, never against this device's clock. A wait the owner has
  // released is not offered again; a later one is.
  const [released, setReleased] = useState<number | null>(null);
  const busyWait = status === "updating" && !run.offline ? run.state?.busyWait : undefined;
  const holding = busyWait && busyWait.active > 0 && busyWait.startedAt !== released ? busyWait : undefined;
  const minutesLeft = holding && typeof holding.leftMs === "number" && Number.isFinite(holding.leftMs)
    ? Math.max(1, Math.ceil(holding.leftMs / 60_000))
    : null;
  const updateAnyway = (startedAt: number) => {
    setReleased(startedAt);
    void fetch("/setup-api/update/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [UPDATE_RELEASE_BUSY_WAIT_FLAG]: true }),
    }).then((res) => { if (!res.ok) setReleased(null); }, () => setReleased(null));
  };

  // The line across the bottom: the one thing the owner may need to ACT on.
  // A finished run says it is going back to the desktop — unless its lock is
  // still held past the budget, when that promise is the one thing not
  // happening and the restart hint takes its place.
  const notice: RunNotice | undefined = status === "failed"
    ? undefined
    : status === "completed" && (leave === "completed" || !stuck)
      ? { icon: "task_alt", title: tr("update.returningToDesktop", "Update complete. Returning to the desktop…") }
      : holding
        ? {
            icon: "pending_actions",
            tone: "warn",
            title: holding.active === 1
              ? tr("update.busyWaitingOne", "Waiting for 1 agent run…")
              : tr("update.busyWaiting", "Waiting for {count} agent runs…", { count: holding.active }),
            note: minutesLeft !== null
              ? tr(
                  "update.busyRunnerHint",
                  "The update waits for that work to finish, for {minutes} min at the most.",
                  { minutes: minutesLeft },
                )
              : null,
            action: {
              label: tr("update.busyUpdateAnyway", "Update anyway"),
              onClick: () => updateAnyway(holding.startedAt),
            },
          }
      : stuck
        ? {
            icon: "warning",
            tone: "warn",
            title: tr(
              "update.stuckHint",
              "This is taking longer than an update usually does. Nothing has been lost. "
                + "If the device does not come back on its own, restart it — the desktop "
                + "unlocks by itself on the next start.",
            ),
          }
        : run.offline
          ? {
              icon: "power_settings_new",
              title: tr("update.heroUpdatingSub", "Don't power off until this finishes."),
              note: tr(
                "update.offlineHint",
                "ClawBox is restarting and is not answering yet. This screen will return "
                  + "to the desktop on its own.",
              ),
            }
          : undefined;

  const { headline, subhead } = runHeadline(status, run.state, tr);

  // The monitors this window is laid over: the desktop kept the box's last
  // answer for this window, and the box is down for minutes mid-rebuild.
  useMonitorLayoutSync(true, { recall: true });
  const layout = useSyncExternalStore(subscribeDeskScreens, getDeskScreens, noLayout);
  // Over a row of monitors the run is drawn on the main one only, laid out and
  // scaled for that monitor; the others are plain ground. One screen: null,
  // and the run fills the viewport as it always has.
  const on = updatingScreenRect(layout);

  // On a computer's screen a live or finished run fills it, top to bottom
  // (TASK-2137): `data-update-screen` (the run's status) and the frame's `us-*`
  // marks are what the run view's own CSS lays out (UPDATE_SCREEN_CSS). A
  // phone scrolls the stacked view, and a stopped run keeps the window's layout.
  // The box around the page is the main monitor's rect over a row of monitors
  // and no box at all (`contents`) otherwise, so the tree — and the run view's
  // state — stays the same when the layout comes and goes.
  return (
    <div
      className={`${on ? "relative overflow-hidden" : "overflow-y-auto"} h-dvh w-full bg-[var(--ground,#0a0f1a)] text-gray-200`}
      data-testid="updating-screen"
      data-update-screen={status}
      data-update-main={on ? on.id : undefined}
    >
      <div
        className={on ? "absolute overflow-y-auto" : "contents"}
        style={on ? { left: on.x, top: on.y, width: on.width, height: on.height } : undefined}
        data-testid="updating-main-screen"
      >
        <main className="look-plain us-page min-h-full w-full flex items-start justify-center p-6 pt-8 max-[600px]:portrait:p-4 bg-[var(--bg-deep,#111827)]">
          <div className="us-frame w-full max-w-[1200px]">
            <UpdateRunView
              fill
              screen={on}
              status={status}
              state={run.state}
              error={run.error}
              versions={versions}
              channel={channel}
              heading="h1"
              headline={headline}
              lede={subhead}
              offline={run.offline}
              reconnects={run.reconnects}
              notice={notice}
              dismissError={run.dismissError}
              // Dismiss clears the verdict on the server and goes back to the
              // desktop; a click the server did not take stays, and says so.
              onDismiss={() => {
                void run.dismiss().then((outcome) => {
                  if (outcome === "dismissed") window.location.replace("/");
                });
              }}
              // Resume starts the fresh run that continues an interrupted one,
              // and Try again runs the update again over any other failure (a
              // run the box lost still continues where it stopped); this screen
              // follows either like the first. Like Resume, it does not ask
              // about agent work: the hook sends `ignoreBusy` here.
              onResume={canResume(run.state) ? () => startRun() : undefined}
              onTryAgain={() => startRun()}
              onOverrideDowngrade={() => startRun(true)}
            />
          </div>
        </main>
      </div>
    </div>
  );
}

/**
 * The provider is mounted HERE, not inherited.
 *
 * The root layout is a server component and mounts no I18nProvider, and
 * `useT()` without one returns a fallback that renders the KEY — the view's
 * English floor would have been all the owner ever saw, in any language.
 * /login and /app/[id] each mount their own for exactly this reason; this is
 * the third.
 */
export default function UpdatingPage() {
  // Signed-in page like the desktop: a sign-in or sign-out in another tab
  // reopens it on the session that now holds (TASK-1247).
  useFollowSessionSwitch();
  // And to /login when the session runs out (src/lib/session-expiry.ts). The
  // status poll reads any failure as the rebuild having stopped the server, so
  // a session that ran out during a long update held this screen for ever. A
  // stopped server is no sign-out: only the session gate's marked 401,
  // confirmed by a probe, leaves.
  useSessionExpiryGuard();
  return (
    <I18nProvider>
      <UpdatingScreen />
    </I18nProvider>
  );
}
