/** The check a skill passes before it can go public (src/lib/skill-upload-check.ts, TASK-4110). Every key here is made up. */
import { describe, expect, it } from "vitest";
import { checkSkillFile, checkSkillText, skillFileText, type SkillFindingKind } from "@/lib/skill-upload-check";

const known = { names: ["Иван Иванов"], hosts: ["acme-box"], secrets: ["Tr0ubadour-literal"] };
const kinds = (text: string) => new Set(checkSkillText(text, known).map((one) => one.kind));

describe("what stops an upload", () => {
  it.each([
    ["a key by its shape", ["sk", "proj", "abcdef0123456789ABCDEF"].join("-")],
    ["a key with an invisible sign in it", ["s\u200bk", "proj", "abcdef0123456789ABCDEF"].join("-")],
    ["this box's own token", ["claw", "abc123def456ghi"].join("_")],
    ["a private key", ["-----BEGIN OPENSSH", "PRIVATE KEY-----"].join(" ")],
    ["a sign-in header", "Authorization: Bearer abcDEF123456ghiJKL"],
    ["a password in an address", "postgres://bot:s3cretpw@db/orders"],
    ["a password under its name", "DB_PASSWORD=S3cr3t!x"],
    ["a password in a sentence", "Паролата е Zima2026!"],
    ["a password in a table", "| password | Hunter2! |"],
    ["what this box holds as a secret", "Use Tr0ubadour-literal here."],
  ])("%s", (_, text) => {
    const found = checkSkillText(`First line.\n${text}\n`, known).filter((one) => one.kind === "secret");
    expect(found[0]).toEqual({ kind: "secret", line: 2, text: null });
  });
});

it.each<[string, SkillFindingKind, string]>([
  ["ivan@acme.example", "email", "ivan@acme.example"],
  ["Clone git@git.acme.example:orders.", "email", "git@git.acme.example"],
  ["Попитай Мария Петрова за това.", "name", "Мария Петрова"],
  ["Call +359 88 123 4567.", "phone", "+359 88 123 4567"],
  ["The printer is at 192.0.2.7.", "address", "192.0.2.7"],
  ["Copy it from /home/maria/reports.", "path", "/home/maria"], // public-hygiene: allow a made-up person
])("points out %j", (text, kind, said) => {
  const found = checkSkillText(text, known);
  expect(found.some((one) => one.kind === kind && one.text?.includes(said))).toBe(true);
  expect(found.some((one) => one.kind === "secret")).toBe(false);
});

it.each(['password = os.environ["DB_PASSWORD"]', "api_key: <your key>", "password: ${DB_PASSWORD}", "The password is stored in the vault.", "max_tokens: 4096", "Set `API_KEY` in the settings.", "Clone git@github.com:acme/orders.git and open logo@2x.png."])("leaves %j alone", (text) => {
  expect(kinds(text)).toEqual(new Set());
});

it.each(["clients/Ivan Petrov/contract.md", "clients/Ivan_Petrov.md", "Ivan-Petrov/notes.md"])("points out the person in the path %j", (path) => {
  expect(checkSkillFile({ path, bytes: Buffer.from("x"), text: "x" }, known)).toEqual([{ kind: "name", line: null, text: "Ivan Petrov" }]);
});

it("asks for a look at a file that is no text", () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
  expect(skillFileText(bytes)).toBeNull();
  expect(checkSkillFile({ path: "logo.png", bytes, text: null }, known)).toContainEqual({ kind: "unreadable", line: null, text: null });
});
