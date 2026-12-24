import { categoryLabelFromKey } from "@/lib/hermes-skill-facets";
import { sourceLabel, type CatalogFacet, type HermesSkill } from "@/lib/hermes-skills";

/** The pretend catalogue of Hermes skills, searched, narrowed, ordered and counted the way the real one is. */
export interface Listed { popular: number }
type Skill = HermesSkill & Listed;
const GROUPS = ["source", "trust", "category", "provider"] as const;
type Group = (typeof GROUPS)[number];

const keep = (skill: Skill, ask: URLSearchParams, but?: Group) => GROUPS.every((group) => { const want = ask.getAll(group); return group === but || !want.length || want.includes(skill[group] ?? ""); });
const said = (skill: Skill, ask: URLSearchParams) => { const q = (ask.get("q") ?? "").toLowerCase(); return !q || `${skill.name} ${skill.description} ${skill.tags?.join(" ")}`.toLowerCase().includes(q); };
const RANK: Record<string, number> = { official: 0, trusted: 1, community: 2 };

export function askedOf(all: readonly Skill[], ask: URLSearchParams): Skill[] {
  const found = all.filter((skill) => said(skill, ask) && keep(skill, ask));
  const sort = ask.get("sort");
  if (sort === "name") return found.sort((a, b) => a.name.localeCompare(b.name));
  if (sort === "trust") return found.sort((a, b) => (RANK[a.trust ?? ""] ?? 3) - (RANK[b.trust ?? ""] ?? 3));
  return found;
}

export function facetsOf(all: readonly Skill[], ask: URLSearchParams) {
  const count = (group: Group, label: (id: string) => string): CatalogFacet[] => {
    const many = new Map<string, number>();
    for (const skill of all) if (skill[group] && said(skill, ask) && keep(skill, ask, group)) many.set(skill[group], (many.get(skill[group]) ?? 0) + 1);
    return [...many].map(([id, n]) => ({ id, label: label(id), count: n })).sort((a, b) => b.count - a.count).slice(0, 24);
  };
  return {
    facets: { sources: count("source", sourceLabel), providers: ask.getAll("source").includes("github") ? count("provider", (id) => id) : [], trust: count("trust", (id) => id), categories: count("category", categoryLabelFromKey) },
    categoryCoverage: all.filter((skill) => skill.category && said(skill, ask) && keep(skill, ask)).length,
  };
}
