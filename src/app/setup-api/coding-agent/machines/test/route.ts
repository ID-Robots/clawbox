import { getMachine, machineView, testMachine } from "@/lib/coding-machines";
import { admitMachines, machineAnswer, machineBody, machineFailure, machineRefusal } from "@/lib/coding-machines-route";

export const dynamic = "force-dynamic";

/**
 * POST { id } (an id or a name) → { test, message, machine }: reachable, disk
 * free, git, node, Claude Code — installed over SSH when it is missing. The
 * result is saved as the machine's `lastTest`; a changed host key fails the
 * test and changes nothing else.
 *
 * WHO: the owner's browser session or the MCP bearer (`admitMachines`).
 */
export async function POST(request: Request) {
  const refused = await admitMachines(request);
  if (refused) return refused;
  const body = await machineBody(request);
  if (body instanceof Response) return body;
  if (typeof body.id !== "string" || !body.id) return machineRefusal("Name the machine to test.", "invalid", 400, { field: "id" });
  try {
    // Resolved once: the answer is the view of the machine that was tested, by
    // its id — null when it was removed meanwhile, never a newer one of that name.
    const tested = await getMachine(body.id);
    const outcome = await testMachine(tested?.id ?? body.id);
    return machineAnswer({ ...outcome, machine: tested ? await machineView(tested.id) : null });
  } catch (err) {
    return machineFailure(err, "test the machine");
  }
}
