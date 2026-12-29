"use client";

import { MAX_ACCEPTANCE_MIN_FILES, MIN_ACCEPTANCE_MIN_FILES } from "@/lib/coding-acceptance";
import { codingModelName } from "@/lib/coding-model-names";
import type { PrBodyTaskMode } from "@/lib/coding-pr-body";
import { CODING_PROVIDER_NAME_KEY, defaultModelForProvider } from "@/lib/coding-provider";
import { MODEL_ROLES, ROLE_AUTO, ROLE_DEFAULTS, ROLE_MODEL_TIERS, roleModelOptions, type ModelRole } from "@/lib/coding-role-models";
import { CODING_SKILL_KEYS } from "@/lib/coding-skills";
import { useT } from "@/lib/i18n";
import { useCodingSkillsFlag } from "@/lib/use-box-switcher";
import { Button, Buttons, Field, Fold, Note, Pad, Row, Section, Segments, Select } from "../../kit";
import type { CodingProviderId, Effort } from "../settings-types";
import type { SettingsState } from "../use-settings";
import { OnOff, Pick, range, Refused, useRefusedFold } from "./parts";

/** What is changed often: what a task thinks with and how hard, how many go at once, and what happens to a result. */
export function Common({ s }: { s: SettingsState }) {
  const { t } = useT();
  const { status, connectedProviders } = s;
  if (!status) return null;
  // The account decides the model of a task on its own (src/lib/coding-provider.ts); a role of a team can have one of its own.
  const model = (id: CodingProviderId) => { const own = id === "local" ? status.localEngineModel : defaultModelForProvider(id); return own ? codingModelName(own) : t("codingAgent.app.modelOfPlan"); };
  const many = range(status.minMaxParallelRuns ?? 1, status.maxMaxParallelRuns ?? 4);
  return (
    <Section title={t("codingAgent.app.common")} testId="coding-agent-settings-common">
      {status.provider && (
        <Pick
          s={s} id="coding-agent-model" name="model" label={t("codingAgent.app.model")} help={t("codingAgent.app.modelAbout")} value={status.provider}
          options={(connectedProviders.includes(status.provider) ? connectedProviders : [status.provider, ...connectedProviders]).map((id) => ({ id, label: `${model(id)} · ${t(CODING_PROVIDER_NAME_KEY[id])}` }))}
          patch={(provider) => ({ provider })} failed={t("codingAgent.providerFailed")}
        />
      )}
      {status.effortLevels?.length > 0 && (
        <Pick
          s={s} id="coding-agent-effort" name="effort" label={t("codingAgent.effortLabel")} help={t("codingAgent.app.effortAbout")} value={status.effort}
          options={status.effortLevels.map((level) => ({ id: level, label: t(`codingAgent.effort.${level}`) }))} patch={(effort) => ({ effort })} failed={t("codingAgent.effortFailed")}
        />
      )}
      {/* A server that does not answer a field has no such feature, and nothing is drawn. */}
      {typeof status.maxParallelRuns === "number" && (many.length > 4 ? (
        // A bigger host offers up to sixteen: a row of buttons that long does not fit a phone.
        <Pick
          s={s} id="coding-agent-max-parallel-runs" name="maxParallelRuns" label={t("codingAgent.maxParallelRunsLabel")} help={t("codingAgent.maxParallelRunsHint")} value={String(status.maxParallelRuns)}
          options={many} patch={(n) => ({ maxParallelRuns: Number(n) })} failed={t("codingAgent.maxParallelRunsFailed")}
        />
      ) : (
        <Row label={t("codingAgent.maxParallelRunsLabel")} help={t("codingAgent.maxParallelRunsHint")} wrap testId="coding-agent-max-parallel-runs">
          <Segments
            label={t("codingAgent.maxParallelRunsLabel")} value={String(status.maxParallelRuns)} options={many.map((one) => ({ ...one, testId: `coding-agent-max-parallel-runs-${one.id}` }))} disabled={s.saving}
            onPick={(n) => { if (n !== String(status.maxParallelRuns)) void s.saveSetting({ maxParallelRuns: Number(n) }, "maxParallelRuns", t("codingAgent.maxParallelRunsFailed")); }}
          />
        </Row>
      ))}
      <OnOff s={s} id="coding-agent-review-pass" name="review" label={t("codingAgent.reviewPassLabel")} help={t("codingAgent.reviewPassHint")} on={status.reviewPass} patch={(on) => ({ reviewPass: on })} failed={t("codingAgent.reviewPassFailed")} />
      <OnOff s={s} id="coding-agent-auto-pr" name="autoPr" label={t("codingAgent.autoPrLabel")} help={t("codingAgent.autoPrHint")} on={status.autoPr ?? false} patch={(on) => ({ autoPr: on })} failed={t("codingAgent.autoPrFailed")} />
      <Refused s={s} place="common" />
    </Section>
  );
}

