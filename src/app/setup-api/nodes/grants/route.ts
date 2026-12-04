export const dynamic = "force-dynamic";

import { set } from "@/lib/config-store";
import { gatewayMessage, noStore, ownerGate, readJsonObject, refuse } from "@/lib/phone-pairing-http";
import { applyPhoneGrants, lockPhonePolicy, readPhoneGrants, readPhonePairingEnabled } from "@/lib/phone-pairing";
import { PHONE_CAPABILITIES, PHONE_GRANTS_CONFIG_KEY, type PhoneCapability } from "@/lib/phone-pairing-shared";

/**
 * POST /setup-api/nodes/grants `{ capability, granted }` — the owner grants
 * paired phones one capability (camera, location, notifications, SMS, Talk),
 * or takes it back. Every capability is off until granted here.
 *
 * While phone pairing is on, the gateway's command policy is written first
 * (src/lib/phone-pairing.ts applyPhoneGrants): a grant that did not reach the
 * gateway is not saved and not reported as given, and one taken back is closed
 * on connected phones before this answers. While it is off the grant is only
 * saved; switching phone pairing on writes it before the phone link opens.
 * One change at a time with the switch (lockPhonePolicy): the saved grants and
 * the switch are read inside it, so two owner tabs cannot undo each other.
 */
export async function POST(request: Request) {
  const denied = await ownerGate(request, { write: true });
  if (denied) return denied;

  const read = await readJsonObject(request);
  if (!read.ok) return read.refusal;
  const capability = read.body?.capability;
  const granted = read.body?.granted;
  if (typeof capability !== "string" || !(PHONE_CAPABILITIES as readonly string[]).includes(capability) || typeof granted !== "boolean") {
    return refuse(400, "bad_body", `capability must be one of ${PHONE_CAPABILITIES.join(", ")}, and granted true or false.`);
  }

  const release = await lockPhonePolicy();
  try {
    return await changeGrant(capability as PhoneCapability, granted);
  } finally {
    release();
  }
}

async function changeGrant(capability: PhoneCapability, granted: boolean): Promise<Response> {
  let previous;
  let enabled;
  try {
    [previous, enabled] = await Promise.all([readPhoneGrants(), readPhonePairingEnabled()]);
  } catch (err) {
    return refuse(500, "store_read_failed", gatewayMessage(err));
  }
  const grants = { ...previous, [capability]: granted };

  if (enabled) {
    try {
      await applyPhoneGrants(grants);
    } catch (err) {
      console.error("[nodes/grants] the gateway's node command policy could not be written:", gatewayMessage(err));
      return refuse(502, "gateway_config_failed", `The grant was not changed: ${gatewayMessage(err)}`);
    }
  }

  try {
    await set(PHONE_GRANTS_CONFIG_KEY, grants);
  } catch (err) {
    console.error("[nodes/grants] the grants could not be saved:", gatewayMessage(err));
    // Put the gateway back to the grants that are still saved, so what the
    // panel shows is what the phones can do — and say so when that failed too.
    let undone = true;
    if (enabled) {
      await applyPhoneGrants(previous).catch((undo) => {
        undone = false;
        console.error("[nodes/grants] the gateway could not be put back:", gatewayMessage(undo));
      });
    }
    return refuse(
      500,
      "store_write_failed",
      undone
        ? "The grant could not be saved — the ClawBox settings file could not be written."
        : "The grant could not be saved — the ClawBox settings file could not be written — and the gateway may still hold it. Switch phone pairing off and on again once the settings file can be written.",
    );
  }
  return noStore({ ok: true, grants });
}
