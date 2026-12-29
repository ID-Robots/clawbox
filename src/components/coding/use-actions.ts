"use client";

import { useState } from "react";
import { copyToClipboard } from "@/lib/clipboard";
import { livePreviewCommand } from "@/lib/coding-run-preview";
import type { RunMessageDelivery } from "@/lib/coding-run-messages";
import { dispatchOpenApp, notifyCodingAgentChanged, notifyCodingRunStarted, standaloneAppHref } from "@/lib/ui-events";
import type { TeamView } from "../CodingTeamPage";
import { addProjectToDesktop, CONTINUE_TASK, installedAppId, type Project, type Run } from "./model";
import type { Coding } from "./use-coding";

/** What did not work: our sentence, in the reader's language, and what the box itself answered. */
export interface Trouble { says: string; said?: string | null; /** The refusal's own name, where the route gives one. */ code?: string }

const toast = (message: string, type?: "success" | "error") => window.dispatchEvent(new CustomEvent("clawbox:toast", { detail: { message, ...(type ? { type } : {}) } }));
export const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** One request, and its answer. A refusal is thrown as a `Trouble`. */
export async function ask<T>(says: string, url: string, init?: RequestInit): Promise<T | null> {
  let res: Response;
  try { res = await fetch(url, init); } catch { throw { says } satisfies Trouble; }
  const data = await res.json().catch(() => null) as (T & { error?: unknown; code?: unknown }) | null;
  if (!res.ok) throw { says, said: typeof data?.error === "string" && data.error ? data.error : null, ...(typeof data?.code === "string" ? { code: data.code } : {}) } satisfies Trouble;
  return data;
}

type Target = { projectId: string | null; directory: string };
const placeOf = (target: Target) => (target.projectId ? { projectId: target.projectId } : { directory: target.directory });
export const targetOf = (p: Project): Target => ({ projectId: p.kind === "codeProject" ? p.folder : null, directory: p.directory });

