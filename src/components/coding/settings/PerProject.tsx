"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";
import { SECRET_SCOPE_RE } from "@/lib/project-secrets-shape";
import CodingProjectFinishStepsCard from "../../CodingProjectFinishStepsCard";
import CodingProjectMcpServersCard from "../../CodingProjectMcpServersCard";
import CodingProjectProofPackCard from "../../CodingProjectProofPackCard";
import { Fold, Section, Select } from "../../kit";
import type { Project } from "../model";

/** The settings each project has for itself: the tools its tasks may use and the checks the box runs after them. */
export default function PerProject({ projects, start }: { projects: readonly Project[]; /** The project the settings were opened from. */ start: string | null }) {
  const { t } = useT();
  const [directory, setDirectory] = useState(start);
  // Both are kept under a scope's letters (src/lib/project-secrets-shape.ts): a folder named otherwise has neither.
  const named = projects.filter((p) => SECRET_SCOPE_RE.test(p.folder));
  const project = named.find((p) => p.directory === directory) ?? named[0];
  if (!project) return null;
  return (
    <div className="co-one"><Section
      title={t("codingAgent.app.oneProject")} about={t("codingAgent.app.oneProjectAbout")} testId="coding-agent-settings-project" bare
      action={
        <Select value={project.directory} aria-label={t("codingAgent.app.oneProject")} onChange={(e) => setDirectory(e.target.value)} testId="coding-agent-settings-project-pick">
          {named.map((p) => <option key={p.directory} value={p.directory}>{p.name}</option>)}
        </Select>
      }
    >
      <div className="co-folds">
        {/* The owner's consent, kept as the owner's own checklist (src/lib/project-mcp-servers.ts): read only once unfolded. */}
        <Fold icon="hub" title={t("codingAgent.app.mcpServers")} about={t("codingAgent.app.mcpServersAbout")} testId="coding-project-tools" buttonTestId="coding-project-tools-change"><CodingProjectMcpServersCard key={`mcp-${project.directory}`} project={project.folder} /></Fold>
        <CodingProjectFinishStepsCard key={`finish-${project.directory}`} project={project.folder} />
        {/* What the box keeps of every finished run here and what a pull request carries of it (src/lib/coding-proof-pack.ts). */}
        <CodingProjectProofPackCard key={`proof-${project.kind}-${project.directory}`} project={project.folder} kind={project.kind} />
      </div>
    </Section></div>
  );
}
