// @vitest-environment jsdom
/**
 * The window-level events shared between page.tsx and the components, and
 * the prompts that ride on two of them.
 *
 * CHAT_MESSAGE_EVENT is what the Coding Agent's New wizard ends in: it must
 * carry the text under `detail.text`, the shape ChatPopup reads, and the
 * prompt it carries must be the one sentence the wizard promised.
 */
import { describe, expect, it } from "vitest";
import {
  type OpenAppDetail,
  buildFixErrorPrompt,
  buildHarnessTestPrompt,
  buildNewAppPrompt,
  CHAT_MESSAGE_EVENT,
  CODING_AGENT_CHANGED_EVENT,
  dispatchChatMessage,
  dispatchFixError,
  dispatchOpenApp,
  FIX_ERROR_EVENT,
  handoffSettingsSection,
  MEMORY_SHARD_CHANGED_EVENT,
  notifyCodingAgentChanged,
  notifyMemoryShardChanged,
  onCodingAgentChanged,
  onMemoryShardChanged,
  onStandaloneAppPage,
  OPEN_APP_EVENT,
  OPEN_SETTINGS_SECTION_EVENT,
  standaloneSettingsHref,
  type ChatMessageDetail, buildTeamProjectPrompt, buildResumeProjectPrompt, ultracodeSentence } from "@/lib/ui-events";
import { HARNESS_TEST_PROJECT, HARNESS_TEST_TASK } from "@/lib/coding-agent-harness-test";

describe("dispatchChatMessage", () => {
  it("dispatches CHAT_MESSAGE_EVENT with the text under detail.text, as dispatchFixError does for its context", () => {
    const seen: ChatMessageDetail[] = [];
    const onMessage = (e: Event) => seen.push((e as CustomEvent<ChatMessageDetail>).detail);
    window.addEventListener(CHAT_MESSAGE_EVENT, onMessage);
    const fixes: unknown[] = [];
    const onFix = (e: Event) => fixes.push((e as CustomEvent).detail);
    window.addEventListener(FIX_ERROR_EVENT, onFix);
    try {
      dispatchChatMessage("Build me a timer.");
      dispatchFixError({ source: "Files", message: "EACCES" });
      expect(seen).toEqual([{ text: "Build me a timer." }]);
      expect(fixes).toEqual([{ source: "Files", message: "EACCES" }]);
      // Distinct names: a chat message is not an error report.
      expect(CHAT_MESSAGE_EVENT).not.toBe(FIX_ERROR_EVENT);
      expect(CHAT_MESSAGE_EVENT).toBe("clawbox:chat-message");
    } finally {
      window.removeEventListener(CHAT_MESSAGE_EVENT, onMessage);
      window.removeEventListener(FIX_ERROR_EVENT, onFix);
    }
  });
});

describe("buildNewAppPrompt", () => {
  it("composes the one message the wizard hands to the chat", () => {
    expect(buildNewAppPrompt({ name: "Pomodoro timer", description: "A 25/5 timer with a sound" })).toBe(
      'Create a new ClawBox app called "Pomodoro timer": A 25/5 timer with a sound.\n'
      + 'Pick the starter that fits this description (the stack it names, if it names one) and scaffold it in a new git folder under my project folder, not as a code project under ClawBox\'s own data directory. Build it with the coding agent. If it has a server or a build step, run it on a free local port under the base path /apps/<folder> (set in the framework\'s own config), write a clawbox.json at the root naming the app, that port and the command that starts the server ("start") so the box can start it, and serve it at /apps/<folder>/. Verify it in the browser, put it on my desktop and give it an icon.',
    );
  });

  it("names no starter: the assistant picks the one that fits, and still scaffolds", () => {
    const text = buildNewAppPrompt({ name: "x", description: "y" });
    expect(text).not.toMatch(/next\.?js|react|vite|bun|html|template/iu);
    expect(text).toContain("Pick the starter that fits this description");
    expect(text).toMatch(/scaffold it in a new git folder/u);
  });

  it("asks for a folder under the project folder, never a code project, and ends the description once", () => {
    const text = buildNewAppPrompt({ name: "  Notes ", description: "Keep short notes.  " });
    expect(text).toContain('called "Notes": Keep short notes.\n');
    expect(text).not.toContain("notes..");
    // NOT a code project: those live at data/code-projects/<id>, inside
    // ClawBox's own checkout — so `git` there resolves to the PRODUCT's
    // repository, and the project page showed ClawBox's branch, its commit
    // count and its remote as if they belonged to the new app.
    expect(text).toContain("new git folder under my project folder");
    // The negative half of the name, asserted as such: the only code project
    // the prompt may mention is the one it tells the assistant NOT to make —
    // `code_project_init` or "as a code project" would be a regression.
    expect(text).not.toContain("data/code-projects");
    expect(text.replace(/not as a code project/gu, "")).not.toMatch(/code[ _-]project/iu);
  });

  it("is a different prompt from a fix-error one — it asks for a build, not an investigation", () => {
    const fix = buildFixErrorPrompt({ source: "Files", message: "EACCES" });
    const build = buildNewAppPrompt({ name: "x", description: "y" });
    expect(fix).toContain("logs_tail");
    expect(build).not.toContain("logs_tail");
    expect(build).toContain("coding agent");
  });
});

