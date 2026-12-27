import { addEc2Machine, addSshMachine, machineViews, removeMachine } from "@/lib/coding-machines";
import { cloudBudgetStatus } from "@/lib/coding-machines-budget";
import { admitMachines, machineAnswer, machineBody, machineFailure, machineRefusal } from "@/lib/coding-machines-route";
import { MACHINE_ID_RE } from "@/lib/coding-machines-shape";
import { personSession } from "@/lib/owner-session";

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
 * DELETE ?id=<id> → { removed: { id, name }, warning? }; 409 `busy` while a run holds it.
 *        `warning`: an EC2 machine's instances nobody could end (removeMachine).
 *        The id only, never a name: a name resolved on each request would let a
 *        repeated DELETE remove a same-name machine added after the first.
 *
 *        409 `kept_work` while an EC2 instance keeps work that was not brought
 *        back: `&discardKept=<its "kept">` removes it all the same, the owner's
 *        session alone, and is refused again when other work is kept by then.
 *
 * WHO: the owner's browser session or the MCP bearer (`admitMachines`); a POST
 * (adding a machine) is the owner's session alone, the agent gets 403
 * `owner_only` — it may list and remove machines, never add one.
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
  if (!(await personSession(request))?.isOwner) {
    return machineRefusal("Only the box owner can add a machine, in the Coding Agent app -> Settings -> Remote machines.", "owner_only", 403);
  }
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
  const query = new URL(request.url).searchParams;
  const id = query.get("id");
  if (!id || !MACHINE_ID_RE.test(id)) return machineRefusal("Name the machine to remove by its id (?id=m-…), as the list shows it.", "invalid", 400, { field: "id" });
  const discardKept = query.get("discardKept");
  if (discardKept && !(await personSession(request))?.isOwner) {
    return machineRefusal("Only the box owner can discard work a machine keeps, in the Coding Agent app -> Settings -> Remote machines.", "owner_only", 403);
  }
  try {
    const removed = await removeMachine(id, { discardKept });
    return machineAnswer({ removed: { id: removed.id, name: removed.name }, ...(removed.warning ? { warning: removed.warning } : {}) });
  } catch (err) {
    return machineFailure(err, "remove the machine");
  }
}
