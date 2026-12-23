import type { PrimeRadiantSettings as Settings } from "../prime-radiant-ui";

export interface SettingsAnswer {
  settings: Settings;
  defaults: Settings;
  limits: {
    ingestParallel: { min: number; max: number };
    ingestFolders: number;
    domains: number;
    /** Absent on a server from before the setting. */
    searchIndexLimitMb?: { min: number; max: number };
    /** Absent on a server from before the structure pass. */
    structureCompany?: number;
    /** The Claude models the Anthropic choice offers; absent on a server from before it. */
    claudeModels?: readonly string[];
  };
  nightly: { nextRunAt: number | null };
  /** Whether an Anthropic API key is saved among the coding agent's accounts; absent on a server from before the Anthropic choice. */
  anthropic?: { keySaved: boolean };
  /** What each `inMemory` switch holds now, bytes. Absent on a server from before the switches. */
  memory?: Record<InMemoryKey, number>;
}

export type InMemoryKey = keyof Settings["inMemory"];

/** One form's worth of edits; the exclude list is kept as typed text until it is saved. */
export interface Draft {
  nightlyEnabled: boolean;
  time: string;
  contradictions: boolean;
  parallel: string;
  searchIndexLimitMb: string;
  exclude: string;
  skipCodeProjects: boolean;
  folders: string[];
  domains: Array<{ name: string; owner: string }>;
  structure: boolean;
  company: string;
  modelProvider: string;
  claudeModel: string;
  /** Null on a server from before the switches. */
  inMemory: Settings["inMemory"] | null;
}

export function draftOf(s: Settings): Draft {
  return {
    nightlyEnabled: s.nightly.enabled,
    time: s.nightly.time,
    contradictions: s.contradictions.enabled,
    parallel: String(s.ingest.parallel),
    searchIndexLimitMb: String(s.search?.indexLimitMb ?? ""),
    exclude: s.ingest.exclude.join("\n"),
    skipCodeProjects: s.ingest.skipCodeProjects,
    folders: [...s.ingest.folders],
    domains: s.domains.map((d) => ({ ...d })),
    // Absent on a server from before the structure pass.
    structure: s.structure?.enabled ?? true,
    company: s.structure?.company ?? "",
    modelProvider: s.model?.provider ?? "auto",
    claudeModel: s.model?.anthropicModel ?? "",
    inMemory: s.inMemory ? { ...s.inMemory } : null,
  };
}

export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
