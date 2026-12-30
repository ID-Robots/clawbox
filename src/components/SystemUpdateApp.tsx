"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useModalDialog } from "@/hooks/useModalDialog";
import { useT } from "@/lib/i18n";
import { useTr } from "@/lib/i18n-floor";
import { useBuildIdentity } from "@/components/BuildIdentityPanel";
import {
  AgentVersions,
  canResume,
  CARD,
  HarnessDowngradeNotice,
  runHeadline,
  UpdateRunView,
  useUpdateRun,
  type VersionInfo,
} from "@/components/UpdateRunView";
import UpdateHandover from "@/components/UpdateHandover";
import UpdateRawLog from "@/components/UpdateRawLog";
import { UpdateStepList, UpdateStepMeter } from "@/components/UpdateStep";
import WeeklyUpdateCheckCard from "@/components/WeeklyUpdateCheckCard";
import { cleanVersion, shipsOpenclaw } from "@/lib/version-utils";
import { LINKED_BOXES_FLAG_EVENT, LINKED_BOXES_FLAG_PREF, VIEWER_SCREENS_FLAG_EVENT, VIEWER_SCREENS_FLAG_PREF } from "@/lib/box-switcher";
import { CODING_SKILLS_FLAG_EVENT, CODING_SKILLS_FLAG_PREF } from "@/lib/coding-skills";
import { useCodingSkillsFlag, useLinkedBoxesFlag, useViewerScreensFlag } from "@/lib/use-box-switcher";
import {
  HARNESS_DOWNGRADE_CODE,
  HARNESS_DOWNGRADE_OVERRIDE_FLAG,
  readHarnessDowngradeDetail,
  type HarnessDowngradeDetail,
} from "@/lib/harness-downgrade";
import { Button, Buttons, Dialog, Field, Fold, Note, Pad, Row, Section, StateMark, Status as Says, Switch, Tag, useInKit } from "@/components/kit";

// The run view and its types moved to UpdateRunView.tsx, which /updating
// draws too; these stay importable from here.
export { type ComponentVersion, type VersionInfo } from "@/components/UpdateRunView";

// The OpenClaw-row rule lives in version-utils, shared with the desktop's
// "Update available" card and the run view; re-exported for the screens that
// import it from here.
export { shipsOpenclaw };

/** How the effective branch was decided — `EffectiveUpdateBranch` in src/lib/updater.ts. */
type EffectiveBranchSource =
  | "pin-file" | "checkout-branch" | "detached-recovered" | "default" | "unresolved" | "workstation-channel";

interface EffectiveBranch {
  branch: string;
  source: EffectiveBranchSource;
}

interface BranchInfo {
  /** What `.update-branch` records, or null when nothing is. */
  branch: string | null;
  /** The branch updates actually follow. Absent from older servers. */
  effective?: EffectiveBranch | null;
}

/**
 * One whole sentence per source, so a translator can place `{branch}` where
 * their language wants it. "Nothing is recorded" is said wherever it is true:
 * it is the fact an owner asking "which branch do I enter?" needs.
 */
function effectiveBranchText(
  source: EffectiveBranchSource,
  tr: (key: string, english: string) => string,
): string {
  switch (source) {
    case "pin-file":
      return tr("update.effectiveBranchPinned", "Updates follow {branch}, the branch recorded on this box.");
    case "checkout-branch":
      return tr(
        "update.effectiveBranchCheckout",
        "Updates follow {branch}, the branch this box is checked out on. No branch is recorded.",
      );
    case "detached-recovered":
      return tr(
        "update.effectiveBranchRecovered",
        "Updates follow {branch}, worked out from this box's own build. No branch is recorded.",
      );
    case "workstation-channel":
      // A ClawBox Workstation's own channel (src/lib/update-channel.ts): the
      // controls beside this line write `.update-branch`, which it does not read.
      return tr(
        "update.effectiveBranchWorkstation",
        "Updates follow {branch}, the ClawBox Workstation channel: a version reaches it only after it was tested on a Workstation. The beta toggle and a branch recorded here do not apply on this computer.",
      );
    case "unresolved":
      // The check looks at main; the update itself refuses to guess a channel
      // for a box that is not on a branch, and says so when it is started.
      return tr(
        "update.effectiveBranchUnresolved",
        "Checking against {branch}, the release channel. This box is not on a branch and records none, so enter a branch here before updating.",
      );
    default:
      return tr(
        "update.effectiveBranchDefault",
        "Updates follow {branch}, the release channel. No branch is recorded on this box.",
      );
  }
}

function readEffectiveBranch(value: unknown): EffectiveBranch | null {
  const v = value as Partial<EffectiveBranch> | null | undefined;
  if (!v || typeof v.branch !== "string" || !v.branch) return null;
  const source: EffectiveBranchSource =
    v.source === "pin-file" || v.source === "checkout-branch" || v.source === "detached-recovered"
      || v.source === "unresolved" || v.source === "workstation-channel"
      ? v.source
      : "default";
  return { branch: v.branch, source };
}

/**
 * A translated sentence with one or more rendered elements inside it.
 *
 * The elements are placeholders in the string (`{beta}`, `{reboot}`) rather
 * than markup in the catalogue: a translator gets one whole sentence and can
 * put the `<code>` chip or the emphasis where their language wants it, which
 * splitting the sentence into fragments around the JSX would not allow.
 */
function Interpolated({ text, slots }: { text: string; slots: Record<string, ReactNode> }) {
  return (
    <>
      {text.split(/(\{[a-zA-Z]+\})/g).map((part, i) => {
        const name = part.match(/^\{([a-zA-Z]+)\}$/)?.[1];
        const slot = name ? slots[name] : undefined;
        return <span key={i}>{slot ?? part}</span>;
      })}
    </>
  );
}

function compareSemver(a: string | null | undefined, b: string | null | undefined): number {
  if (!a || !b) return 0;
  // Split on both "." and "-" so a re-release suffix like "2026.5.3-1" parses
  // as [2026,5,3,1] (greater than [2026,5,3]) rather than [2026,5,NaN→0]
  // (which would mistakenly read as older). Non-numeric segments still fall
  // through to 0 via `Number(...) || 0`.
  const parse = (v: string) => (cleanVersion(v) ?? v).replace(/^v/, "").split(/[.-]/).map((n) => Number(n) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na < nb) return -1;
    if (na > nb) return 1;
  }
  return 0;
}

function isUpdateAvailable(current: string | null | undefined, target: string | null | undefined): boolean {
  if (!current || !target) return false;
  return compareSemver(target, current) > 0;
}

export function componentNeedsUpdate(component: { current: string | null; target: string | null; updateAvailable?: boolean | null }): boolean {
  return component.updateAvailable ?? isUpdateAvailable(component.current, component.target);
}

type Status = "loading" | "up-to-date" | "available" | "drift" | "updating" | "completed" | "failed" | "fetch-error";

/**
 * `embedded`: drawn inside another pane — Settings → System Update — which
 * brings its own padding and width, so the app skips its window chrome (the
 * full-height centring) and just lays its cards out. The desktop window and
 * the standalone page keep the default.
 *
 * Embedded, the hero's headline is an `h2`: the pane around it already owns the
 * window's `h1`, and two of those would have the document claim two titles.
 */
