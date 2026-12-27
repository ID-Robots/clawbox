import { probeSshHost } from "@/lib/coding-machines";
import { admitMachines, machineAnswer, machineBody, machineFailure, machineRefusal } from "@/lib/coding-machines-route";
import { personSession } from "@/lib/owner-session";

export const dynamic = "force-dynamic";

/**
 * POST { host, port? } → { host, port, keyType, hostKey, fingerprint }: the SSH
 * host key that host presents, read with ssh-keyscan, so the owner can compare
 * its fingerprint with their machine's own BEFORE anything is saved. Saves
 * nothing; /machines POST takes the `hostKey` (or `fingerprint`) back.
 *
 * WHO: the owner's browser session alone — reading a host's key is the first
 * step of adding it, which is the owner's; the MCP bearer gets 403 `owner_only`.
 */
export async function POST(request: Request) {
  const refused = await admitMachines(request);
  if (refused) return refused;
  if (!(await personSession(request))?.isOwner) {
    return machineRefusal("Only the box owner can add a machine, in the Coding Agent app -> Settings -> Remote machines.", "owner_only", 403);
  }
  const body = await machineBody(request);
  if (body instanceof Response) return body;
  try {
    return machineAnswer(await probeSshHost({ host: body.host, port: body.port }));
  } catch (err) {
    return machineFailure(err, "read the host's key");
  }
}
