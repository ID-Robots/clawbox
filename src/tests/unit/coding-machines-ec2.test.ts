/**
 * EC2 machines (src/lib/coding-machines-ec2.ts, TASK-3655).
 *
 * The properties under test: an instance is tagged in its launch call and its
 * host key is pinned before the first contact; the first priced type that
 * launches is used and an unpriced one never is; a warm instance is reused
 * (started again when stopped); an idle one is stopped, one past its lifetime
 * terminated — found again from AWS by tag after a restart; a capped cloud
 * budget refuses a start and stops an instance once its holder lets it go,
 * never before; every Describe filters on this box's tag and every Start,
 * Stop and Terminate is made only after the tag was re-checked on the
 * instance, so an untagged instance or another box's is never touched; the
 * test is a dry run; AWS keys and AWS's own words never come back out.
 *
 * The AWS SDK is mocked by a small in-memory EC2; nothing reaches AWS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import type { Ec2Machine } from "@/lib/coding-machines-shape";

const BOX = "dev_0123456789abcdef";
const OTHER_BOX = "dev_fedcba9876543210";
/** What AWS's error text may carry and no answer, log or error of the box may repeat. */
const ACCOUNT_IN_ERROR = "111122223333";

/** The fields of an EC2 command's input the fake reads. */
interface SendInput {
  DryRun?: boolean;
  Filters?: { Name: string; Values: string[] }[];
  InstanceIds?: string[];
  InstanceType?: string;
  TagSpecifications?: { ResourceType: string; Tags: { Key: string; Value: string }[] }[];
  UserData?: string;
}

interface FakeInstance {
  InstanceId: string;
  InstanceType: string;
  State: { Name: string };
  Tags: { Key: string; Value: string }[];
  PublicIpAddress?: string;
  LaunchTime: Date;
  UserData?: string;
}

interface Call {
  op: string;
  input: Record<string, unknown>;
  /** The instance's tags when a Start, Stop or Terminate reached it. */
  tagsAtCall?: { Key: string; Value: string }[];
}

const aws = vi.hoisted(() => {
  const state = {
    instances: [] as FakeInstance[],
    calls: [] as Call[],
    configs: [] as Record<string, unknown>[],
    /** DescribeInstances ignores its filters: the box must still check the tags itself. */
    lie: false,
    runFails: {} as Record<string, string>,
    describeFails: "",
    next: 0,
    /** Named Describes that answer NotFound this many more times (AWS's eventual consistency). */
    hiddenFor: {} as Record<string, number>,
    /** DescribeInstances of every instance always says there is another page. */
    endlessPages: false,
    imagesFail: "",
    /** The image's block device mappings, when it has any besides what DescribeImages always says. */
    imageMappings: null as { DeviceName: string; Ebs?: Record<string, unknown>; VirtualName?: string }[] | null,
    template: null as { VersionNumber: number; ImageId: string; BlockDeviceMappings?: { DeviceName: string; Ebs?: Record<string, unknown> }[] } | null,
    /** Runs before each call reaches the fake: the moment between two AWS calls (a throw is AWS failing it). */
    hook: null as ((op: string, input: SendInput) => void | Promise<void>) | null,
  };
  const fail = (name: string) => Object.assign(new Error(`${name}: request by account 111122223333 was refused`), { name, $metadata: { httpStatusCode: 400 } });
  const clone = (i: FakeInstance): FakeInstance => ({ ...JSON.parse(JSON.stringify(i)), LaunchTime: new Date(i.LaunchTime) });
  const matches = (i: FakeInstance, filters: { Name: string; Values: string[] }[] | undefined) =>
    (filters ?? []).every((f) => {
      if (!f.Name.startsWith("tag:")) return true;
      const key = f.Name.slice(4);
      return i.Tags.some((t) => t.Key === key && f.Values.includes(t.Value));
    });
  function send(op: string, input: SendInput): unknown {
    const call: Call = { op, input: JSON.parse(JSON.stringify(input ?? {})) };
    state.calls.push(call);
    switch (op) {
      case "DescribeInstances": {
        if (state.describeFails) throw fail(state.describeFails);
        if (input.DryRun) throw fail("DryRunOperation");
        let list = state.instances;
        const ids = input.InstanceIds;
        if (ids) {
          for (const id of ids) {
            if ((state.hiddenFor[id] ?? 0) > 0) {
              state.hiddenFor[id] -= 1;
              throw fail("InvalidInstanceID.NotFound");
            }
            if (!list.some((i) => i.InstanceId === id)) throw fail("InvalidInstanceID.NotFound");
          }
          list = list.filter((i) => ids.includes(i.InstanceId));
        }
        if (!state.lie) list = list.filter((i) => matches(i, input.Filters));
        const out = list.map(clone);
        for (const i of list) if (i.State.Name === "pending") i.State.Name = "running";
        return { Reservations: [{ Instances: out }], ...(state.endlessPages && !ids ? { NextToken: "more" } : {}) };
      }
      case "RunInstances": {
        const type = input.InstanceType ?? "";
        if (state.runFails[type]) throw fail(state.runFails[type]);
        if (input.DryRun) throw fail("DryRunOperation");
        const n = state.next++;
        const instance: FakeInstance = {
          InstanceId: `i-0123456789abcd${(0xe00 + n).toString(16)}`,
          InstanceType: type,
          State: { Name: "pending" },
          Tags: input.TagSpecifications!.find((t) => t.ResourceType === "instance")!.Tags,
          PublicIpAddress: `203.0.113.${10 + n}`,
          LaunchTime: new Date(),
          UserData: input.UserData,
        };
        state.instances.push(instance);
        return { Instances: [clone(instance)] };
      }
      case "StartInstances":
      case "StopInstances":
      case "TerminateInstances": {
        const instance = state.instances.find((i) => i.InstanceId === input.InstanceIds![0])!;
        call.tagsAtCall = JSON.parse(JSON.stringify(instance.Tags));
        if (op === "StartInstances") {
          instance.State.Name = "pending";
          instance.PublicIpAddress = `203.0.113.${100 + state.next++}`;
          instance.LaunchTime = new Date();
        } else {
          instance.State.Name = op === "StopInstances" ? "stopped" : "terminated";
          delete instance.PublicIpAddress;
        }
        return {};
      }
      case "DescribeImages":
        if (state.imagesFail) throw fail(state.imagesFail);
        return { Images: [{ RootDeviceName: "/dev/sda1", ...(state.imageMappings ? { BlockDeviceMappings: state.imageMappings } : {}) }] };
      case "DescribeLaunchTemplateVersions":
        return {
          LaunchTemplateVersions: state.template
            ? [{ VersionNumber: state.template.VersionNumber, LaunchTemplateData: { ImageId: state.template.ImageId, ...(state.template.BlockDeviceMappings ? { BlockDeviceMappings: state.template.BlockDeviceMappings } : {}) } }]
            : [],
        };
      default:
        throw fail("UnknownOperation");
    }
  }
  return { state, send };
});

vi.mock("@aws-sdk/client-ec2", () => {
  const command = (op: string) =>
    class {
      readonly op = op;
      readonly input: Record<string, unknown>;
      constructor(input: Record<string, unknown>) {
        this.input = input;
      }
    };
  class EC2Client {
    constructor(config: Record<string, unknown>) {
      aws.state.configs.push(config);
    }
    async send(c: { op: string; input: Record<string, unknown> }) {
      await aws.state.hook?.(c.op, c.input as SendInput);
      return aws.send(c.op, c.input as SendInput);
    }
    destroy() {}
  }
  return {
    EC2Client,
    DescribeInstancesCommand: command("DescribeInstances"),
    RunInstancesCommand: command("RunInstances"),
    StartInstancesCommand: command("StartInstances"),
    StopInstancesCommand: command("StopInstances"),
    TerminateInstancesCommand: command("TerminateInstances"),
    DescribeImagesCommand: command("DescribeImages"),
    DescribeLaunchTemplateVersionsCommand: command("DescribeLaunchTemplateVersions"),
  };
});

const host = vi.hoisted(() => ({
  machines: [] as unknown[],
  /** Runs inside the next listMachines, after it read the list it answers (one shot). */
  onList: null as (() => Promise<void>) | null,
  ssh: vi.fn(async (_target: unknown, _timeoutMs?: number): Promise<string | null> => null),
  secrets: new Map<string, string>(),
}));

vi.mock("@/lib/coding-machines", () => {
  const body = (id: string) => id.slice(2).toUpperCase();
  return {
    MACHINE_SECRET_SCOPE: "@coding-machines",
    sshKeySecretName: (id: string) => `MACHINE_${body(id)}_SSH_KEY`,
    awsKeySecretNames: (id: string) => ({ accessKeyId: `MACHINE_${body(id)}_AWS_ACCESS_KEY_ID`, secretAccessKey: `MACHINE_${body(id)}_AWS_SECRET_ACCESS_KEY` }),
    listMachines: async () => {
      const listed = host.machines;
      const hook = host.onList;
      host.onList = null;
      await hook?.();
      return listed;
    },
    sshReachable: (target: unknown, timeoutMs?: number) => host.ssh(target, timeoutMs),
  };
});
vi.mock("@/lib/project-secrets", () => ({
  readDeviceSecret: async ({ name }: { name: string }) =>
    host.secrets.has(name) ? { found: true, value: host.secrets.get(name) } : { found: false, reason: "missing" },
  setDeviceSecret: async ({ name, value }: { name: string; value: string }) => {
    host.secrets.set(name, value);
  },
}));
vi.mock("@/lib/portal-heartbeat", () => ({ getOrCreateDeviceId: async () => BOX }));
const notify = vi.hoisted(() => ({
  announceCloudBudget: vi.fn(async (): Promise<boolean | undefined> => undefined),
  buildCloudBudgetNotice: vi.fn(() => "the cloud budget notice"),
}));
vi.mock("@/lib/coding-agent-notify", () => notify);
/** The machines a run still at work or paused was placed on (coding-agent.ts liveRunMachineIds, which the sweep asks). */
const runs = vi.hoisted(() => ({ machines: new Set<string>(), unreadable: false, machinesOn: async () => true }));
vi.mock("@/lib/coding-agent", () => ({
  getMachinesEnabled: () => runs.machinesOn(),
  liveRunMachineIds: () => {
    if (runs.unreadable) throw new Error("the run records could not be read");
    return new Set(runs.machines);
  },
}));

// Assembled, so no source line has the shape of a real key.
const KEY_ID = `${"AK"}IA${"EXAMPLE".padEnd(16, "0")}`;
const KEY_SECRET = `EXAMPLE${"0".repeat(31)}+/`;
const MIN = 60_000;
const HOUR = 60 * MIN;

const MACHINE: Ec2Machine = {
  id: "m-cloud001",
  name: "cloud",
  kind: "ec2",
  user: "ubuntu",
  createdAt: 1,
  region: "eu-central-1",
  instanceTypes: ["t3.large", "m7i.xlarge"],
  ami: "ami-0123456789abcdef0",
  subnetId: "subnet-0123456789abcdef0",
  securityGroupId: "sg-0123456789abcdef0",
  volumeGb: 30,
  idleMinutes: 20,
  ttlHours: 8,
};

const REGISTRY = Symbol.for("clawbox.process-store");
const registry = () => (globalThis as unknown as Record<symbol, Map<string, { idleTimers?: Map<string, ReturnType<typeof setTimeout>> }>>)[REGISTRY];

let root: string;
let restore: () => void;
let ec2: typeof import("@/lib/coding-machines-ec2");
let budget: typeof import("@/lib/coding-machines-budget");
let logs: string[];

async function load() {
  vi.resetModules();
  budget = await import("@/lib/coding-machines-budget");
  ec2 = await import("@/lib/coding-machines-ec2");
  ec2._setEc2TimingForTests({ pollMs: 1, bootWaitMs: 200, sshWaitMs: 200, stoppingWaitMs: 200 });
}

