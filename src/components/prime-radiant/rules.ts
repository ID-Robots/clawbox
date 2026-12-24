import type { LintFinding } from "../prime-radiant-ui";
import { keyPart } from "../prime-radiant-ui";

/** What a failed check means, in the owner's language; the server's own sentence for a check this app does not know. */
export function ruleText(t: (key: string) => string, finding: Pick<LintFinding, "rule" | "message">): { says: string; more: string | null } {
  const key = `primeRadiant.rule.${keyPart(finding.rule)}`;
  const said = t(key);
  return said === key ? { says: finding.message, more: null } : { says: said, more: finding.message };
}
