"use client";

import { useCallback, useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { buildHarnessTestPrompt, dispatchChatMessage, notifyCodingAgentChanged } from "@/lib/ui-events";
import DeviceCodeCard from "./DeviceCodeCard";
import CodingAgentFolderPicker from "./CodingAgentFolderPicker";
import { Bar, Button, Buttons, InKit, Note, Pad, Row, Section, Status, Switch } from "./kit";
import { Hero } from "./kit/app";
import PaidFeatureGate, { PAID_GATE_POLL_MS, paidGateFace } from "./PaidFeatureGate";
import { isPaidPlan } from "@/lib/paid-plan-gate";
import { browserErrorText, runBrowserAction } from "@/lib/browser-actions";
import { useClawboxLogin } from "@/lib/use-clawbox-login";
import { saidBy } from "@/lib/failure-words";
import { useInClawBoxApp } from "@/lib/use-in-clawbox-app";
import type { AgentStatus, GitHubState } from "./coding/settings-types";
import { devicePollSeconds } from "./coding/use-settings";
import "./coding/coding.css";

/**
 * First-run setup for the coding agent, shown inside the Coding Agent window
 * until the owner finishes it (`status.setupComplete`).
 *
 * Why a wizard and not just the settings page: switching this on is consent
 * for a delegated shell, and the two settings that decide what such a run can
 * reach — the GitHub account it pushes with and the folder it works in — used
 * to be four scrolls apart on a page the owner had no reason to open. The
 * wizard asks for them in the order a run needs them, once.
 *
 * Settings keeps every one of these controls: this is an onboarding path over
 * the same routes, never the only way to change any of them.
 */

type Step = "intro" | "github" | "project" | "browser" | "harness";

export default function CodingAgentSetupWizard({
  status,
  onDone,
}: {
  status: AgentStatus;
  /**
   * Setup is finished; the app re-reads its own status (the wizard does not
   * own that state) and the face flips to home. Since 2026-10-30 the last
   * step starts no run of its own — "Try it in the chat" hands the smoke test
   * to the chat and then calls this — so there is no run id to carry.
   */
  onDone: () => void;
}) {
  const { t } = useT();
  const inApp = useInClawBoxApp();
  // The paid-plan gate (owner's decision, 2026-09-14). Polled rather than read
  // off `status`, so an owner who subscribes in another tab is let through
  // without reopening the window; the server refuses the same three states in
  // /setup-api/coding-agent/enable.
  const clawboxLogin = useClawboxLogin(PAID_GATE_POLL_MS);
  // A trial ClawBox comes with the Coding Agent whatever its tier (TASK-3379):
  // the server's gate says so — satisfied without a paid plan — and the wizard
  // a Reset reopens follows it, as the enable route does. `trial` says so
  // outright: a trial's recorded plan may be a paid one, and the plan poll
  // that would read it may fail.
  const exempt = status.planGate?.trial === true
    || (status.planGate?.satisfied === true && !isPaidPlan(status.planGate.plan));
  const gated = !exempt && paidGateFace(clawboxLogin) !== "satisfied";
  const [chosenStep, setStep] = useState<Step>("intro");
  const [startedBusy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /**
   * The gate governs the WHOLE wizard, not just its front door.
   *
   * The plan poll runs behind every step, so a subscription that lapses — or a
   * credential withdrawn — while the owner is three steps in must not leave
   * the finishing button live: the enable route would answer 402 at the end of
   * a flow that had already installed Chromium and started a test run. While
   * the gate is shut the only step there is, is the intro — which is where the
   * gate is drawn and says why.
   *
   * DERIVED, not corrected in an effect. There is nothing to store: "which
   * step is on screen" is a function of the step the owner chose and whether
   * the plan still covers this, and an effect that wrote the answer back would
   * be a cascading render (`react-hooks/set-state-in-effect`) for a value that
   * was never state. It cannot fire on the poll's own first tick either way:
   * the wizard opens on the intro, and `useClawboxLogin` preserves its last
   * answer across a failed poll rather than reporting a downgrade.
   *
   * The owner's chosen step is KEPT, so a plan restored in another tab puts
   * them back where they were rather than at the start.
   */
  const step: Step = gated ? "intro" : chosenStep;
  /** Nothing is in flight from the owner's point of view while the gate is shut. */
  const busy = gated ? null : startedBusy;

  // ─── GitHub (step 1) ───
  const [github, setGithub] = useState<GitHubState | null>(null);
  const [deviceLogin, setDeviceLogin] = useState<
    { userCode: string; verificationUri: string; interval: number } | null
  >(null);

  const loadGithub = useCallback(async () => {
    try {
      const res = await fetch("/setup-api/coding-agent/git");
      if (res.ok) setGithub((await res.json()) as GitHubState);
    } catch {
      // The step can be skipped; a failed read must not strand the wizard.
    }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- The step has no other moment to ask.
  useEffect(() => { void loadGithub(); }, [loadGithub]);

  // Same cadence rule as the settings card: the interval is the ROUTE's, and a
  // changed one reschedules the timer through the state it hangs off.
  useEffect(() => {
    if (!deviceLogin) return;
    let alive = true;
    const id = setInterval(async () => {
      try {
        const res = await fetch("/setup-api/coding-agent/github-login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "poll" }),
        });
        if (!res.ok || !alive) return;
        const out = (await res.json()) as { status?: string; detail?: string; interval?: unknown };
        if (!alive) return;
        if (out.status === "pending" && out.interval !== undefined) {
          const interval = devicePollSeconds(out.interval);
          setDeviceLogin((prev) => (prev && prev.interval !== interval ? { ...prev, interval } : prev));
        } else if (out.status === "connected") {
          setDeviceLogin(null);
          void loadGithub();
          notifyCodingAgentChanged();
        } else if (out.status === "failed") {
          setDeviceLogin(null);
          setError(out.detail || t("codingAgent.githubStartFailed"));
        }
      } catch {
        // Transient; keep polling.
      }
    }, deviceLogin.interval * 1000);
    return () => { alive = false; clearInterval(id); };
  }, [deviceLogin, loadGithub, t]);

  const connectGithub = async () => {
    setBusy("gh");
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/github-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "start" }),
      });
      if (!res.ok) throw new Error(t("codingAgent.githubStartFailed"));
      const data = (await res.json()) as { userCode: string; verificationUri: string; interval?: unknown };
      setDeviceLogin({
        userCode: data.userCode,
        verificationUri: data.verificationUri,
        interval: devicePollSeconds(data.interval),
      });
    } catch (err) {
      setError(saidBy(err, t("codingAgent.githubStartFailed")));
    } finally {
      setBusy(null);
    }
  };

  const cancelGithubLogin = () => {
    setDeviceLogin(null);
    void fetch("/setup-api/coding-agent/github-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "cancel" }),
    }).catch(() => { /* the pending code simply expires */ });
  };

  // ─── Project folder + how a run thinks (step 2) ───
  // Pre-filled with what the device proposes (~/Projects) so the common case
  // is one tap. The folder need not exist yet — saving creates it, as long as
  // it is inside the owner's home. It is shown as TEXT and changed through the
  // picker (CodingAgentFolderPicker, existing folders only): the typed path
  // and the "Create folder" name field went on 2026-10-30 — typing a path is
  // not a thing an owner does on a phone, and a folder that is not there yet
  // is made at the proposed name when this step saves.
  const [folder, setFolder] = useState(status.defaultDirectory ?? status.suggestedDirectory ?? "");
  const [picking, setPicking] = useState(false);
  // No effort choice here (SCA C3): a run starts at the box's own default
  // (DEFAULT_EFFORT), the note below says what the heavier levels cost, and
  // the Settings page is where an owner who wants one changes it.
  const [reviewPass, setReviewPass] = useState(status.reviewPass);

  /**
   * Save what the wizard collected and switch the agent ON — but do NOT mark
   * setup finished yet. The last step offers a real test run, and a run needs
   * an enabled, configured agent to exist at all; marking setup complete here
   * would also drop the owner on the home page before they got to it.
   */
  const saveAndTest = async () => {
    setBusy("save");
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/enable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          defaultDirectory: folder.trim() === "" ? null : folder.trim(),
          reviewPass,
          enabled: true,
          // Explicitly NOT finished: there is one step left. Without this the
          // box has no flag, `enabled` stands in for one, and the app decides
          // setup is complete the moment the switch goes on.
          setupComplete: false,
        }),
      });
      if (!res.ok) {
        const out = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(out?.error || t("codingAgent.wizardFinishFailed"));
      }
      notifyCodingAgentChanged();
      setStep("browser");
    } catch (err) {
      setError(saidBy(err, t("codingAgent.wizardFinishFailed")));
    } finally {
      setBusy(null);
    }
  };

  // ─── Which browser a run verifies its work in (step 4) ───

  /**
   * Write the owner's answer, and nothing else.
   *
   * Separate from making the browser ready, and always first, because it IS
   * the answer to the question this step asks: a box whose apt mirror is
   * unreachable this afternoon must not have "yes" recorded as "no". A run on
   * a box where the screen's Chromium cannot be started falls back to the
   * invisible one by itself, so an enabled setting over a browser that would
   * not open is degraded, never broken.
   */
  const saveRealBrowser = async (realBrowser: boolean): Promise<boolean> => {
    try {
      const res = await fetch("/setup-api/coding-agent/enable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ realBrowser }),
      });
      if (!res.ok) {
        const out = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(out?.error || t("codingAgent.wizardBrowserFailed"));
      }
      notifyCodingAgentChanged();
      return true;
    } catch (err) {
      setError(saidBy(err, t("codingAgent.wizardBrowserFailed")));
      return false;
    }
  };

  /**
   * Say yes, then make it true: the window a run will drive has to exist
   * before a run can drive it, and this step is the only moment in the flow
   * where the owner is being asked about it.
   *
   * "Chromium is not installed" is discovered as a REFUSAL rather than probed
   * for first. The manage route names that case with a stable code, and a
   * status read beforehand would cost every box a round trip to learn what all
   * but a fresh one already answer — while the install itself is minutes of
   * apt, which is why it gets a label of its own.
   */
  const enableBrowser = async () => {
    setBusy("browser");
    setError(null);
    if (!(await saveRealBrowser(true))) {
      setBusy(null);
      return;
    }
    let result = await runBrowserAction("open-browser");
    if (!result.ok && result.code === "chromium_not_installed") {
      setBusy("browser-install");
      const install = await runBrowserAction("install-chromium");
      result = install.ok ? await runBrowserAction("open-browser") : install;
    }
    setBusy(null);
    if (!result.ok) {
      // The setting is saved; only the window is missing. Say which of the two
      // failed in the device's own terms and leave the way forward open — the
      // Browser app opens it later, and a run uses the invisible browser
      // meanwhile.
      setError(browserErrorText(t, result));
      return;
    }
    setStep("harness");
  };

  const skipBrowser = async () => {
    setBusy("browser-skip");
    setError(null);
    const saved = await saveRealBrowser(false);
    setBusy(null);
    if (saved) setStep("harness");
  };

  /**
   * Mark setup finished. Called by both ways out of the last step — trying it
   * in the chat and skipping — because the test is an offer, not a gate: a
   * box whose harness is not ready yet is still a configured box. Answers
   * whether the flag was written, so the hand-off below happens only for a
   * wizard that really closed.
   */
  const finish = async (): Promise<boolean> => {
    // The plan is re-read at the moment of the act, not only at the render
    // that drew the button: `setupComplete: true` is one of the two bodies the
    // route refuses, and sending it after a subscription lapsed mid-wizard
    // would spend a 402 on a question the box can answer itself. The derived
    // step has already put the intro on screen, so there is nothing to set.
    if (gated) return false;
    setBusy("finish");
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/enable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setupComplete: true }),
      });
      if (!res.ok) {
        const out = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(out?.error || t("codingAgent.wizardFinishFailed"));
      }
      notifyCodingAgentChanged();
      onDone();
      return true;
    } catch (err) {
      setError(saidBy(err, t("codingAgent.wizardFinishFailed")));
      return false;
    } finally {
      setBusy(null);
    }
  };

  /**
   * The offered smoke test, as a hand-off: finish setup, then give the chat
   * the one message that asks the assistant to make the scratch folder and
   * start the canned run (`buildHarnessTestPrompt`). The run then appears
   * where every run does — as a card in the chat — rather than the wizard
   * posting to the run route itself (it did until 2026-10-30, and landed the
   * owner on the run's page). Finish FIRST: a hand-off from a wizard that
   * could not close would leave the owner with a run in the chat and the
   * wizard still up.
   */
  const tryInChat = async () => {
    if (await finish()) dispatchChatMessage(buildHarnessTestPrompt());
  };

  const STEPS: Step[] = ["github", "project", "browser", "harness"];
  const at = STEPS.indexOf(step) + 1;
  const refused = error && <Note tone="bad" testId="coding-agent-wizard-error">{error}</Note>;

  // The front door: what this is, and one button that starts it. On a box whose plan does not cover it the gate takes the place the first
  // step would have led to, and the button stays, off, because "why can I not start this" is the question the card answers.
  if (step === "intro") {
    return (
      <div className="co-page" data-testid="coding-agent-wizard">
        <Hero tone="busy" title={t("codingAgent.wizardTitle")} actions={
          <Button kind="main" icon="rocket_launch" disabled={gated} aria-disabled={gated} title={gated ? t("paidGate.buttonBlocked") : undefined} onClick={() => setStep("github")} testId="coding-agent-wizard-enable">{t("codingAgent.wizardEnable")}</Button>
        }>{t("codingAgent.wizardIntro")}</Hero>
        {gated && <PaidFeatureGate feature="coding_agent" login={clawboxLogin} />}
        {refused}
      </div>
    );
  }

  const title = { github: "codingAgent.wizardGithubTitle", project: "codingAgent.wizardProjectTitle", browser: "codingAgent.wizardBrowserTitle", harness: "codingAgent.wizardHarnessTitle" }[step];
  const about = { github: "codingAgent.wizardGithubHint", project: "codingAgent.wizardProjectHint", browser: "codingAgent.wizardBrowserHint", harness: "codingAgent.wizardHarnessHint" }[step];
  const browserBusy = busy === "browser" || busy === "browser-install" || busy === "browser-skip";
  const back = (to: Step, off: boolean) => <Button kind="quiet" disabled={off} onClick={() => { setError(null); setStep(to); }} testId="coding-agent-wizard-back">{t("codingAgent.wizardBack")}</Button>;
  return (
    <div className="co-page" data-testid="coding-agent-wizard" data-step={step}>
      <div className="co-step-of">
        <p className="k-small">{t("codingAgent.wizardStepOf", { n: at, total: STEPS.length })}</p>
        <Bar percent={(at / STEPS.length) * 100} label={t("codingAgent.wizardStepOf", { n: at, total: STEPS.length })} />
        <h2 className="k-title">{t(title)}</h2>
        <p className="co-text">{t(about)}</p>
      </div>

      {/* ── 1: the GitHub account a task pushes with. A task works without it, so the step is skippable rather than a gate. ── */}
      {step === "github" && (
        <>
          {github?.connected ? (
            <Section><Row icon="cloud_done" label="GitHub" help={<Status tone="good" testId="coding-agent-wizard-github-connected">{github.login ? `${t("codingAgent.wizardGithubConnected")} · ${github.login}` : t("codingAgent.wizardGithubConnected")}</Status>} /></Section>
          ) : deviceLogin && (
            <Section>
              <Pad>
                <div className="co-code">
                  <InKit value={true}>
                    <DeviceCodeCard
                      code={deviceLogin.userCode} verificationUrl={deviceLogin.verificationUri} polling onNewCode={() => void connectGithub()} testId="coding-agent-wizard-device"
                      actions={<Button kind="quiet" onClick={cancelGithubLogin} testId="coding-agent-wizard-device-cancel">{t("codingAgent.githubDeviceCancel")}</Button>}
                    />
                  </InKit>
                </div>
              </Pad>
            </Section>
          )}
          {refused}
          <Buttons>
            {!github?.connected && !deviceLogin && <Button kind="main" icon="link" busy={busy === "gh"} onClick={() => void connectGithub()} testId="coding-agent-wizard-github">{t("codingAgent.wizardGithubConnect")}</Button>}
            <Button kind={github?.connected ? "main" : "key"} onClick={() => { setError(null); setStep("project"); }} testId="coding-agent-wizard-next">{github?.connected ? t("codingAgent.wizardNext") : t("codingAgent.wizardSkip")}</Button>
            {back("intro", false)}
          </Buttons>
        </>
      )}

      {/* ── 2: where a task works, and whether it is looked over afterwards. ── */}
      {step === "project" && (
        <>
          <Section>
            {/* The picker is the only way to change it. A proposed folder that is not there yet is created when Next saves. */}
            <Row icon="folder" wrap label={<span className="k-mono" data-testid="coding-agent-wizard-folder" data-value={folder}>{folder || t("codingAgent.folderUnset")}</span>}>
              <Button icon="folder_open" onClick={() => setPicking(true)} testId="coding-agent-wizard-browse">{t("codingAgent.app.chooseFolder")}</Button>
            </Row>
            <Row icon="rate_review" label={t("codingAgent.reviewPassLabel")} help={t("codingAgent.reviewPassHint")}>
              <Switch on={reviewPass} disabled={busy === "save"} label={t("codingAgent.reviewPassLabel")} onChange={setReviewPass} testId="coding-agent-wizard-review" />
            </Row>
          </Section>
          {/* What thinking costs: the default is what it starts at. No choice here — one fewer first decision; Settings has it. */}
          <p className="k-small" data-testid="coding-agent-wizard-cost">{t(inApp ? "codingAgent.app.effortAbout" : "codingAgent.wizardEffortCost")}</p>
          {picking && (
            // The pre-filled folder may not exist yet; the picker opens at the root in that case rather than answering 404.
            <CodingAgentFolderPicker initialDir={folder.trim() || null} onPick={(path) => { setFolder(path); setPicking(false); }} onClose={() => setPicking(false)} testId="coding-agent-wizard-picker" />
          )}
          {refused}
          <Buttons>
            <Button kind="main" busy={busy === "save"} onClick={() => void saveAndTest()} testId="coding-agent-wizard-next-harness">{busy === "save" ? t("codingAgent.wizardFinishing") : t("codingAgent.wizardNext")}</Button>
            {back("github", busy === "save")}
          </Buttons>
        </>
      )}

      {/* ── 3: which browser a task checks its work in. Skip is an ANSWER, not a deferral: it records "use the invisible browser". ── */}
      {step === "browser" && (
        <>
          {refused}
          <Buttons>
            <Button kind="main" icon="desktop_windows" busy={busy === "browser" || busy === "browser-install"} disabled={browserBusy} onClick={() => void enableBrowser()} testId="coding-agent-wizard-browser-enable">
              {t(busy === "browser-install" ? "codingAgent.wizardBrowserInstalling" : busy === "browser" ? "codingAgent.wizardBrowserOpening" : "codingAgent.wizardBrowserEnable")}
            </Button>
            <Button busy={busy === "browser-skip"} disabled={browserBusy} onClick={() => void skipBrowser()} testId="coding-agent-wizard-browser-skip">{busy === "browser-skip" ? t("codingAgent.wizardFinishing") : t("codingAgent.wizardBrowserSkip")}</Button>
            {/* Whatever failed here — the setting or the window itself — there is one step left and no other way to reach it. */}
            {error && <Button onClick={() => { setError(null); setStep("harness"); }} testId="coding-agent-wizard-browser-continue">{t("codingAgent.wizardBrowserContinue")}</Button>}
            {back("project", browserBusy)}
          </Buttons>
        </>
      )}

      {/* ── 4: prove the whole thing works — in the chat — or don't. An offer, not a gate. ── */}
      {step === "harness" && (
        <>
          {refused}
          <Buttons>
            <Button kind="main" icon="chat" busy={busy === "finish"} onClick={() => void tryInChat()} testId="coding-agent-wizard-try-chat">{busy === "finish" ? t("codingAgent.wizardFinishing") : t("codingAgent.wizardTryInChat")}</Button>
            <Button disabled={busy === "finish"} onClick={() => void finish()} testId="coding-agent-wizard-harness-skip">{t("codingAgent.wizardHarnessSkip")}</Button>
            {back("browser", busy === "finish")}
          </Buttons>
        </>
      )}
    </div>
  );
}