/** How one task is done: what it checks its work with, and what it may make. */
export function HowItWorks({ s }: { s: SettingsState }) {
  const { t } = useT();
  const fold = useRefusedFold(s, "how");
  const { status } = s;
  if (!status) return null;
  return (
    <Fold {...fold} icon="tune" title={t("codingAgent.app.howItWorks")} about={t("codingAgent.app.howItWorksAbout")} buttonTestId="coding-agent-settings-how">
      {/* ON unless the owner says otherwise: a server that predates the field is a box that IS driving the screen. Off is not a loss of
          browsing: an invisible Chromium is used instead. */}
      <OnOff s={s} id="coding-agent-real-browser" name="realBrowser" label={t("codingAgent.realBrowserLabel")} help={t("codingAgent.realBrowserHint")} on={status.realBrowser ?? true} patch={(on) => ({ realBrowser: on })} failed={t("codingAgent.realBrowserFailed")} />
      {typeof status.finishSteps === "boolean" && (
        <OnOff s={s} id="coding-agent-finish-steps" name="finishSteps" label={t("codingAgent.finishStepsLabel")} help={t("codingAgent.finishStepsHint")} on={status.finishSteps} patch={(on) => ({ finishSteps: on })} failed={t("codingAgent.finishStepsFailed")} />
      )}
      {typeof status.acceptanceChecks === "boolean" && (
        <OnOff s={s} id="coding-agent-acceptance-checks" name="acceptance" label={t("codingAgent.acceptanceChecksLabel")} help={t("codingAgent.acceptanceChecksHint")} on={status.acceptanceChecks} patch={(on) => ({ acceptanceChecks: on })} failed={t("codingAgent.acceptanceChecksFailed")} />
      )}
      {status.acceptanceChecks && typeof status.acceptanceMinFiles === "number" && <MinFiles s={s} now={status.acceptanceMinFiles} />}
      {/* About what a task may SPEND, and on unless the owner says otherwise: it also draws the project's own icon. */}
      <OnOff
        s={s} id="coding-agent-gen-media" name="genMedia" label={t("codingAgent.genMediaLabel")} on={status.generateMedia ?? true} disabled={status.cloudAiLocked === true}
        help={status.cloudAiLocked ? <span className="co-warn" data-testid="coding-agent-gen-media-locked">{t("codingAgent.genMediaLocked")}</span> : t("codingAgent.genMediaHint")}
        patch={(on) => ({ generateMedia: on })} failed={t("codingAgent.genMediaFailed")}
      />
      <Refused s={s} place="how" />
    </Fold>
  );
}

/** The bundled skills a task may load (@/lib/coding-skills): an experiment, so nothing is drawn until its switch in System update → Advanced options is on. */
export function Skills({ s }: { s: SettingsState }) {
  const { t } = useT();
  const fold = useRefusedFold(s, "skills");
  const on = useCodingSkillsFlag(true);
  const skills = Object.entries(s.status?.skills ?? {}).filter(([id]) => CODING_SKILL_KEYS[id]);
  if (on !== true || skills.length === 0) return null;
  return (
    <Fold {...fold} icon="school" title={t("codingAgent.skills.title")} testId="coding-agent-skills" buttonTestId="coding-agent-settings-skills" keep>
      <Pad><p className="k-small">{t("codingAgent.skills.intro")}</p></Pad>
      {skills.map(([id, given]) => (
        <OnOff key={id} s={s} id={`coding-agent-skill-${id}`} name={`skills.${id}`} label={t(CODING_SKILL_KEYS[id].name)} help={t(CODING_SKILL_KEYS[id].about)} on={given} patch={(next) => ({ skills: { [id]: next } })} failed={t("codingAgent.skills.failed")} />
      ))}
      <Refused s={s} place="skills" />
    </Fold>
  );
}

