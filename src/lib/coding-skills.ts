/**
 * Coding Agent skills (TASK-3465), an experiment: the skills this build ships
 * for coding runs (config/coding-skills/<id>/) and the switches over them.
 * Pure — the settings page and the runner read the same list; what a run is
 * actually given is made in coding-run-skills.ts.
 */

/**
 * The box preference (`pref:ui_coding_skills`) that switches the experiment on
 * — Settings → System update → Advanced options. Off until it is `true`.
 */
export const CODING_SKILLS_FLAG_PREF = "ui_coding_skills";

/** Fired on `window`, with the new value as `detail`, after that switch is saved. */
export const CODING_SKILLS_FLAG_EVENT = "clawbox:coding-skills-flag";

/** The bundled skills by folder name, each with the keys of its name and its one line. */
export const CODING_SKILL_KEYS: Readonly<Record<string, { name: string; about: string }>> = {
  "verification-before-completion": {
    name: "codingAgent.skills.verificationBeforeCompletion.name",
    about: "codingAgent.skills.verificationBeforeCompletion.about",
  },
  "frontend-design": {
    name: "codingAgent.skills.frontendDesign.name",
    about: "codingAgent.skills.frontendDesign.about",
  },
  "webapp-testing": {
    name: "codingAgent.skills.webappTesting.name",
    about: "codingAgent.skills.webappTesting.about",
  },
  "mcp-builder": {
    name: "codingAgent.skills.mcpBuilder.name",
    about: "codingAgent.skills.mcpBuilder.about",
  },
  "web-artifacts-builder": {
    name: "codingAgent.skills.webArtifactsBuilder.name",
    about: "codingAgent.skills.webArtifactsBuilder.about",
  },
  "skill-creator": {
    name: "codingAgent.skills.skillCreator.name",
    about: "codingAgent.skills.skillCreator.about",
  },
  "theme-factory": {
    name: "codingAgent.skills.themeFactory.name",
    about: "codingAgent.skills.themeFactory.about",
  },
  "systematic-debugging": {
    name: "codingAgent.skills.systematicDebugging.name",
    about: "codingAgent.skills.systematicDebugging.about",
  },
  "test-driven-development": {
    name: "codingAgent.skills.testDrivenDevelopment.name",
    about: "codingAgent.skills.testDrivenDevelopment.about",
  },
  "writing-plans": {
    name: "codingAgent.skills.writingPlans.name",
    about: "codingAgent.skills.writingPlans.about",
  },
  "requesting-code-review": {
    name: "codingAgent.skills.requestingCodeReview.name",
    about: "codingAgent.skills.requestingCodeReview.about",
  },
};

export const CODING_SKILLS: readonly string[] = Object.keys(CODING_SKILL_KEYS);

/** The switched-on skills in a stored value: bundled ones only, in the list's order. */
export function enabledCodingSkillsFrom(raw: unknown): string[] {
  return Array.isArray(raw) ? CODING_SKILLS.filter((id) => raw.includes(id)) : [];
}

export const CODING_SKILLS_REFUSAL = "Skills must name bundled skills, each true or false.";

/** A change to the switches: bundled skills by id, each true or false. */
export function isCodingSkillsPatch(raw: unknown): raw is Record<string, boolean> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    && Object.entries(raw).every(([id, on]) => CODING_SKILLS.includes(id) && typeof on === "boolean");
}