/** The web server restarts: every in-memory map is gone, AWS and the files are not. */
async function restart() {
  for (const t of registry()?.get("coding-machines-ec2")?.idleTimers?.values() ?? []) clearTimeout(t);
  registry()?.delete("coding-machines-ec2");
  await load();
}

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_ROOT");
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-ec2-")));
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  process.env.CLAWBOX_ROOT = root;
  Object.assign(aws.state, { instances: [], calls: [], configs: [], lie: false, runFails: {}, describeFails: "", next: 0, hiddenFor: {}, endlessPages: false, imagesFail: "", imageMappings: null, template: null, hook: null });
  host.machines = [MACHINE];
  host.onList = null;
  runs.machines.clear();
  runs.unreadable = false;
  host.ssh.mockReset();
  host.ssh.mockResolvedValue(null);
  host.secrets.clear();
  host.secrets.set("MACHINE_CLOUD001_AWS_ACCESS_KEY_ID", KEY_ID);
  host.secrets.set("MACHINE_CLOUD001_AWS_SECRET_ACCESS_KEY", KEY_SECRET);
  logs = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
  }
  await restart();
});

afterEach(() => {
  for (const t of registry()?.get("coding-machines-ec2")?.idleTimers?.values() ?? []) clearTimeout(t);
  registry()?.delete("coding-machines-ec2");
  vi.restoreAllMocks();
  restore();
  fs.rmSync(root, { recursive: true, force: true });
});

const ops = (op: string) => aws.state.calls.filter((c) => c.op === op);
const stateOf = (id: string) => aws.state.instances.find((i) => i.InstanceId === id)?.State.Name;
const userData = (i: FakeInstance) => Buffer.from(i.UserData ?? "", "base64").toString("utf8");

function foreign(over: Partial<FakeInstance> & { InstanceId: string }): FakeInstance {
  const instance: FakeInstance = {
    InstanceType: "t3.large",
    State: { Name: "running" },
    Tags: [],
    PublicIpAddress: "203.0.113.200",
    LaunchTime: new Date(Date.now() - 12 * HOUR),
    ...over,
  };
  aws.state.instances.push(instance);
  return instance;
}

describe("a launch", () => {
  it("stamps each attempt when it is made — after the image lookup and a refused type — in its launch tag and its ledger row alike", async () => {
    const sentAt: number[] = [];
    aws.state.runFails["t3.large"] = "InsufficientInstanceCapacity";
    aws.state.hook = async (op) => {
      if (op === "RunInstances") sentAt.push(Date.now());
      // The image lookup takes a while; so does AWS's no for the first type.
      if (op === "DescribeImages" || op === "RunInstances") await new Promise((r) => setTimeout(r, 200));
    };
    expect((await ec2.ec2Acquire(MACHINE, "run-a")).ok).toBe(true);
    const tags = ops("RunInstances").map((c) => Date.parse(((c.input.TagSpecifications as { Tags: { Key: string; Value: string }[] }[])[0].Tags.find((t) => t.Key === "clawbox-launched-at"))!.Value));
    expect(tags).toHaveLength(2);
    // Each within the moment before its own call, never from before the lookup or the first try.
    for (const [i, tag] of tags.entries()) {
      expect(tag).toBeLessThanOrEqual(sentAt[i]);
      expect(sentAt[i] - tag).toBeLessThan(100);
    }
    const [row] = await budget.readCloudLedger();
    expect(row.type).toBe("m7i.xlarge");
    expect(row.startedAt).toBe(tags[1]);
  });

  it("tags the instance in the launch call and pins the host key it hands cloud-init", async () => {
    // What the ledger had pinned at the moment ssh first ran.
    let pinnedAtSsh: string | null = null;
    host.ssh.mockImplementation(async () => {
      pinnedAtSsh = budget.ledgerHostKey(await budget.readCloudLedger(), aws.state.instances[0].InstanceId);
      return null;
    });
    const got = await ec2.ec2Acquire(MACHINE, "run-a");
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    const [run] = ops("RunInstances");
    expect(run.input).toMatchObject({
      InstanceType: "t3.large",
      ImageId: MACHINE.ami,
      SubnetId: MACHINE.subnetId,
      SecurityGroupIds: [MACHINE.securityGroupId],
      MinCount: 1,
      MaxCount: 1,
      BlockDeviceMappings: [{ DeviceName: "/dev/sda1", Ebs: { VolumeSize: 30, VolumeType: "gp3", DeleteOnTermination: true } }],
      MetadataOptions: { HttpTokens: "required" },
    });
    const tags = (run.input.TagSpecifications as { ResourceType: string; Tags: { Key: string; Value: string }[] }[]);
    for (const spec of tags) {
      expect(spec.Tags).toEqual(expect.arrayContaining([
        { Key: "clawbox-coding", Value: BOX },
        { Key: "clawbox-machine", Value: MACHINE.id },
        { Key: "clawbox-launched-at", Value: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) },
      ]));
    }
    expect(tags.map((t) => t.ResourceType)).toEqual(["instance", "volume"]);

    const instance = aws.state.instances[0];
    const data = userData(instance);
    const hostKey = /ed25519_public: (ssh-ed25519 \S+) clawbox-host/.exec(data)?.[1];
    expect(got.target).toEqual({ machineId: MACHINE.id, name: "cloud", host: "203.0.113.10", port: 22, user: "ubuntu", hostKey: `203.0.113.10 ${hostKey}` });
    expect(data).toMatch(/^#cloud-config\n/);
    expect(data).toContain("ssh_deletekeys: true");
    expect(data).toContain(`    -----BEGIN ${"OPENSSH"} PRIVATE KEY-----`);
    // The ledger pinned that key before anything connected to it.
    expect(pinnedAtSsh).toBe(hostKey);
    expect(budget.ledgerHostKey(await budget.readCloudLedger(), instance.InstanceId)).toBe(hostKey);
    expect(host.ssh).toHaveBeenCalledWith(got.target, expect.any(Number));

    // The login key: its private half in the secret store, only its public half in the user-data.
    const login = host.secrets.get("MACHINE_CLOUD001_SSH_KEY")!;
    expect(login.startsWith(`-----BEGIN ${"OPENSSH"} PRIVATE KEY-----\n`)).toBe(true);
    expect(data).toContain(`  - ${ec2.publicKeyOfOpenSsh(login)} clawbox-login`);
    // Its first lines are the same header in every ed25519 key; the private seed is in the ones after.
    for (const line of login.trim().split("\n").slice(3, -1)) expect(data).not.toContain(line);

    // The AWS keys went to the SDK client and nowhere else.
    expect(aws.state.configs[0]).toMatchObject({ region: "eu-central-1", credentials: { accessKeyId: KEY_ID, secretAccessKey: KEY_SECRET } });
    expect(JSON.stringify(aws.state.calls)).not.toContain(KEY_SECRET);
    expect(logs.join("\n")).not.toContain(KEY_SECRET);
    expect(JSON.stringify(got)).not.toContain(KEY_ID);
  });

  it("uses the first instance type that launches", async () => {
    aws.state.runFails["t3.large"] = "InsufficientInstanceCapacity";
    const got = await ec2.ec2Acquire(MACHINE, "run-a");
    expect(got.ok).toBe(true);
    expect(ops("RunInstances").map((c) => c.input.InstanceType)).toEqual(["t3.large", "m7i.xlarge"]);
    expect(aws.state.instances.map((i) => i.InstanceType)).toEqual(["m7i.xlarge"]);
    expect((await budget.readCloudLedger())[0]).toMatchObject({ type: "m7i.xlarge", volumeGb: 30, machineId: MACHINE.id });
  });

  it("tries no other type after an answer that may have launched one anyway", async () => {
    aws.state.runFails["t3.large"] = "InternalError";
    expect(await ec2.ec2Acquire(MACHINE, "run-a")).toEqual({ ok: false, reason: "aws_failed" });
    expect(ops("RunInstances").map((c) => c.input.InstanceType)).toEqual(["t3.large"]);
  });

  it("launches nothing when AWS cannot say which device the disk size is for", async () => {
    aws.state.imagesFail = "InternalError";
    expect(await ec2.ec2Acquire(MACHINE, "run-a")).toEqual({ ok: false, reason: "aws_failed" });
    expect(ops("RunInstances")).toEqual([]);
  });

  it("launches the launch template's version whose image it read the root device of", async () => {
    aws.state.template = { VersionNumber: 3, ImageId: "ami-0123456789abcdef1" };
    const templated: Ec2Machine = { ...MACHINE, ami: undefined, launchTemplate: "lt-0123456789abcdef0" };
    host.machines = [templated];
    expect((await ec2.ec2Acquire(templated, "run-a")).ok).toBe(true);
    // Stop and termination protection are off whatever the template says: the idle stop and the lifetime can end it.
    expect(ops("RunInstances")[0].input).toMatchObject({ LaunchTemplate: { LaunchTemplateId: "lt-0123456789abcdef0", Version: "3" }, DisableApiStop: false, DisableApiTermination: false });
    expect(ops("DescribeImages")[0].input).toEqual({ ImageIds: ["ami-0123456789abcdef1"] });
    // The test's dry run asks for the same.
    aws.state.calls = [];
    await ec2.ec2Test(templated);
    expect(ops("RunInstances").length).toBeGreaterThan(0);
    for (const call of ops("RunInstances")) expect(call.input).toMatchObject({ DryRun: true, DisableApiStop: false, DisableApiTermination: false });
  });

  it.each([
    ["a launch template whose image AWS resolves at launch", () => {
      aws.state.template = { VersionNumber: 4, ImageId: "resolve:ssm:/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id" };
    }, "names no AMI id"],
    ["a launch template that adds an EBS volume", () => {
      aws.state.template = { VersionNumber: 5, ImageId: "ami-0123456789abcdef1", BlockDeviceMappings: [{ DeviceName: "/dev/sdf", Ebs: { VolumeSize: 100 } }] };
    }, "adds EBS volumes"],
    ["an image that maps an EBS volume besides its root", () => {
      aws.state.template = { VersionNumber: 6, ImageId: "ami-0123456789abcdef1" };
      aws.state.imageMappings = [{ DeviceName: "/dev/sda1", Ebs: { VolumeSize: 8 } }, { DeviceName: "/dev/sdb", Ebs: { VolumeSize: 100 } }];
    }, "adds EBS volumes"],
  ])("launches nothing whose disks the cloud budget could not count: %s", async (_case, arrange, said) => {
    arrange();
    const templated: Ec2Machine = { ...MACHINE, ami: undefined, launchTemplate: "lt-0123456789abcdef0" };
    host.machines = [templated];
    expect(await ec2.ec2Acquire(templated, "run-a")).toEqual({ ok: false, reason: "aws_config" });
    expect(ops("RunInstances")).toEqual([]);
    // The test fails as a launch would, and says why — no dry run either.
    const tested = await ec2.ec2Test(templated);
    expect(tested.ok && tested.test.ok).toBe(false);
    expect(tested.ok && tested.message).toContain(said);
    expect(ops("RunInstances")).toEqual([]);
  });

  it("launches an image whose only EBS volume is its root disk (an instance-store mapping costs nothing)", async () => {
    aws.state.imageMappings = [{ DeviceName: "/dev/sda1", Ebs: { VolumeSize: 8 } }, { DeviceName: "/dev/sdb", VirtualName: "ephemeral0" }];
    expect((await ec2.ec2Acquire(MACHINE, "run-a")).ok).toBe(true);
    expect(ops("RunInstances")[0].input).toMatchObject({ BlockDeviceMappings: [{ DeviceName: "/dev/sda1", Ebs: { VolumeSize: 30, DeleteOnTermination: true } }] });
  });

  it("gives up on an AWS call that never answers, and the machine's next work still runs", async () => {
    ec2._setEc2TimingForTests({ callMs: 50 });
    let stalls = 1;
    aws.state.hook = (op) => (op === "DescribeInstances" && stalls-- > 0 ? new Promise<void>(() => {}) : undefined);
    expect(await ec2.ec2Acquire(MACHINE, "run-a")).toEqual({ ok: false, reason: "aws_unreachable" });
    expect((await ec2.ec2Acquire(MACHINE, "run-b")).ok).toBe(true);
  });

  it("ends a launched instance whose readiness check fails, and keeps the reason", async () => {
    let fails = 1;
    aws.state.hook = (op, input) => {
      if (op === "DescribeInstances" && input.InstanceIds && ops("RunInstances").length && fails-- > 0) {
        throw Object.assign(new Error("InternalError"), { name: "InternalError", $metadata: { httpStatusCode: 500 } });
      }
    };
    expect(await ec2.ec2Acquire(MACHINE, "run-a")).toEqual({ ok: false, reason: "aws_failed" });
    expect(stateOf(aws.state.instances[0].InstanceId)).toBe("terminated");
    expect((await budget.readCloudLedger())[0].terminatedAt).not.toBeNull();
  });

  it("starts no type whose price was removed while AWS was asked, and falls back to one that has a price", async () => {
    // A launch: t3.large loses its price while the image is described.
    aws.state.hook = async (op) => {
      if (op === "DescribeImages") await budget.setCloudBudgetConfig({ prices: { instanceHourEur: { "m7i.xlarge": 0.22 }, ebsGbMonthEur: 0.09 } });
    };
    expect((await ec2.ec2Acquire(MACHINE, "run-a")).ok).toBe(true);
    expect(ops("RunInstances").map((c) => c.input.InstanceType)).toEqual(["m7i.xlarge"]);
    await ec2.ec2Release(MACHINE, "run-a");
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    const warm = aws.state.instances[0];
    expect(stateOf(warm.InstanceId)).toBe("stopped");
    // A warm start: m7i.xlarge loses its price during the start's own describe.
    aws.state.hook = async (op, input) => {
      if (op === "DescribeInstances" && input.InstanceIds) await budget.setCloudBudgetConfig({ prices: { instanceHourEur: { "t3.large": 0.09 }, ebsGbMonthEur: 0.09 } });
    };
    aws.state.calls = [];
    expect((await ec2.ec2Acquire(MACHINE, "run-b")).ok).toBe(true);
    expect(ops("StartInstances")).toEqual([]);
    expect(stateOf(warm.InstanceId)).toBe("stopped");
    expect(ops("RunInstances").map((c) => c.input.InstanceType)).toEqual(["t3.large"]);
  });

  it("waits for a new instance AWS does not list yet, rather than giving up on it", async () => {
    aws.state.hiddenFor["i-0123456789abcde00"] = 3;
    const got = await ec2.ec2Acquire(MACHINE, "run-a");
    expect(got.ok).toBe(true);
    expect(stateOf("i-0123456789abcde00")).toBe("running");
  });

  it("never starts a type with no price", async () => {
    await budget.setCloudBudgetConfig({ prices: { instanceHourEur: { "m7i.xlarge": 0.22 }, ebsGbMonthEur: 0.09 } });
    expect((await ec2.ec2Acquire(MACHINE, "run-a")).ok).toBe(true);
    expect(ops("RunInstances").map((c) => c.input.InstanceType)).toEqual(["m7i.xlarge"]);
    await ec2.ec2Release(MACHINE, "run-a");

    aws.state.instances = [];
    aws.state.calls = [];
    await budget.setCloudBudgetConfig({ prices: { instanceHourEur: { "c7i.xlarge": 0.19 }, ebsGbMonthEur: 0.09 } });
    await restart();
    expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "unpriced_type" });
    expect(ops("RunInstances")).toEqual([]);
  });

  it("terminates an instance whose ssh never answers with the pinned key", async () => {
    host.ssh.mockResolvedValue("host_key_changed");
    expect(await ec2.ec2Acquire(MACHINE, "run-a")).toEqual({ ok: false, reason: "host_key_changed" });
    expect(stateOf(aws.state.instances[0].InstanceId)).toBe("terminated");
    expect((await budget.readCloudLedger())[0].terminatedAt).not.toBeNull();
  });
});

