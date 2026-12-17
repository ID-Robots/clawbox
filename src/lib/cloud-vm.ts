import fs from "fs/promises";

/**
 * Does this box run as a ClawBox cloud VM (the trial image)? TASK-3413.
 *
 * The web server's reader of the switch install.sh's `is_cloud_vm` and the
 * nano-tests' `board_is_cloud_vm` read: `/etc/clawbox/cloud-vm.env` (root,
 * 0644) saying `CLAWBOX_CLOUD_VM=1`. The FILE is the only switch, as there —
 * no environment variable arms it. Not the trial flag (`isTrialBox`,
 * `/etc/clawbox/trial.env`): a cloud VM that was never claimed has no
 * trial.env and is still a cloud VM.
 *
 * SERVER ONLY.
 */
export const CLOUD_VM_ENV_PATH = "/etc/clawbox/cloud-vm.env";

/** An assignment of the switch, as bash would source it: the last one wins. */
const CLOUD_VM_LINE = /^\s*(?:export\s+)?CLAWBOX_CLOUD_VM=(.*)$/gm;

export async function isCloudVm(file: string = CLOUD_VM_ENV_PATH): Promise<boolean> {
  let text: string;
  try {
    text = await fs.readFile(/* turbopackIgnore: true */ file, "utf8");
  } catch {
    return false;
  }
  const last = [...text.matchAll(CLOUD_VM_LINE)].at(-1)?.[1].trim();
  return last === "1" || last === '"1"' || last === "'1'";
}
