export const dynamic = "force-dynamic";

import { roleAgentId, type AgentRoleListing } from "@/lib/agent-roles";
import {
  computeRoleNeeds,
  loadAgentRoles,
  readConnectedConnections,
  readInstalledRoles,
  readPresentSkills,
  roleAnswer,
  roleFailure,
  roleOwnerRefusal,
} from "@/lib/agent-roles-server";

/**
 * GET /setup-api/agent-roles — the agent roles catalogue (TASK-3711) for the
 * App Store, on both runtimes: `{ runtime, roles: [{ ...role, agentId,
 * installed, needs }] }`, needs computed on the ACTIVE runtime (src/lib/agent-roles.ts).
 * The owner's only.
 */
export async function GET(req: Request) {
  const refused = await roleOwnerRefusal(req, false);
  if (refused) return refused;
  try {
    const { getActiveHarness } = await import("@/lib/harness");
    const runtime = await getActiveHarness();
    const roles = await loadAgentRoles();
    const [installed, present, connected] = await Promise.all([
      readInstalledRoles(),
      readPresentSkills(runtime),
      readConnectedConnections(runtime, roles.flatMap((role) => role.connections.map((c) => c.id))),
    ]);
    const listing: AgentRoleListing[] = roles.map((role) => {
      const record = installed[role.id]?.[runtime];
      return {
        ...role,
        agentId: roleAgentId(role.id),
        installed: Boolean(record),
        // The install's identity: what a Hermes role tab names in its reset and Stop.
        ...(record ? { install: record.installedAt } : {}),
        // Its removal or refresh was cut short: chat refuses it until it is finished.
        ...(record?.removing ? { removing: true } : {}),
        needs: computeRoleNeeds(role, runtime, present, connected),
      };
    });
    return roleAnswer({ runtime, roles: listing });
  } catch (err) {
    console.error("[agent-roles] could not list the roles:", err instanceof Error ? err.message : err);
    return roleFailure(500, "list_failed", "The agent roles could not be read. Try again in a moment.", true);
  }
}
