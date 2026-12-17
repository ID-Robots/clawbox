/**
 * EC2 machines (TASK-3655): a STUB until the EC2 task fills it in.
 *
 * src/lib/coding-machines.ts dispatches acquire, release and test to these for
 * a machine of kind "ec2". Each answers `{ ok: false, reason: "ec2_not_ready" }`
 * today, so an EC2 machine can be saved (its AWS keys in the coding secret
 * store) but is never handed to a run and never reported healthy.
 *
 * The contract the real module keeps: `ec2Acquire` answers the SshTarget of a
 * running, tagged instance whose private key `sshCommand` finds under
 * `sshKeySecretName(machine.id)`; `ec2Release` lets it idle toward its stop;
 * `ec2Test` answers a `MachineTest`. None of them ever answers a secret.
 */
import type { Ec2Machine, MachineTest, SshTarget } from "@/lib/coding-machines-shape";

export type Ec2Refusal = { ok: false; reason: string };

const NOT_READY: Ec2Refusal = { ok: false, reason: "ec2_not_ready" };

export const ec2Acquire: (machine: Ec2Machine, holder: string) => Promise<{ ok: true; target: SshTarget } | Ec2Refusal> =
  async () => ({ ...NOT_READY });

export const ec2Release: (machine: Ec2Machine, holder: string) => Promise<{ ok: true } | Ec2Refusal> =
  async () => ({ ...NOT_READY });

export const ec2Test: (machine: Ec2Machine) => Promise<{ ok: true; test: MachineTest } | Ec2Refusal> =
  async () => ({ ...NOT_READY });