describe("buildHarnessTestPrompt", () => {
  // What "Test in the chat" (Settings) and "Try it in the chat" (the wizard)
  // hand to the chat since 2026-10-30, in place of posting to the run route.
  it("asks for one run of the canned task in the bare-named scratch folder", () => {
    const text = buildHarnessTestPrompt();
    expect(text).toContain(`"${HARNESS_TEST_PROJECT}"`);
    expect(text).toContain(HARNESS_TEST_TASK);
    expect(text).toContain("coding_agent_run");
    expect(text).toMatch(/exactly one coding run/);
    // Bare, never a path: the resolver reads a bare name as "inside the
    // default project folder".
    expect(text).not.toContain(`/${HARNESS_TEST_PROJECT}`);
  });

  it("names itself a smoke test, so the brief does not inflate it", () => {
    expect(buildHarnessTestPrompt()).toContain("smoke test");
    expect(HARNESS_TEST_PROJECT).toBe("harness-test");
  });

  it("is English addressed to the assistant, and the same every time", () => {
    expect(buildHarnessTestPrompt()).toBe(buildHarnessTestPrompt());
    expect(buildHarnessTestPrompt().startsWith("Run the coding agent's harness self-test")).toBe(true);
  });
});

describe("the standalone Settings handoff", () => {
  it("hands the section over both ways without opening an app", () => {
    // The standalone page is already rendering Settings; the only thing it
    // has to say is which section. An open-app event there has no listener,
    // so the helper must not send one.
    const sections: string[] = [];
    const apps: string[] = [];
    const onSection = (e: Event) => sections.push((e as CustomEvent<{ section: string }>).detail.section);
    const onApp = () => apps.push("opened");
    window.addEventListener(OPEN_SETTINGS_SECTION_EVENT, onSection);
    window.addEventListener(OPEN_APP_EVENT, onApp);
    try {
      handoffSettingsSection("codingAgent");
      expect(sections).toEqual(["codingAgent"]);
      expect(apps).toEqual([]);
      expect((window as Window & { __clawboxPendingSettingsSection?: string }).__clawboxPendingSettingsSection).toBe("codingAgent");
    } finally {
      window.removeEventListener(OPEN_SETTINGS_SECTION_EVENT, onSection);
      window.removeEventListener(OPEN_APP_EVENT, onApp);
      delete (window as Window & { __clawboxPendingSettingsSection?: string }).__clawboxPendingSettingsSection;
    }
  });

  it("hands a focus over beside the section, and a plain link clears one left behind", () => {
    type PendingWindow = Window & { __clawboxPendingSettingsSection?: string; __clawboxPendingSettingsFocus?: string };
    const details: unknown[] = [];
    const onSection = (e: Event) => details.push((e as CustomEvent).detail);
    window.addEventListener(OPEN_SETTINGS_SECTION_EVENT, onSection);
    try {
      handoffSettingsSection("ai", "anthropicAccounts");
      expect((window as PendingWindow).__clawboxPendingSettingsFocus).toBe("anthropicAccounts");
      // A focus no Settings ever took must not ride on the NEXT link's cold open.
      handoffSettingsSection("system");
      expect((window as PendingWindow).__clawboxPendingSettingsFocus).toBeUndefined();
      // The plain link's event is exactly what it always was.
      expect(details).toEqual([{ section: "ai", focus: "anthropicAccounts" }, { section: "system" }]);
    } finally {
      window.removeEventListener(OPEN_SETTINGS_SECTION_EVENT, onSection);
      delete (window as PendingWindow).__clawboxPendingSettingsSection;
      delete (window as PendingWindow).__clawboxPendingSettingsFocus;
    }
  });

  it("knows the /app/<id> page from the desktop, and spells the Settings address once", () => {
    expect(onStandaloneAppPage()).toBe(false);
    window.history.pushState({}, "", "/app/coding");
    try {
      expect(onStandaloneAppPage()).toBe(true);
    } finally {
      window.history.pushState({}, "", "/");
    }
    expect(standaloneSettingsHref("codingAgent")).toBe("/app/settings?section=codingAgent");
    // The query is URL-encoded, so a section id can never break the address.
    expect(standaloneSettingsHref("a b&c")).toBe("/app/settings?section=a%20b%26c");
  });
});