/** From how many changed files on a task's own list of checks is run. Sent as typed: the box refuses a number out of range in words. */
function MinFiles({ s, now }: { s: SettingsState; now: number }) {
  const { t } = useT();
  const save = () => {
    const draft = s.minFilesDraft;
    if (draft === null || draft.trim() === String(now)) { s.setMinFilesDraft(null); return; }
    void s.saveSetting({ acceptanceMinFiles: Number(draft) }, "acceptanceMinFiles", t("codingAgent.acceptanceMinFilesFailed")).then((next) => { if (next) s.setMinFilesDraft(null); });
  };
  return (
    <Row label={t("codingAgent.acceptanceMinFilesLabel")} help={t("codingAgent.acceptanceMinFilesHint")} wrap>
      <div className="co-number">
        <Field
          quiet label={t("codingAgent.acceptanceMinFilesLabel")} type="number" inputMode="numeric" min={MIN_ACCEPTANCE_MIN_FILES} max={MAX_ACCEPTANCE_MIN_FILES} step={1}
          value={s.minFilesDraft ?? String(now)} disabled={s.saving} testId="coding-agent-acceptance-min-files"
          onChange={(e) => s.setMinFilesDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} onBlur={save}
        />
      </div>
    </Row>
  );
}

/** A Record over the mode type rather than an import of the list, so the redactor's code stays out of the browser bundle. */
const PR_BODY_TASK_LABEL_KEY: Record<PrBodyTaskMode, string> = {
  summary: "codingAgent.prBodyIncludesTaskSummary",
  "full-redacted": "codingAgent.prBodyIncludesTaskFullRedacted",
  none: "codingAgent.prBodyIncludesTaskNone",
};

/** What a pull request says, in whose name, and whether the box may merge it. Opening one by itself is among the common ones. */
export function PullRequests({ s }: { s: SettingsState }) {
  const { t } = useT();
  const fold = useRefusedFold(s, "pr");
  const { status } = s;
  if (!status) return null;
  const same = (s.authorNameDraft ?? "") === (status.gitAuthorName ?? "") && (s.authorEmailDraft ?? "") === (status.gitAuthorEmail ?? "");
  const enter = (e: React.KeyboardEvent) => { if (e.key === "Enter" && !same) void s.saveGitAuthor(); };
  return (
    <Fold {...fold} icon="merge" title={t("codingAgent.settingsGroupPullRequest")} about={t("codingAgent.app.pullRequestsAbout")} buttonTestId="coding-agent-settings-pr">
      {/* A consent, off until the owner says so. */}
      {typeof status.autoMerge === "boolean" && (
        <OnOff s={s} id="coding-agent-auto-merge" name="autoMerge" label={t("codingAgent.autoMergeLabel")} help={t("codingAgent.autoMergeHint")} on={status.autoMerge} patch={(on) => ({ autoMerge: on })} failed={t("codingAgent.autoMergeFailed")} />
      )}
      {typeof status.prBodyIncludesTask === "string" && (
        <Pick
          s={s} id="coding-agent-pr-body-task" name="prBodyIncludesTask" label={t("codingAgent.prBodyIncludesTaskLabel")} help={t("codingAgent.prBodyIncludesTaskHint")} value={status.prBodyIncludesTask}
          options={(Object.keys(PR_BODY_TASK_LABEL_KEY) as PrBodyTaskMode[]).map((id) => ({ id, label: t(PR_BODY_TASK_LABEL_KEY[id]) }))} patch={(prBodyIncludesTask) => ({ prBodyIncludesTask })} failed={t("codingAgent.prBodyIncludesTaskFailed")}
        />
      )}
      {/* Left blank, a project's own git name decides. Both halves are saved together: one without the other is not an identity. */}
      {typeof status.maxGitAuthorChars === "number" && (
        <Row stack label={t("codingAgent.commitAuthorTitle")} help={t("codingAgent.commitAuthorHint")} testId="coding-agent-commit-author">
          <div className="co-author">
            <Field label={t("codingAgent.commitAuthorNameLabel")} value={s.authorNameDraft ?? ""} onChange={(e) => s.setAuthorNameDraft(e.target.value)} onKeyDown={enter} placeholder={t("codingAgent.commitAuthorNamePlaceholder")} maxLength={status.maxGitAuthorChars} spellCheck={false} testId="coding-agent-author-name" />
            <Field label={t("codingAgent.commitAuthorEmailLabel")} type="email" value={s.authorEmailDraft ?? ""} onChange={(e) => s.setAuthorEmailDraft(e.target.value)} onKeyDown={enter} placeholder={t("codingAgent.commitAuthorEmailPlaceholder")} maxLength={status.maxGitAuthorChars} spellCheck={false} autoComplete="off" testId="coding-agent-author-email" />
            <Buttons><Button busy={s.busy === "gitAuthor"} disabled={s.saving || same} onClick={() => void s.saveGitAuthor()} testId="coding-agent-author-save">{t("codingAgent.commitAuthorSave")}</Button></Buttons>
          </div>
        </Row>
      )}
      <Refused s={s} place="pr" />
    </Fold>
  );
}

