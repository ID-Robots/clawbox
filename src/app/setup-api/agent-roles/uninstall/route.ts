export const dynamic = "force-dynamic";

import { KEPT_ROLE_FILES_DIR, type AgentRoleRuntime } from "@/lib/agent-roles";
import {
  availableRoleRuntime,
  findAgentRole,
  readInstalledRoles,
  recordRoleInstalled,
  recordRoleRemoved,
  roleAnswer,
  roleFailure,
  roleIdOfBody,
  roleOwnerRefusal,
  roleTurnRunning,
  withRoleLock,
} from "@/lib/agent-roles-server";

const roleChanged = () =>
  roleFailure(409, "role_changed", "The role was removed or installed again, or the assistant was switched, in the meantime, so nothing was removed. Look at the store again.", false);

/**
 * POST /setup-api/agent-roles/uninstall `{ id }` — remove the role's agent
 * from the ACTIVE runtime and nothing else (TASK-3711): `{ ok, id, removed:
 * true, kept? }`, `kept` the folder in the owner's Documents its files were put
 * in, when it had any (src/lib/agent-role-files.ts). When they cannot be put
 * there: 500 `files_not_kept`, none of them removed, asking again tries again.
 * Files that would be deleted as credentials (by name, folder or text) are named first:
 * 409 `files_to_confirm` with `files`, nothing removed, until the request names
 * exactly those in `deleteFiles`. What the owner confirmed holds for the install
 * and runtime it was shown for, which the request names (`install`, `runtime`, as
 * the listing gave them): another one there by now, installed again or switched
 * to, is 409 `role_changed`, nothing removed, and so is a list of files that does
 * not name both. A role whose file is gone can still be removed while it is
 * recorded. The owner's own browser only.
 * A Hermes profile whose marker does not name the role is left, recorded: 409
 * `profile_conflict`. A record that changed while the request waited for the lock
 * is left: `role_changed` too.
 * On Hermes, while a turn of the role's chat or a scheduled job of the role runs:
 * 409 `role_busy`. On OpenClaw,
 * when the gateway restart that applies the withdrawal is refused or does not
 * come back: 503 `not_live`, the role's files kept, asking again restarts again.
 */
