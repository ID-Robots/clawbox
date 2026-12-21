export const dynamic = "force-dynamic";

import type { AgentRoleRuntime } from "@/lib/agent-roles";
import {
  availableRoleRuntime,
  findAgentRole,
  readInstalledRoles,
  recordRoleRemoved,
  roleAnswer,
  roleFailure,
  roleIdOfBody,
  roleOwnerRefusal,
  withRoleLock,
} from "@/lib/agent-roles-server";

/**
 * POST /setup-api/agent-roles/uninstall `{ id }` — remove the role's agent
 * from the ACTIVE runtime and nothing else (TASK-3711): `{ ok, id, removed:
 * true }`. A role whose file is gone can still be removed while it is
 * recorded. The owner's own browser only. A Hermes profile whose marker does
 * not name the role is left, recorded: 409 `profile_conflict`.
 */
export async function POST(req: Request) {
  const refused = await roleOwnerRefusal(req, true);
  if (refused) return refused;
  const id = await roleIdOfBody(req);
  if (!id) return roleFailure(400, "invalid_role_id", "That is not an agent role id.", false);

  let runtime: AgentRoleRuntime;
  try {
    const { getActiveHarness } = await import("@/lib/harness");
    const active = await getActiveHarness();
    if ((await readInstalledRoles())[id]?.runtime !== active) {
      if (!(await findAgentRole(id))) return roleFailure(404, "unknown_role", "There is no agent role with that id on this ClawBox.", false);
      return roleFailure(409, "not_installed", "That agent role is not installed.", false);
    }
    const available = await availableRoleRuntime(active);
    if (!available) return roleFailure(503, "runtime_unavailable", "The assistant is not installed on this ClawBox yet.", true);
    runtime = available;
  } catch (err) {
    console.error(`[agent-roles] could not uninstall ${id}:`, err instanceof Error ? err.message : err);
    return roleFailure(500, "uninstall_failed", "The role could not be removed. Try again in a moment.", true);
  }

  return withRoleLock(async () => {
    try {
      if (runtime === "openclaw") {
        const { uninstallRoleFromOpenclaw } = await import("@/lib/agent-roles-openclaw");
        await uninstallRoleFromOpenclaw(id);
      } else {
        const { uninstallRoleFromHermes } = await import("@/lib/agent-roles-hermes");
        if (!(await uninstallRoleFromHermes(id))) {
          // A folder at the profile's path that its marker does not prove is
          // the role's is never deleted, and the record stays with it.
          return roleFailure(409, "profile_conflict", "The role's Hermes profile could not be confirmed as made by ClawBox, so nothing was removed; it was left as it is.", false);
        }
      }
      await recordRoleRemoved(id);
      return roleAnswer({ ok: true, id, removed: true });
    } catch (err) {
      console.error(`[agent-roles] could not uninstall ${id}:`, err instanceof Error ? err.message : err);
      if (err instanceof Error && err.name === "RoleRuntimeUnavailableError") {
        return roleFailure(503, "runtime_unavailable", "The assistant is not installed on this ClawBox yet.", true);
      }
      return roleFailure(500, "uninstall_failed", "The role could not be removed. Try again in a moment.", true);
    }
  });
}
