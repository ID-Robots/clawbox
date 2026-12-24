import type { Project } from "@/components/coding/model";
import type { AgentStatus, CodingProviderId } from "@/components/coding/settings-types";
import type { FinishStepPlan } from "@/lib/coding-finish-steps";
import { applyRoleModelsPatch, MODEL_ROLES, relativeModelCost, resolveRoleRun, roleModelsView, type RoleModels } from "@/lib/coding-role-models";
import { notifyCodingAgentChanged } from "@/lib/ui-events";
import { json, wait, type AppAsk } from "./app-boxes";
import { FOLDER, HOME, type Say } from "./coding-records";

/** The Coding Agent's settings and accounts on the pretend box: what is switched, signed in or added stays so. */

const HOUR = 60 * 60_000, DAY = 24 * HOUR, MB = 1024 * 1024;
/** A sign-in waits this long for the owner who is not there, then goes through. */
const SIGNS_IN = 9_000;
interface Asked { method: string; path: string; url: URL; body: Record<string, unknown> }
interface Around { say: Say; mayNot: boolean; projects: () => Project[]; running: () => number; counts: () => { live: number; older: number }; forget: () => void }

export function codingAccounts({ state, person, harness }: AppAsk, { say, mayNot, projects, running, counts, forget }: Around) {
  const fresh = state === "new", attention = state === "attention";
  const start = () => ({
    settings: {
      setupComplete: !fresh, enabled: !fresh, defaultDirectory: fresh ? null : FOLDER, gitAuthorName: fresh ? null : say("Garden owner", "Собственик на градината"), gitAuthorEmail: fresh ? null : "owner@example.com", effort: "high", provider: "clawbox-ai", providers: ["clawbox-ai"],
      subagents: true, reviewPass: true, acceptanceChecks: true, acceptanceMinFiles: 3, finishSteps: true, autoPr: true, prBodyIncludesTask: "summary", autoMerge: false, maxParallelRuns: 2, historyRetention: "standard", teamDynamic: true, teamsAtOnce: 1, teamsPerProject: "single", generateMedia: true, realBrowser: true,
    } as Record<string, unknown>,
    roles: {} as RoleModels,
    github: !fresh, githubCode: 0,
    anthropic: { hasKey: false, hasLogin: false },
    openai: { hasKey: false, hasLogin: false, login: null as null | { id: string; at: number } },
    rules: fresh ? [] as string[] : ["Bash(npm run *)"],
    secrets: fresh ? [] as Record<string, unknown>[] : [
      { name: "WEATHER_KEY", scope: "garden-planner", createdAt: Date.now() - 40 * DAY, updatedAt: Date.now() - 40 * DAY, inject: true, readable: true },
      ...(attention ? [{ name: "SHOP_TOKEN", scope: "@box", createdAt: Date.now() - 95 * DAY, updatedAt: Date.now() - 95 * DAY, inject: true, readable: true, expiresAt: new Date(Date.now() - 2 * DAY).toISOString(), expired: true }] : []),
    ],
    inject: true,
    janitor: { enabled: true, retentionDays: 14 },
    lastPass: fresh ? null : { at: Date.now() - 9 * HOUR, removed: 2, trashed: 0, pruned: 1, failed: 0, kept: 3, freedBytes: 214 * MB } as Record<string, number> | null,
    leftovers: fresh ? [] as Record<string, unknown>[] : [
      { path: `${FOLDER}/garden-planner/.clawbox/worktrees/run-old10003`, kind: "worktree", branch: "clawbox/run-old10003", action: "remove", reason: "merged", idleDays: 21 },
      { path: `${FOLDER}/garden-planner copy`, kind: "copy", branch: null, action: "trash", reason: "pushed", idleDays: 48 },
      { path: `${FOLDER}/garden-planner/.clawbox/worktrees/run-watering`, kind: "worktree", branch: "clawbox/watering-diary", action: "keep", reason: "live_run", idleDays: 0 },
    ],
    tools: { "garden-planner": ["clawbox"] } as Record<string, string[]>,
    folders: {} as Record<string, { folder: string; base?: string }[]>,
    steps: {} as Record<string, FinishStepPlan[]>,
  });
  let has = start();

  const stepsOf = (project: string) => (has.steps[project] ??= [
    { id: "tests", name: "Tests", command: "npm test", phase: "test", source: "detected", tool: "npm", enabled: true, detectedCommand: "npm test" },
    { id: "lint", name: "Lint", command: "npx eslint .", phase: "test", source: "detected", tool: "eslint", enabled: true, detectedCommand: "npx eslint ." },
    { id: "git-identity", name: "Commit identity", command: "", phase: "test", source: "builtin", tool: null, enabled: true, detectedCommand: null },
  ] as FinishStepPlan[]);
  const signedIn = (id: string) => (id === "clawbox-ai" ? true : id === "anthropic" ? has.anthropic.hasKey || has.anthropic.hasLogin : id === "openai" ? has.openai.hasKey || has.openai.hasLogin : harness !== "hermes");
  const problem = (id: string) => (signedIn(id) ? [] : [say("No account is signed in there yet.", "Там още няма вписан акаунт.")]);

  function status(): AgentStatus {
    const s = has.settings, provider = String(s.provider) as CodingProviderId, providers: CodingProviderId[] = ["clawbox-ai", "anthropic", "openai"];
    const roleModelMap = Object.fromEntries(MODEL_ROLES.map((role) => {
      const run = resolveRoleRun(role, provider, null, s.effort as Parameters<typeof resolveRoleRun>[3], has.roles);
      return [role, { provider: run.provider, model: run.model, effort: run.effort, auto: run.auto, ready: signedIn(run.provider), problems: problem(run.provider), relativeCost: relativeModelCost(run.provider, run.model) }];
    }));
    return {
      ...s, provider, providers, connectedProviders: s.providers, planGate: { required: true, satisfied: true, plan: person === "trial" ? "trial" : "max", trial: person === "trial" }, ready: s.enabled === true && signedIn(provider),
      readiness: { ready: signedIn(provider), wrapperInstalled: true, claudeInstalled: true, clawaiConnected: true, anthropicConnected: signedIn("anthropic"), capabilityDropAvailable: true, harnessHealthy: true, problems: problem(provider), providers: providers.map((id) => ({ id, ready: signedIn(id), problems: problem(id) })) },
      running: running(), minMaxParallelRuns: 1, maxMaxParallelRuns: 4, minTeamsAtOnce: 1, maxTeamsAtOnce: 4, historyLiveKept: 30, suggestedDirectory: FOLDER, maxGitAuthorChars: 120, effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"], cloudAiLocked: false, localEngineModel: null, maxTaskChars: 20_000,
      roleModels: roleModelsView(has.roles), roleModelMap,
    } as unknown as AgentStatus;
  }
  const github = () => ({ installed: true, connected: has.github, login: has.github ? "example" : null, loginCommand: "gh auth login --web" });
  const anthropic = () => { const { hasKey, hasLogin } = has.anthropic, on = hasKey || hasLogin; return { connected: on, hasKey, hasLogin, source: hasLogin ? "login" : hasKey ? "key" : null, models: on ? ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"] : [], defaultModel: on ? "claude-sonnet-5-6" : null, verified: true }; };
  const openai = () => {
    const { hasKey, hasLogin, login } = has.openai, on = hasKey || hasLogin;
    return { connected: on, hasKey, hasLogin, source: hasLogin ? "chatgpt" : hasKey ? "key" : null, status: on ? "connected" : "disconnected", limitedUntil: null, codexInstalled: true, models: on ? ["gpt-5.6", "gpt-5.6-mini"] : [], defaultModel: on ? "gpt-5.6" : null, verified: true, login: login ? { id: login.id, status: "pending", verificationUrl: "https://example.com/device", userCode: "DEMO-4821", error: null, expiresAt: login.at + 15 * 60_000 } : null };
  };
  const secrets = () => ({ secrets: has.secrets, max: 50, maxValueChars: 8_000, injectSecrets: has.inject });
  const rules = () => ({ allowRules: has.rules, maxAllowRules: 32, sharedInputsDir: `${HOME}/clawbox/data/coding-agent-inputs` });
  const tools = (project: string) => ({
    selected: has.tools[project] ?? [], unreadable: [],
    options: [{ id: "clawbox", kind: "clawbox", usable: true }, { id: "weather", kind: "harness", harness, transport: "http", usable: true }, { id: "calendar", kind: "harness", harness, transport: "stdio", usable: true }, { id: "old-notes", kind: "harness", harness, transport: "sse", usable: false, reason: "It answers on an address a run cannot reach.", reasonCode: "transport" }],
  });
  const janitor = (plan: boolean) => ({ settings: has.janitor, limits: { minRetentionDays: 1, maxRetentionDays: 90, defaultRetentionDays: 14, maxRemovalsPerPass: 20 }, lastPass: has.lastPass, nextPassAt: null, running: false, log: [], ...(plan ? { plan: { projectFolder: FOLDER, entries: has.leftovers } } : {}) });
  const refuse = (error: string, code: string, how = 400) => json({ error, kind: "invalid", code }, how);
  const ownersOnly = () => json({ error: "Only the owner can change this.", kind: "owner_only", code: "owner_only" }, 403);

  const answers = async ({ method, path, url, body }: Asked): Promise<Response | null> => {
    const q = url.searchParams, reads = method === "GET";
    if (path === "status") return json(status());
    if (path === "git" && reads && q.size === 0) return json(github());
    const owners = ["enable", "github-login", "claude-install", "secrets", "secrets/import", "permissions", "anthropic", "openai", "mcp-servers", "project-folders", "settings", "janitor", "history"];
    if (mayNot && owners.includes(path)) return ownersOnly();
    switch (path) {
      case "enable": {
        const { roleModels, clearHarnessFault, ...rest } = body;
        void clearHarnessFault;
        if (roleModels) { const next = applyRoleModelsPatch(has.roles, roleModels); if (!next.ok) return refuse(next.error, "role_models"); has.roles = next.value; }
        if (typeof rest.gitAuthorEmail === "string" && rest.gitAuthorEmail && !/^\S+@\S+\.\S+$/.test(rest.gitAuthorEmail)) return refuse(say("That is not an e-mail address.", "Това не е имейл адрес."), "email");
        if (Array.isArray(rest.providers)) has.roles = Object.fromEntries(Object.entries(has.roles).filter(([, role]) => !role.provider || (rest.providers as string[]).includes(role.provider)));
        has.settings = { ...has.settings, ...rest };
        return json(status());
      }
      case "claude-install": return json(status());
      case "github-login": {
        if (body.action === "start") { has.githubCode = Date.now(); return json({ userCode: "DEMO-7306", verificationUri: "https://github.com/login/device", interval: 3 }); }
        if (body.action === "cancel") { has.githubCode = 0; return json({ ok: true }); }
        if (!has.githubCode) return json({ status: "failed", detail: say("The sign-in was stopped.", "Вписването е спряно.") });
        if (Date.now() - has.githubCode < SIGNS_IN) return json({ status: "pending", interval: 3 });
        has.githubCode = 0; has.github = true;
        return json({ status: "connected" });
      }
      case "git": {
        if (method === "DELETE") { if (mayNot) return ownersOnly(); has.github = false; return json(github()); }
        return !reads && !has.github ? json({ error: say("No GitHub account is signed in.", "Няма вписан акаунт в GitHub."), kind: "not_connected" }, 503) : null;
      }
      case "anthropic": {
        if (method === "POST") { if (!/^\S{8,}$/.test(String(body.apiKey ?? ""))) return refuse(say("That is too short to be a key.", "Твърде късо е за ключ."), "key"); await wait(700); has.anthropic.hasKey = true; }
        if (method === "DELETE") has.anthropic.hasKey = false;
        return json(anthropic());
      }
      case "openai": {
        if (method === "DELETE") { if (q.get("what") === "login") has.openai.hasLogin = false; else has.openai.hasKey = false; return json(openai()); }
        if (reads) return json(openai());
        if (body.action === "login-start") { has.openai.login = { id: `login-${Date.now()}`, at: Date.now() }; return json(openai()); }
        if (body.action === "login-cancel") { has.openai.login = null; return json(openai()); }
        if (body.action === "login-poll") { if (has.openai.login && Date.now() - has.openai.login.at > SIGNS_IN) { has.openai.login = null; has.openai.hasLogin = true; } return json(openai()); }
        if (!/^\S{8,}$/.test(String(body.apiKey ?? ""))) return refuse(say("That is too short to be a key.", "Твърде късо е за ключ."), "key");
        await wait(700);
        has.openai.hasKey = true;
        return json(openai());
      }
      case "permissions": {
        const rule = String(body.rule ?? q.get("rule") ?? "").trim();
        if (method === "POST") { if (!/^[A-Za-z_]+(\(.+\))?$/.test(rule)) return refuse(say("A rule names a tool and what it may do, like Bash(npm run *).", "Правилото казва инструмент и какво може, например Bash(npm run *)."), "rule"); if (!has.rules.includes(rule)) has.rules = [...has.rules, rule]; }
        if (method === "DELETE") has.rules = has.rules.filter((one) => one !== rule);
        return json(reads ? rules() : { ...status(), ...rules() });
      }
      case "secrets/import": {
        if (reads) return json({ names: [{ name: "CALENDAR_TOKEN", source: harness === "hermes" ? "Hermes" : "OpenClaw" }], sources: [harness === "hermes" ? "Hermes" : "OpenClaw"] });
        const row = { name: String(body.name), scope: String(body.scope), createdAt: Date.now(), updatedAt: Date.now(), inject: false, readable: true, ...(typeof body.expiresAt === "string" ? { expiresAt: body.expiresAt } : {}) };
        has.secrets = [...has.secrets.filter((one) => one.name !== row.name || one.scope !== row.scope), row];
        return json({ imported: { name: row.name, scope: row.scope }, ...secrets() });
      }
      case "secrets": {
        const name = String(body.name ?? q.get("name") ?? ""), scope = String(body.scope ?? q.get("scope") ?? "@box"), same = (one: Record<string, unknown>) => one.name === name && one.scope === scope;
        if (method === "DELETE") has.secrets = has.secrets.filter((one) => !same(one));
        else if (typeof body.injectSecrets === "boolean") has.inject = body.injectSecrets;
        else if (method === "POST" && body.value === undefined) has.secrets = has.secrets.map((one) => (same(one) ? { ...one, inject: body.inject } : one));
        else if (method === "POST") {
          if (!/^[A-Z][A-Z0-9_]*$/.test(name)) return refuse("The name takes capital letters, digits and _.", "bad_name");
          const was = has.secrets.find(same);
          has.secrets = [...has.secrets.filter((one) => !same(one)), { name, scope, createdAt: was?.createdAt ?? Date.now(), updatedAt: Date.now(), inject: body.inject !== false, readable: true }];
        }
        return json(secrets());
      }
      case "mcp-servers": {
        const project = String(body.project ?? q.get("project") ?? "");
        if (method === "POST") has.tools[project] = Array.isArray(body.servers) ? body.servers.map(String) : [];
        return json(tools(project));
      }
      case "project-folders": {
        const project = String(body.project ?? q.get("project") ?? ""), folder = String(body.folder ?? "");
        const now = has.folders[project] ?? [];
        if (method === "POST" && body.action !== "remove") { if (!projects().some((one) => one.folder === folder) && body.action !== "create") return refuse(say("That folder is not there.", "Тази папка я няма."), "not_found", 404); has.folders[project] = [...(now.length ? now : [{ folder: project }]), ...(now.some((one) => one.folder === folder) || !folder ? [] : [{ folder }])]; }
        if (method === "POST" && body.action === "remove") { const left = now.filter((one) => one.folder !== folder); has.folders[project] = left.length > 1 ? left : []; }
        return json({ project, folders: has.folders[project] ?? [] });
      }
      case "settings": {
        const wants = body.projectFinishSteps as { project: string; steps?: Record<string, { command?: string | null; off?: boolean; enabled?: boolean }>; custom?: { id?: string; name: string; command: string; off?: boolean }[] } | undefined;
        const project = wants?.project ?? q.get("project") ?? "";
        const view = () => ({ finishSteps: has.settings.finishSteps, projectFinishSteps: { project, steps: stepsOf(project), maxCustom: 8 } });
        if (reads) return json(view());
        for (const [id, change] of Object.entries(wants?.steps ?? {})) has.steps[project] = stepsOf(project).map((step) => (step.id === id ? { ...step, ...("command" in change ? { command: change.command ?? step.detectedCommand ?? step.command } : {}), ...(typeof change.off === "boolean" ? { enabled: !change.off } : {}), ...(typeof change.enabled === "boolean" ? { enabled: change.enabled } : {}) } : step));
        if (wants?.custom) has.steps[project] = [...stepsOf(project).filter((step) => step.source !== "custom"), ...wants.custom.map((step, i) => ({ id: step.id ?? `own-${Date.now()}-${i}`, name: step.name, command: step.command, phase: "test", source: "custom", tool: null, enabled: !step.off, detectedCommand: null }) as FinishStepPlan)];
        return json({ ok: true, settings: view() });
      }
      case "janitor": {
        if (reads) return json(janitor(q.get("plan") === "1"));
        if (body.action === "clean") {
          await wait(1_600);
          const go = has.leftovers.filter((one) => one.action !== "keep"), of = (what: string) => go.filter((one) => one.action === what).length;
          has.leftovers = has.leftovers.filter((one) => one.action === "keep");
          has.lastPass = { at: Date.now(), removed: of("remove"), trashed: of("trash"), pruned: of("prune"), failed: 0, kept: has.leftovers.length, freedBytes: go.length * 73 * MB };
          return json({ result: has.lastPass, lastPass: has.lastPass });
        }
        has.janitor = { ...has.janitor, ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}), ...(typeof body.retentionDays === "number" ? { retentionDays: body.retentionDays } : {}) };
        return json({ settings: has.janitor });
      }
      case "history": {
        const runs = counts(), each = runs.live + runs.older;
        return json({ mode: has.settings.historyRetention, liveKept: 30, counts: runs, usage: { runsFile: each * 41_000, olderRuns: runs.older * 38_000, evidence: each * 1.4 * MB, inputs: 3 * MB, streams: each * 0.3 * MB, transcripts: each * 0.9 * MB, total: each * 2.7 * MB + 3 * MB, truncated: false }, disk: { freeBytes: attention ? 3.1 * 1024 * MB : 41 * 1024 * MB, totalBytes: 118 * 1024 * MB, minFreeBytes: 5 * 1024 * MB, low: attention }, transcripts: [{ file: `${HOME}/.claude/settings.json`, label: "Claude Code", days: has.settings.historyRetention === "everything" ? null : 30, kept: has.settings.historyRetention === "everything", readable: true }] });
      }
    }
    return null;
  };
  return Object.assign(answers, {
    directory: () => has.settings.defaultDirectory as string | null,
    reset: () => { has = { ...start(), github: false, rules: [], secrets: [] }; has.settings = { ...has.settings, setupComplete: false, enabled: false }; forget(); notifyCodingAgentChanged(); },
  });
}