export async function POST(req: Request) {
  const refused = await roleOwnerRefusal(req, true);
  if (refused) return refused;
  const copy = req.clone();
  const id = await roleIdOfBody(req);
  if (!id) return roleFailure(400, "invalid_role_id", "That is not an agent role id.", false);
  const { deleteFiles, runtime: shownRuntime, install: shownInstall } = (await copy.json()) as { deleteFiles?: unknown; runtime?: unknown; install?: unknown };
  const confirmed = Array.isArray(deleteFiles) ? deleteFiles.filter((file) => typeof file === "string") : [];

  let runtime: AgentRoleRuntime;
  let installedAt: number;
  try {
    const { getActiveHarness } = await import("@/lib/harness");
    const active = await getActiveHarness();
    const record = (await readInstalledRoles(true))[id]?.[active];
    if (!record) {
      if (!(await findAgentRole(id))) return roleFailure(404, "unknown_role", "There is no agent role with that id on this ClawBox.", false);
      return roleFailure(409, "not_installed", "That agent role is not installed.", false);
    }
    // What the owner confirmed was shown for one install on one runtime: no other one is removed for it.
    if ((shownRuntime ?? active) !== active || (shownInstall ?? record.installedAt) !== record.installedAt) return roleChanged();
    if (confirmed.length > 0 && (shownRuntime == null || shownInstall == null)) return roleChanged();
    const available = await availableRoleRuntime(active);
    if (!available) return roleFailure(503, "runtime_unavailable", "The assistant is not installed on this ClawBox yet.", true);
    [runtime, installedAt] = [available, record.installedAt];
  } catch (err) {
    console.error(`[agent-roles] could not uninstall ${id}:`, err instanceof Error ? err.message : err);
    return roleFailure(500, "uninstall_failed", "The role could not be removed. Try again in a moment.", true);
  }

  return withRoleLock(async () => {
    let kept: string | undefined;
    // A running turn of the role's chat holds its Hermes install: refused, never waited for here.
    if (runtime === "hermes" && roleTurnRunning(id)) {
      return roleFailure(409, "role_busy", "The role is answering a message. Wait for it to finish or press Stop, then try again.", true);
    }
    try {
      // Read again under the lock: a removal and a new install that finished
      // while this request waited made another install, which is not removed;
      // nor is one on a runtime that was switched away from meanwhile.
      const { getActiveHarness } = await import("@/lib/harness");
      if ((await getActiveHarness()) !== runtime) return roleChanged();
      const record = (await readInstalledRoles(true))[id]?.[runtime];
      if (!record || record.installedAt !== installedAt) return roleChanged();
      if (runtime === "openclaw") {
        const { uninstallRoleFromOpenclaw } = await import("@/lib/agent-roles-openclaw");
        kept = await uninstallRoleFromOpenclaw(id, confirmed);
      } else {
        // No longer installed for chat, compress and session size BEFORE a
        // profile its marker proves is taken apart: a removal cut short leaves
        // it withdrawn, and recorded (with its marker) so that asking again
        // finishes it. A profile left as it is leaves the record as it is.
        const { installedRoleHermesProfile, uninstallRoleFromHermes } = await import("@/lib/agent-roles-hermes");
        if (await installedRoleHermesProfile(id)) await recordRoleInstalled(id, { ...record, removing: true });
        const gone = await uninstallRoleFromHermes(id, undefined, confirmed).catch(async (err: unknown) => {
          // Its files could not be put aside, or are to be confirmed, or a job of it runs, or its jobs could not be read, so nothing was taken apart: it stays as installed as it was.
          if (err instanceof Error && ["RoleFilesNotKeptError", "RoleFilesToConfirmError", "RoleJobRunningError", "RoleJobsNotReadError"].includes(err.name)) {
            // A failed read of the store is tried again: it must not leave the role withdrawn, nor hide why nothing was removed.
            const putBack = () => recordRoleInstalled(id, record);
            await putBack().catch(() => new Promise((resolve) => setTimeout(resolve, 250)).then(putBack)).catch((storeErr: unknown) => {
              console.error(`[agent-roles] could not record ${id} as installed again:`, storeErr instanceof Error ? storeErr.message : storeErr);
            });
          }
          throw err;
        });
        if (!gone) {
          // A folder at the profile's path that its marker does not prove is
          // the role's is never deleted, and the record stays with it.
          return roleFailure(409, "profile_conflict", "The role's Hermes profile could not be confirmed as made by ClawBox, so nothing was removed; it was left as it is.", false);
        }
        if (typeof gone === "string") kept = gone;
      }
      await recordRoleRemoved(id, runtime);
      return roleAnswer({ ok: true, id, removed: true, ...(kept ? { kept } : {}) });
    } catch (err) {
      if (err instanceof Error && err.name === "RoleFilesToConfirmError") {
        const { files } = err as Error & { files: string[] };
        return roleFailure(409, "files_to_confirm", "Some of the role's files seem to hold a password, a key or a sign-in and would be deleted, so nothing was removed yet. Confirm exactly the files named here to go on.", false, { files });
      }
      console.error(`[agent-roles] could not uninstall ${id}:`, err instanceof Error ? err.message : err);
      if (err instanceof Error && err.name === "RoleRuntimeUnavailableError") {
        return roleFailure(503, "runtime_unavailable", "The assistant is not installed on this ClawBox yet.", true);
      }
      if (err instanceof Error && err.name === "RoleJobRunningError") {
        return roleFailure(409, "role_busy", "A scheduled job of the role is running, so nothing was removed. Wait for it to finish, then try again.", true);
      }
      if (err instanceof Error && err.name === "RoleNotLiveError") {
        // Withdrawn, but the restart that applies it did not come back: the removal is not finished.
        return roleFailure(503, "not_live", "The role is withdrawn, but the assistant did not confirm the restart that applies it yet, so the removal is not finished. Try again in a minute: the assistant is restarted again.", true);
      }
      if (err instanceof Error && err.name === "RoleFilesNotKeptError") {
        return roleFailure(500, "files_not_kept", `The role's files could not be moved to ${KEPT_ROLE_FILES_DIR}, so none of them was removed. Check that this ClawBox has free space and that the folder can be written, then uninstall again.`, true);
      }
      return roleFailure(500, "uninstall_failed", "The role could not be removed. Try again in a moment.", true);
    }
  });
}