/** Teams: how many, whether their lead may change the plan, and what each role runs on. */
export function Teams({ s }: { s: SettingsState }) {
  const { t } = useT();
  const fold = useRefusedFold(s, "many");
  const { status } = s;
  if (!status) return null;
  return (
    <Fold {...fold} icon="groups" title={t("codingAgent.app.teams")} about={t("codingAgent.app.teamsAbout")} buttonTestId="coding-agent-settings-many">
      {typeof status.teamsAtOnce === "number" && (
        <Pick
          s={s} id="coding-agent-teams-at-once" name="teamsAtOnce" label={t("codingAgent.teamsAtOnceLabel")} help={t("codingAgent.teamsAtOnceHint")} value={String(status.teamsAtOnce)}
          options={range(status.minTeamsAtOnce ?? 1, status.maxTeamsAtOnce ?? 4)} patch={(n) => ({ teamsAtOnce: Number(n) })} failed={t("codingAgent.teamsAtOnceFailed")}
        />
      )}
      {status.teamsPerProject && (
        <Pick
          s={s} id="coding-agent-teams-per-project" name="teamsPerProject" label={t("codingAgent.teamsPerProjectLabel")} help={t("codingAgent.teamsPerProjectHint")} value={status.teamsPerProject}
          options={[{ id: "single", label: t("codingAgent.teamsPerProjectSingle") }, { id: "multi", label: t("codingAgent.teamsPerProjectMulti") }]} patch={(teamsPerProject) => ({ teamsPerProject })} failed={t("codingAgent.teamsPerProjectFailed")}
        />
      )}
      {/* Off by default: each look is a paid turn, and the plan the owner saw then moves under a team at work. */}
      <OnOff s={s} id="coding-agent-team-dynamic" name="teamDynamic" label={t("codingAgent.teamDynamicLabel")} help={t("codingAgent.teamDynamicHint")} on={status.teamDynamic ?? false} patch={(on) => ({ teamDynamic: on })} failed={t("codingAgent.teamDynamicFailed")} />
      {status.roleModels && <Roles s={s} />}
      <Refused s={s} place="many" />
    </Fold>
  );
}

/** What each role DOES, beside its name. */
const ROLE_JOB_KEY: Record<ModelRole, string> = {
  planner: "codingAgent.roleModelsRoleJob.planner",
  worker: "codingAgent.roleModelsRoleJob.worker",
  reviewer: "codingAgent.roleModelsRoleJob.reviewer",
};

