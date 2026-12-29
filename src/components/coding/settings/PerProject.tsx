"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";
import { SECRET_SCOPE_RE } from "@/lib/project-secrets-shape";
import CodingProjectFinishStepsCard from "../../CodingProjectFinishStepsCard";
import CodingProjectMcpServersCard from "../../CodingProjectMcpServersCard";
import CodingProjectProofPackCard from "../../CodingProjectProofPackCard";
import { Button, DangerZone, Fold, Pad, Section, Select } from "../../kit";
import type { Project } from "../model";

/** The settings each project has for itself: the tools its tasks may use, the checks the box runs after them, and the way to delete it. */
export default function PerProject({ projects, start, onDelete }: { projects: readonly Project[]; /** The project the settings were opened from. */ start: string | null; /** Asks first, in a window of its own. */ onDelete: (project: Project) => void }) {
  const { t } = useT();
  const [directory, setDirectory] = useState(start);
  const project = projects.find((p) => p.directory === directory) ?? projects[0];
  if (!project) return null;
  // Kept from now on: the list is in the order of the last change, and what is pressed here must not land on whichever is first by then.
  if (project.directory !== directory) setDirectory(project.directory);
  // Both are kept under a scope's letters (src/lib/project-secrets-shape.ts): a folder named otherwise has neither.
  const named = SECRET_SCOPE_RE.test(project.folder);
  return (
    <div className="co-one"><Section
      title={t("codingAgent.app.oneProject")} about={t("codingAgent.app.oneProjectAbout")} testId="coding-agent-settings-project" bare
      action={
        <Select value={project.directory} aria-label={t("codingAgent.app.oneProject")} onChange={(e) => setDirectory(e.target.value)} testId="coding-agent-settings-project-pick">
          {projects.map((p) => <option key={p.directory} value={p.directory}>{p.name}</option>)}
        </Select>
      }
    >
      {named && (
        <div className="co-folds">
          {/* The owner's consent, kept as the owner's own checklist (src/lib/project-mcp-servers.ts): read only once unfolded. */}
          <Fold icon="hub" title={t("codingAgent.app.mcpServers")} about={t("codingAgent.app.mcpServersAbout")} testId="coding-project-tools" buttonTestId="coding-project-tools-change"><CodingProjectMcpServersCard key={`mcp-${project.directory}`} project={project.folder} /></Fold>
          <CodingProjectFinishStepsCard key={`finish-${project.directory}`} project={project.folder} />
          {/* What the box keeps of every finished run here and what a pull request carries of it (src/lib/coding-proof-pack.ts). */}
          <CodingProjectProofPackCard key={`proof-${project.kind}-${project.directory}`} project={project.folder} kind={project.kind} />
        </div>
      )}
      <div className="co-one">
        <DangerZone title={t("codingAgent.delete.action")}>
          <Pad><div className="k-split"><span>{t("codingAgent.app.deleteAbout")}</span><Button tone="bad" icon="delete" onClick={() => onDelete(project)} aria-label={t("codingAgent.delete.actionFor", { name: project.name })} testId={`coding-agent-delete-${project.folder}`}>{t("codingAgent.delete.row")}</Button></div></Pad>
        </DangerZone>
      </div>
    </Section></div>
  );
}
