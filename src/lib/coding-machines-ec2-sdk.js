// The AWS SDK's EC2 client for src/lib/coding-machines-ec2.ts, loaded when an
// EC2 machine is first used — never on a box without one. JavaScript on
// purpose: coding-machines-ec2-sdk.d.ts says why.
export function loadEc2Sdk() {
  return import("@aws-sdk/client-ec2");
}