/**
 * What each role of a team runs on: the account that pays, the model there, and the effort. "Default" stores nothing. No price beside any
 * of them (the owner's ruling, 2026-10-28): the screen says what runs where.
 */
function Roles({ s }: { s: SettingsState }) {
  const { t } = useT();
  const { connectedProviders } = s;
  const status = s.status!;
  const providerName = (id: CodingProviderId) => t(CODING_PROVIDER_NAME_KEY[id]);
  const unready = s.providerVerdicts.filter((v) => !v.ready && connectedProviders.includes(v.id));
  // Where a role runs (TASK-3655): drawn while Remote machines are on, once the box has a machine or a role already points away from it.
  const placement = status.machinesEnabled === true ? status.rolePlacement : undefined;
  const placed = placement && ((s.machineNames?.length ?? 0) > 0 || placement.worker !== "local" || placement.reviewer !== "local") ? placement : null;
  const save = (role: ModelRole, half: Record<string, string>) => void s.saveSetting({ roleModels: { [role]: half } }, `roleModels.${role}`, t("codingAgent.roleModelsFailed"));
  return (
    <Row stack label={t("codingAgent.roleModelsLabel")} help={t("codingAgent.roleModelsHint")} testId="coding-agent-role-models">
      <div className="co-roles">
        {MODEL_ROLES.filter((role) => status.roleModels![role]).map((role) => {
          const current = status.roleModels![role]!;
          const defaults = ROLE_DEFAULTS[role];
          const roleName = t(`codingAgent.roleModels.${role}`);
          const levels = status.effortLevels.includes(current.effort as Effort) || current.effort === ROLE_AUTO ? status.effortLevels : [...status.effortLevels, current.effort as Effort];
          const pinned = current.provider && current.provider !== ROLE_AUTO ? current.provider : null;
          // A pinned account that is no longer connected (or that this build does not know) still reads back as itself, with the word,
          // rather than as a blank select.
          const strayProvider = pinned && !connectedProviders.includes(pinned) ? pinned : null;
          const offered = pinned ? roleModelOptions(pinned) : [];
          const strayModel = pinned && current.model !== ROLE_AUTO && !offered.includes(current.model) && !(ROLE_MODEL_TIERS as readonly string[]).includes(current.model) ? current.model : null;
          const resolved = status.roleModelMap?.[role];
          const where = placed && (role === "worker" || role === "reviewer") ? placed[role] : null;
          // A machine the list does not name: gone once the list is read, still unknown before (named plainly until then).
          const strayMachine = where && where !== "local" && where !== "auto" && !(s.machineNames ?? []).includes(where) ? where : null;
          return (
            <div key={role} data-testid={`coding-agent-role-${role}`}>
              <p data-testid={`coding-agent-role-${role}-label`}><strong>{roleName}</strong> <span className="k-help">{t(ROLE_JOB_KEY[role])}</span></p>
              <div className="co-role-picks">
                {/* A new account drops a model only the old one offered (the route does that on its own); a tier or Default rides along. */}
                <Select value={current.provider} disabled={s.saving} aria-label={t("codingAgent.roleProviderFor", { role: roleName })} testId={`coding-agent-role-${role}-provider`} onChange={(e) => save(role, { provider: e.target.value })}>
                  <option value={ROLE_AUTO}>{t("codingAgent.roleProvider.auto")}</option>
                  {connectedProviders.map((p) => <option key={p} value={p}>{providerName(p)}</option>)}
                  {strayProvider && <option value={strayProvider}>{t("codingAgent.roleProvider.notConnected", { provider: providerName(strayProvider) })}</option>}
                </Select>
                <Select value={current.model} disabled={s.saving} aria-label={t("codingAgent.roleModelFor", { role: roleName })} testId={`coding-agent-role-${role}-model`} onChange={(e) => save(role, { model: e.target.value })}>
                  {/* Which model the default is depends on the role and the account: the line under the row names it. */}
                  <option value={ROLE_AUTO}>{t("codingAgent.roleModel.autoForProvider")}</option>
                  {!pinned && ROLE_MODEL_TIERS.map((tier) => <option key={tier} value={tier}>{t(`codingAgent.roleModel.${tier}`)}</option>)}
                  {pinned && (ROLE_MODEL_TIERS as readonly string[]).includes(current.model) && <option value={current.model}>{t(`codingAgent.roleModel.${current.model}`)}</option>}
                  {offered.map((id) => <option key={id} value={id}>{codingModelName(id)}</option>)}
                  {strayModel && <option value={strayModel}>{codingModelName(strayModel)}</option>}
                </Select>
                <Select value={current.effort} disabled={s.saving} aria-label={t("codingAgent.roleEffortFor", { role: roleName })} testId={`coding-agent-role-${role}-effort`} onChange={(e) => save(role, { effort: e.target.value })}>
                  <option value={ROLE_AUTO}>{defaults.effortCap ? t("codingAgent.roleEffort.autoCapped", { level: t(`codingAgent.effort.${defaults.effortCap}`) }) : t("codingAgent.roleEffort.autoOwner")}</option>
                  {levels.map((level) => <option key={level} value={level}>{t(`codingAgent.effort.${level}`)}</option>)}
                </Select>
              </div>
              {where !== null && (
                <div className="co-from co-where">
                  <span className="k-help">{t("codingAgent.placement.label")}</span>
                  <Select
                    value={where} disabled={s.saving} aria-label={t("codingAgent.placement.for", { role: roleName })} testId={`coding-agent-role-${role}-placement`}
                    onChange={(e) => void s.saveSetting({ rolePlacement: { [role]: e.target.value } }, `rolePlacement.${role}`, t("codingAgent.placement.failed"))}
                  >
                    <option value="local">{t("codingAgent.placement.local")}</option>
                    <option value="auto">{t("codingAgent.placement.auto")}</option>
                    {(s.machineNames ?? []).map((name) => <option key={name} value={name}>{name}</option>)}
                    {strayMachine && <option value={strayMachine}>{s.machineNames ? t("codingAgent.placement.removed", { name: strayMachine }) : strayMachine}</option>}
                  </Select>
                </div>
              )}
              {placed && role === "planner" && <p className="k-help" data-testid="coding-agent-role-planner-placement">{t("codingAgent.placement.plannerStays")}</p>}
              {/* What the role starts on right now, so "Default" is never a mystery. */}
              {resolved && (
                <p className="k-help" data-testid={`coding-agent-role-${role}-about`}>
                  {t("codingAgent.roleModelNow", { model: resolved.model ? codingModelName(resolved.model) : t("codingAgent.roleModelPlanDecides"), provider: providerName(resolved.provider) })}
                </p>
              )}
              {resolved && !resolved.ready && <p className="co-warn k-small" data-testid={`coding-agent-role-${role}-unready`}>{t("codingAgent.roleModelCannotStart", { provider: providerName(resolved.provider) })}</p>}
            </div>
          );
        })}
        {/* Why a connected account cannot run right now, once for each account rather than once for each row. */}
        {unready.length > 0 && (
          <Note tone="warn" live={false} testId="coding-agent-role-providers-unready">
            {unready.map((v) => {
              const reason = [...s.sharedProblems, ...v.problems].join(" ");
              return <p key={v.id} data-testid={`coding-agent-role-provider-${v.id}-unready`}>{reason ? t("codingAgent.roleProviderNotReady", { provider: providerName(v.id), reason }) : t("codingAgent.roleProviderGroupNotReady", { provider: providerName(v.id) })}</p>;
            })}
          </Note>
        )}
      </div>
    </Row>
  );
}

/** What the box holds back, said between the settings and the finished work. */
export function Unread({ s }: { s: SettingsState }) {
  const { t } = useT();
  return <Pad><Note tone="bad" action={<Button small onClick={() => void s.refreshStatus()} testId="coding-agent-settings-again">{t("codingAgent.app.again")}</Button>} testId="coding-agent-settings-unread">{t("codingAgent.loadFailed")}</Note></Pad>;
}
