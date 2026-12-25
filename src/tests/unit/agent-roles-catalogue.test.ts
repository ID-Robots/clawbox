import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { CONNECTION_IDS, parseAgentRole, type AgentRole } from "@/lib/agent-roles";

// The shipped agent roles (TASK-3711): every config/agent-roles/*.json is a
// valid role under the format in src/lib/agent-roles.ts, named after its id,
// and safe for a public repository.

const ROLES_DIR = path.resolve(process.cwd(), "config/agent-roles");

const EXPECTED_IDS = [
  "bookkeeping-helper",
  "coding-helper",
  "content-writer",
  "customer-support",
  "inbox-triage",
  "meeting-notes",
  "outreach",
  "personal-assistant",
  "recruiter-screening",
  "research",
  "sales-follow-up",
  "shopify-manager",
  "smart-home-helper",
  "social-media",
  "travel-planner",
];

// The only hosts a role may name: the box itself and well-known public sites.
const ALLOWED_HOSTS = new Set([
  "clawbox.local",
  "shopify.com",
  "google.com",
  "github.com",
  "linkedin.com",
  "x.com",
  "instagram.com",
  "facebook.com",
  "notion.so",
  "xero.com",
  "stripe.com",
  "home-assistant.io",
  "zoom.us",
  "slack.com",
  "hubspot.com",
  "salesforce.com",
  "arxiv.org",
  "wikipedia.org",
]);
const IPV4_RE = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/;
const IPV6_RE = /(?<![\w:])(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4})?(?![\w:])|(?<![\w:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![\w:])/i;
const HOST_RE = /(?<![\w.@-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|io|ai|dev|app|co|me|so|us|tech|cloud|xyz|local|lan|internal|home|corp|localdomain)(?![\w-])/gi;

function roleFiles(): string[] {
  return fs.readdirSync(ROLES_DIR).filter((name) => name.endsWith(".json")).sort();
}

function readRaw(file: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(ROLES_DIR, file), "utf-8"));
}

function loadRoles(): { file: string; role: AgentRole }[] {
  return roleFiles().map((file) => {
    const parsed = parseAgentRole(readRaw(file));
    if (parsed.errors) throw new Error(`${file}: ${parsed.errors.join("; ")}`);
    return { file, role: parsed.role };
  });
}

/** Every string in a parsed JSON value. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

describe("the agent role catalogue (config/agent-roles)", () => {
  it("holds exactly the 15 shipped roles, one .json file each and nothing else", () => {
    expect(fs.readdirSync(ROLES_DIR).sort()).toEqual(EXPECTED_IDS.map((id) => `${id}.json`));
  });

  it.each(EXPECTED_IDS)("%s.json is a valid role whose id is its file name", (id) => {
    const parsed = parseAgentRole(readRaw(`${id}.json`));
    expect(parsed.errors).toBeUndefined();
    expect(parsed.role?.id).toBe(id);
  });

  it("has unique ids and unique persona names", () => {
    const roles = loadRoles().map((r) => r.role);
    const ids = roles.map((r) => r.id);
    const personas = roles.map((r) => r.persona.name.trim().toLowerCase());
    expect(new Set(ids).size).toBe(roles.length);
    expect(new Set(personas).size).toBe(roles.length);
  });

  it("suggests only known connections, each with its why", () => {
    for (const { file, role } of loadRoles()) {
      for (const c of role.connections) {
        expect((CONNECTION_IDS as readonly string[]).includes(c.id), `${file}: ${c.id}`).toBe(true);
        expect(c.why.trim().length, `${file}: ${c.id} has no why`).toBeGreaterThan(0);
      }
    }
  });

  it("tells every agent to say what is missing rather than pretend, and where to add it", () => {
    for (const { file, role } of loadRoles()) {
      const text = role.persona.instructions;
      expect(text, file).toContain("When a skill or connection listed for this role is not set up");
      expect(text, file).toMatch(/Never pretend to have it/);
      expect(text, file).toContain("clawbox.local");
    }
  });

  it("lists Shopify as a connection of the Shopify manager, with its why", () => {
    const shopify = loadRoles().find((r) => r.role.id === "shopify-manager")!.role;
    const connection = shopify.connections.find((c) => c.id === "shopify");
    expect(connection?.why).toMatch(/Shopify/);
  });

  it("names no IP address and no host but clawbox.local or a well-known public site", () => {
    for (const file of roleFiles()) {
      for (const text of strings(readRaw(file))) {
        expect(IPV4_RE.test(text), `${file}: IPv4 address in ${JSON.stringify(text.slice(0, 80))}`).toBe(false);
        expect(IPV6_RE.test(text), `${file}: IPv6 address in ${JSON.stringify(text.slice(0, 80))}`).toBe(false);
        for (const host of text.match(HOST_RE) ?? []) {
          const bare = host.toLowerCase().replace(/^www\./, "");
          expect(ALLOWED_HOSTS.has(bare), `${file}: host ${host}`).toBe(true);
        }
      }
    }
  });
});
