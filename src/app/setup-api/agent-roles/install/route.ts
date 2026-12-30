export const dynamic = "force-dynamic";

import { roleAgentId, type AgentRole, type AgentRoleRuntime } from "@/lib/agent-roles";
import {
  availableRoleRuntime,
  findAgentRole,
  readInstalledRoles,
  readRoleState,
  recordRoleInstalled,
  roleAnswer,
  roleFailure,
  roleIdOfBody,
  roleOwnerRefusal,
  roleTurnRunning,
  withRoleLock,
} from "@/lib/agent-roles-server";

/**
 * POST /setup-api/agent-roles/install `{ id }` — create the role's agent on
 * the ACTIVE runtime with its persona and the skills the box has, and record
 * it (TASK-3711): `{ ok, id, agentId, needs }`. Installing again refreshes it.
 * The owner's own browser only. Failures `{ ok: false, code, error, retryable }`;
 * on Hermes, while a turn of the role's chat runs, 409 `role_busy`; on OpenClaw,
 * when the gateway restart that applies the saved role is refused or does not
 * come back, 503 `not_live` (saved, not live: asking again restarts again); the
 * same on Hermes, over a role whose removal is still waiting for the dashboard's restart.
 */
export async function POST(req: Request) {
  const refused = await roleOwnerRefusal(req, true);
  if (refused) return refused;
  const id = await roleIdOfBody(req);
  if (!id) return roleFailure(400, "invalid_role_id", "That is not an agent role id.", false);
  let role: AgentRole;
  let runtime: AgentRoleRuntime;
  try {
    const found = await findAgentRole(id);
    if (!found) return roleFailure(404, "unknown_role", "There is no agent role with that id on this ClawBox.", false);
    const { getActiveHarness } = await import("@/lib/harness");
    const available = await availableRoleRuntime(await getActiveHarness());
    if (!available) return roleFailure(503, "runtime_unavailable", "The assistant is not installed on this ClawBox yet.", true);
    [role, runtime] = [found, available];
  } catch (err) {
    console.error(`[agent-roles] could not install ${id}:`, err instanceof Error ? err.message : err);
    return roleFailure(500, "install_failed", "The role could not be installed. Try again in a moment.", true);
  }

  return withRoleLock(async () => {
    // A running turn of the role's chat holds its Hermes install: refused, never waited for here.
    if (runtime === "hermes" && roleTurnRunning(role.id)) {
      return roleFailure(409, "role_busy", "The role is answering a message. Wait for it to finish or press Stop, then try again.", true);
    }
    try {
      const { needs, skills } = await readRoleState(role, runtime);
      // The identity of the install the record names: made now, unless this is
      // the same Hermes profile refreshed in place (below).
      let installedAt = Date.now();
      if (runtime === "openclaw") {
        const { installRoleOnOpenclaw } = await import("@/lib/agent-roles-openclaw");
        await installRoleOnOpenclaw(role, needs, skills);
      } else {
        // A refresh withdraws the role before it changes a profile its marker
        // proves, the way an uninstall does: one cut short leaves it refused by
        // chat, compress and session size until Update or Uninstall is asked
        // again. So does making the profile anew where nothing is left of it. A
        // profile left as it is leaves the record as it is.
        const { installedRoleHermesProfile, installRoleOnHermes, roleProfileUnclaimed } = await import("@/lib/agent-roles-hermes");
        const record = (await readInstalledRoles(true))[role.id]?.hermes;
        const marked = record && (await installedRoleHermesProfile(role.id));
        if (record && (marked || (await roleProfileUnclaimed(role.id)))) {
          await recordRoleInstalled(role.id, { ...record, removing: true });
          // A refresh of an installed role keeps its sessions, so its open role tabs
          // keep their identity. One asked again after being cut short may have lost
          // them (an uninstall's removal begins the same way), and one made anew has: a new install.
          if (marked && !record.removing) installedAt = record.installedAt;
        }
        // Files of this role's may be gone from under the dashboard: never so for a profile refreshed in place.
        await installRoleOnHermes(role, needs, skills, undefined, record !== undefined && (!marked || record.removing === true));
      }
      const agentId = roleAgentId(role.id);
      await recordRoleInstalled(role.id, { runtime, agentId, version: role.version, installedAt });
      return roleAnswer({ ok: true, id: role.id, agentId, needs });
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      console.error(`[agent-roles] could not install ${role.id}:`, err instanceof Error ? err.message : err);
      if (name === "RoleRuntimeUnavailableError") {
        return roleFailure(503, "runtime_unavailable", "The assistant is not installed on this ClawBox yet.", true);
      }
      if (name === "RoleNotLiveError") {
        // The restart did not come back. OpenClaw: saved in the roster, not installed yet.
        // Hermes: the removal before it is not finished, and the record still says `removing`.
        return roleFailure(503, "not_live", "The role is saved, but the assistant did not confirm the restart that makes it available yet. Try again in a minute: the assistant is restarted again.", true);
      }
      if (name === "RoleProfileConflictError") {
        return roleFailure(409, "profile_conflict", "A Hermes profile with this role's name already exists and was not made by ClawBox; it was left as it is.", false);
      }
      return roleFailure(500, "install_failed", "The role could not be installed. Try again in a moment.", true);
    }
  });
}
