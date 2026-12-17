import { probeSshHost } from "@/lib/coding-machines";
import { admitMachines, machineAnswer, machineBody, machineFailure } from "@/lib/coding-machines-route";

export const dynamic = "force-dynamic";

/**
 * POST { host, port? } → { host, port, keyType, hostKey, fingerprint }: the SSH
 * host key that host presents, read with ssh-keyscan, so the owner can compare
 * its fingerprint with their machine's own BEFORE anything is saved. Saves
 * nothing; /machines POST takes the `hostKey` (or `fingerprint`) back.
 *
 * WHO: the owner's browser session or the MCP bearer (`admitMachines`).
 */
export async function POST(request: Request) {
  const refused = await admitMachines(request);
  if (refused) return refused;
  const body = await machineBody(request);
  if (body instanceof Response) return body;
  try {
    return machineAnswer(await probeSshHost({ host: body.host, port: body.port }));
  } catch (err) {
    return machineFailure(err, "read the host's key");
  }
}