describe("warm instances, idle stop and lifetime", () => {
  it("reuses a warm instance, and starts it again once it was stopped idle", async () => {
    const first = await ec2.ec2Acquire(MACHINE, "run-a");
    expect(first.ok).toBe(true);
    const id = aws.state.instances[0].InstanceId;
    await ec2.ec2Release(MACHINE, "run-a");

    // Still warm: handed out again, nothing launched.
    expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual(first);
    await ec2.ec2Release(MACHINE, "run-b");
    expect(ops("RunInstances")).toHaveLength(1);

    // Idle past its stop.
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    expect(stateOf(id)).toBe("stopped");
    const again = await ec2.ec2Acquire(MACHINE, "run-c");
    expect(again.ok && again.target.host).toBe("203.0.113.101");
    expect(ops("StartInstances").map((c) => (c.input.InstanceIds as string[])[0])).toEqual([id]);
    expect(ops("RunInstances")).toHaveLength(1);
    // Two runs of one instance: two ledger entries, one disk.
    const entries = (await budget.readCloudLedger()).filter((e) => e.instanceId === id);
    expect(entries.map((e) => e.stoppedAt === null)).toEqual([false, true]);
  });

  it("stops an idle instance after idleMinutes, never one a holder has", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    const id = aws.state.instances[0].InstanceId;
    await ec2.sweepEc2Machines(Date.now() + 3 * HOUR);
    expect(stateOf(id)).toBe("running");
    await ec2.ec2Release(MACHINE, "run-a");
    await ec2.sweepEc2Machines(Date.now() + 19 * MIN);
    expect(stateOf(id)).toBe("running");
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    expect(stateOf(id)).toBe("stopped");
    expect((await budget.readCloudLedger())[0].stoppedAt).not.toBeNull();
  });

  it("finds the instances again from AWS after a restart: idle ones stop, old ones are terminated", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    const id = aws.state.instances[0].InstanceId;
    // The server goes away with the instance held and never released.
    await restart();
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    expect(stateOf(id)).toBe("stopped");
    await restart();
    await ec2.sweepEc2Machines(Date.now() + 8 * HOUR + MIN);
    expect(stateOf(id)).toBe("terminated");
    const [entry] = await budget.readCloudLedger();
    expect(entry.terminatedAt).not.toBeNull();
  });

  it("keeps the instance of a run that goes on after a restart: not idle-stopped, not stopped while the budget is capped, ended at its lifetime", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    const id = aws.state.instances[0].InstanceId;
    // The server goes away; the run does not (it is reattached), and nobody this server knows holds its instance.
    await restart();
    runs.machines.add(MACHINE.id);
    aws.state.calls = [];
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    expect(stateOf(id)).toBe("running");
    await budget.setCloudBudgetConfig({ capEur: 0 });
    await ec2.sweepEc2Machines(Date.now() + 3 * HOUR);
    expect(stateOf(id)).toBe("running");
    expect(ops("StopInstances")).toEqual([]);
    // The lifetime rule is the held one's: ended even with the run still there.
    await ec2.sweepEc2Machines(Date.now() + 8 * HOUR + MIN);
    expect(stateOf(id)).toBe("terminated");
  });

  it("stops the instance a dead server held once no run is on its machine, and stops nothing while the runs cannot be read", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    const id = aws.state.instances[0].InstanceId;
    await restart();
    runs.unreadable = true;
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    expect(stateOf(id)).toBe("running");
    // Another machine's run is not this one's.
    runs.unreadable = false;
    runs.machines.add("m-other001");
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    expect(stateOf(id)).toBe("stopped");
  });

  it("hands a holder the same instance again after a restart, never another, and forgets the hold once it lets go", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    const first = await ec2.ec2Acquire(MACHINE, holder);
    const id = aws.state.instances[0].InstanceId;
    const file = path.join(root, "data", "coding-machines-holds.json");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).holds).toEqual([{ holder, machineId: MACHINE.id, instanceId: id }]);
    await restart();
    expect(ec2.ec2Holds(MACHINE.id, holder)).toBe(true);
    expect(ec2.ec2Holds(MACHINE.id, "run-b")).toBe(false);
    // Its idle clock is long over, and its run still on: the sweep leaves it, and the close reaches that very instance.
    runs.machines.add(MACHINE.id);
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    aws.state.calls = [];
    expect(await ec2.ec2Acquire(MACHINE, holder)).toEqual(first);
    expect(ops("RunInstances")).toEqual([]);
    expect(ops("StartInstances")).toEqual([]);
    expect(ops("TerminateInstances")).toEqual([]);
    expect(stateOf(id)).toBe("running");
    // Work home, instance let go: nothing is held for it, here or on disk.
    await ec2.ec2Release(MACHINE, holder);
    expect(ec2.ec2Holds(MACHINE.id, holder)).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).holds).toEqual([]);
    await restart();
    expect(ec2.ec2Holds(MACHINE.id, holder)).toBe(false);
  });

  it("hands no other holder an instance a dead server left held: its work may be only there, until its holder lets go or its lifetime ends it", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    const first = await ec2.ec2Acquire(MACHINE, holder);
    const id = aws.state.instances[0].InstanceId;
    // Its run ended while the server was away: no run is on the machine, and its workspace is not closed yet.
    await restart();
    aws.state.calls = [];
    expect(ec2.ec2LeftHeld(MACHINE.id)).toBe(true);
    expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "busy" });
    // Near its lifetime's end too: not terminated to make room for another holder.
    aws.state.instances[0].Tags.find((t) => t.Key === "clawbox-launched-at")!.Value = new Date(Date.now() - 7.5 * HOUR).toISOString();
    expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "busy" });
    expect(stateOf(id)).toBe("running");
    expect(ops("RunInstances")).toEqual([]);
    // The close reaches its instance; let go, the machine is free for the next one.
    expect(await ec2.ec2Acquire(MACHINE, holder)).toEqual(first);
    await ec2.ec2Release(MACHINE, holder);
    expect(ec2.ec2LeftHeld(MACHINE.id)).toBe(false);
    expect((await ec2.ec2Acquire(MACHINE, "run-b")).ok).toBe(true);
    // Never closed: the hold ends with its instance's lifetime, in the acquire's own sweep.
    await restart();
    const last = aws.state.instances.at(-1)!;
    last.Tags.find((t) => t.Key === "clawbox-launched-at")!.Value = new Date(Date.now() - 9 * HOUR).toISOString();
    expect((await ec2.ec2Acquire(MACHINE, "run-c")).ok).toBe(true);
    expect(stateOf(last.InstanceId)).toBe("terminated");
  });

  it("starts the same stopped instance again for a holder a dead server left it, and launches nothing when that instance is gone", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    const id = aws.state.instances[0].InstanceId;
    await restart();
    // No run is on the machine: the sweep stops it, and the hold stands for a later harvest.
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    expect(stateOf(id)).toBe("stopped");
    aws.state.calls = [];
    expect((await ec2.ec2Acquire(MACHINE, holder)).ok).toBe(true);
    expect(ops("StartInstances").map((c) => (c.input.InstanceIds as string[])[0])).toEqual([id]);
    expect(ops("RunInstances")).toEqual([]);
    // Ended in AWS meanwhile (a restart later): refused, and no instance launched in its place.
    await restart();
    aws.state.instances[0].State.Name = "terminated";
    aws.state.calls = [];
    expect(await ec2.ec2Acquire(MACHINE, holder)).toEqual({ ok: false, reason: "aws_failed" });
    expect(ops("RunInstances")).toEqual([]);
    expect(ec2.ec2Holds(MACHINE.id, holder)).toBe(false);
  });

  it("hands a holder its own running instance back while the budget is capped — its run's work is there — and starts nothing; a stopped one is not started", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    const first = await ec2.ec2Acquire(MACHINE, holder);
    const id = aws.state.instances[0].InstanceId;
    await restart();
    runs.machines.add(MACHINE.id);
    await budget.setCloudBudgetConfig({ capEur: 0 });
    // Every other holder is refused as ever.
    expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "budget_capped" });
    aws.state.calls = [];
    expect(await ec2.ec2Acquire(MACHINE, holder)).toEqual(first);
    expect(ops("RunInstances")).toEqual([]);
    expect(ops("StartInstances")).toEqual([]);
    // Its run over and the instance stopped for the cap: a start is a new spend, and refused.
    await restart();
    runs.machines.clear();
    await ec2.sweepEc2Machines();
    expect(stateOf(id)).toBe("stopped");
    aws.state.calls = [];
    expect(await ec2.ec2Acquire(MACHINE, holder)).toEqual({ ok: false, reason: "budget_capped" });
    expect(ops("StartInstances")).toEqual([]);
    expect(ops("RunInstances")).toEqual([]);
  });

  it("does not take a holds file it cannot read for an empty one: no other holder and no removal gets the machine, the file is not written over, and it is read again once it can be", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    const first = await ec2.ec2Acquire(MACHINE, holder);
    const id = aws.state.instances[0].InstanceId;
    const file = path.join(root, "data", "coding-machines-holds.json");
    const good = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, "{ not json");
    await restart();
    aws.state.calls = [];
    expect(ec2.ec2LeftHeld(MACHINE.id)).toBe(true);
    expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "busy" });
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: false, reason: "busy" });
    expect(ops("TerminateInstances")).toEqual([]);
    expect(ops("RunInstances")).toEqual([]);
    expect(stateOf(id)).toBe("running");
    expect(fs.readFileSync(file, "utf8")).toBe("{ not json");
    // Readable again, in the same server: the holder is known, and handed its own instance.
    fs.writeFileSync(file, good);
    expect(ec2.ec2Holds(MACHINE.id, holder)).toBe(true);
    expect(await ec2.ec2Acquire(MACHINE, holder)).toEqual(first);
    expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "busy" });
  });

  it("stops no instance under a live run while the holds file cannot be read — not idle, not for the capped budget — and does once no run is on its machine", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    const id = aws.state.instances[0].InstanceId;
    fs.writeFileSync(path.join(root, "data", "coding-machines-holds.json"), "{ not json");
    await restart();
    runs.machines.add(MACHINE.id);
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    expect(stateOf(id)).toBe("running");
    await budget.setCloudBudgetConfig({ capEur: 0 });
    await ec2.sweepEc2Machines(Date.now() + 22 * MIN);
    expect(stateOf(id)).toBe("running");
    expect(ops("StopInstances")).toEqual([]);
    runs.machines.clear();
    await ec2.sweepEc2Machines(Date.now() + 23 * MIN);
    expect(stateOf(id)).toBe("stopped");
  });

  it("stops no instance under a live run when the holds file can be read again in the middle of the sweep", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    const id = aws.state.instances[0].InstanceId;
    const file = path.join(root, "data", "coding-machines-holds.json");
    const good = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, "{ not json");
    // Running and not counted: the sweep records its run between its two reads of the holds.
    await budget.ledgerStopped(id, Date.now());
    await restart();
    runs.machines.add(MACHINE.id);
    const rename = fs.promises.rename;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      await rename(from, to);
      if (String(to).endsWith("coding-machines-ledger.json")) fs.writeFileSync(file, good);
    });
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    expect(fs.readFileSync(file, "utf8")).toBe(good);
    expect(stateOf(id)).toBe("running");
    expect(ops("StopInstances")).toEqual([]);
  });

  it("stops no instance under a live run when only the sweep's first read of the holds file fails", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    const id = aws.state.instances[0].InstanceId;
    await restart();
    runs.machines.add(MACHINE.id);
    const read = fs.readFileSync;
    let failed = 0;
    vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(file).endsWith("coding-machines-holds.json") && !failed++) throw Object.assign(new Error("EIO"), { code: "EIO" });
      return (read as (...a: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.readFileSync);
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    expect(failed).toBeGreaterThan(1);
    expect(stateOf(id)).toBe("running");
    expect(ops("StopInstances")).toEqual([]);
  });

  it("frees a machine whose holds file stays unreadable once it has no instance left, and brings no ended hold back when the file can be read again", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    const old = aws.state.instances[0];
    const file = path.join(root, "data", "coding-machines-holds.json");
    const good = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, "{ not json");
    await restart();
    old.Tags.find((t) => t.Key === "clawbox-launched-at")!.Value = new Date(Date.now() - 9 * HOUR).toISOString();
    expect((await ec2.ec2Acquire(MACHINE, "run-b")).ok).toBe(true);
    expect(stateOf(old.InstanceId)).toBe("terminated");
    expect(fs.readFileSync(file, "utf8")).toBe("{ not json");
    fs.writeFileSync(file, good);
    expect(ec2.ec2Holds(MACHINE.id, holder)).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).holds).toEqual([{ holder: "run-b", machineId: MACHINE.id, instanceId: aws.state.instances[1].InstanceId }]);
  });

  it("hands a holder that asks twice at once its one instance both times, in its last hour too, and never terminates it", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    const first = await ec2.ec2Acquire(MACHINE, holder);
    const id = aws.state.instances[0].InstanceId;
    await restart();
    aws.state.instances[0].Tags.find((t) => t.Key === "clawbox-launched-at")!.Value = new Date(Date.now() - 7.5 * HOUR).toISOString();
    aws.state.calls = [];
    // A pause's stop and the team's close, both right after a restart.
    expect(await Promise.all([ec2.ec2Acquire(MACHINE, holder, true), ec2.ec2Acquire(MACHINE, holder, true)])).toEqual([first, first]);
    expect(ops("TerminateInstances")).toEqual([]);
    expect(ops("RunInstances")).toEqual([]);
    expect(stateOf(id)).toBe("running");
  });

  it("launches nothing for a harvest whose instance a sweep just before it found ended", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    await restart();
    aws.state.instances[0].State.Name = "terminated";
    aws.state.calls = [];
    // Asked while the hold stood; the sweep queued before it forgets the hold first.
    expect(ec2.ec2Holds(MACHINE.id, holder)).toBe(true);
    await ec2.sweepEc2Machines();
    expect(ec2.ec2Holds(MACHINE.id, holder)).toBe(false);
    expect(await ec2.ec2Acquire(MACHINE, holder, true)).toEqual({ ok: false, reason: "aws_failed" });
    expect(ops("RunInstances")).toEqual([]);
  });

  it("forgets the hold on an instance AWS no longer lists once AWS says it is ended, so its holder is not refused for good", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    await restart();
    // Gone from AWS altogether: NotFound by name, past the time a new id takes to show.
    aws.state.instances = [];
    await ec2.sweepEc2Machines(Date.now() + 11 * MIN);
    expect(ec2.ec2Holds(MACHINE.id, holder)).toBe(false);
  });

  it("does not end a machine being removed while a dead server's holder has not brought its work back: until it lets go, its instance ends, or AWS refuses the keys", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    const id = aws.state.instances[0].InstanceId;
    // Its run ended while the server was away: no run is on the machine, and its workspace is not closed yet.
    await restart();
    aws.state.calls = [];
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: false, reason: "busy" });
    // Not listed by AWS for a moment: not known to be ended, so still its own.
    aws.state.hiddenFor[id] = 1;
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: false, reason: "busy" });
    expect(ops("TerminateInstances")).toEqual([]);
    expect(stateOf(id)).toBe("running");
    expect(ec2.ec2Holds(MACHINE.id, holder)).toBe(true);
    // Keys AWS refuses could neither end it nor bring the work back: said so, the hold still there for the removal to ask the owner about.
    aws.state.describeFails = "AuthFailure";
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: false, reason: "aws_auth" });
    expect(ec2.ec2Holds(MACHINE.id, holder)).toBe(true);
    expect(ec2.ec2LeftHeld(MACHINE.id)).toBe(true);
    // The owner's discard names that hold: the same when asked again, another without it.
    const asked = ec2.ec2KeptDigest(MACHINE.id);
    expect(ec2.ec2KeptDigest(MACHINE.id)).toBe(asked);
    ec2.ec2ForgetKept(MACHINE.id);
    expect(ec2.ec2Holds(MACHINE.id, holder)).toBe(false);
    expect(ec2.ec2KeptDigest(MACHINE.id)).not.toBe(asked);
  });

  it("ends a machine being removed once a dead server's holder let go, or its instance is past its lifetime", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    await restart();
    // The close reaches its instance and lets it go.
    expect((await ec2.ec2Acquire(MACHINE, holder)).ok).toBe(true);
    await ec2.ec2Release(MACHINE, holder);
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: true });
    expect(stateOf(aws.state.instances[0].InstanceId)).toBe("terminated");
    // Never closed: past its lifetime the removal's own sweep ends the hold with the instance.
    await ec2.ec2Acquire(MACHINE, holder);
    await restart();
    const last = aws.state.instances.at(-1)!;
    last.Tags.find((t) => t.Key === "clawbox-launched-at")!.Value = new Date(Date.now() - 9 * HOUR).toISOString();
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: true });
    expect(stateOf(last.InstanceId)).toBe("terminated");
  });

  it("ends no instance whose work a close marked kept while its machine was being removed, until the owner discards that work", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    const id = aws.state.instances[0].InstanceId;
    await restart();
    aws.state.calls = [];
    // The close cannot acquire a machine being removed: it keeps the work, in the removal's own sweep.
    aws.state.hook = (op) => {
      if (op !== "DescribeInstances") return;
      aws.state.hook = null;
      expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
    };
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: false, reason: "kept_work" });
    // Kept before the removal's turn came: the same, and a discard of other work changes nothing.
    expect(await ec2.ec2Forget(MACHINE, "0123456789abcdef")).toEqual({ ok: false, reason: "kept_work" });
    expect(ops("TerminateInstances")).toEqual([]);
    expect(stateOf(id)).toBe("running");
    expect(await ec2.ec2Forget(MACHINE, ec2.ec2KeptDigest(MACHINE.id))).toEqual({ ok: true });
    expect(stateOf(id)).toBe("terminated");
  });

  it("terminates at its lifetime even while held", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    const id = aws.state.instances[0].InstanceId;
    await ec2.sweepEc2Machines(Date.now() + 7 * HOUR);
    expect(stateOf(id)).toBe("running");
    await ec2.sweepEc2Machines(Date.now() + 8 * HOUR + MIN);
    expect(stateOf(id)).toBe("terminated");
  });

  it("terminates its own tagged instances it has no pinned host key for, and a removed machine's", async () => {
    const launchedAt = new Date().toISOString();
    const tags = (machine: string) => [
      { Key: "clawbox-coding", Value: BOX },
      { Key: "clawbox-machine", Value: machine },
      { Key: "clawbox-launched-at", Value: launchedAt },
    ];
    foreign({ InstanceId: "i-0aaaaaaaaaaaaaaa1", Tags: tags(MACHINE.id) });
    foreign({ InstanceId: "i-0aaaaaaaaaaaaaaa2", Tags: tags("m-removed1") });
    await ec2.sweepEc2Machines();
    expect(stateOf("i-0aaaaaaaaaaaaaaa1")).toBe("terminated");
    expect(stateOf("i-0aaaaaaaaaaaaaaa2")).toBe("terminated");
  });

  it("ends no held instance, and none that keeps work, because the ledger with its host key is gone: stopped once let go", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    const id = aws.state.instances[0].InstanceId;
    // The owner deletes a corrupt ledger: every instance is without a known host key.
    fs.rmSync(path.join(root, "data", "coding-machines-ledger.json"));
    await ec2.sweepEc2Machines();
    expect(stateOf(id)).toBe("running");
    expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
    await ec2.ec2Release(MACHINE, holder);
    await ec2.sweepEc2Machines();
    expect(ops("TerminateInstances")).toEqual([]);
    expect(stateOf(id)).toBe("stopped");
    // The work came back: ended like any other without a known host key.
    ec2.ec2KeepWork(MACHINE.id, holder, false);
    await ec2.sweepEc2Machines();
    expect(stateOf(id)).toBe("terminated");
  });

  it("never ends an instance whose work a close marks kept while the sweep describes it again before the terminate", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    const instance = aws.state.instances[0];
    instance.Tags = instance.Tags.map((t) => (t.Key === "clawbox-launched-at" ? { ...t, Value: new Date(Date.now() - 9 * HOUR).toISOString() } : t));
    aws.state.hook = (op, input) => {
      if (op !== "DescribeInstances" || !input.InstanceIds) return;
      aws.state.hook = null;
      expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
    };
    await ec2.sweepEc2Machines();
    expect(aws.state.hook).toBeNull();
    expect(ops("TerminateInstances")).toEqual([]);
    await ec2.ec2Release(MACHINE, holder);
    await ec2.sweepEc2Machines();
    expect(ops("TerminateInstances")).toEqual([]);
    expect(stateOf(instance.InstanceId)).toBe("stopped");
  });

  it("goes on with the other instances when AWS refuses one its terminate or its stop", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    const first = aws.state.instances[0].InstanceId;
    expect(ec2.ec2KeepWork(MACHINE.id, "run-a", true)).toBe(true);
    await ec2.ec2Release(MACHINE, "run-a");
    await ec2.ec2Acquire(MACHINE, "run-b");
    const second = aws.state.instances[1].InstanceId;
    await ec2.ec2Release(MACHINE, "run-b");
    ec2.ec2KeepWork(MACHINE.id, "run-a", false);
    // Protected in the AWS console, say.
    aws.state.hook = (op, input) => {
      if ((op === "StopInstances" || op === "TerminateInstances") && input.InstanceIds![0] === first) throw Object.assign(new Error("no"), { name: "OperationNotPermitted", $metadata: { httpStatusCode: 400 } });
    };
    await ec2.sweepEc2Machines(Date.now() + HOUR);
    expect([stateOf(first), stateOf(second)]).toEqual(["running", "stopped"]);
    await ec2.sweepEc2Machines(Date.now() + 9 * HOUR);
    expect([stateOf(first), stateOf(second)]).toEqual(["running", "terminated"]);
    // Still counted: it still costs.
    expect([...budget.liveLedgerInstances(await budget.readCloudLedger()).keys()]).toEqual([first]);
    expect(logs.some((l) => l.includes(`terminate of ${first} failed: OperationNotPermitted`))).toBe(true);
  });

  it("never takes the instance of a machine added while the sweep ran for an orphan", async () => {
    const added = { ...MACHINE, id: "m-added001", name: "added" };
    const tags = [
      { Key: "clawbox-coding", Value: BOX },
      { Key: "clawbox-machine", Value: added.id },
      { Key: "clawbox-launched-at", Value: new Date().toISOString() },
    ];
    // Added — and its first instance launched — after the sweep read the machines, before it listed the instances.
    aws.state.hook = async (op, input) => {
      if (op !== "DescribeInstances" || input.InstanceIds || host.machines.length > 1) return;
      host.machines = [MACHINE, added];
      foreign({ InstanceId: "i-0aaaaaaaaaaaaaaa3", Tags: tags, LaunchTime: new Date() });
    };
    await ec2.sweepEc2Machines();
    expect(stateOf("i-0aaaaaaaaaaaaaaa3")).toBe("running");
    expect(ops("TerminateInstances")).toEqual([]);
  });

  it("never stops counting the instance of a machine added between its ledger row and the sweep's look at the machines", async () => {
    const added = { ...MACHINE, id: "m-added002", name: "added" };
    // Added, launched and counted while the sweep reads the machines (the list it answers is from before).
    host.onList = async () => {
      host.machines = [MACHINE, added];
      await budget.ledgerStarted({ instanceId: "i-0aaaaaaaaaaaaaaa4", machineId: added.id, type: "t3.large", volumeGb: 30, at: Date.now() });
    };
    await ec2.sweepEc2Machines();
    expect(budget.liveLedgerInstances(await budget.readCloudLedger()).get("i-0aaaaaaaaaaaaaaa4")).toBe(added.id);
  });

  it("keeps counting a removed machine's instance AWS has said nothing about: its removal could not end it (keys AWS refused)", async () => {
    await budget.ledgerStarted({ instanceId: "i-0aaaaaaaaaaaaaaa5", machineId: "m-removed2", type: "t3.large", volumeGb: 30, at: Date.now() });
    await ec2.sweepEc2Machines();
    expect(budget.liveLedgerInstances(await budget.readCloudLedger()).get("i-0aaaaaaaaaaaaaaa5")).toBe("m-removed2");
  });

  it.skipIf(process.getuid?.() === 0)("refuses the removal while the ended instances cannot be counted ended: nothing would close their rows once the machine is gone", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    const id = aws.state.instances[0].InstanceId;
    fs.chmodSync(path.join(root, "data"), 0o500);
    try {
      expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: false, reason: "ledger_unwritable" });
    } finally {
      fs.chmodSync(path.join(root, "data"), 0o700);
    }
    expect(stateOf(id)).toBe("terminated");
    // Tried again: AWS says it is gone, and its row closes.
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: true });
    expect(budget.liveLedgerInstances(await budget.readCloudLedger()).has(id)).toBe(false);
  });

  it("refuses the removal while the ledger cannot be read: an instance only it counts could be left running", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    fs.writeFileSync(path.join(root, "data", "coding-machines-ledger.json"), "{ not json");
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: false, reason: "ledger_unwritable" });
  });

  it("terminates every instance of a machine being removed", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: true });
    expect(stateOf(aws.state.instances[0].InstanceId)).toBe("terminated");
  });

  it("refuses the removal while an instance is not confirmed ended, or the list was cut short", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    await ec2.ec2Release(MACHINE, "run-a");
    const id = aws.state.instances[0].InstanceId;
    aws.state.hiddenFor[id] = 1;
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: false, reason: "aws_failed" });
    expect(stateOf(id)).toBe("running");
    aws.state.endlessPages = true;
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: false, reason: "aws_failed" });
    aws.state.endlessPages = false;
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: true });
  });

  it("closes no ledger entry from a list of instances that was cut short", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    await ec2.ec2Release(MACHINE, "run-a");
    const id = aws.state.instances[0].InstanceId;
    // Not listed (AWS answered more pages than the box reads): not known to be gone.
    aws.state.instances = aws.state.instances.filter((i) => i.InstanceId !== id);
    aws.state.endlessPages = true;
    await ec2.sweepEc2Machines();
    expect(budget.liveLedgerInstances(await budget.readCloudLedger()).has(id)).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("stops a warm instance again, never hands it out, when its start cannot be counted", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    await ec2.ec2Release(MACHINE, "run-a");
    const instance = aws.state.instances[0];
    instance.State.Name = "stopped";
    await budget.ledgerStopped(instance.InstanceId, Date.now());
    fs.chmodSync(path.join(root, "data"), 0o500);
    try {
      expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "ledger_unwritable" });
    } finally {
      fs.chmodSync(path.join(root, "data"), 0o700);
    }
    expect(ops("StartInstances")).toHaveLength(1);
    expect(stateOf(instance.InstanceId)).toBe("stopped");
  });

  it.skipIf(process.getuid?.() === 0)("never hands out a started instance whose stop failed while it is not counted, and the sweep stops it", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    await ec2.ec2Release(MACHINE, "run-a");
    const instance = aws.state.instances[0];
    instance.State.Name = "stopped";
    await budget.ledgerStopped(instance.InstanceId, Date.now());
    aws.state.hook = (op) => {
      if (op === "StopInstances") throw Object.assign(new Error("InternalError"), { name: "InternalError", $metadata: { httpStatusCode: 500 } });
    };
    fs.chmodSync(path.join(root, "data"), 0o500);
    try {
      expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "ledger_unwritable" });
      // Started, and the stop after the failed count failed too: it runs uncounted.
      expect(stateOf(instance.InstanceId)).toBe("running");
      // Its run still cannot be recorded: not handed out (a launch is tried, and refused, instead).
      expect(await ec2.ec2Acquire(MACHINE, "run-c")).toEqual({ ok: false, reason: "ledger_unwritable" });
      aws.state.hook = null;
      await ec2.sweepEc2Machines();
    } finally {
      fs.chmodSync(path.join(root, "data"), 0o700);
    }
    expect(stateOf(instance.InstanceId)).toBe("stopped");
  });

  it("keeps counting an instance missing from the list until AWS says by name that it is gone", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    await ec2.ec2Release(MACHINE, "run-a");
    const instance = aws.state.instances[0];
    const id = instance.InstanceId;
    // Missing from the box's list, yet AWS still has it: counted on.
    instance.Tags = instance.Tags.map((t) => (t.Key === "clawbox-coding" ? { ...t, Value: OTHER_BOX } : t));
    await ec2.sweepEc2Machines();
    expect(budget.liveLedgerInstances(await budget.readCloudLedger()).has(id)).toBe(true);
    // AWS answers the named Describe InvalidInstanceID.NotFound, past the time a new id takes to show: closed.
    aws.state.instances = [];
    await ec2.sweepEc2Machines(Date.now() + 11 * MIN);
    expect(budget.liveLedgerInstances(await budget.readCloudLedger()).has(id)).toBe(false);
  });

  it("keeps counting a new instance that neither the list nor its name shows yet, and ends it once AWS shows it", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    await ec2.ec2Release(MACHINE, "run-a");
    const [instance] = aws.state.instances;
    // Listed by nobody, NotFound by name: a new id AWS does not show yet, not a terminated one.
    aws.state.instances = [];
    await ec2.sweepEc2Machines();
    expect(budget.liveLedgerInstances(await budget.readCloudLedger()).has(instance.InstanceId)).toBe(true);
    aws.state.instances = [instance];
    await ec2.sweepEc2Machines(Date.now() + 8 * HOUR + MIN);
    expect(stateOf(instance.InstanceId)).toBe("terminated");
    expect(budget.liveLedgerInstances(await budget.readCloudLedger()).has(instance.InstanceId)).toBe(false);
  });

  it("refuses the removal while a counted instance AWS does not list yet is not confirmed ended", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    await ec2.ec2Release(MACHINE, "run-a");
    const id = aws.state.instances[0].InstanceId;
    // Not in the list, NotFound by name: a new id, not known to be ended.
    aws.state.instances = [];
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: false, reason: "aws_failed" });
    expect(budget.liveLedgerInstances(await budget.readCloudLedger()).has(id)).toBe(true);
    // Launched longer ago than a new id takes to show: NotFound is an end, and the removal goes ahead.
    await budget.updateCloudLedger((entries) => {
      for (const e of entries) e.startedAt -= 11 * MIN;
    });
    expect(await ec2.ec2Forget(MACHINE)).toEqual({ ok: true });
    expect(budget.liveLedgerInstances(await budget.readCloudLedger()).has(id)).toBe(false);
  });

  it("refuses a warm start and a launch before AWS when the ledger has no room to count them", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    await ec2.ec2Release(MACHINE, "run-a");
    const instance = aws.state.instances[0];
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    expect(stateOf(instance.InstanceId)).toBe("stopped");
    // Full: entries that can still cost (another machine's stopped instances, their disks).
    const at = Date.now() - MIN;
    await budget.updateCloudLedger((entries) => {
      for (let n = 0; n < 5_000; n++) {
        entries.push({ instanceId: `i-${n.toString(16).padStart(17, "0")}`, machineId: "m-cloud009", type: "t3.large", volumeGb: 0, startedAt: at, stoppedAt: at, terminatedAt: null });
      }
    });
    aws.state.calls = [];
    expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "ledger_unwritable" });
    expect(ops("StartInstances")).toEqual([]);
    instance.State.Name = "terminated";
    expect(await ec2.ec2Acquire(MACHINE, "run-c")).toEqual({ ok: false, reason: "ledger_unwritable" });
    expect(ops("RunInstances")).toEqual([]);
  });

  it("lets one of two machines' starts through when the ledger has room for one: no AWS start without its ledger row", async () => {
    const OTHER: Ec2Machine = { ...MACHINE, id: "m-cloud002", name: "cloud-2" };
    host.machines = [MACHINE, OTHER];
    host.secrets.set("MACHINE_CLOUD002_AWS_ACCESS_KEY_ID", KEY_ID);
    host.secrets.set("MACHINE_CLOUD002_AWS_SECRET_ACCESS_KEY", KEY_SECRET);
    // Room for one: 4,999 entries that can still cost, and this month's terminated ones, which no longer can and do not count.
    const at = Date.now() - MIN;
    await budget.updateCloudLedger((entries) => {
      for (let n = 0; n < 5_009; n++) {
        entries.push({ instanceId: `i-${n.toString(16).padStart(17, "0")}`, machineId: "m-cloud009", type: "t3.large", volumeGb: 0, startedAt: at, stoppedAt: at, terminatedAt: n < 4_999 ? null : at });
      }
    });
    // Each launch call takes a while: the other machine's start asks for room meanwhile.
    aws.state.hook = async (op) => {
      if (op === "RunInstances") await new Promise((resolve) => setTimeout(resolve, 50));
    };
    const results = await Promise.all([ec2.ec2Acquire(MACHINE, "run-a"), ec2.ec2Acquire(OTHER, "run-b")]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: "ledger_unwritable" }]);
    // One launch, and it is counted: none ran uncounted, none was ended for want of a row.
    expect(ops("RunInstances")).toHaveLength(1);
    expect(ops("TerminateInstances")).toEqual([]);
    const live = budget.liveLedgerInstances(await budget.readCloudLedger());
    expect(aws.state.instances.map((i) => live.has(i.InstanceId))).toEqual([true]);
  });

  it("keeps an instance whose work was not brought back: stopped, never terminated, at its lifetime's end, and handed again to that harvest", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    const instance = aws.state.instances[0];
    const id = instance.InstanceId;
    expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
    await ec2.ec2Release(MACHINE, holder);
    // Its lifetime is over.
    instance.Tags = instance.Tags.map((t) => (t.Key === "clawbox-launched-at" ? { ...t, Value: new Date(Date.now() - 9 * HOUR).toISOString() } : t));
    aws.state.calls = [];
    await ec2.sweepEc2Machines();
    await ec2.sweepEc2Machines(Date.now() + HOUR);
    expect(ops("TerminateInstances")).toEqual([]);
    expect(ops("StopInstances").map((c) => (c.input.InstanceIds as string[])[0])).toEqual([id]);
    expect(stateOf(id)).toBe("stopped");
    // Its disk is still counted.
    expect(budget.liveLedgerInstances(await budget.readCloudLedger()).has(id)).toBe(true);
    // Another task's acquire neither takes it nor ends it: a new instance.
    expect((await ec2.ec2Acquire(MACHINE, "run-b")).ok).toBe(true);
    await ec2.ec2Release(MACHINE, "run-b");
    expect(stateOf(id)).toBe("stopped");
    expect(ops("RunInstances")).toHaveLength(1);
    // The later harvest: that same instance, started again — never a new one.
    aws.state.calls = [];
    const again = await ec2.ec2Acquire(MACHINE, holder);
    expect(again.ok).toBe(true);
    expect(ops("StartInstances").map((c) => (c.input.InstanceIds as string[])[0])).toEqual([id]);
    expect(ops("RunInstances")).toEqual([]);
    // Its work came back: under the usual rules again, and its lifetime is over.
    expect(ec2.ec2KeepWork(MACHINE.id, holder, false)).toBe(false);
    await ec2.ec2Release(MACHINE, holder);
    await ec2.sweepEc2Machines();
    expect(stateOf(id)).toBe("terminated");
  });

  it("never hands the instance it holds for one holder to another: busy until it is released", async () => {
    expect((await ec2.ec2Acquire(MACHINE, "run-a")).ok).toBe(true);
    aws.state.calls = [];
    expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "busy" });
    expect(ops("RunInstances")).toEqual([]);
    // The same holder asking again is handed its own.
    expect((await ec2.ec2Acquire(MACHINE, "run-a")).ok).toBe(true);
    await ec2.ec2Release(MACHINE, "run-a");
    expect((await ec2.ec2Acquire(MACHINE, "run-b")).ok).toBe(true);
    expect(ops("RunInstances")).toEqual([]);
  });

  it("never hands an instance that keeps one task's work to another task, even with life left", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    const id = aws.state.instances[0].InstanceId;
    expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
    await ec2.ec2Release(MACHINE, holder);
    aws.state.calls = [];
    expect((await ec2.ec2Acquire(MACHINE, "run-b")).ok).toBe(true);
    expect(ops("RunInstances")).toHaveLength(1);
    expect(aws.state.instances.find((i) => i.InstanceId !== id)).toBeDefined();
    // The harvest still gets its own.
    await ec2.ec2Release(MACHINE, "run-b");
    aws.state.calls = [];
    expect((await ec2.ec2Acquire(MACHINE, holder)).ok).toBe(true);
    expect(ops("RunInstances")).toEqual([]);
  });

  it("remembers an instance that keeps work across a restart: stopped, not terminated, at its lifetime's end; forgotten with its machine", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    const instance = aws.state.instances[0];
    expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
    await ec2.ec2Release(MACHINE, holder);
    await restart();
    // What a removal asks before it ends anything: this machine's instance keeps work, no other's.
    expect(ec2.ec2KeepsWork(MACHINE.id)).toBe(true);
    expect(ec2.ec2KeepsWork("m-other001")).toBe(false);
    instance.Tags = instance.Tags.map((t) => (t.Key === "clawbox-launched-at" ? { ...t, Value: new Date(Date.now() - 9 * HOUR).toISOString() } : t));
    aws.state.calls = [];
    await ec2.sweepEc2Machines();
    expect(ops("TerminateInstances")).toEqual([]);
    expect(stateOf(instance.InstanceId)).toBe("stopped");
    // The harvest after the restart: that same instance.
    aws.state.calls = [];
    expect((await ec2.ec2Acquire(MACHINE, holder)).ok).toBe(true);
    expect(ops("StartInstances").map((c) => (c.input.InstanceIds as string[])[0])).toEqual([instance.InstanceId]);
    // Removed with its machine (coding-machines.ts calls this once the removal is written): nothing of it is kept for a later server.
    expect(await ec2.ec2Forget(MACHINE, ec2.ec2KeptDigest(MACHINE.id))).toEqual({ ok: true });
    ec2.ec2ForgetKept(MACHINE.id);
    expect(JSON.parse(fs.readFileSync(path.join(root, "data", ec2.KEPT_WORK_FILE_NAME), "utf8")).kept).toEqual([]);
  });

  it("keeps the instance a dead server left held when its holder could not be handed it again: stopped, never terminated, at its lifetime's end, and still kept after a second failed close", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    const instance = aws.state.instances[0];
    const id = instance.InstanceId;
    await restart();
    // The sweep stopped it for the cap, so the close's acquire is refused a start.
    await budget.setCloudBudgetConfig({ capEur: 0 });
    await ec2.sweepEc2Machines();
    expect(stateOf(id)).toBe("stopped");
    expect(await ec2.ec2Acquire(MACHINE, holder)).toEqual({ ok: false, reason: "budget_capped" });
    // Only its holder's work is there to keep.
    expect(ec2.ec2KeepWork(MACHINE.id, "run-b", true)).toBe(false);
    expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
    expect(ec2.ec2LeftHeld(MACHINE.id)).toBe(false);
    await budget.setCloudBudgetConfig({ capEur: 200 });
    // Another task meanwhile gets a new instance, and the machine's hold with it; a second failed close keeps the first one's.
    expect((await ec2.ec2Acquire(MACHINE, "run-b")).ok).toBe(true);
    expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
    await ec2.ec2Release(MACHINE, "run-b");
    await restart();
    instance.Tags = instance.Tags.map((t) => (t.Key === "clawbox-launched-at" ? { ...t, Value: new Date(Date.now() - 9 * HOUR).toISOString() } : t));
    aws.state.calls = [];
    await ec2.sweepEc2Machines();
    expect(ops("TerminateInstances")).toEqual([]);
    expect(stateOf(id)).toBe("stopped");
    // The later harvest is handed that same instance.
    expect((await ec2.ec2Acquire(MACHINE, holder)).ok).toBe(true);
    expect(ops("StartInstances").map((c) => (c.input.InstanceIds as string[])[0])).toEqual([id]);
    expect(ops("RunInstances")).toEqual([]);
  });

  it("never writes over a kept-work list it could not read, and terminates nothing at its lifetime's end meanwhile", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    await ec2.ec2Release(MACHINE, "run-a");
    const instance = aws.state.instances[0];
    const file = path.join(root, "data", ec2.KEPT_WORK_FILE_NAME);
    fs.writeFileSync(file, "{ not json");
    await restart();
    instance.Tags = instance.Tags.map((t) => (t.Key === "clawbox-launched-at" ? { ...t, Value: new Date(Date.now() - 9 * HOUR).toISOString() } : t));
    aws.state.calls = [];
    await ec2.sweepEc2Machines();
    // It may keep someone's work: stopped, not terminated.
    expect(ops("TerminateInstances")).toEqual([]);
    expect(stateOf(instance.InstanceId)).toBe("stopped");
    expect(fs.readFileSync(file, "utf8")).toBe("{ not json");
  });

  it("hands no warm instance to another holder while the kept-work list cannot be read: it may keep someone's work", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    await ec2.ec2Release(MACHINE, "run-a");
    fs.writeFileSync(path.join(root, "data", ec2.KEPT_WORK_FILE_NAME), "{ not json");
    await restart();
    aws.state.calls = [];
    expect((await ec2.ec2Acquire(MACHINE, "run-b")).ok).toBe(true);
    expect(ops("RunInstances")).toHaveLength(1);
    expect(ops("TerminateInstances")).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("reads a kept-work list again at a sweep once it can be read, keeping the holds kept in memory meanwhile", async () => {
    const before = "coding-team:team-abcdefgh-t9-9";
    const during = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, before);
    expect(ec2.ec2KeepWork(MACHINE.id, before, true)).toBe(true);
    await ec2.ec2Release(MACHINE, before);
    const file = path.join(root, "data", ec2.KEPT_WORK_FILE_NAME);
    fs.chmodSync(file, 0o000);
    try {
      await restart();
      // Kept while the list cannot be read: in memory only.
      expect((await ec2.ec2Acquire(MACHINE, during)).ok).toBe(true);
      expect(ec2.ec2KeepWork(MACHINE.id, during, true)).toBe(true);
      await ec2.ec2Release(MACHINE, during);
      await ec2.sweepEc2Machines();
    } finally {
      fs.chmodSync(file, 0o600);
    }
    // Readable again (the owner fixed it): the next sweep reads it, and writes both holds.
    await ec2.sweepEc2Machines();
    const rows = JSON.parse(fs.readFileSync(file, "utf8")).kept as { holder: string }[];
    expect(rows.map((r) => r.holder).sort()).toEqual([during, before].sort());
  });

  it.skipIf(process.getuid?.() === 0)("never brings back a hold cleared while the kept-work list could not be read, once it can be: the other holds stay", async () => {
    const cleared = "coding-team:team-abcdefgh-t9-9";
    const other = "coding-team:team-abcdefgh-t1-1";
    for (const holder of [cleared, other]) {
      expect((await ec2.ec2Acquire(MACHINE, holder)).ok).toBe(true);
      expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
      await ec2.ec2Release(MACHINE, holder);
    }
    const file = path.join(root, "data", ec2.KEPT_WORK_FILE_NAME);
    fs.chmodSync(file, 0o000);
    try {
      await restart();
      // Its work came home while the list could not be read: the hold is cleared.
      expect(ec2.ec2KeepWork(MACHINE.id, cleared, false)).toBe(false);
      await ec2.sweepEc2Machines();
    } finally {
      fs.chmodSync(file, 0o600);
    }
    // Readable again: the next sweep reads it and writes it without the cleared hold.
    await ec2.sweepEc2Machines();
    expect((JSON.parse(fs.readFileSync(file, "utf8")).kept as { holder: string }[]).map((r) => r.holder)).toEqual([other]);
  });

  it("forgets kept work on an instance AWS no longer lists, so its holder is not refused for good", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
    await ec2.ec2Release(MACHINE, holder);
    // Gone from AWS altogether (terminated long ago in the console): NotFound by
    // name, past the time a new id takes to show.
    aws.state.instances = [];
    await ec2.sweepEc2Machines(Date.now() + 11 * MIN);
    expect(JSON.parse(fs.readFileSync(path.join(root, "data", ec2.KEPT_WORK_FILE_NAME), "utf8")).kept).toEqual([]);
    expect((await ec2.ec2Acquire(MACHINE, holder)).ok).toBe(true);
  });

  it("keeps the hold on kept work while the list only misses its instance: stopped, never terminated, once it shows again", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    const instance = aws.state.instances[0];
    expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
    await ec2.ec2Release(MACHINE, holder);
    // Missing from the box's list for a while, and not named ended either.
    const tags = instance.Tags;
    instance.Tags = tags.map((t) => (t.Key === "clawbox-coding" ? { ...t, Value: OTHER_BOX } : t));
    await ec2.sweepEc2Machines(Date.now() + 11 * MIN);
    expect(JSON.parse(fs.readFileSync(path.join(root, "data", ec2.KEPT_WORK_FILE_NAME), "utf8")).kept).toEqual([expect.objectContaining({ holder, machineId: MACHINE.id, instanceId: instance.InstanceId })]);
    // Listed again, its lifetime over: its disk still holds the work.
    instance.Tags = tags.map((t) => (t.Key === "clawbox-launched-at" ? { ...t, Value: new Date(Date.now() - 9 * HOUR).toISOString() } : t));
    aws.state.calls = [];
    await ec2.sweepEc2Machines();
    expect(ops("TerminateInstances")).toEqual([]);
    expect(stateOf(instance.InstanceId)).toBe("stopped");
  });

  /** Only the kept list cannot be written, the holds file next to it can. Answers what ends it. */
  function keptListUnwritable(): () => void {
    const file = path.join(root, "data", ec2.KEPT_WORK_FILE_NAME);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === file) throw Object.assign(new Error("EIO"), { code: "EIO" });
      rename(from, to);
    });
    return () => {
      spy.mockRestore();
      warn.mockRestore();
    };
  }

  it("keeps an instance whose kept work could not be written to its list, released and then restarted before any sweep: stopped, never terminated, at its lifetime's end", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    const instance = aws.state.instances[0];
    const id = instance.InstanceId;
    const file = path.join(root, "data", ec2.KEPT_WORK_FILE_NAME);
    const writable = keptListUnwritable();
    try {
      expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
      await ec2.ec2Release(MACHINE, holder);
      // Nor does another task's acquire replace the hold that alone tells of it.
      expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "busy" });
      await restart();
    } finally {
      writable();
    }
    expect(fs.existsSync(file)).toBe(false);
    // What a removal asks first, before anything else was read.
    expect(ec2.ec2KeepsWork(MACHINE.id)).toBe(true);
    instance.Tags = instance.Tags.map((t) => (t.Key === "clawbox-launched-at" ? { ...t, Value: new Date(Date.now() - 9 * HOUR).toISOString() } : t));
    aws.state.calls = [];
    await ec2.sweepEc2Machines();
    expect(ops("TerminateInstances")).toEqual([]);
    expect(stateOf(id)).toBe("stopped");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).kept).toEqual([expect.objectContaining({ holder, machineId: MACHINE.id, instanceId: id })]);
    // Harvested later: under the usual rules again, after another restart too.
    expect((await ec2.ec2Acquire(MACHINE, holder)).ok).toBe(true);
    expect(ec2.ec2KeepWork(MACHINE.id, holder, false)).toBe(false);
    await ec2.ec2Release(MACHINE, holder);
    await restart();
    expect(ec2.ec2KeepsWork(MACHINE.id)).toBe(false);
    await ec2.sweepEc2Machines();
    expect(stateOf(id)).toBe("terminated");
  });

  it("keeps the instance a dead server left held when its list cannot be written, through a restart before any sweep and a harvest that a server dies in", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    const holdRows = () => JSON.parse(fs.readFileSync(path.join(root, "data", "coding-machines-holds.json"), "utf8")).holds;
    await ec2.ec2Acquire(MACHINE, holder);
    const instance = aws.state.instances[0];
    const id = instance.InstanceId;
    await restart();
    const writable = keptListUnwritable();
    try {
      // The close could not reach the machine again: this server never claimed it, so its release writes nothing.
      expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
      await ec2.ec2Release(MACHINE, holder);
      expect(holdRows()).toEqual([{ holder, machineId: MACHINE.id, instanceId: id, kept: true }]);
      await restart();
      expect(ec2.ec2KeepsWork(MACHINE.id)).toBe(true);
      // Handed to its holder again, the hold goes on saying it until the list does.
      expect((await ec2.ec2Acquire(MACHINE, holder)).ok).toBe(true);
      expect(holdRows()).toEqual([{ holder, machineId: MACHINE.id, instanceId: id, kept: true }]);
      await restart();
    } finally {
      writable();
    }
    instance.Tags = instance.Tags.map((t) => (t.Key === "clawbox-launched-at" ? { ...t, Value: new Date(Date.now() - 9 * HOUR).toISOString() } : t));
    aws.state.calls = [];
    await ec2.sweepEc2Machines();
    expect(ops("TerminateInstances")).toEqual([]);
    expect(stateOf(id)).toBe("stopped");
  });

  it("stops saying on its hold that an instance keeps work once that work came back, before the release: a restart in between does not keep it again", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    const holdRows = () => JSON.parse(fs.readFileSync(path.join(root, "data", "coding-machines-holds.json"), "utf8")).holds;
    await ec2.ec2Acquire(MACHINE, holder);
    const id = aws.state.instances[0].InstanceId;
    const writable = keptListUnwritable();
    try {
      expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
      expect(holdRows()).toEqual([{ holder, machineId: MACHINE.id, instanceId: id, kept: true }]);
    } finally {
      writable();
    }
    expect(ec2.ec2KeepWork(MACHINE.id, holder, false)).toBe(false);
    // Still held, by the same instance, and nothing more.
    expect(holdRows()).toEqual([{ holder, machineId: MACHINE.id, instanceId: id }]);
    await restart();
    expect(ec2.ec2KeepsWork(MACHINE.id)).toBe(false);
    expect(ec2.ec2Holds(MACHINE.id, holder)).toBe(true);
  });

  it("names the kept work a discard is for: the same after a restart, another once more work is kept, or the list cannot be read", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    ec2.ec2KeepWork(MACHINE.id, holder, true);
    await ec2.ec2Release(MACHINE, holder);
    const asked = ec2.ec2KeptDigest(MACHINE.id);
    await restart();
    expect(ec2.ec2KeptDigest(MACHINE.id)).toBe(asked);
    // Another task on the same machine, on an instance of its own, keeps work too.
    const later = "coding-team:team-abcdefgh-t2-1";
    expect((await ec2.ec2Acquire(MACHINE, later)).ok).toBe(true);
    expect(ec2.ec2KeptDigest(MACHINE.id)).toBe(asked);
    ec2.ec2KeepWork(MACHINE.id, later, true);
    await ec2.ec2Release(MACHINE, later);
    const both = ec2.ec2KeptDigest(MACHINE.id);
    expect(both).not.toBe(asked);
    fs.writeFileSync(path.join(root, "data", ec2.KEPT_WORK_FILE_NAME), "{ not json");
    await restart();
    expect(ec2.ec2KeptDigest(MACHINE.id)).not.toBe(both);
  });

  it("hands the machine to another task again once the kept list could be written", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    const id = aws.state.instances[0].InstanceId;
    const writable = keptListUnwritable();
    try {
      expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
      await ec2.ec2Release(MACHINE, holder);
    } finally {
      writable();
    }
    // The acquire writes the list first: the kept instance stays its holder's, this task gets a new one.
    expect((await ec2.ec2Acquire(MACHINE, "run-b")).ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(root, "data", ec2.KEPT_WORK_FILE_NAME), "utf8")).kept).toEqual([expect.objectContaining({ holder, machineId: MACHINE.id, instanceId: id })]);
    expect(aws.state.instances).toHaveLength(2);
  });

  it.skipIf(process.getuid?.() === 0)("writes a kept-work list whose write failed again at the next sweep, so a restart still keeps the instance", async () => {
    const holder = "coding-team:team-abcdefgh-t1-1";
    await ec2.ec2Acquire(MACHINE, holder);
    const instance = aws.state.instances[0];
    const data = path.join(root, "data");
    const file = path.join(data, ec2.KEPT_WORK_FILE_NAME);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fs.chmodSync(data, 0o500);
    try {
      expect(ec2.ec2KeepWork(MACHINE.id, holder, true)).toBe(true);
    } finally {
      fs.chmodSync(data, 0o700);
    }
    expect(fs.existsSync(file)).toBe(false);
    expect(warn.mock.calls.flat().join(" ")).toContain("could not be written");
    await ec2.ec2Release(MACHINE, holder);
    await ec2.sweepEc2Machines();
    expect(JSON.parse(fs.readFileSync(file, "utf8")).kept).toEqual([expect.objectContaining({ holder, machineId: MACHINE.id, instanceId: instance.InstanceId })]);
    await restart();
    instance.Tags = instance.Tags.map((t) => (t.Key === "clawbox-launched-at" ? { ...t, Value: new Date(Date.now() - 9 * HOUR).toISOString() } : t));
    aws.state.calls = [];
    await ec2.sweepEc2Machines();
    expect(ops("TerminateInstances")).toEqual([]);
    expect(stateOf(instance.InstanceId)).toBe("stopped");
  });

  it("reads the launch template whenever the machine has one: an AMI of its own does not hide the template's extra volume", async () => {
    aws.state.template = { VersionNumber: 7, ImageId: "ami-0123456789abcdef1", BlockDeviceMappings: [{ DeviceName: "/dev/sdf", Ebs: { VolumeSize: 100 } }] };
    const both: Ec2Machine = { ...MACHINE, launchTemplate: "lt-0123456789abcdef0" };
    host.machines = [both];
    expect(await ec2.ec2Acquire(both, "run-a")).toEqual({ ok: false, reason: "aws_config" });
    expect(ops("RunInstances")).toEqual([]);
    // Its own AMI is the one read for the root device.
    expect(ops("DescribeImages")[0].input).toEqual({ ImageIds: [MACHINE.ami] });
  });

  it("keeps no instance the owner terminated under its holder", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    aws.state.instances[0].State.Name = "terminated";
    await ec2.sweepEc2Machines();
    expect(ec2.ec2KeepWork(MACHINE.id, "run-a", true)).toBe(false);
  });
});

