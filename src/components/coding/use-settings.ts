"use client";

/**
 * The state behind the Coding Agent's settings: one status, one writer for every setting, the GitHub account and its device login.
 * Moved as it was out of CodingAgentSettingsPanel, which draws it.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { boxNowMs } from "@/lib/box-clock";
import { MODEL_ROLES, ROLE_AUTO, type ModelRole } from "@/lib/coding-role-models";
import { CODING_PROVIDERS } from "@/lib/coding-provider";
import { useT } from "@/lib/i18n";
import { notifyCodingAgentChanged } from "@/lib/ui-events";
import { saidBy } from "@/lib/failure-words";
import type { AgentStatus, CodingProviderId, GitHubState } from "./settings-types";

/**
 * Where a refusal is said: beside the control that was refused. One message at the foot of the page used to stand for almost every
 * setting, a screen away from the press it answered.
 */
export type Place = "top" | "common" | "folder" | "accounts" | "github" | "how" | "pr" | "many" | "history" | "skills" | "machines";
const PLACE_OF: Record<string, Place> = {
  dir: "folder", providers: "accounts",
  model: "common", effort: "common", maxParallelRuns: "common", review: "common", autoPr: "common",
  acceptance: "how", acceptanceMinFiles: "how", finishSteps: "how", realBrowser: "how", genMedia: "how",
  autoMerge: "pr", prBodyIncludesTask: "pr", gitAuthor: "pr",
  teamDynamic: "many", teamsAtOnce: "many", teamsPerProject: "many", roleModels: "many", rolePlacement: "many",
  machinesEnabled: "machines", skills: "skills",
  history: "history",
};

/** How often to ask again while the GitHub answer is one we do not trust. */
const GITHUB_REPROBE_MS = 15_000;

/** The slowest cadence GitHub's device flow ever asks for, in seconds. */
const DEVICE_POLL_FLOOR_S = 5;

/** How often the status is re-read while the box installs `claude` again. */
const CLAUDE_INSTALL_POLL_MS = 5_000;

/**
 * How long a timed status read (the re-reads while the box installs `claude`
 * again) may hold the setting writes queued behind it before it is given up.
 * The status route reads only the box's own disk and services, a few seconds
 * at worst on a busy box; half a minute is far past that, and a setting
 * change still starts within it.
 */
const TIMED_READ_DEADLINE_MS = 30_000;

/**
 * The poll cadence the route answered, as seconds this card may use.
 *
 * Clamped to GitHub's own floor, and NOT `interval ?? 5`: a route that
 * answered `0` (or a string, or nothing) would otherwise turn into
 * `setInterval(fn, 0)` — a hot loop against the box and, through it, against
 * github.com. Exported for its test; the card is the only caller.
 */
export function devicePollSeconds(raw: unknown): number {
  const n = Number(raw);
  return Math.max(DEVICE_POLL_FLOOR_S, Number.isFinite(n) && n > 0 ? n : DEVICE_POLL_FLOOR_S);
}

