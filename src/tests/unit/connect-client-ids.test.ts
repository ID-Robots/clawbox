/**
 * Which app of ClawBox's a box signs in with at Microsoft and at Slack
 * (TASK-3709): the built-in public id, another one from .env, or none.
 */
import { describe, expect, it } from "vitest";

import { googleConnectOAuth, microsoftConnectOAuth, slackConnectOAuth } from "@/lib/oauth-config";

// Public ids of public clients: see src/lib/oauth-config.ts.
const AT_MICROSOFT = "abe52861-9f62-4b5c-8bc7-0a0cd43a62a2";
const AT_SLACK = "4295345919840.13013058614823";

describe.each([
  ["Microsoft", "CLAWBOX_MICROSOFT_CLIENT_ID", microsoftConnectOAuth, AT_MICROSOFT],
  ["Slack", "CLAWBOX_SLACK_CLIENT_ID", slackConnectOAuth, AT_SLACK],
] as const)("the client id at %s", (_service, name, config, builtIn) => {
  it.each([
    ["unset", undefined, builtIn],
    ["empty", "", builtIn],
    ["only spaces", "  ", builtIn],
    ["another id", " another-app ", "another-app"],
    ["off", "off", undefined],
    ["off in capitals, with a space", "OFF ", undefined],
  ])("%s", (_what, value, clientId) => {
    expect(config({ [name]: value })?.clientId).toBe(clientId);
  });
});

it("has no built-in client at Google, which needs a secret", () => {
  expect(googleConnectOAuth({})).toBeNull();
});