describe("the cloud budget's cap", () => {
  it("refuses a start, and stops a running instance only once its holder lets it go", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    const id = aws.state.instances[0].InstanceId;
    await budget.setCloudBudgetConfig({ capEur: 0 });
    // Mid-task: never stopped.
    await ec2.sweepEc2Machines();
    expect(stateOf(id)).toBe("running");
    await ec2.ec2Release(MACHINE, "run-a");
    expect(stateOf(id)).toBe("stopped");
    aws.state.calls = [];
    expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "budget_capped" });
    expect(ops("RunInstances")).toEqual([]);
    expect(ops("StartInstances")).toEqual([]);
  });

  it("is asked again right before a warm start, after its describe, and before each launch attempt", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    await ec2.ec2Release(MACHINE, "run-a");
    const instance = aws.state.instances[0];
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    expect(stateOf(instance.InstanceId)).toBe("stopped");
    // Lowered while the start's own describe is out.
    aws.state.hook = async (op, input) => {
      if (op === "DescribeInstances" && input.InstanceIds) await budget.setCloudBudgetConfig({ capEur: 0 });
    };
    aws.state.calls = [];
    expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "budget_capped" });
    expect(ops("StartInstances")).toEqual([]);

    // A launch: the first type has no capacity, and the cap is lowered while AWS says so.
    aws.state.hook = null;
    await budget.setCloudBudgetConfig({ capEur: 200 });
    instance.State.Name = "terminated";
    aws.state.runFails["t3.large"] = "InsufficientInstanceCapacity";
    aws.state.hook = async (op) => {
      if (op === "RunInstances") await budget.setCloudBudgetConfig({ capEur: 0 });
    };
    aws.state.calls = [];
    expect(await ec2.ec2Acquire(MACHINE, "run-c")).toEqual({ ok: false, reason: "budget_capped" });
    expect(ops("RunInstances").map((c) => c.input.InstanceType)).toEqual(["t3.large"]);
  });

  it.each([
    ["is off", async () => false],
    ["cannot be read", async () => Promise.reject(new Error("unreadable"))],
  ])("starts and launches nothing once the Remote machines switch %s, asked right before", async (_name, off) => {
    aws.state.runFails["t3.large"] = "InsufficientInstanceCapacity";
    // It goes while AWS refuses the first type: the next one is not launched.
    aws.state.hook = async (op) => {
      if (op === "RunInstances") runs.machinesOn = off;
    };
    try {
      expect(await ec2.ec2Acquire(MACHINE, "run-a")).toEqual({ ok: false, reason: "machines_off" });
      expect(ops("RunInstances").map((c) => c.input.InstanceType)).toEqual(["t3.large"]);
      aws.state.calls = [];
      expect(await ec2.ec2Acquire(MACHINE, "run-a")).toEqual({ ok: false, reason: "machines_off" });
      expect(ops("RunInstances")).toEqual([]);
    } finally {
      runs.machinesOn = async () => true;
    }
  });

  it("never waits for the owner's notice: a sweep ends while it is still being sent, and the next one runs", async () => {
    // Mid-month for the ledger and every sweep alike (a sweep already under way
    // reads the clock itself): in a month's first minutes the ten hours below
    // would fall mostly in the month before, under the warning.
    const real = new Date();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(real.getUTCFullYear(), real.getUTCMonth(), 15, 12), shouldAdvanceTime: true });
    // Spent this month (an instance that ran for ten hours) and over the cap: the notice is due.
    await budget.ledgerStarted({ instanceId: "i-0bbbbbbbbbbbbbbb1", machineId: MACHINE.id, type: "t3.large", volumeGb: 30, at: Date.now() - 10 * HOUR });
    await budget.setCloudBudgetConfig({ capEur: 0.01 });
    // Every notice hangs, like a Telegram send that never answers — until the test lets it go.
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let deliver!: (told: boolean) => void;
    const delivery = new Promise<boolean>((resolve) => {
      deliver = resolve;
    });
    notify.announceCloudBudget.mockClear();
    notify.announceCloudBudget.mockImplementation(() => {
      entered();
      return delivery;
    });
    try {
      await ec2.sweepEc2Machines();
      // The sweep handed the notice over and did not wait for it.
      await started;
      expect(notify.announceCloudBudget).toHaveBeenCalledTimes(1);
      const described = ops("DescribeInstances").length;
      await ec2.sweepEc2Machines();
      expect(ops("DescribeInstances").length).toBeGreaterThan(described);
    } finally {
      deliver(true);
      notify.announceCloudBudget.mockImplementation(async () => undefined);
      vi.useRealTimers();
    }
  });

  it("is asked again once a warm instance is up: a cap reached meanwhile hands it to no one, and leaves it to the sweep", async () => {
    await ec2.ec2Acquire(MACHINE, "run-a");
    await ec2.ec2Release(MACHINE, "run-a");
    const id = aws.state.instances[0].InstanceId;
    // Reached while the box waits for its ssh.
    host.ssh.mockImplementation(async () => {
      await budget.setCloudBudgetConfig({ capEur: 0 });
      return null;
    });
    aws.state.calls = [];
    expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "budget_capped" });
    expect(ops("RunInstances")).toEqual([]);
    expect(stateOf(id)).toBe("running");
    // The sweep stops it: no holder has it, and the budget is capped.
    host.ssh.mockResolvedValue(null);
    await ec2.sweepEc2Machines();
    expect(stateOf(id)).toBe("stopped");
  });
});