describe("the coding agent changed signal", () => {
  it("reaches a subscriber until it unsubscribes, and carries no data", () => {
    const seen: Event[] = [];
    const off = onCodingAgentChanged(() => { seen.push(new Event(CODING_AGENT_CHANGED_EVENT)); });
    notifyCodingAgentChanged();
    expect(seen).toHaveLength(1);
    off();
    notifyCodingAgentChanged();
    expect(seen).toHaveLength(1);
    expect(CODING_AGENT_CHANGED_EVENT).toBe("clawbox:coding-agent-changed");
  });
});

describe("the memory shard changed signal", () => {
  it("is its own event, so a memory switch does not reload the coding agent", () => {
    // Two features, two signals: the Coding Agent app reloads its runs, its
    // projects and its GitHub state on its own event, and none of that has
    // anything to do with the memory index being switched off.
    const shard: string[] = [];
    const agent: string[] = [];
    const offShard = onMemoryShardChanged(() => { shard.push("shard"); });
    const offAgent = onCodingAgentChanged(() => { agent.push("agent"); });

    notifyMemoryShardChanged();
    expect(shard).toHaveLength(1);
    expect(agent).toHaveLength(0);

    offShard();
    notifyMemoryShardChanged();
    expect(shard).toHaveLength(1);
    offAgent();
    expect(MEMORY_SHARD_CHANGED_EVENT).toBe("clawbox:memory-shard-changed");
  });
});

describe("buildTeamProjectPrompt", () => {
  const base = { name: "shop", directory: "/home/clawbox/Projects/shop", kind: "folder" as const, folder: "shop" };

  it("asks for a coding TEAM on the project, naming the folder for coding_team_run, and reads as one sentence", () => {
    const text = buildTeamProjectPrompt({ ...base, instructions: "Add invoices with PDF export." });
    expect(text).toContain("coding TEAM");
    expect(text).toContain('directory "/home/clawbox/Projects/shop"');
    expect(text).toContain("coding_team_run");
    expect(text).toContain("coding_team_status");
    expect(text).toContain(": Add invoices with PDF export.\n");
    expect(text).not.toContain("export..");
    expect(text).not.toContain("code_project_build");
  });

  it("names a code project by its id and asks for the rebuild afterwards", () => {
    const text = buildTeamProjectPrompt({ ...base, kind: "codeProject", directory: "/home/clawbox/clawbox/data/code-projects/shop", instructions: "Add a dark mode" });
    expect(text).toContain('project_id "shop"');
    expect(text).toContain("code_project_build");
  });

  it("keeps a goal that is nothing but periods rather than sending an empty request", () => {
    const text = buildTeamProjectPrompt({ ...base, instructions: "..." });
    expect(text).toContain(": ....");
    expect(text).not.toContain(": .\n");
  });
});

