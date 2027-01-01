/**
 * Which contacts in the chat apps may have the assistant use commands and files
 * of this box (TASK-4226, docs/agents/contacts.md): the list in Settings, the
 * owner's yes or no per person, and the check that puts the limit on contacts
 * approved before ClawBox had it, or without ClawBox.
 *
 * Kept and enforced by the runtime in use: src/lib/openclaw-config.ts on
 * OpenClaw, src/lib/hermes-contact-tools.ts on Hermes.
 *
 * SERVER ONLY.
 */

import { planContactToolsNotice } from "@/lib/contact-tools-notice";
import type { ContactTools } from "@/lib/contact-tools-policy";
import { getActiveHarness } from "@/lib/harness";
import { readHermesContactTools, recordHermesOwner, reloadHermesContactGuard, setHermesContactTools } from "@/lib/hermes-contact-tools";
import { limitOpenclawContacts, readOpenclawContactTools, setOpenclawContactTools } from "@/lib/openclaw-config";
import { readApprovedTelegramNames } from "@/lib/owner-telegram";

/** After scripts/register-mcp.sh put the Hermes plugin of this version in place. */
const SWEEP_FIRST_MS = 60_000;
const SWEEP_EVERY_MS = 60_000;

export interface Contact {
  channel: string;
  id: string;
  name?: string;
  tools: ContactTools;
}

export async function readContactTools(): Promise<Contact[]> {
  const contacts: Contact[] = await getActiveHarness() === "hermes" ? await readHermesContactTools() : await readOpenclawContactTools();
  const names = await readApprovedTelegramNames();
  return contacts.map((one) => {
    const name = one.name ?? (one.channel === "telegram" && Object.hasOwn(names, one.id) ? names[one.id] : undefined);
    return name ? { ...one, name } : one;
  });
}

/** False when there is no such contact, they are the owner, or what they may use was set by hand. */
export async function setContactTools(channel: string, id: string, allowed: boolean): Promise<boolean> {
  return await getActiveHarness() === "hermes"
    ? setHermesContactTools(channel, id, allowed)
    : setOpenclawContactTools(channel, id, allowed);
}

export async function sweepContactTools(): Promise<void> {
  if (await getActiveHarness() === "hermes") {
    await recordHermesOwner();
    // Until the gateway has the guard, nobody is limited and the notice would be untrue.
    if (!await reloadHermesContactGuard()) return;
  } else {
    await limitOpenclawContacts();
  }
  await planContactToolsNotice((await readContactTools()).find((one) => one.tools === "off")?.channel ?? null);
}

let sweepTimer: ReturnType<typeof setInterval> | null = null;

/** Arm the check (instrumentation.ts). Idempotent. */
export function startContactToolsSweep(): void {
  if (sweepTimer) return;
  // One at a time: a gateway restart takes longer than the minute between two.
  let running = false;
  let lastError = "";
  const run = () => {
    if (running) return;
    running = true;
    void sweepContactTools()
      .then(() => { lastError = ""; })
      .catch((err: unknown) => {
        // Said once per fault, not every minute. Until it passes the runtime's own guard holds every contact.
        const message = err instanceof Error ? err.message : String(err);
        if (message !== lastError) console.error("[contact-tools] the contacts could not be checked:", message);
        lastError = message;
      })
      .finally(() => { running = false; });
  };
  setTimeout(run, SWEEP_FIRST_MS).unref?.();
  sweepTimer = setInterval(run, SWEEP_EVERY_MS);
  sweepTimer.unref?.();
}