/** Everything the app can do to a run, a team or a project: the same routes as before the kit. */
export function useActions(t: (key: string, params?: Record<string, string | number>) => string, coding: Coding, { standalone, onRun, onCleared }: { standalone: boolean; onRun: (id: string) => void; onCleared: () => void }) {
  const { load, loadGithub, setBusy } = coding;
  const [trouble, setTrouble] = useState<Trouble | null>(null);
  /** Pull requests opened from a project's page this session, by folder. */
  const [projectPrs, setProjectPrs] = useState<Record<string, { number: number; url: string }>>({});
  /** Bumped when this window changed the open project's git state itself (a backup), so the git block re-reads without a new commit. */
  const [gitVersion, setGitVersion] = useState(0);
  const [copied, setCopied] = useState<string | null>(null);

  const act = async (key: string, go: () => Promise<void>): Promise<boolean> => {
    setBusy(key);
    setTrouble(null);
    try {
      await go();
      return true;
    } catch (err) {
      setTrouble(err && typeof err === "object" && "says" in err ? err as Trouble : { says: t("codingAgent.app.failed") });
      return false;
    } finally {
      setBusy(null);
    }
  };

  /** One of the run lifecycle routes, then the list again. The draft's DELETE names the run in the query, as the route reads it. */
  const runAction = (id: string, action: "pause" | "resume" | "start" | "stop" | "draft" | "kill" | "worktree", failed: string) => act(id, async () => {
    await ask(failed, action === "draft" ? `/setup-api/coding-agent/draft?runId=${encodeURIComponent(id)}` : `/setup-api/coding-agent/${action}`, action === "draft" ? { method: "DELETE" } : json({ runId: id }));
    // A run is on its way; the chat's run card only probes when told.
    if (action === "start" || action === "resume") notifyCodingRunStarted();
    await load();
  });

  return {
    trouble, setTrouble, projectPrs, gitVersion, copied,

    pause: (id: string) => runAction(id, "pause", t("codingAgent.pauseFailed")),
    resume: (id: string) => runAction(id, "resume", t("codingAgent.resumeFailed")),
    /** Take a run that gave up on its checks as it is: it reads Finished, and nothing else happens. */
    accept: (id: string, reason: string) => act(id, async () => {
      await ask(t("codingAgent.acceptFailed"), "/setup-api/coding-agent/acceptance", json({ runId: id, accept: true, ...(reason.trim() ? { reason: reason.trim() } : {}) }));
      await load();
    }),
    start: (id: string) => runAction(id, "start", t("codingAgent.startFailed")),
    stop: (id: string) => runAction(id, "stop", t("codingAgent.stopFailed")),
    /** A run waiting its turn is taken out of the line. */
    cancel: (id: string) => runAction(id, "stop", t("codingAgent.cancelQueuedFailed")),
    discard: (id: string) => runAction(id, "draft", t("codingAgent.discardFailed")),
    /** End what a settled run left running. */
    kill: (id: string) => runAction(id, "kill", t("codingAgent.killLeftoverFailed")),
    /** Remove the run's own copy of the project. */
    removeCopy: (id: string) => runAction(id, "worktree", t("codingAgent.worktreeRemoveFailed")),

    /** Carry a run that hit a ceiling on: a NEW run continuing its session, then its page. */
    continueRun: (id: string) => act(id, async () => {
      const data = await ask<{ run?: { id?: string } }>(t("codingAgent.continueFailed"), "/setup-api/coding-agent/run", json({ task: CONTINUE_TASK, resumeRunId: id }));
      notifyCodingRunStarted();
      await load();
      if (data?.run?.id) onRun(data.run.id);
    }),

    // The four a message box sends. Refused, they throw a `Trouble`: it is said where it was written, not at the top of the page.
    /** A job for one agent in a project, with the pictures that go with it. */
    startRun: async (target: Target, task: string, inputs: string[]): Promise<{ id?: string; queued: boolean }> => {
      const data = await ask<{ run?: { id?: string }; queued?: boolean }>(t("codingAgent.app.notStarted"), "/setup-api/coding-agent/run", json({ task, ...placeOf(target), ...(inputs.length ? { inputs } : {}) }));
      notifyCodingRunStarted();
      await load();
      return { id: data?.run?.id, queued: data?.queued === true };
    },
    startTeam: async (target: Target, goal: string, inputs: string[]): Promise<{ id?: string; queued: boolean }> => {
      const data = await ask<{ team?: { id?: string }; queued?: boolean }>(t("codingAgent.app.notStarted"), "/setup-api/coding-agent/team", json({ goal, ...placeOf(target), ...(inputs.length ? { inputs } : {}) }));
      await load();
      return { id: data?.team?.id, queued: data?.queued === true };
    },
    /** A word to a run that can still be told something; how it reaches it, and its id on the run's record. */
    tell: async (id: string, text: string): Promise<{ delivery: RunMessageDelivery; messageId?: string }> => {
      const data = await ask<{ delivery?: RunMessageDelivery; messageId?: string }>(t("codingAgent.app.notTold"), "/setup-api/coding-agent/message", json({ runId: id, text }));
      await load();
      return { delivery: data?.delivery ?? "next_start", messageId: data?.messageId };
    },
    /** More work after a finished run, in its folder and on its branch: a new run, and its page. */
    carryOn: async (id: string, task: string): Promise<void> => {
      const data = await ask<{ run?: { id?: string } }>(t("codingAgent.app.notStarted"), "/setup-api/coding-agent/run", json({ task, resumeRunId: id }));
      notifyCodingRunStarted();
      await load();
      if (data?.run?.id) onRun(data.run.id);
    },
    /** A continuation started from a card on the run's page (Fix CI). */
    continued: (id: string) => { notifyCodingRunStarted(); void load(); onRun(id); },

    stopTeam: (id: string) => act(`team-${id}`, async () => {
      const failed = t("codingAgent.team.stopFailed");
      const data = await ask<{ team?: TeamView }>(failed, "/setup-api/coding-agent/team/stop", json({ id }));
      if (!data?.team) throw { says: failed } satisfies Trouble;
      void load();
    }),

    /** Push a folder to GitHub, private, creating the repository if needed. */
    backup: async (target: Target, key: string) => {
      const done = await act(`backup-${key}`, async () => {
        const out = await ask<{ repo?: string }>(t("codingAgent.backupFailed"), "/setup-api/coding-agent/git", json(placeOf(target)));
        toast(t("codingAgent.backupDone", { repo: out?.repo ?? "GitHub" }));
        // The project page's git block has a remote now; a push changes no commit, so nothing else would make it look again.
        setGitVersion((v) => v + 1);
        await load();
      });
      // A refused backup is the other moment the GitHub row can be stale: a 503 usually means the probe would answer differently now.
      if (!done) void loadGithub();
    },
    /** The branch the project is on, against the remote's default. */
    createPr: (target: Target, key: string) => act(`pr-${key}`, async () => {
      const out = await ask<{ number: number; url: string; existing?: boolean }>(t("codingAgent.prFailed"), "/setup-api/coding-agent/git", json({ ...placeOf(target), action: "pr" }));
      if (!out) throw { says: t("codingAgent.prFailed") } satisfies Trouble;
      setProjectPrs((m) => ({ ...m, [target.directory]: { number: out.number, url: out.url } }));
      toast(t(out.existing ? "codingAgent.prExists" : "codingAgent.prOpened", { n: out.number }));
    }),

    clearRuns: () => act("clear", async () => {
      await ask(t("codingAgent.clearFailed"), "/setup-api/coding-agent/runs", { method: "DELETE" });
      // Said aloud, not just re-read here: the Run history card on the settings page counts the runs this deleted, and it re-reads on this event.
      notifyCodingAgentChanged();
      onCleared();
      await load();
    }),

    /** Forget a recorded harness fault and read the box again: the owner has just fixed what the message named. */
    retryHarness: () => act("harness-fault", async () => {
      await ask(t("codingAgent.harnessRetryFailed"), "/setup-api/coding-agent/enable", json({ clearHarnessFault: true }));
      await load();
    }),
    /** The box failed to install a missing `claude` again (TASK-3412): a new attempt now rather than after the backoff. */
    retryClaudeInstall: () => act("claude-install", async () => {
      await ask(t("codingAgent.claudeInstallRetryFailed"), "/setup-api/coding-agent/claude-install", { method: "POST" });
      await load();
    }),

    /** The desktop window when the app is registered there; else, for a clawbox.json naming a port, the box puts it on the desktop first. */
    openOrAdd: async (project: Pick<Project, "folder" | "directory" | "onDesktop" | "app">) => {
      if (project.onDesktop) {
        // On `/app/coding` no desktop listens: the app's own page is where it lives there.
        if (standalone) window.location.assign(standaloneAppHref(installedAppId(project.folder)));
        else dispatchOpenApp(installedAppId(project.folder));
        return;
      }
      if (!project.app?.port) return;
      const failed = await addProjectToDesktop(project.directory);
      toast(failed ?? t("codingAgent.addedToDesktop", { name: project.app.name }), failed ? "error" : "success");
      if (!failed) void load();
    },

    /**
     * The run in the Terminal app: a readable tail of a working run's
     * transcript, or `claude-ds --resume`, which drops the owner into that
     * exact session. A run whose own copy of the project has been removed has
     * no folder to `cd` into: answered as "no folder", which makes the builder
     * replay the transcript in a folder that exists.
     */
    openInTerminal: (run: Run) => {
      const command = livePreviewCommand({
        transcriptPath: run.transcriptPath ?? null,
        sessionId: run.sessionId ?? null,
        directory: run.worktree?.removed ? null : run.directory,
        live: run.status === "running",
        provider: run.provider ?? null,
      });
      if (command) window.dispatchEvent(new CustomEvent("clawbox:open-terminal", { detail: { command } }));
    },

    copy: async (text: string) => {
      if (!(await copyToClipboard(text))) return;
      setCopied(text);
      setTimeout(() => setCopied((f) => (f === text ? null : f)), 2_000);
    },
  };
}
export type Actions = ReturnType<typeof useActions>;