export function useSettings() {
  const { t } = useT();
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [github, setGithub] = useState<GitHubState | null>(null);
  /** True after a GitHub read that did not answer — the fetch threw, or the
   *  route answered non-2xx. Kept apart from `github === null`, which is also
   *  what the card holds before the first read has come back. */
  const [githubUnread, setGithubUnread] = useState(false);
  const [loading, setLoading] = useState(true);
  /** Which control's write is in flight — for that control's spinner. */
  const [busy, setBusy] = useState<string | null>(null);
  /** Setting writes queued or in flight. Every setting control is disabled
   *  while this is above zero, so no second write can be started by hand. */
  const [pendingWrites, setPendingWrites] = useState(0);
  /** The roles a disconnect put back on their default, named under the providers until the next change. */
  /** The coding machines' names, as the Machines card read them: what a role's placement may name. Null until it has. */
  const [machineNames, setMachineNames] = useState<string[] | null>(null);
  const [rolesReset, setRolesReset] = useState<{ roles: ModelRole[]; provider: CodingProviderId } | null>(null);
  const [refused, setRefused] = useState<{ place: Place; message: string } | null>(null);
  /** True after a status read that did not answer, until one does. */
  const [unread, setUnread] = useState(false);
  /** A device-flow login in flight: the code the card shows and how often to
   *  ask github.com whether it was entered. */
  const [deviceLogin, setDeviceLogin] = useState<{ userCode: string; verificationUri: string; interval: number } | null>(null);
  // The typed fields are DRAFTS until saved, so typing does not fight the
  // status the route keeps returning.
  const [authorNameDraft, setAuthorNameDraft] = useState<string | null>(null);
  const [authorEmailDraft, setAuthorEmailDraft] = useState<string | null>(null);
  /** The acceptance size while it is typed; null shows the saved number. */
  const [minFilesDraft, setMinFilesDraft] = useState<string | null>(null);

  // `load` must not re-run because a translation function was re-created: a
  // refetch on every render would overwrite a freshly toggled switch with the
  // stale status it read a moment earlier. Read it through a ref instead,
  // synchronised after commit so a discarded render never leaks into it.
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  /** The switch and the settings — the half of the panel that must render
   *  whatever GitHub is doing. */
  const loadStatus = useCallback(async (signal?: AbortSignal) => {
    try {
      const s = await fetch("/setup-api/coding-agent/status", { cache: "no-store", signal });
      if (!s.ok) throw new Error("status");
      const next = await s.json() as AgentStatus;
      // Past its deadline (a timed read, below) the answer sets nothing.
      if (signal?.aborted) throw new Error("status");
      setStatus(next);
      setUnread(false);
      setAuthorNameDraft(prev => (prev === null ? (next.gitAuthorName ?? "") : prev));
      setAuthorEmailDraft(prev => (prev === null ? (next.gitAuthorEmail ?? "") : prev));
    } catch {
      setUnread(true);
    } finally {
      setLoading(false);
    }
  }, []);

  /** The GitHub card's answer, on its own: the re-probe below wants this one
   *  refreshed and nothing else — re-running the status load on a timer would
   *  fight the folder draft for no reason. */
  const loadGithub = useCallback(async () => {
    try {
      const g = await fetch("/setup-api/coding-agent/git", { cache: "no-store" });
      if (!g.ok) throw new Error(`HTTP ${g.status}`);
      setGithub(await g.json() as GitHubState);
      setGithubUnread(false);
    } catch {
      // Not new information about the account — the card keeps what it last
      // knew. It IS a reason to ask again: before anything is known, this flag
      // is what makes the re-probe below run at all.
      setGithubUnread(true);
    }
  }, []);

  // Two reads, each on its own. They used to share one `Promise.all`, so a
  // GitHub read that threw took the switch down with it — the panel sat
  // disabled over a perfectly good status because gh could not be asked.
  useEffect(() => {
    // The panel's first read: it has no other moment to ask, and each answer
    // is one render.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadStatus();
    void loadGithub();
  }, [loadStatus, loadGithub]);

  /** The setting write in flight, if any; the next one waits behind it. */
  const writeChain = useRef<Promise<unknown>>(Promise.resolve());
  /** A timed status read (below) queued or out: the next tick adds none behind it. */
  const timedReadOut = useRef(false);
  const timedRead = useCallback(() => {
    if (timedReadOut.current) return;
    timedReadOut.current = true;
    // On the chain, so a setting saved after it was asked is never undone by
    // it; with a deadline, so a read the box never answers does not hold
    // every setting change queued behind it.
    writeChain.current = writeChain.current.then(() => {
      const abort = new AbortController();
      const deadline = setTimeout(() => abort.abort(), TIMED_READ_DEADLINE_MS);
      return loadStatus(abort.signal).finally(() => clearTimeout(deadline));
    }).finally(() => { timedReadOut.current = false; });
  }, [loadStatus]);

  // The box is installing a missing `claude` again (TASK-3412): about a
  // minute, and nothing else would re-read the status, so the "installing"
  // line would outlive the install. Re-read until it is gone; a hidden page
  // waits. Behind any write in flight (`writeChain`), as `refreshStatus`:
  // a read answered before a save landed must not undo it on screen.
  const claudeInstalling = status?.readiness?.claudeRepair?.state === "installing";
  useEffect(() => {
    if (!claudeInstalling) return;
    const id = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      timedRead();
    }, CLAUDE_INSTALL_POLL_MS);
    return () => clearInterval(id);
  }, [claudeInstalling, timedRead]);
  // After a failed attempt the box tries again on the first status read past
  // `retryAt`, and nothing else re-reads this panel: one read then, a beat
  // late. Each answer re-arms it, so a box clock behind this one's is waited
  // out a beat at a time; a hidden page asks again a beat later. So does a
  // read that failed, which changes nothing and so re-arms nothing: an answer
  // replaces `claudeRepair`, and this effect's cleanup clears that timer.
  const claudeRepair = status?.readiness?.claudeRepair;
  useEffect(() => {
    if (claudeRepair?.state !== "failed") return;
    let id: ReturnType<typeof setTimeout>;
    const read = () => {
      id = setTimeout(read, CLAUDE_INSTALL_POLL_MS);
      if (document.visibilityState === "hidden") return;
      timedRead();
    };
    // `retryAt` is the box's time: measured against the box's clock.
    id = setTimeout(read, Math.max(claudeRepair.retryAt - boxNowMs(), 0) + CLAUDE_INSTALL_POLL_MS);
    return () => clearTimeout(id);
  }, [claudeRepair, timedRead]);

  // `githubStatus()` refuses to cache an `unreachable` answer, and says why:
  // "caching one would outlive the outage that produced it and go on refusing
  // backups after the uplink came back". Holding it in React state and never
  // asking again is that same cache one layer out — the card went on saying
  // "GitHub unreachable" for as long as the panel stayed mounted, with no
  // refresh affordance, long after the uplink was back.
  //
  // Two states re-probe. "unreachable" is inconclusive by nature. "Not
  // connected" with no settled reason is the other one that changes behind
  // the card's back: the owner logs in from a terminal (`gh auth login`) or
  // from a phone, and the card kept saying "not connected" until a reload —
  // which reads as the login having failed. "not_installed" and
  // "not_runnable" are properties of the box, not of this moment, and
  // polling them would be a timer with nothing to learn.
  //
  // A read that never answered is inconclusive too: `github` stays null after
  // a 500 or a dropped connection, and null used to be excluded here — so the
  // card asked once, got nothing, and never asked again.
  const githubInconclusive = (github === null && githubUnread)
    || github?.reason === "unreachable"
    || (github !== null && github.installed && !github.connected && !github.reason);
  useEffect(() => {
    if (!githubInconclusive) return;
    const id = setInterval(() => { void loadGithub(); }, GITHUB_REPROBE_MS);
    return () => clearInterval(id);
  }, [githubInconclusive, loadGithub]);

  // While a device login is showing its code, ask github.com (through the
  // box) whether it was entered. A transient fetch failure keeps polling —
  // the code is still valid; only a verdict ends the wait.
  //
  // The cadence is the ROUTE's: every pending answer carries the interval
  // github.com currently allows, which grows when it says slow_down. The box
  // refuses to ask github.com early whatever this timer does, but a timer that
  // kept the old cadence would spend most of its ticks being told "not yet"
  // from memory — so the interval is re-read from each answer, and a change
  // reschedules the timer through the state it hangs off.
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
        const out = await res.json() as { status?: string; detail?: string; interval?: unknown };
        if (!alive) return;
        if (out.status === "pending" && out.interval !== undefined) {
          const interval = devicePollSeconds(out.interval);
          setDeviceLogin(prev => (prev && prev.interval !== interval ? { ...prev, interval } : prev));
        } else if (out.status === "connected") {
          setDeviceLogin(null);
          void loadGithub();
          // A run's Backup button exists only for a connected account; the
          // app that shows it has to hear that one now exists.
          notifyCodingAgentChanged();
        } else if (out.status === "failed") {
          setDeviceLogin(null);
          setRefused({ place: "github", message: out.detail || tRef.current("codingAgent.githubStartFailed") });
        }
      } catch {
        // Transient; keep polling.
      }
    }, deviceLogin.interval * 1000);
    return () => { alive = false; clearInterval(id); };
  }, [deviceLogin, loadGithub]);

  const readError = async (res: Response, fallback: string) => {
    try {
      const data = await res.json() as { error?: string };
      return typeof data.error === "string" && data.error ? data.error : fallback;
    } catch {
      return fallback;
    }
  };

  /**
   * One writer for every setting — the route takes any one field and answers
   * the whole re-read status — and ONE AT A TIME. The route answers the
   * status as of its own write, so two writes in flight at once could land in
   * either order, and the older answer would then overwrite the newer state
   * on screen. The controls are
   * disabled while a write is pending, and a write that slips in anyway (a
   * blur and a click in the same tick) is queued, not raced.
   *
   * `key` names the control: for its spinner, and for the place its refusal
   * is said in (PLACE_OF), beside what was pressed.
   */
  const saveSetting = (patch: Record<string, unknown>, key: string, failMsg: string): Promise<AgentStatus | null> => {
    setPendingWrites((n) => n + 1);
    const write = async (): Promise<AgentStatus | null> => {
      setBusy(key);
      setRefused(null);
      try {
        const res = await fetch("/setup-api/coding-agent/enable", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        });
        if (!res.ok) throw new Error(await readError(res, failMsg));
        const next = await res.json() as AgentStatus;
        setStatus(next);
        // The Coding Agent app is another window; its On/Off chip and its
        // readiness checklist follow what was just saved.
        notifyCodingAgentChanged();
        return next;
      } catch (err) {
        setRefused({ place: PLACE_OF[key.split(".")[0]] ?? "top", message: saidBy(err, failMsg) });
        return null;
      } finally {
        setBusy(null);
        setPendingWrites((n) => n - 1);
      }
    };
    // `write` settles on its own (it catches), so the chain never poisons.
    const next = writeChain.current.then(write);
    writeChain.current = next;
    return next;
  };

  /**
   * A status re-read, behind whatever write is in flight.
   *
   * `loadStatus` ends in the same `setStatus` the writes do, so it is a writer
   * of the panel's state in every sense that matters here.
   * Fired straight from the Anthropic card while a provider write was still
   * on the wire, its GET could be ANSWERED from before that write landed and
   * then overwrite the newer provider on screen — the exact ordering
   * `writeChain` exists to prevent, arriving through the one path that was
   * not on it. `loadStatus` catches its own failures, so the chain cannot be
   * poisoned by queueing this.
   */
  const refreshStatus = (): Promise<unknown> => {
    const next = writeChain.current.then(() => loadStatus());
    writeChain.current = next;
    return next;
  };

  const toggle = (next: boolean) => saveSetting({ enabled: next }, "switch", t("codingAgent.toggleFailed"));

  /**
   * The folder the picker chose, saved at once: there is no draft to keep,
   * and the row redraws from the route's answer — a symlink comes back as the
   * folder it actually leads to, which is what the row then shows.
   */
  const pickDirectory = (path: string) => {
    void saveSetting({ defaultDirectory: path }, "dir", t("codingAgent.folderFailed"));
  };

  /**
   * The commit identity, saved as a PAIR.
   *
   * Both halves go in one request because the resolver uses them as one: a
   * name with no address (or an address with no name) is not an identity, and
   * it falls through to the placeholder exactly as an empty pair does. Saving
   * them separately would leave the owner looking at one saved field and a
   * device still committing as nobody.
   */
  const saveGitAuthor = async () => {
    const name = (authorNameDraft ?? "").trim();
    const email = (authorEmailDraft ?? "").trim();
    const next = await saveSetting(
      { gitAuthorName: name === "" ? null : name, gitAuthorEmail: email === "" ? null : email },
      "gitAuthor",
      t("codingAgent.commitAuthorFailed"),
    );
    if (next) {
      setAuthorNameDraft(next.gitAuthorName ?? "");
      setAuthorEmailDraft(next.gitAuthorEmail ?? "");
    }
  };

  /** The GitHub device flow, driven by this card so it works from a phone:
   *  show the one-time code with a tappable github.com link and poll until
   *  the owner approves. The token never reaches the browser — the route
   *  hands it straight to gh's stdin. */
  const connectGithub = async () => {
    setBusy("gh-connect");
    setRefused(null);
    try {
      const res = await fetch("/setup-api/coding-agent/github-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "start" }),
      });
      if (!res.ok) throw new Error(await readError(res, t("codingAgent.githubStartFailed")));
      const data = await res.json() as { userCode: string; verificationUri: string; interval?: unknown };
      setDeviceLogin({ userCode: data.userCode, verificationUri: data.verificationUri, interval: devicePollSeconds(data.interval) });
    } catch (err) {
      setRefused({ place: "github", message: saidBy(err, t("codingAgent.githubStartFailed")) });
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

  /** The terminal fallback — the flow this card ran before it grew its own. */
  const connectGithubTerminal = () => {
    cancelGithubLogin();
    const cmd = github?.loginCommand ?? "gh auth login --hostname github.com";
    window.dispatchEvent(new CustomEvent("clawbox:open-terminal", { detail: { command: cmd } }));
  };

  /** Disconnect GitHub, behind a question:
   *  it is not destructive — pushed repositories stay — but it is not what
   *  anyone means to do by brushing a button. */
  const disconnectGithub = async () => {
    setBusy("gh-out");
    setRefused(null);
    try {
      const res = await fetch("/setup-api/coding-agent/git", { method: "DELETE" });
      if (!res.ok) throw new Error(await readError(res, t("codingAgent.githubOutFailed")));
      setGithub(await res.json() as GitHubState);
      notifyCodingAgentChanged();
    } catch (err) {
      setRefused({ place: "github", message: saidBy(err, t("codingAgent.githubOutFailed")) });
      // A logout that failed leaves the row showing whatever it showed
      // before, which may no longer be true.
      void loadGithub();
    } finally {
      setBusy(null);
    }
  };

  /**
   * The owner's Retry after the box failed to install a missing `claude`
   * again. Its answer is the whole status, so it waits its turn on
   * `writeChain` like a save: it settles on its own (it catches).
   */
  const retryQueued = useRef(false);
  const retryClaudeInstall = (): Promise<unknown> => {
    // One Retry in the queue at a time: a second press would start a second
    // forced attempt the moment the first one failed.
    if (retryQueued.current) return writeChain.current;
    retryQueued.current = true;
    const next = writeChain.current.then(async () => {
      setBusy("claude-install");
      setRefused(null);
      try {
        const res = await fetch("/setup-api/coding-agent/claude-install", { method: "POST" });
        if (!res.ok) throw new Error(await readError(res, t("codingAgent.claudeInstallRetryFailed")));
        setStatus(await res.json() as AgentStatus);
        notifyCodingAgentChanged();
      } catch (err) {
        setRefused({ place: "top", message: saidBy(err, t("codingAgent.claudeInstallRetryFailed")) });
      } finally {
        setBusy(null);
        retryQueued.current = false;
      }
    });
    writeChain.current = next;
    return next;
  };

  const readiness = status?.readiness;
  // The accounts this build knows, and of those the ones that cannot run now. The box's own missing pieces are in `readiness.problems`
  // beside the default account's, and in no account's own list — so they are what the top list has that none of those has. A server from
  // before the list: the cloud accounts it knew. The box's own engine (`local`) is offered only by a server that says so.
  const roleProviders: CodingProviderId[] = status?.providers?.length ? [...status.providers] : CODING_PROVIDERS.filter((id) => id !== "local");
  // The accounts a role may be pinned to: the ones the owner connected. A server from before the list answers without it — its default
  // provider is then the one connected, which is exactly what it ran on.
  const connectedProviders: CodingProviderId[] = status?.connectedProviders?.length
    ? status.connectedProviders.filter((id) => roleProviders.includes(id))
    : status?.provider ? [status.provider] : roleProviders;
  const providerVerdicts = readiness?.providers ?? [];
  const sharedProblems = (readiness?.problems ?? []).filter((p) => !providerVerdicts.some((v) => v.problems.includes(p)));
  /** Disconnect an account, and say which roles the box put back on their default because they were pinned to it. */
  const disconnectProvider = async (id: CodingProviderId) => {
    const pinned = MODEL_ROLES.filter((role) => status?.roleModels?.[role]?.provider === id);
    const after = await saveSetting({ providers: connectedProviders.filter((p) => p !== id) }, "providers", t("codingAgent.providerFailed"));
    const reset = after ? pinned.filter((role) => after.roleModels?.[role]?.provider === ROLE_AUTO) : [];
    setRolesReset(reset.length > 0 ? { roles: reset, provider: id } : null);
  };

  return {
    status, loading, unread, busy, saving: pendingWrites > 0, refused, loadStatus, refreshStatus, saveSetting, toggle, pickDirectory,
    claudeInstalling, retryClaudeInstall,
    github, deviceLogin, connectGithub, cancelGithubLogin, connectGithubTerminal, disconnectGithub,
    connectedProviders, providerVerdicts, sharedProblems, disconnectProvider, rolesReset, machineNames, setMachineNames,
    authorNameDraft, setAuthorNameDraft, authorEmailDraft, setAuthorEmailDraft, saveGitAuthor, minFilesDraft, setMinFilesDraft,
  };
}
export type SettingsState = ReturnType<typeof useSettings>;
