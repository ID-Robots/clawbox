import { addEc2Machine, addSshMachine, machineViews, removeMachine } from "@/lib/coding-machines";
import { cloudBudgetStatus } from "@/lib/coding-machines-budget";
import { admitMachines, machineAnswer, machineBody, machineFailure, machineRefusal } from "@/lib/coding-machines-route";

export const dynamic = "force-dynamic";

/**
 * The coding agent's Machines (TASK-3655, src/lib/coding-machines.ts): where a
 * team's workers and reviewers may run besides this box.
 *
 * GET    → { machines: MachineView[], budget: CloudBudgetStatus } — never a key,
 *        only `hasKey`; `budget` is this month's cloud spending
 *        (src/lib/coding-machines-budget.ts, /machines/budget).
 * POST   { kind: "ssh", name, host, port?, user, privateKey, hostKey }
 *        — `hostKey` is what /machines/probe showed (the known_hosts line or its
 *        fingerprint); saved only while the host still presents that key.
 *        { kind: "ec2", name, region, instanceTypes, ami? | launchTemplate?,
 *        subnetId?, securityGroupId?, volumeGb?, idleMinutes?, ttlHours?, user?,
 *        accessKeyId, secretAccessKey }
 *        → { machine: MachineView }.
 * DELETE ?id=<id or name> → { removed: { id, name } }; 409 `busy` while a run holds it.
 *
 * WHO: the owner's browser session or the MCP bearer (`admitMachines`).
 * Errors are { error, kind }.
 */
export async function GET(request: Request) {
  const refused = await admitMachines(request);
  if (refused) return refused;
  try {
    const [machines, budget] = await Promise.all([machineViews(), cloudBudgetStatus()]);
    return machineAnswer({ machines, budget });
  } catch (err) {
    return machineFailure(err, "read its machines");
  }
}

export async function POST(request: Request) {
  const refused = await admitMachines(request);
  if (refused) return refused;
  const body = await machineBody(request);
  if (body instanceof Response) return body;
  try {
    if (body.kind === "ssh") {
      const machine = await addSshMachine({
        name: body.name,
        host: body.host,
        port: body.port,
        user: body.user,
        privateKey: body.privateKey,
        hostKey: body.hostKey,
      });
      return machineAnswer({ machine });
    }
    if (body.kind === "ec2") {
      return machineAnswer({ machine: await addEc2Machine({ ...body, accessKeyId: body.accessKeyId, secretAccessKey: body.secretAccessKey }) });
    }
    return machineRefusal('A machine\'s kind is "ssh" or "ec2".', "invalid", 400, { field: "kind" });
  } catch (err) {
    return machineFailure(err, "save the machine");
  }
}

export async function DELETE(request: Request) {
  const refused = await admitMachines(request);
  if (refused) return refused;
  const id = new URL(request.url).searchParams.get("id");
  if (!id) return machineRefusal("Name the machine to remove (?id=).", "invalid", 400, { field: "id" });
  try {
    const removed = await removeMachine(id);
    return machineAnswer({ removed: { id: removed.id, name: removed.name } });
  } catch (err) {
    return machineFailure(err, "remove the machine");
  }
}