describe("dispatchOpenApp", () => {
  it("carries only what was asked: the app, a maximize, a window of its own, and strings for its record", () => {
    const seen: OpenAppDetail[] = [];
    const handler = (e: Event) => seen.push((e as CustomEvent<OpenAppDetail>).detail);
    window.addEventListener(OPEN_APP_EVENT, handler);
    try {
      dispatchOpenApp("files");
      dispatchOpenApp("files", { forceNew: true, meta: { path: "Projects/site" } });
      dispatchOpenApp("coding", { maximize: true });
    } finally {
      window.removeEventListener(OPEN_APP_EVENT, handler);
    }
    expect(seen).toEqual([
      { appId: "files" },
      { appId: "files", forceNew: true, meta: { path: "Projects/site" } },
      { appId: "coding", maximize: true },
    ]);
  });
});

/**
 * The Create card's two toggles (2026-10-30), as the three builders take them:
 * `team` sends the build to a coding team, `ultracode` ends the prompt with
 * the one sentence that names the real `effort` parameter of the tool the
 * prompt asks for. Off, every prompt reads exactly as before.
 */
describe("the prompt builders' toggles", () => {
  const project = { name: "shop", directory: "/home/clawbox/Projects/shop", kind: "folder" as const, folder: "shop", instructions: "Add invoices." };

  it("say nothing about a team or ultracode when both are off", () => {
    for (const text of [
      buildNewAppPrompt({ name: "x", description: "y" }),
      buildNewAppPrompt({ name: "x", description: "y" }, {}),
      buildResumeProjectPrompt({ ...project, latestRun: null }),
      buildTeamProjectPrompt(project),
    ]) {
      expect(text).not.toMatch(/ultracode/i);
      expect(text).not.toContain("highest effort");
    }
    expect(buildNewAppPrompt({ name: "x", description: "y" })).not.toContain("coding_team_run");
    expect(buildNewAppPrompt({ name: "x", description: "y" }, { team: false, ultracode: false }))
      .toBe(buildNewAppPrompt({ name: "x", description: "y" }));
  });

  it("send a NEW app's build to a coding team in the scaffolded folder, with the description as the goal", () => {
    const text = buildNewAppPrompt({ name: "Shop", description: "An invoice generator" }, { team: true });
    // The scaffold sentence stays whole; the team line follows it.
    expect(text.split("\n")[1]).toBe(buildNewAppPrompt({ name: "Shop", description: "An invoice generator" }).split("\n")[1]);
    expect(text).toContain("coding TEAM");
    expect(text).toContain("coding_team_run");
    expect(text).toContain("the description above as the goal");
    expect(text).toContain("do not start single runs for the parts yourself");
    // Still never a code project (the no-team rule, kept with the team on).
    expect(text).not.toContain("data/code-projects");
  });

  it("end with the ultracode sentence naming the tool each prompt asks for, and only then", () => {
    const run = ultracodeSentence("coding_agent_run");
    const team = ultracodeSentence("coding_team_run");
    expect(run).toContain('effort "ultracode"');
    expect(run).toContain("the highest effort on this one");
    expect(run).toContain("coding_agent_run");
    expect(team).toContain("coding_team_run");
    expect(buildNewAppPrompt({ name: "x", description: "y" }, { ultracode: true }).endsWith(`\n${run}`)).toBe(true);
    expect(buildNewAppPrompt({ name: "x", description: "y" }, { team: true, ultracode: true }).endsWith(`\n${team}`)).toBe(true);
    expect(buildResumeProjectPrompt({ ...project, latestRun: null }, { ultracode: true }).endsWith(`\n${run}`)).toBe(true);
    // A code project's resume keeps its rebuild line BEFORE the effort sentence: the sentence is always last.
    const code = buildResumeProjectPrompt({ ...project, kind: "codeProject", latestRun: null }, { ultracode: true });
    expect(code.endsWith(`\n${run}`)).toBe(true);
    expect(code).toContain("code_project_build");
    expect(buildTeamProjectPrompt(project, { ultracode: true }).endsWith(`\n${team}`)).toBe(true);
    expect(buildTeamProjectPrompt({ ...project, kind: "codeProject" }, { ultracode: true }).endsWith(`\n${team}`)).toBe(true);
    // Once, not per line.
    expect(buildTeamProjectPrompt(project, { ultracode: true }).split("ultracode").length).toBe(2);
  });
});
