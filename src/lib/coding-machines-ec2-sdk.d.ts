/**
 * The few shapes of `@aws-sdk/client-ec2` the EC2 driver
 * (src/lib/coding-machines-ec2.ts) uses, declared here beside a two-line
 * JavaScript loader (coding-machines-ec2-sdk.js).
 *
 * Why not import the SDK's own types: they are about 20 MB of declarations,
 * and with them in the program the whole-program type check ran out of its
 * 3 GB heap — the check CI runs and a board's `next build` runs too. TypeScript
 * resolves this file for the import and never reads the .js, so it never
 * reaches the SDK; the bundler reads the .js and its literal import, so the SDK
 * is bundled as usual. The driver's suite mocks the SDK with these shapes.
 */

export interface Ec2Tag {
  Key?: string;
  Value?: string;
}

export interface Ec2Instance {
  InstanceId?: string;
  InstanceType?: string;
  State?: { Name?: string };
  Tags?: Ec2Tag[];
  PublicIpAddress?: string;
  PrivateIpAddress?: string;
  /** When it last STARTED (AWS restarts it with every start); the launch is the clawbox-launched-at tag. */
  LaunchTime?: Date;
}

/** One SDK command: `new XCommand(input)`, handed to `client.send`. */
export interface Ec2Command {
  readonly input: object;
}

export type Ec2CommandClass = new (input: Record<string, unknown>) => Ec2Command;

export interface Ec2ClientLike {
  send(command: Ec2Command, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
  destroy(): void;
}

export interface Ec2ClientConfig {
  region: string;
  credentials: { accessKeyId: string; secretAccessKey: string };
  maxAttempts?: number;
}

export interface Ec2Sdk {
  EC2Client: new (config: Ec2ClientConfig) => Ec2ClientLike;
  DescribeInstancesCommand: Ec2CommandClass;
  RunInstancesCommand: Ec2CommandClass;
  StartInstancesCommand: Ec2CommandClass;
  StopInstancesCommand: Ec2CommandClass;
  TerminateInstancesCommand: Ec2CommandClass;
  DescribeImagesCommand: Ec2CommandClass;
  DescribeLaunchTemplateVersionsCommand: Ec2CommandClass;
}

export function loadEc2Sdk(): Promise<Ec2Sdk>;