describe("the cloud budget's cap, at a new instance's handoff", () => {
  it("is asked again once a new instance is up: a cap reached meanwhile hands it to no one, and leaves it to the sweep", async () => {
    // Reached while the box waits for the new instance's ssh.
    host.ssh.mockImplementation(async () => {
      await budget.setCloudBudgetConfig({ capEur: 0 });
      return null;
    });
    expect(await ec2.ec2Acquire(MACHINE, "run-a")).toEqual({ ok: false, reason: "budget_capped" });
    expect(ops("RunInstances")).toHaveLength(1);
    const id = aws.state.instances[0].InstanceId;
    expect(stateOf(id)).toBe("running");
    // No holder has it: another holder is not refused busy, only capped.
    host.ssh.mockResolvedValue(null);
    expect(await ec2.ec2Acquire(MACHINE, "run-b")).toEqual({ ok: false, reason: "budget_capped" });
    // The sweep stops it: no holder has it, and the budget is capped.
    await ec2.sweepEc2Machines();
    expect(stateOf(id)).toBe("stopped");
  });
});

describe("only this box's tagged instances", () => {
  it("filters every Describe on the box's tag and re-checks it before each Start, Stop and Terminate", async () => {
    const launchedLongAgo = new Date(Date.now() - 12 * HOUR).toISOString();
    const untagged = foreign({ InstanceId: "i-0bbbbbbbbbbbbbbb1" });
    const otherBox = foreign({
      InstanceId: "i-0bbbbbbbbbbbbbbb2",
      Tags: [{ Key: "clawbox-coding", Value: OTHER_BOX }, { Key: "clawbox-machine", Value: MACHINE.id }, { Key: "clawbox-launched-at", Value: launchedLongAgo }],
    });

    await ec2.ec2Acquire(MACHINE, "run-a");
    await ec2.ec2Release(MACHINE, "run-a");
    await ec2.sweepEc2Machines(Date.now() + 21 * MIN);
    await ec2.ec2Acquire(MACHINE, "run-b");
    await ec2.ec2Release(MACHINE, "run-b");
    await ec2.sweepEc2Machines(Date.now() + 9 * HOUR);
    // AWS answers instances its filter should have left out: the box checks the tags itself.
    aws.state.lie = true;
    await ec2.ec2Acquire(MACHINE, "run-c");
    await ec2.ec2Release(MACHINE, "run-c");
    await ec2.sweepEc2Machines(Date.now() + 9 * HOUR);
    await ec2.ec2Forget(MACHINE);

    for (const call of ops("DescribeInstances")) {
      expect(call.input.Filters).toEqual(expect.arrayContaining([{ Name: "tag:clawbox-coding", Values: [BOX] }]));
    }
    const mutating = [...ops("StartInstances"), ...ops("StopInstances"), ...ops("TerminateInstances")];
    expect(mutating.length).toBeGreaterThanOrEqual(4);
    for (const call of mutating) {
      expect(call.tagsAtCall).toEqual(expect.arrayContaining([{ Key: "clawbox-coding", Value: BOX }]));
      // Each one was preceded by a Describe of that very instance, with the box's filter.
      const at = aws.state.calls.indexOf(call);
      expect(aws.state.calls[at - 1]).toMatchObject({ op: "DescribeInstances", input: { InstanceIds: call.input.InstanceIds } });
    }
    expect(mutating.flatMap((c) => c.input.InstanceIds as string[])).not.toEqual(expect.arrayContaining([untagged.InstanceId]));
    expect(mutating.flatMap((c) => c.input.InstanceIds as string[])).not.toEqual(expect.arrayContaining([otherBox.InstanceId]));
    expect(stateOf(untagged.InstanceId)).toBe("running");
    expect(stateOf(otherBox.InstanceId)).toBe("running");
  });
});