export default function SystemUpdateApp({ embedded = false }: { embedded?: boolean } = {}) {
  const { t } = useT();
  const tr = useTr();
  const HeroHeading = embedded ? "h2" : "h1";
  // Settings embeds this app while the desktop can have the standalone window
  // open beside it, so the label's id has to be per-instance or the second
  // toggle would borrow the first one's name.
  const betaLabelId = useId();
  const branchInputId = useId();
  const linkedBoxesLabelId = useId();
  const viewerScreensLabelId = useId();
  const codingSkillsLabelId = useId();
  const [versions, setVersions] = useState<VersionInfo | null>(null);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [branch, setBranch] = useState<string | null>(null);
  const [effectiveBranch, setEffectiveBranch] = useState<EffectiveBranch | null>(null);
  const [branchInput, setBranchInput] = useState("");
  const [branchSaving, setBranchSaving] = useState(false);
  const [branchError, setBranchError] = useState<string | null>(null);
  // A branch the server refused because following it would install an older
  // harness than the one that wrote this box's data (src/lib/harness-downgrade.ts).
  const [branchDowngrade, setBranchDowngrade] = useState<{ branch: string | null; detail: HarnessDowngradeDetail } | null>(null);
  const [betaConfirm, setBetaConfirm] = useState(false);
  const [forceConfirm, setForceConfirm] = useState(false);
  const linkedBoxesOn = useLinkedBoxesFlag(true);
  const [linkedBoxesSaving, setLinkedBoxesSaving] = useState(false);
  const viewerScreensOn = useViewerScreensFlag(true);
  const [viewerScreensSaving, setViewerScreensSaving] = useState(false);
  const codingSkillsOn = useCodingSkillsFlag(true);
  const [codingSkillsSaving, setCodingSkillsSaving] = useState(false);

  // Fetched once on mount, from the same endpoint the About screen uses, so
  // the two surfaces cannot disagree about whether this box is running its own
  // code. Not polled: it shells out to git and only changes when the box
  // rebuilds.
  const identity = useBuildIdentity(true);
  const driftDetected = !!identity?.drift?.detected;

  const fetchVersions = useCallback(async (force = false) => {
    setRefreshing(true);
    try {
      // `force=1` invalidates the route's 60s in-process cache so the user
      // gets a fresh git ls-remote + npm view on open and on every explicit
      // "Check for updates" click. Without it, a stale "Up to date" can
      // linger for a minute after origin publishes a new tag.
      // `surface=update`: this window is told what is really available, a
      // trial box's too (the route offers a trial nothing anywhere else).
      const url = force ? "/setup-api/update/versions?surface=update&force=1" : "/setup-api/update/versions?surface=update";
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as VersionInfo;
      setVersions(data);
      setVersionsError(null);
    } catch (e) {
      setVersionsError((e as Error).message);
    } finally {
      setRefreshing(false);
    }
  }, []);

  const fetchBranch = useCallback(async () => {
    try {
      const res = await fetch("/setup-api/system/update-branch", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as BranchInfo;
      setBranch(data.branch);
      setEffectiveBranch(readEffectiveBranch(data.effective));
      setBranchInput(data.branch ?? "");
    } catch {
      /* leave defaults */
    }
  }, []);

  useEffect(() => {
    void fetchVersions(true);
    void fetchBranch();
  }, [fetchVersions, fetchBranch]);

  // The run — adopted on open, started from here, followed, dismissed — is
  // the hook's, shared with /updating. A completed run re-fetches the versions
  // so the dashboard reflects the new ones, forced past the route's 60 s cache:
  // the install just bumped `current`.
  const run = useUpdateRun({ onCompleted: () => void fetchVersions(true) });
  const { state: updateState, error: updateError, started: updateStarted, trigger: triggerUpdate, dismiss } = run;
  const dismissResult = useCallback(() => { void dismiss(); }, [dismiss]);

  // A click's request still out. The hand-over to /updating waits for its
  // answer: a run the box refused at the door (an error, `started: false`) is
  // said here, where Dismiss and the reason are, not lost behind a page that
  // has no run to show. One the box stops after accepting it — a refused
  // harness downgrade — is /updating's to say, override included.
  const [starting, setStarting] = useState(false);
  const startUpdate = useCallback(async (allowDowngrade = false, ignoreBusy = false) => {
    setStarting(true);
    try {
      await triggerUpdate(allowDowngrade, ignoreBusy);
    } finally {
      setStarting(false);
    }
  }, [triggerUpdate]);

  const saveBranch = useCallback(async (next: string | null, allowDowngrade = false) => {
    setBranchSaving(true);
    setBranchError(null);
    setBranchDowngrade(null);
    try {
      const res = await fetch("/setup-api/system/update-branch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(allowDowngrade === true ? { branch: next, [HARNESS_DOWNGRADE_OVERRIDE_FLAG]: true } : { branch: next }),
      });
      const data = await res.json().catch(() => ({}));
      const downgrade = res.status === 409 && data.code === HARNESS_DOWNGRADE_CODE
        ? readHarnessDowngradeDetail(data.downgrade)
        : null;
      if (downgrade) {
        // Said in the owner's language from the detail, with the override
        // beside it; the branch on record is unchanged.
        setBranchDowngrade({ branch: next, detail: downgrade });
        return;
      }
      if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : `HTTP ${res.status}`);
      setBranch(typeof data.branch === "string" ? data.branch : null);
      setEffectiveBranch(readEffectiveBranch(data.effective));
      setBranchInput(typeof data.branch === "string" ? data.branch : "");
    } catch (e) {
      setBranchError((e as Error).message);
    } finally {
      setBranchSaving(false);
    }
  }, []);

  // The experiments' switches (Linked ClawBoxes, and its monitors switch,
  // TASK-2771) are box preferences; Settings and the desktop hear each from its
  // event once the box has stored it.
  const saveFlag = useCallback(async (pref: string, event: string, setSaving: (saving: boolean) => void, on: boolean) => {
    setSaving(true);
    try {
      const res = await fetch("/setup-api/preferences", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [pref]: on }),
      });
      if (res.ok) window.dispatchEvent(new CustomEvent(event, { detail: on }));
    } catch {
      /* The switch stays where it was. */
    } finally {
      setSaving(false);
    }
  }, []);

  const status: Status = useMemo(() => {
    if (updateStarted) {
      if (updateError || updateState?.phase === "failed") return "failed";
      if (updateState?.phase === "completed") return "completed";
      return "updating";
    }
    if (versionsError && !versions) return "fetch-error";
    if (!versions) return "loading";
    // Only ClawBox drives availability now — OpenClaw is bumped as part
    // of the ClawBox update, so an OpenClaw-pin delta without a ClawBox
    // delta means a ClawBox release hasn't been cut yet and there's
    // nothing for the user to install.
    if (componentNeedsUpdate(versions.clawbox)) return "available";
    // Versions cannot see drift: package.json does not change commit-to-commit,
    // so a box serving a build from another commit — or sitting dozens of
    // commits behind its tested branch — reports `target: null` and used to be
    // told "You're up to date" by the one screen whose whole job is "should I
    // update?", while Settings → About simultaneously said "run Update to
    // realign" (hwtest-round1, 2026-08-24). Drift offers the update instead,
    // and the banner below says which drift.
    if (driftDetected) return "drift";
    // Last, and only where the screen would otherwise say "You're up to date".
    //
    // A device GitHub refused produces the same payload as a current one: the
    // fetch fails, HEAD is compared against the STALE `origin/<branch>` the
    // last successful fetch left, and there is no delta. Reporting that as
    // "Every component is on the latest release" is the lie TASK-655 was filed
    // for, and a box behind a refused address can sit on it for weeks.
    //
    // Below the two tests above on purpose: an offer and a drift are LOCAL
    // evidence that there is something to do, and they stay actionable — a
    // refused remote must not take the Update button away from a box that
    // already knows it needs one.
    if (versions.remote && !versions.remote.reachable) return "fetch-error";
    return "up-to-date";
  }, [updateStarted, updateError, updateState, versions, versionsError, driftDetected]);

  // ─── HERO ────────────────────────────────────────────────────────────
  const hero = (() => {
    switch (status) {
      case "loading":
        return {
          icon: "hourglass_empty", iconClass: "text-white/40",
          headline: tr("update.heroChecking", "Checking for updates…"),
          subhead: tr("update.heroCheckingSub", "Reading device + cloud version manifests."),
          tone: "neutral" as const,
        };
      case "fetch-error":
        return {
          icon: "cloud_off", iconClass: "text-amber-300",
          // Two headlines, because the device now reports two kinds of failure
          // and "couldn't reach the update server" sends the owner to the
          // router for a box whose `origin` is a file on its own disk. The
          // reason below names the actual one either way.
          headline: versions?.remote?.cause === "device"
            ? tr("update.heroCouldNotCheck", "Couldn't check for updates")
            : tr("update.heroUnreachable", "Couldn't reach the update server"),
          subhead: versionsError
            ?? versions?.remote?.reason
            ?? tr("update.heroUnreachableSub", "Check the device's internet connection and try again."),
          tone: "warn" as const,
        };
      case "up-to-date":
        return {
          icon: "verified", iconClass: "text-emerald-300",
          headline: tr("update.heroCurrent", "You're up to date"),
          subhead: tr("update.heroCurrentSub", "Every component is on the latest release."),
          tone: "good" as const,
        };
      case "drift":
        // Offered, not alarmed about. Versions cannot see this case —
        // package.json does not change commit-to-commit — so a box serving a
        // build from another commit reports `target: null` and this screen,
        // whose whole job is "should I update?", would otherwise say "You're up
        // to date" and give the owner no button at all. It says what is true
        // and offers the rebuild; the amber "this box is not running its own
        // code" alarm this used to raise is gone.
        return {
          icon: "system_update", iconClass: "text-emerald-300",
          headline: t("update.driftHeadline"), subhead: t("update.driftSubhead"),
          tone: "available" as const,
        };
      case "available": {
        const updates: string[] = [];
        if (versions && componentNeedsUpdate(versions.clawbox)) updates.push("ClawBox");
        // Guarded by the edition, not only by `updateAvailable`: on the Hermes
        // SKU that flag is false today only because `openclaw.current` is null,
        // and a headline offering an OpenClaw update on a box that ships no
        // OpenClaw is not something to leave resting on that.
        if (versions && shipsOpenclaw(versions) && componentNeedsUpdate(versions.openclaw)) updates.push("OpenClaw");
        return {
          icon: "system_update", iconClass: "text-emerald-300",
          headline: updates.length === 1
            ? tr("update.heroAvailableOne", "1 update available")
            : tr("update.heroAvailableMany", "{count} updates available", { count: updates.length }),
          subhead: tr("update.heroAvailableSub", "New version available for {components}.", {
            components: updates.join(tr("update.componentJoin", " and ")),
          }),
          tone: "available" as const,
        };
      }
      // A settled run is drawn by UpdateRunView, which takes the headline and
      // subhead from here — the same words /updating shows. A live one is
      // handed over to /updating (UpdateHandover) and never drawn here.
      case "updating":
        return { icon: "downloading", iconClass: "text-orange-300", ...runHeadline(status, updateState, tr), tone: "busy" as const };
      case "completed":
        return { icon: "task_alt", iconClass: "text-emerald-300", ...runHeadline(status, updateState, tr), tone: "good" as const };
      case "failed":
        return { icon: "error", iconClass: "text-red-300", ...runHeadline(status, updateState, tr), tone: "error" as const };
    }
  })();

  const heroBgClass = {
    neutral: "from-white/5 via-white/[0.02]",
    warn: "from-amber-500/10 via-amber-500/5",
    good: "from-emerald-500/10 via-emerald-500/5",
    available: "from-emerald-500/10 via-emerald-500/5",
    busy: "from-orange-500/10 via-orange-500/5",
    error: "from-red-500/10 via-red-500/5",
  }[hero.tone];

  // Drift counts as "there is an update to run" for the card too: its button
  // otherwise reads "Up to date" and is disabled, which is the same denial the
  // hero used to make, one card further down.
  const clawboxAvail = (!!versions && componentNeedsUpdate(versions.clawbox)) || driftDetected;

  // "CURRENT" / "Up to date" on the card is derived from a comparison against
  // the STALE refs a refused fetch left behind, so on a box whose remote could
  // not be reached it is the same denial the hero has just stopped making, one
  // card further down. `unknown` makes the card say so instead. Only where
  // there is no local evidence: a drifted or genuinely-behind box keeps its
  // offer, because that fact was established without the remote.
  const clawboxUnknown = !clawboxAvail && versions?.remote?.reachable === false;

  // A live run is /updating's to show, from the click on (TASK-2146): the app
  // hands over to it behind a full-screen loader and never draws "Updating
  // your device" in its own pane — the same words used to appear here first
  // and then again, full screen, a few seconds later. That holds for a run
  // started here and for one already going when the app opens.
  const handover = status === "updating";
  // A settled run — finished or failed — gets the run view instead of the
  // hero and the component cards.
  const inRun = status === "completed" || status === "failed";

  const runView = (settled: "completed" | "failed") => (
    <UpdateRunView
      status={settled}
      state={updateState}
      error={updateError}
      versions={versions}
      channel={effectiveBranch?.branch ?? branch}
      heading={HeroHeading}
      headline={hero.headline}
      lede={hero.subhead}
      offline={run.offline}
      reconnects={run.reconnects}
      onDismiss={dismissResult}
      // A run the box lost (a restart, a power cut, a replaced web
      // server) is RESUMED from the step it died on by a fresh run —
      // the verdict's own sentence says so — and this is the control
      // that starts one. Dismiss forgets the position; the hero's
      // update button is hidden while a run is settled, so without
      // this the resume was reachable by no gesture at all. Any other
      // failure is not offered as a "resume": it gets Try again, below.
      onResume={canResume(updateState) ? () => void startUpdate() : undefined}
      // Update everything's own request, so it runs the update again:
      // an ordinary failure from step 1, where `bootstrap_updater`
      // fetches the newest head (a resume at the failed step would run
      // the tree the failed run rolled back to), and a run the box lost
      // from where it stopped. Agent work still asks first (409).
      onTryAgain={() => void startUpdate()}
      onOverrideDowngrade={() => void startUpdate(true)}
    />
  );
  const dialogs = (
    <>
      {betaConfirm && (
        <ConfirmModal
          titleId="beta-confirm-title"
          title={tr("update.betaConfirmTitle", "Enable beta updates?")}
          icon="warning"
          confirmLabel={tr("update.betaConfirmAction", "Enable beta")}
          onCancel={() => setBetaConfirm(false)}
          onConfirm={() => { setBetaConfirm(false); void saveBranch("beta"); }}
        >
          <p>
            {tr("update.betaConfirmBody", "Beta builds may include unfinished features and regressions. They're great for early feedback but can break local state. You can switch back any time, but downgrades aren't always reversible.")}
          </p>
        </ConfirmModal>
      )}

      {/* The box refused the click: agent work is running, and the update would
          stop it mid-task (GitHub #1269). Cancel leaves it; "Wait until done"
          starts the update by itself once the work is done; the last button
          updates anyway. */}
      {run.busy && !run.busy.waiting && (
        <ConfirmModal
          titleId="busy-confirm-title"
          title={tr("update.busyTitle", "Agents are working right now")}
          icon="pending_actions"
          confirmLabel={tr("update.busyUpdateAnyway", "Update anyway")}
          secondaryLabel={tr("update.busyWait", "Wait until done")}
          onSecondary={run.waitForBusy}
          onCancel={run.clearBusy}
          onConfirm={() => { const allowDowngrade = run.busy?.allowDowngrade === true; run.clearBusy(); void startUpdate(allowDowngrade, true); }}
        >
          <p>
            {run.busy.total === 1
              ? tr("update.busyBodyOne", "1 agent run is active. The update stops it mid-task. Wait until it finishes, or update anyway.")
              : tr(
                "update.busyBody",
                "{count} agent runs are active. The update stops them mid-task. Wait until they finish, or update anyway.",
                { count: run.busy.total },
              )}
          </p>
        </ConfirmModal>
      )}

      {forceConfirm && (
        <ConfirmModal
          titleId="force-confirm-title"
          title={tr("update.forceConfirmTitle", "Force a full update?")}
          icon="restart_alt"
          confirmLabel={tr("update.forceConfirmAction", "Yes, run full update")}
          onCancel={() => setForceConfirm(false)}
          onConfirm={() => { setForceConfirm(false); void startUpdate(); }}
        >
          <p>
            <Interpolated
              text={tr(
                "update.forceConfirmBody",
                "This re-runs the full update — including OpenClaw and system-service setup — even though the version is already current, then {reboot}. Use it to finish a recovery or fix services that misbehave after an update.",
              )}
              slots={{ reboot: <strong>{tr("update.forceConfirmReboot", "restarts the ClawBox services (rebooting the device only if the update needs it)")}</strong> }}
            />
          </p>
        </ConfirmModal>
      )}
    </>
  );

  if (embedded) {
    const experiment = (key: string, english: string, on: boolean, saving: boolean, set: (on: boolean) => void) => (
      <Row label={tr(key, english)}><Switch on={on} busy={saving} label={tr(key, english)} onChange={set} /></Row>
    );
    const checking = refreshing && !!versions;
    return (
      <div className="set-stack" data-testid="system-update-app">
        {handover ? <UpdateHandover ready={!starting} /> : inRun ? <div className="k-host">{runView(status)}</div> : (
          <>
            {/* The state is said the way Home says it: words, and a mark only when they ask for a look. */}
            <div className="set-hero">
              <div>
                <h2 className="k-title">{hero.headline}<StateMark tone={status === "loading" ? "busy" : status === "up-to-date" ? "good" : status === "fetch-error" ? "bad" : "warn"} /></h2>
                <p className="k-about">{hero.subhead}</p>
                {!run.busy?.waiting && status !== "loading" && (
                  <Buttons>
                    {status === "available" || status === "drift"
                      ? <Button kind="main" onClick={() => void startUpdate()}>{tr("update.updateEverything", "Update everything")}</Button>
                      : status === "fetch-error"
                        ? <Button busy={refreshing} onClick={() => void fetchVersions(true)}>{refreshing ? tr("update.retrying", "Retrying…") : tr("update.tryAgain", "Try again")}</Button>
                        : <Button busy={checking} onClick={() => void fetchVersions(true)}>{checking ? tr("update.checking", "Checking…") : tr("update.checkForUpdates", "Check for updates")}</Button>}
                  </Buttons>
                )}
              </div>
            </div>
            {/* "Wait until done": the hook asks again until the work is done and the update starts by itself; this is the way out. */}
            {run.busy?.waiting && (
              <Note tone="warn" testId="update-busy-waiting" title={run.busy.total === 1 ? tr("update.busyWaitingOne", "Waiting for 1 agent run…") : tr("update.busyWaiting", "Waiting for {count} agent runs…", { count: run.busy.total })}
                action={(
                  <>
                    <Button small onClick={run.clearBusy}>{tr("update.cancel", "Cancel")}</Button>
                    <Button small kind="quiet" onClick={() => { const allowDowngrade = run.busy?.allowDowngrade === true; run.clearBusy(); void startUpdate(allowDowngrade, true); }}>{tr("update.busyUpdateAnyway", "Update anyway")}</Button>
                  </>
                )}>{tr("update.busyWaitingHint", "The update starts by itself once that work is done.")}</Note>
            )}
            {/* One thing is updated, ClawBox; the engine is pinned by it and comes with it, so it is only shown. */}
            {versions && (
              <Section title={t("set.about.versions")}>
                <Row label="ClawBox" help={tr("update.clawboxCardSub", "Device OS and built-in apps")} value={cleanVersion(versions.clawbox.current) || versions.clawbox.current || "—"}>
                  <Says tone={clawboxAvail || clawboxUnknown ? "warn" : "good"}>
                    {clawboxAvail
                      ? versions.clawbox.target ? `${tr("update.latest", "Latest")}: ${cleanVersion(versions.clawbox.target) || versions.clawbox.target}` : tr("update.heroAvailableOne", "1 update available")
                      : clawboxUnknown ? tr("update.couldNotCheck", "Couldn't check") : tr("update.upToDateShort", "Up to date")}
                  </Says>
                </Row>
                <AgentVersions versions={versions} />
              </Section>
            )}
          </>
        )}
        {status !== "updating" && <UbuntuUpdateCard />}
        {status !== "updating" && <WeeklyUpdateCheckCard />}
        {status !== "updating" && (
          <Fold icon="tune" title={tr("update.advancedOptions", "Advanced options")} open={showAdvanced} onToggle={setShowAdvanced}>
            <div className="set-rows">
              <Row label={tr("update.betaChannel", "Beta channel")} help={(
                <Interpolated
                  text={tr("update.betaChannelHelp", "Pulls updates from {beta} instead of {main}. Pre-release features land here first; expect rough edges.")}
                  slots={{ beta: <span className="k-mono">beta</span>, main: <span className="k-mono">main</span> }}
                />
              )}>
                <Switch on={branch === "beta"} busy={branchSaving} label={tr("update.betaChannel", "Beta channel")} onChange={(on) => (on ? setBetaConfirm(true) : void saveBranch(null))} />
              </Row>
              {experiment("update.linkedBoxesExperimental", "Linked ClawBoxes (experimental)", linkedBoxesOn === true, linkedBoxesSaving, (on) => void saveFlag(LINKED_BOXES_FLAG_PREF, LINKED_BOXES_FLAG_EVENT, setLinkedBoxesSaving, on))}
              {experiment("update.linkedBoxesScreensExperimental", "Linked ClawBoxes use this ClawBox's monitors (experimental)", viewerScreensOn === true, viewerScreensSaving, (on) => void saveFlag(VIEWER_SCREENS_FLAG_PREF, VIEWER_SCREENS_FLAG_EVENT, setViewerScreensSaving, on))}
              {experiment("update.codingSkillsExperimental", "Coding Agent skills (experimental)", codingSkillsOn === true, codingSkillsSaving, (on) => void saveFlag(CODING_SKILLS_FLAG_PREF, CODING_SKILLS_FLAG_EVENT, setCodingSkillsSaving, on))}
              <Pad>
                <label htmlFor={branchInputId} className="k-field-label">{tr("update.branchOverride", "Branch override")}</label>
                <div className="k-join">
                  <Field id={branchInputId} className="k-mono" value={branchInput} onChange={(e) => setBranchInput(e.target.value)} placeholder="main / beta" spellCheck={false} autoComplete="off" />
                  <Button busy={branchSaving} disabled={branchInput.trim() === (branch ?? "")} onClick={() => void saveBranch(branchInput.trim() || null)}>{branchSaving ? tr("update.saving", "Saving…") : tr("update.save", "Save")}</Button>
                </div>
                <p className="k-small">{tr("update.branchOverrideHelp", "Pin updates to a specific git branch (e.g. for QA). Leave blank to follow the configured channel.")}</p>
                {effectiveBranch && <p className="k-small" data-testid="update-effective-branch"><Interpolated text={effectiveBranchText(effectiveBranch.source, tr)} slots={{ branch: <span className="k-mono">{effectiveBranch.branch}</span> }} /></p>}
                {branchError && <Note tone="bad">{branchError}</Note>}
                {branchDowngrade && <HarnessDowngradeNotice detail={branchDowngrade.detail} kind="branch" busy={branchSaving} onOverride={() => void saveBranch(branchDowngrade.branch, true)} />}
              </Pad>
              {/* Recovery, offered when there is no update to run: see the standalone window below. */}
              {(status === "up-to-date" || (status === "fetch-error" && !!versions)) && (
                <Row stack label={tr("update.forceFullUpdate", "Force full update")} help={tr("update.forceFullUpdateHelp", "Re-runs OpenClaw and system-service setup even when the version is current. Use it if a recovery script told you to, or if the assistant or services misbehave after an update. It restarts the ClawBox services when it finishes, and reboots the device only when the update needs it.")}>
                  <Button small onClick={() => setForceConfirm(true)}>{tr("update.forceFullUpdate", "Force full update")}</Button>
                </Row>
              )}
            </div>
          </Fold>
        )}
        {dialogs}
      </div>
    );
  }

  return (
    <div className="relative h-full w-full overflow-y-auto bg-[var(--bg-app)] text-gray-200" data-testid="system-update-app">
      <div className={`min-h-full w-full flex items-start justify-center p-6 ${inRun ? "pt-8" : "pt-10"} bg-[var(--bg-deep)]`}>
        <div className={`w-full ${inRun ? "max-w-[1200px]" : "max-w-2xl"} space-y-4`}>
          {handover ? (
            <UpdateHandover ready={!starting} />
          ) : inRun ? (
            <>{runView(status)}</>
          ) : (
          <>
          {/* HERO */}
          <div className={`${CARD} relative overflow-hidden flex flex-col items-center text-center px-6 pt-10 pb-8 bg-gradient-to-br ${heroBgClass} to-transparent`}>
            <div className="relative w-32 h-32 flex items-center justify-center mb-3">
              {(status === "available" || status === "up-to-date") && (
                <>
                  <div
                    aria-hidden="true"
                    className="absolute inset-0 rounded-full"
                    style={{
                      background: "radial-gradient(circle, rgba(16,185,129,0.35), transparent 70%)",
                      filter: "blur(20px)",
                      opacity: 0.7,
                    }}
                  />
                </>
              )}
              <div className="relative w-24 h-24 rounded-full flex items-center justify-center bg-white/[0.04] border border-[var(--border-subtle)]">
                <span className={`material-symbols-rounded ${hero.iconClass}`} style={{ fontSize: 56, fontVariationSettings: "'FILL' 1, 'wght' 600" }}>
                  {hero.icon}
                </span>
              </div>
            </div>
            <HeroHeading className="font-display text-3xl font-bold">{hero.headline}</HeroHeading>
            <p className="mt-1.5 max-w-md text-sm text-[var(--text-muted)] leading-relaxed">
              {hero.subhead}
            </p>

            {run.busy?.waiting ? (
              // "Wait until done": the hook asks again until the work is done
              // and the update starts by itself; this is the way out.
              <div
                role="status"
                data-testid="update-busy-waiting"
                className="mt-6 w-full max-w-md rounded-xl border border-amber-500/30 bg-amber-500/10 px-5 py-4 text-left"
              >
                <p className="text-sm font-semibold text-amber-100">
                  {run.busy.total === 1
                    ? tr("update.busyWaitingOne", "Waiting for 1 agent run…")
                    : tr("update.busyWaiting", "Waiting for {count} agent runs…", { count: run.busy.total })}
                </p>
                <p className="mt-1 text-sm leading-relaxed text-amber-100/80">
                  {tr("update.busyWaitingHint", "The update starts by itself once that work is done.")}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={run.clearBusy}
                    className="px-4 py-2 rounded-full border border-[var(--border-subtle)] text-sm font-medium text-gray-200 hover:bg-white/5 cursor-pointer"
                  >
                    {tr("update.cancel", "Cancel")}
                  </button>
                  <button
                    type="button"
                    onClick={() => { const allowDowngrade = run.busy?.allowDowngrade === true; run.clearBusy(); void startUpdate(allowDowngrade, true); }}
                    className="px-4 py-2 rounded-full border border-[var(--border-subtle)] bg-white/[0.04] text-sm font-semibold text-gray-200 hover:bg-white/[0.08] cursor-pointer"
                  >
                    {tr("update.busyUpdateAnyway", "Update anyway")}
                  </button>
                </div>
              </div>
            ) : (status === "available" || status === "up-to-date" || status === "drift") && (
              <div className="mt-6 flex flex-wrap items-center gap-3 justify-center">
                {(status === "available" || status === "drift") && (
                  <button
                    type="button"
                    onClick={() => void startUpdate()}
                    className="px-6 py-2.5 rounded-full bg-emerald-500 hover:bg-emerald-400 text-black text-sm font-semibold shadow-lg cursor-pointer"
                  >
                    {tr("update.updateEverything", "Update everything")}
                  </button>
                )}
                {status === "up-to-date" && (
                  <button
                    type="button"
                    onClick={() => void fetchVersions(true)}
                    disabled={refreshing}
                    className="px-6 py-2.5 rounded-full border border-[var(--border-subtle)] bg-white/[0.04] text-sm font-semibold text-gray-200 hover:bg-white/[0.08] disabled:opacity-50 cursor-pointer"
                  >
                    {refreshing ? tr("update.checking", "Checking…") : tr("update.checkForUpdates", "Check for updates")}
                  </button>
                )}
              </div>
            )}

            {status === "fetch-error" && (
              <button
                type="button"
                onClick={() => void fetchVersions(true)}
                disabled={refreshing}
                className="mt-6 px-5 py-2 rounded-full bg-amber-500/15 border border-amber-500/30 text-amber-200 text-sm font-semibold hover:bg-amber-500/25 cursor-pointer disabled:opacity-50"
              >
                {refreshing ? tr("update.retrying", "Retrying…") : tr("update.tryAgain", "Try again")}
              </button>
            )}
          </div>

          {/* COMPONENTS
              Only ClawBox is exposed as a standalone update target. The agent
              harness is pinned by ClawBox (config/openclaw-target.txt) and
              bumped automatically inside the full ClawBox update — see
              install.sh::step_openclaw_install. Surfacing a separate
              OpenClaw card would let customers bypass the pin and pick
              whatever was last published to npm, which is what we just
              moved away from. The installed harness version is reported
              below the card instead: read-only, no second update button. */}
          {versions && (
            <div className="grid grid-cols-1 gap-3">
              <ComponentCard
                name="ClawBox"
                description={tr("update.clawboxCardSub", "Device OS and built-in apps")}
                current={versions.clawbox.current}
                target={versions.clawbox.target}
                available={clawboxAvail}
                unknown={clawboxUnknown}
                onUpdate={() => void startUpdate()}
              />
            </div>
          )}

          {/* The run view draws these itself once a run has settled: "Update
              complete" is exactly when an owner wants to read the version
              their agent came back on. */}
          {versions && <AgentVersions versions={versions} />}
          </>
          )}

          {status !== "updating" && <div className="k"><UbuntuUpdateCard /></div>}

          {/* The weekly check's switch: on by default, and a notice the owner
              gets without opening this screen — so it sits in plain view,
              not behind Advanced. */}
          {status !== "updating" && <WeeklyUpdateCheckCard />}

          {/* ADVANCED */}
          {status !== "updating" && (
            <div className={CARD}>
              <button
                type="button"
                onClick={() => setShowAdvanced((v) => !v)}
                aria-expanded={showAdvanced}
                className="w-full flex items-center justify-between text-left text-sm font-semibold text-gray-100 cursor-pointer"
              >
                <span className="inline-flex items-center gap-2">
                  <span className="material-symbols-rounded text-[var(--text-muted)]" style={{ fontSize: 18 }} aria-hidden="true">tune</span>
                  {tr("update.advancedOptions", "Advanced options")}
                </span>
                <span
                  className={`material-symbols-rounded text-[var(--text-muted)] transition-transform ${showAdvanced ? "rotate-180" : ""}`}
                  style={{ fontSize: 18 }}
                  aria-hidden="true"
                >
                  expand_more
                </span>
              </button>

              {showAdvanced && (
                <div className="mt-4 space-y-4">
                  {/* Beta toggle */}
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      {/* The label the toggle beside it is named by — a switch
                          whose only accessible name was the empty string is an
                          unnamed button to a screen reader. */}
                      <div id={betaLabelId} className="text-sm text-gray-100 inline-flex items-center gap-2">
                        <span className="material-symbols-rounded text-amber-400" style={{ fontSize: 18 }} aria-hidden="true">science</span>
                        {tr("update.betaChannel", "Beta channel")}
                      </div>
                      <p className="mt-1 text-xs text-[var(--text-muted)]">
                        <Interpolated
                          text={tr(
                            "update.betaChannelHelp",
                            "Pulls updates from {beta} instead of {main}. Pre-release features land here first; expect rough edges.",
                          )}
                          slots={{
                            beta: <code className="bg-[var(--bg-elevated)] px-1 rounded">beta</code>,
                            main: <code className="bg-[var(--bg-elevated)] px-1 rounded">main</code>,
                          }}
                        />
                      </p>
                    </div>
                    <BetaToggle
                      enabled={branch === "beta"}
                      saving={branchSaving}
                      labelledBy={betaLabelId}
                      onEnable={() => setBetaConfirm(true)}
                      onDisable={() => void saveBranch(null)}
                    />
                  </div>

                  {/* Branch override */}
                  <div className="border-t border-[var(--border-subtle)] pt-4">
                    {/* A label, not a div: the input was named by its placeholder alone. */}
                    <label htmlFor={branchInputId} className="block text-sm text-gray-100">{tr("update.branchOverride", "Branch override")}</label>
                    <p className="mt-1 text-xs text-[var(--text-muted)]">
                      {tr("update.branchOverrideHelp", "Pin updates to a specific git branch (e.g. for QA). Leave blank to follow the configured channel.")}
                    </p>
                    <div className="mt-2 flex items-center gap-2">
                      <input
                        id={branchInputId}
                        type="text"
                        value={branchInput}
                        onChange={(e) => setBranchInput(e.target.value)}
                        placeholder="main / beta / clawkeep"
                        spellCheck={false}
                        className="flex-1 px-2.5 py-1.5 rounded-md bg-[var(--bg-app)] border border-[var(--border-subtle)] text-sm font-mono text-gray-200 focus:outline-none focus:border-emerald-500/50"
                      />
                      <button
                        type="button"
                        onClick={() => void saveBranch(branchInput.trim() || null)}
                        disabled={branchSaving || branchInput.trim() === (branch ?? "")}
                        className="px-3 py-1.5 rounded-md bg-emerald-500/15 border border-emerald-500/40 text-emerald-200 text-xs font-semibold disabled:opacity-50 cursor-pointer"
                      >
                        {branchSaving ? tr("update.saving", "Saving…") : tr("update.save", "Save")}
                      </button>
                    </div>
                    {effectiveBranch && (
                      <p className="mt-2 text-xs text-[var(--text-muted)]" data-testid="update-effective-branch">
                        <Interpolated
                          text={effectiveBranchText(effectiveBranch.source, tr)}
                          slots={{
                            branch: <code className="bg-[var(--bg-elevated)] px-1 rounded text-gray-200">{effectiveBranch.branch}</code>,
                          }}
                        />
                      </p>
                    )}
                    {branchError && (
                      <p className="mt-2 text-xs text-red-300">{branchError}</p>
                    )}
                    {branchDowngrade && (
                      <HarnessDowngradeNotice
                        detail={branchDowngrade.detail}
                        kind="branch"
                        busy={branchSaving}
                        onOverride={() => void saveBranch(branchDowngrade.branch, true)}
                      />
                    )}
                  </div>

                  {/* Linked ClawBoxes — an experiment, off until switched on here */}
                  <div className="border-t border-[var(--border-subtle)] pt-4 flex items-start justify-between gap-4">
                    <div id={linkedBoxesLabelId} className="text-sm text-gray-100 inline-flex items-center gap-2">
                      <span className="material-symbols-rounded text-amber-400" style={{ fontSize: 18 }} aria-hidden="true">workspaces</span>
                      {tr("update.linkedBoxesExperimental", "Linked ClawBoxes (experimental)")}
                    </div>
                    <BetaToggle
                      enabled={linkedBoxesOn === true}
                      saving={linkedBoxesSaving}
                      labelledBy={linkedBoxesLabelId}
                      onEnable={() => void saveFlag(LINKED_BOXES_FLAG_PREF, LINKED_BOXES_FLAG_EVENT, setLinkedBoxesSaving, true)}
                      onDisable={() => void saveFlag(LINKED_BOXES_FLAG_PREF, LINKED_BOXES_FLAG_EVENT, setLinkedBoxesSaving, false)}
                    />
                  </div>

                  {/* Linked ClawBoxes on this kiosk's monitors — a second experiment */}
                  <div className="border-t border-[var(--border-subtle)] pt-4 flex items-start justify-between gap-4">
                    <div id={viewerScreensLabelId} className="text-sm text-gray-100 inline-flex items-center gap-2">
                      <span className="material-symbols-rounded text-amber-400" style={{ fontSize: 18 }} aria-hidden="true">desktop_windows</span>
                      {tr("update.linkedBoxesScreensExperimental", "Linked ClawBoxes use this ClawBox's monitors (experimental)")}
                    </div>
                    <BetaToggle
                      enabled={viewerScreensOn === true}
                      saving={viewerScreensSaving}
                      labelledBy={viewerScreensLabelId}
                      onEnable={() => void saveFlag(VIEWER_SCREENS_FLAG_PREF, VIEWER_SCREENS_FLAG_EVENT, setViewerScreensSaving, true)}
                      onDisable={() => void saveFlag(VIEWER_SCREENS_FLAG_PREF, VIEWER_SCREENS_FLAG_EVENT, setViewerScreensSaving, false)}
                    />
                  </div>

                  {/* Coding Agent skills — an experiment, off until switched on here */}
                  <div className="border-t border-[var(--border-subtle)] pt-4 flex items-start justify-between gap-4">
                    <div id={codingSkillsLabelId} className="text-sm text-gray-100 inline-flex items-center gap-2">
                      <span className="material-symbols-rounded text-amber-400" style={{ fontSize: 18 }} aria-hidden="true">school</span>
                      {tr("update.codingSkillsExperimental", "Coding Agent skills (experimental)")}
                    </div>
                    <BetaToggle
                      enabled={codingSkillsOn === true}
                      saving={codingSkillsSaving}
                      labelledBy={codingSkillsLabelId}
                      onEnable={() => void saveFlag(CODING_SKILLS_FLAG_PREF, CODING_SKILLS_FLAG_EVENT, setCodingSkillsSaving, true)}
                      onDisable={() => void saveFlag(CODING_SKILLS_FLAG_PREF, CODING_SKILLS_FLAG_EVENT, setCodingSkillsSaving, false)}
                    />
                  </div>

                  {/* Force full update — recovery for a device left with a stale
                      OpenClaw/system unit by force-update.sh (restores the UI but
                      not the full update). Offered when there is no update to
                      run — up to date, or a box whose remote could not be
                      reached — and never while loading, so it can't fire before
                      the payload is in. The refused case is the one that most
                      needs it: install.sh retries the fetch, so the update has a
                      real chance of getting through where the version check did
                      not, and this is the only control that starts it. */}
                  {(status === "up-to-date" || (status === "fetch-error" && !!versions)) && (
                    <div className="border-t border-[var(--border-subtle)] pt-4">
                      <div className="text-sm text-gray-100 inline-flex items-center gap-2">
                        <span className="material-symbols-rounded text-amber-400" style={{ fontSize: 18 }} aria-hidden="true">restart_alt</span>
                        {tr("update.forceFullUpdate", "Force full update")}
                      </div>
                      <p className="mt-1 text-xs text-[var(--text-muted)]">
                        {tr("update.forceFullUpdateHelp", "Re-runs OpenClaw and system-service setup even when the version is current. Use it if a recovery script told you to, or if the assistant or services misbehave after an update. It restarts the ClawBox services when it finishes, and reboots the device only when the update needs it.")}
                      </p>
                      <button
                        type="button"
                        onClick={() => setForceConfirm(true)}
                        className="mt-2 px-3 py-1.5 rounded-md bg-amber-500/15 border border-amber-500/40 text-amber-200 text-xs font-semibold cursor-pointer hover:bg-amber-500/25"
                      >
                        {tr("update.forceFullUpdate", "Force full update")}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {dialogs}
    </div>
  );
}

// Shared confirmation dialog. Focuses Cancel on open (so a stray Enter can't
// confirm a destructive action), closes on Escape, and traps Tab focus within
// the dialog — the keyboard-nav behavior CLAUDE.md requires of modals.
//
// That behaviour now comes from useModalDialog rather than a second copy of it
// here, which also gets this dialog the two things the local copy lacked:
// focus returns to the trigger on close, and the page behind goes inert.
function ConfirmModal({
  titleId,
  title,
  icon,
  confirmLabel,
  onConfirm,
  onCancel,
  secondaryLabel,
  onSecondary,
  children,
}: {
  titleId: string;
  title: string;
  icon: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  /** An answer between Cancel and the confirmation, when there is one. */
  secondaryLabel?: string;
  onSecondary?: () => void;
  children: ReactNode;
}) {
  const tr = useTr();
  const inKit = useInKit();
  // Cancel is first in DOM order, so the shared trap lands there on open.
  const dialogRef = useModalDialog<HTMLDivElement>({ open: !inKit, onClose: onCancel });
  if (inKit) {
    return (
      <Dialog open onClose={onCancel} titleId={titleId} title={title}
        actions={(
          <>
            <Button onClick={onCancel}>{tr("update.cancel", "Cancel")}</Button>
            {secondaryLabel && onSecondary && <Button onClick={onSecondary}>{secondaryLabel}</Button>}
            <Button kind={secondaryLabel ? "danger" : "main"} onClick={onConfirm}>{confirmLabel}</Button>
          </>
        )}>
        {children}
      </Dialog>
    );
  }

  return (
    <div
      // No backdrop blur under the dim: a full-screen blur is redone over the whole
      // desktop on every frame anything beneath it moves (the mascot always does).
      // One step darker keeps the look.
      className="main-screen-scrim fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75"
      onClick={onCancel}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-deep)] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 px-5 pt-5">
          <div className="shrink-0 w-10 h-10 rounded-full flex items-center justify-center bg-amber-500/15 text-amber-300">
            <span className="material-symbols-rounded" style={{ fontSize: 22 }}>{icon}</span>
          </div>
          <h2 id={titleId} className="text-base font-semibold text-gray-100">{title}</h2>
        </div>
        <div className="px-5 pt-3 pb-4 text-sm leading-relaxed text-[var(--text-secondary)]">
          {children}
        </div>
        <div className="flex justify-end gap-2 px-5 pb-5 pt-2 border-t border-[var(--border-subtle)]">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-2 rounded-lg text-sm font-medium border border-[var(--border-subtle)] text-gray-200 hover:bg-white/5 cursor-pointer"
          >
            {tr("update.cancel", "Cancel")}
          </button>
          {secondaryLabel && onSecondary && (
            <button
              type="button"
              onClick={onSecondary}
              className="px-4 py-2 rounded-lg text-sm font-semibold bg-amber-500/15 border border-amber-500/40 text-amber-100 hover:bg-amber-500/25 cursor-pointer"
            >
              {secondaryLabel}
            </button>
          )}
          <button
            type="button"
            onClick={onConfirm}
            className="px-4 py-2 rounded-lg text-sm font-semibold bg-amber-500 hover:bg-amber-400 text-black cursor-pointer"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}


function ComponentCard({
  name,
  description,
  current,
  target,
  available,
  unknown = false,
  onUpdate,
}: {
  name: string;
  description: string;
  current: string | null;
  target: string | null;
  available: boolean;
  /** The remote could not be reached, so "current" is not a fact. */
  unknown?: boolean;
  onUpdate: () => void;
}) {
  const tr = useTr();
  return (
    <div className={`${CARD} flex flex-col`}>
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-base font-semibold text-gray-100">{name}</div>
          <p className="text-xs text-[var(--text-muted)] mt-0.5">{description}</p>
        </div>
        <span className={`shrink-0 px-2 py-0.5 rounded-full border text-[10px] font-semibold tracking-wider ${available ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30" : "bg-white/5 text-[var(--text-muted)] border-[var(--border-subtle)]"}`}>
          {available
            ? tr("update.badgeUpdate", "UPDATE")
            : unknown ? tr("update.badgeUnknown", "UNKNOWN") : tr("update.badgeCurrent", "CURRENT")}
        </span>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-2 text-xs">
        <div>
          <div className="uppercase tracking-wider text-[10px] text-[var(--text-muted)]">{tr("update.installed", "Installed")}</div>
          <div className="mt-1 font-mono text-gray-100 truncate">{cleanVersion(current ?? "") || current || "—"}</div>
        </div>
        <div>
          <div className="uppercase tracking-wider text-[10px] text-[var(--text-muted)]">{tr("update.latest", "Latest")}</div>
          <div className={`mt-1 font-mono truncate ${available ? "text-emerald-300" : "text-gray-100"}`}>
            {unknown ? "—" : cleanVersion(target ?? "") || target || "—"}
          </div>
        </div>
      </div>
      <button
        type="button"
        onClick={onUpdate}
        disabled={!available}
        className="mt-4 px-3 py-1.5 rounded-md text-xs font-semibold border cursor-pointer disabled:cursor-default disabled:opacity-50 transition-colors bg-emerald-500/15 border-emerald-500/40 text-emerald-200 hover:bg-emerald-500/25"
      >
        {available
          ? tr("update.updateComponent", "Update {name}", { name })
          : unknown ? tr("update.couldNotCheck", "Couldn't check") : tr("update.upToDateShort", "Up to date")}
      </button>
    </div>
  );
}

/** GET /setup-api/update/ubuntu (src/lib/os-updates.ts; that module is the server's). */
interface UbuntuPackage { name: string; from: string; to: string; security: boolean }
interface UbuntuResult { ok: boolean; code: string; error: string; at: number; packages: UbuntuPackage[] }
interface UbuntuStatus {
  supported: boolean;
  running: { action: "check" | "apply"; step: string; detail: string; packages: UbuntuPackage[] } | null;
  check: UbuntuResult | null;
  apply: UbuntuResult | null;
  rebootRequired: boolean;
}

const UBUNTU_ENDPOINT = "/setup-api/update/ubuntu";
const UBUNTU_POLL_MS = 1500;
/** A box that still answers and still wants its restart this long after the click never went down. */
const UBUNTU_RESTART_WAIT_MS = 120_000;
const UBUNTU_STEPS = ["refresh", "download", "install", "finish"] as const;

function ubuntuStepLabel(step: (typeof UBUNTU_STEPS)[number], tr: ReturnType<typeof useTr>): string {
  switch (step) {
    case "refresh": return tr("update.ubuntu.stepRefresh", "Refreshing the package list");
    case "download": return tr("update.ubuntu.stepDownload", "Downloading the updates");
    case "install": return tr("update.ubuntu.stepInstall", "Installing the updates");
    case "finish": return tr("update.ubuntu.stepFinish", "Checking the result");
  }
}

/** A failure in the owner's language. */
function ubuntuFailure(code: string, tr: ReturnType<typeof useTr>): string {
  switch (code) {
    case "apt_locked":
      return tr("update.ubuntu.errorLocked", "Another update is installing packages right now, often Ubuntu's own automatic updates. Try again in a few minutes.");
    case "clawbox_update":
      return tr("update.ubuntu.errorClawboxUpdate", "A ClawBox update is running. Update Ubuntu when it has finished.");
    case "running":
      return tr("update.ubuntu.errorRunning", "An Ubuntu update is already running.");
    case "offline":
      return tr("update.ubuntu.errorOffline", "The box could not reach Ubuntu's update servers. Check its internet connection and try again.");
    case "interrupted":
      return tr("update.ubuntu.errorInterrupted", "The last run was cut short. Check for updates again.");
    case "download":
      return tr("update.ubuntu.errorDownload", "The updates could not be downloaded, so nothing was installed. Check the internet connection and try again.");
    case "install":
      return tr("update.ubuntu.errorInstall", "Not every update was installed. Check for updates again to see what is left.");
    case "restart":
      return tr("update.ubuntu.restartFailed", "The box could not be restarted. Try again.");
    default:
      return tr("update.ubuntu.errorOther", "Ubuntu could not be updated. Try again.");
  }
}

function UbuntuPackageList({ packages, label }: { packages: UbuntuPackage[]; label: string }) {
  const tr = useTr();
  return (
    // Scrolls by keyboard too: hundreds of rows are the usual case on a box that never did this.
    <ul aria-label={label} tabIndex={0} className="k-log set-packages" data-testid="ubuntu-update-packages">
      {packages.map((pkg) => (
        <li key={pkg.name}>
          <span>{pkg.name}</span>
          {pkg.security && <Tag tone="warn">{tr("update.ubuntu.security", "Security")}</Tag>}
          <span className="k-small">{pkg.from ? `${pkg.from} → ${pkg.to}` : pkg.to}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Ubuntu's own package updates, beside the ClawBox update (TASK-2756): look,
 * read the list, confirm, follow the install the way a ClawBox update is
 * followed, and restart when Ubuntu asks for it.
 */
function UbuntuUpdateCard() {
  const { locale } = useT();
  const tr = useTr();
  const logId = useId();
  const [status, setStatus] = useState<UbuntuStatus | null>(null);
  const [refusal, setRefusal] = useState<{ code: string; error: string } | null>(null);
  const [starting, setStarting] = useState(false);
  const [confirm, setConfirm] = useState<"apply" | "restart" | null>(null);
  const [restarting, setRestarting] = useState(false);
  const restartAsked = useRef(0);
  const [logOpen, setLogOpen] = useState(false);
  // An install seen from this screen: its log is the newest one on the box.
  const [followed, setFollowed] = useState(false);
  // The last read got no answer: asked again until one comes. A refusal (4xx) is an answer.
  const [unread, setUnread] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(UBUNTU_ENDPOINT, { cache: "no-store" });
      setUnread(res.status >= 500);
      const data = (res.ok ? await res.json() : null) as UbuntuStatus | null;
      if (typeof data?.supported !== "boolean") return;
      setStatus(data);
      if (data.running?.action === "apply") setFollowed(true);
      // A run is on the screen now, and its own end is the answer that counts: not the
      // start whose answer was lost, nor the one refused because of this run.
      if (data.running) setRefusal(null);
      if (!data.rebootRequired) {
        restartAsked.current = 0;
        setRestarting(false);
      } else if (restartAsked.current && Date.now() - restartAsked.current > UBUNTU_RESTART_WAIT_MS) {
        restartAsked.current = 0;
        setRestarting(false);
        setRefusal({ code: "restart", error: "" });
      }
    } catch {
      /* The box is not answering (a restart): what was last seen stays, and the poll asks again. */
      setUnread(true);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const polling = !!status?.running || restarting || unread;
  useEffect(() => {
    if (!polling) return;
    const id = window.setInterval(() => void refresh(), UBUNTU_POLL_MS);
    return () => window.clearInterval(id);
  }, [polling, refresh]);

  const start = useCallback(async (action: "check" | "apply") => {
    setConfirm(null);
    setRefusal(null);
    setStarting(true);
    try {
      const res = await fetch(UBUNTU_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { code?: unknown; error?: unknown };
        setRefusal({ code: String(data.code ?? ""), error: typeof data.error === "string" ? data.error : "" });
      }
      await refresh();
    } catch {
      setRefusal({ code: "", error: "" });
      // Only the answer may be lost: ask what the box is doing.
      setUnread(true);
    } finally {
      setStarting(false);
    }
  }, [refresh]);

  const restart = useCallback(async () => {
    setConfirm(null);
    setRefusal(null);
    setRestarting(true);
    restartAsked.current = Date.now();
    try {
      const res = await fetch("/setup-api/system/power", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "restart" }),
      });
      if (!res.ok) {
        restartAsked.current = 0;
        setRestarting(false);
        setRefusal({ code: "restart", error: "" });
      }
    } catch { /* It is going down, or was never asked: the poll finds out which. */ }
  }, []);

  if (!status?.supported) return null;

  const { running, check, apply } = status;
  const installing = running?.action === "apply";
  const checking = running?.action === "check" || (starting && !running);
  const waiting = check?.ok ? check.packages : [];
  const security = waiting.filter((pkg) => pkg.security).length;
  const when = (ms: number) => new Date(ms).toLocaleString(locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  // The newest answer is the one that counts: a check that worked replaces an older failure.
  const last = [check, apply].filter((r) => r !== null).sort((a, b) => b.at - a.at)[0];
  const failure = refusal ?? (!running && last && !last.ok ? last : null);
  const listLabel = tr("update.ubuntu.waiting", "Ubuntu updates waiting: {count} ({security} security)", { count: waiting.length, security });
  const logLabel = tr("update.fullLog", "Full update log");
  const at = Math.max(0, UBUNTU_STEPS.findIndex((id) => id === running?.step));
  const steps = UBUNTU_STEPS.map((id, i) => ({
    id,
    label: ubuntuStepLabel(id, tr),
    status: i < at ? "completed" as const : i === at ? "running" as const : "pending" as const,
    ...(i === at && running?.detail ? { detail: running.detail } : {}),
  }));

  return (
    <div data-testid="ubuntu-update" data-running={running?.action}>
    <Section title="Ubuntu" about={tr("update.ubuntu.helper", "Package and security updates for the Ubuntu release this box runs. NVIDIA, kernel and boot packages are left as they are.")}>
      {status.rebootRequired && !installing && (
        <Pad>
          <Note tone="warn" title={tr("update.ubuntu.restartNeeded", "Restart needed")} testId="ubuntu-update-restart" action={<Button small busy={restarting} disabled={!!running} onClick={() => setConfirm("restart")}>{restarting ? tr("update.ubuntu.restarting", "Restarting…") : tr("update.ubuntu.restartNow", "Restart now")}</Button>}>
            {tr("update.ubuntu.restartNeededBody", "Some installed updates take effect after the box restarts.")}
          </Note>
        </Pad>
      )}
      {installing ? (
        <Pad testId="ubuntu-update-progress">
          <p>{tr("update.ubuntu.installing", "Installing Ubuntu updates. Keep the box on; this can take a while.")}</p>
          <div className="k-host">
            <UpdateStepMeter steps={steps} phase="running" label={tr("update.ubuntu.update", "Update Ubuntu")} />
            <div className="mt-3"><UpdateStepList steps={steps} phase="running" /></div>
          </div>
        </Pad>
      ) : (
        <>
          {failure && (
            <Pad>
              <Note tone="bad" testId="ubuntu-update-error" title={ubuntuFailure(failure.code, tr)}>
                {/* What the step said, where the sentence above cannot name the cause. */}
                {failure.error && ["download", "install", "failed", "dpkg", "not_started"].includes(failure.code) ? <p className="k-mono">{failure.error}</p> : undefined}
              </Note>
            </Pad>
          )}
          <Row wrap testId="ubuntu-update-summary" label={check?.ok ? (waiting.length > 0 ? listLabel : tr("update.ubuntu.upToDate", "Ubuntu is up to date.")) : tr("update.ubuntu.check", "Check for Ubuntu updates")} help={check?.ok ? tr("update.ubuntu.checkedAt", "Checked {time}", { time: when(check.at) }) : undefined}>
            <Button small busy={checking} disabled={restarting} onClick={() => void start("check")}>{checking ? tr("update.checking", "Checking…") : tr("update.ubuntu.check", "Check for Ubuntu updates")}</Button>
            {waiting.length > 0 && <Button small disabled={checking || restarting} onClick={() => setConfirm("apply")}>{tr("update.ubuntu.update", "Update Ubuntu")}</Button>}
          </Row>
          {waiting.length > 0 && <Pad><UbuntuPackageList packages={waiting} label={listLabel} /></Pad>}
          {apply?.ok && apply.packages.length > 0 && (
            <Fold plain title={tr("update.ubuntu.installed", "Installed {time}: {count} packages", { time: when(apply.at), count: apply.packages.length })} testId="ubuntu-update-installed">
              <Pad><UbuntuPackageList packages={apply.packages} label={tr("update.ubuntu.installedLabel", "Installed packages")} /></Pad>
            </Fold>
          )}
        </>
      )}
      {followed && <Fold plain title={logLabel} open={logOpen} onToggle={setLogOpen} panelId={logId}><Pad><UpdateRawLog id={`${logId}-log`} label={logLabel} live={installing} /></Pad></Fold>}

      {confirm === "apply" && (
        <ConfirmModal
          titleId="ubuntu-confirm-title"
          title={tr("update.ubuntu.confirmTitle", "Update Ubuntu now?")}
          icon="system_update_alt"
          confirmLabel={tr("update.ubuntu.confirmAction", "Install updates")}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void start("apply")}
        >
          <p>
            {tr(
              "update.ubuntu.confirmBody",
              "This installs the waiting Ubuntu packages: {count}. It can take from a few minutes to an hour. Keep the box on. The network and the desktop can drop for a moment, and a restart may be needed at the end.",
              { count: waiting.length },
            )}
          </p>
        </ConfirmModal>
      )}
      {confirm === "restart" && (
        <ConfirmModal
          titleId="ubuntu-restart-title"
          title={tr("update.ubuntu.restartTitle", "Restart the box now?")}
          icon="restart_alt"
          confirmLabel={tr("update.ubuntu.restartNow", "Restart now")}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void restart()}
        >
          <p>{tr("update.ubuntu.restartBody", "Anything that is running stops, and the box is offline for a few minutes.")}</p>
        </ConfirmModal>
      )}
    </Section>
    </div>
  );
}

function BetaToggle({
  enabled,
  saving,
  labelledBy,
  onEnable,
  onDisable,
}: {
  enabled: boolean;
  saving: boolean;
  /**
   * The id of the "Beta channel" text beside it. The toggle has no label of
   * its own — it is a bare styled <button> — so without this assistive tech
   * reads "button, pressed" with no name at all.
   */
  labelledBy: string;
  onEnable: () => void;
  onDisable: () => void;
}) {
  return (
    <button
      type="button"
      onClick={() => (enabled ? onDisable() : onEnable())}
      disabled={saving}
      role="switch"
      aria-checked={enabled}
      aria-labelledby={labelledBy}
      className={`relative inline-flex items-center w-10 h-5 rounded-full transition-colors cursor-pointer border-none shrink-0 ${enabled ? "bg-amber-500" : "bg-white/15"} ${saving ? "opacity-50" : ""}`}
    >
      <span
        className="absolute w-4 h-4 rounded-full bg-white shadow-md transition-transform duration-200"
        style={{ left: 2, transform: enabled ? "translateX(18px)" : "translateX(0)" }}
      />
    </button>
  );
}
