/**
 * Who in THIS process has the OpenClaw gateway stopped, or is about to.
 *
 * Three kinds of work stop the gateway and start it again themselves:
 *
 *   pass        a memory index pass, from the moment it asks for the stop
 *               until it has started the gateway again
 *               (`stopOpenclawGatewayForOffline`)
 *   windows     the short windows of `withOpenclawGatewayStopped` — the
 *               Anthropic account pool's token pastes, a key save, a sign-out's
 *               compaction — each from before its stop until after its start
 *   migrations  a subscription sign-in's credential migration: the configure
 *               route stops the gateway, runs `openclaw doctor --fix` over the
 *               legacy auth file it wrote, writes openclaw.json and restarts
 *               the gateway (`holdGatewayForCredentialMigration`)
 *
 * Each ends by STARTING the gateway, so they must never overlap: a window that
 * opens under a migration stops a gateway that is already down, finds the state
 * under doctor's maintenance, pastes nothing and then starts the gateway beside
 * a doctor that is still running. That is what failed a ChatGPT sign-in on the
 * owner's box on 2026-12-20: the pool's window opened six minutes into a twelve
 * minute doctor, its start brought a gateway up that waited five minutes for
 * the state and exited, and the sign-in's own config writes then met a gateway
 * "still starting" and were not saved. The second try met the pool's NEXT
 * window half-way through its stop and was rolled back as "still stopping".
 *
 * So ownership is claimed here, synchronously (no `await` between the look and
 * the claim): a window is refused while a pass or a migration owns the gateway,
 * a pass waits for the windows and migrations already open, and a migration
 * waits for the windows already open. In the process store, not a module-level
 * `let`: the boot hook and the route handlers load two copies of every module
 * (see process-store.ts).
 *
 * A module of its own, with no import but the process store: the configure
 * route's suites replace `@/lib/openclaw-auth-ops` with hand-written factories,
 * and a hold exported from there would be missing from every one of them.
 */

import { processStore } from "@/lib/process-store";

export interface OfflineOwnership {
  pass: boolean;
  windows: number;
  migrations: number;
  waiters: Array<() => void>;
}

export function offlineOwnership(): OfflineOwnership {
  return processStore("openclaw-offline-ownership", () => ({
    pass: false,
    windows: 0,
    migrations: 0,
    waiters: [] as Array<() => void>,
  }));
}

/** Let everything waiting on the ownership look again. */
export function wakeOfflineWaiters(): void {
  for (const wake of offlineOwnership().waiters.splice(0)) wake();
}

/** Tests only. */
export function _resetOfflineOwnershipForTests(): void {
  const owner = offlineOwnership();
  owner.pass = false;
  owner.windows = 0;
  owner.migrations = 0;
  owner.waiters.length = 0;
}

/**
 * How long a sign-in waits for the windows already open before it goes on
 * regardless. A window is one stop (the unit's TimeoutStopSec=330 at most), a
 * few pastes and one start; ten minutes covers it. Past that the sign-in is
 * where it was before this hold existed: its own stop meets the window's, and
 * doctor answers "still stopping".
 */
export const MIGRATION_WINDOW_WAIT_MS = 600_000;

/**
 * Claim the gateway for a subscription sign-in's credential migration, and
 * answer the release. Until it is released no `withOpenclawGatewayStopped`
 * window opens (`OpenclawGatewayHeldOfflineError`), the account pool's sync
 * answers `skipped`/`offline_hold` without renewing a token, and a memory index
 * pass waits. Windows already open are waited for first, their own start
 * included, so that start does not land under doctor.
 *
 * A memory index pass that already holds the gateway is NOT waited for: it runs
 * for as long as a full rebuild takes, and the sign-in meets it as it did
 * before.
 *
 * The release is safe to call twice.
 */
export async function holdGatewayForCredentialMigration(options: { waitMs?: number } = {}): Promise<() => void> {
  const owner = offlineOwnership();
  const waitMs = options.waitMs ?? MIGRATION_WINDOW_WAIT_MS;
  const askedAt = Date.now();
  let waited = false;
  while (owner.windows > 0) {
    const left = waitMs - (Date.now() - askedAt);
    if (left <= 0) {
      console.warn(`[openclaw-offline] a gateway window was still open after ${Math.round(waitMs / 1000)}s; the sign-in goes on beside it`);
      break;
    }
    if (!waited) {
      waited = true;
      console.log("[openclaw-offline] the sign-in waits for the gateway window that is open (token pastes or a key save) to close");
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, left);
      owner.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  // No `await` between the loop's last look and this.
  owner.migrations += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    owner.migrations = Math.max(0, owner.migrations - 1);
    if (owner.migrations === 0) wakeOfflineWaiters();
  };
}