describe("the test", () => {
  it("is a dry run: keys and launch settings checked, nothing started", async () => {
    await budget.setCloudBudgetConfig({ prices: { instanceHourEur: { "t3.large": 0.09 }, ebsGbMonthEur: 0.09 } });
    await restart();
    const out = await ec2.ec2Test(MACHINE);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.test).toMatchObject({ ok: true, reachable: true, failure: null });
    expect(out.message).toContain("No price for m7i.xlarge");
    expect(aws.state.instances).toEqual([]);
    const runs = ops("RunInstances");
    expect(runs.map((c) => [c.input.InstanceType, c.input.DryRun])).toEqual([["t3.large", true]]);
    expect(ops("DescribeInstances")[0].input).toMatchObject({ DryRun: true, Filters: [{ Name: "tag:clawbox-coding", Values: [BOX] }] });
  });

  it("fails when AWS cannot describe the image, as a launch would", async () => {
    aws.state.imagesFail = "InternalError";
    const out = await ec2.ec2Test(MACHINE);
    expect(out.ok && out.test).toMatchObject({ ok: false, failure: "failed" });
    expect(ops("RunInstances")).toEqual([]);
  });

  it("says AWS refused the keys in its own words, never AWS's", async () => {
    aws.state.describeFails = "AuthFailure";
    const out = await ec2.ec2Test(MACHINE);
    expect(out.ok && out.test).toMatchObject({ ok: false, failure: "auth" });
    expect(JSON.stringify(out)).not.toContain(ACCOUNT_IN_ERROR);
    expect(logs.join("\n")).not.toContain(ACCOUNT_IN_ERROR);
    const acquired = await ec2.ec2Acquire(MACHINE, "run-a");
    expect(acquired).toEqual({ ok: false, reason: "aws_auth" });
    expect(logs.join("\n")).not.toContain(ACCOUNT_IN_ERROR);
  });

  it("answers no_key without AWS keys, and loads nothing from AWS", async () => {
    host.secrets.clear();
    expect(await ec2.ec2Acquire(MACHINE, "run-a")).toEqual({ ok: false, reason: "no_key" });
    const out = await ec2.ec2Test(MACHINE);
    expect(out.ok && out.test.failure).toBe("no_key");
    expect(aws.state.configs).toEqual([]);
  });
});
