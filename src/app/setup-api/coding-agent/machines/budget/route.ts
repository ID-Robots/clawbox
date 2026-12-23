import { CloudBudgetError, cloudBudgetStatus, cloudPrices, setCloudBudgetConfig } from "@/lib/coding-machines-budget";
import { admitMachines, machineAnswer, machineBody, machineFailure, machineRefusal } from "@/lib/coding-machines-route";
import { personSession } from "@/lib/owner-session";

export const dynamic = "force-dynamic";

/**
 * The coding Machines' monthly cloud budget (TASK-3655,
 * src/lib/coding-machines-budget.ts): what this box's EC2 instances cost this
 * month against the owner's cap, and the price table it is counted with.
 *
 * GET  → { budget: CloudBudgetStatus, prices: CloudPrices } — the owner's
 *        session or the MCP bearer (`admitMachines`).
 * POST { capEur?, prices?: { instanceHourEur: { [type]: eur }, ebsGbMonthEur? } }
 *      → { budget, prices } — the OWNER's session only: the box's own agent
 *      may read the cap, never raise it (403 `owner_only`). `prices` replaces
 *      the whole table; a type left out of it is never started.
 *
 * Errors are { error, kind } (+ field).
 */
export async function GET(request: Request) {
  const refused = await admitMachines(request);
  if (refused) return refused;
  try {
    const [budget, prices] = await Promise.all([cloudBudgetStatus(), cloudPrices()]);
    return machineAnswer({ budget, prices });
  } catch (err) {
    return machineFailure(err, "read its cloud budget");
  }
}

export async function POST(request: Request) {
  const refused = await admitMachines(request);
  if (refused) return refused;
  const who = await personSession(request);
  if (!who?.isOwner) {
    return machineRefusal("Only the box owner can change the coding agent's cloud budget.", "owner_only", 403);
  }
  const body = await machineBody(request);
  if (body instanceof Response) return body;
  try {
    const saved = await setCloudBudgetConfig({ capEur: body.capEur, prices: body.prices });
    return machineAnswer({ budget: await cloudBudgetStatus(), prices: saved.prices });
  } catch (err) {
    if (err instanceof CloudBudgetError) return machineRefusal(err.message, "invalid", 400, { field: err.field });
    return machineFailure(err, "save its cloud budget");
  }
}
