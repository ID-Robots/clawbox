import { describe, expect, it } from "vitest";
import { saidBy } from "@/lib/failure-words";

describe("saidBy (TASK-3907)", () => {
  it("repeats the box's own sentence", () => {
    expect(saidBy(new Error("The key was refused."), "ours")).toBe("The key was refused.");
  });
  it("never prints the browser's word for a request nobody answered", () => {
    expect(saidBy(new TypeError("Failed to fetch"), "ours")).toBe("ours");
    expect(saidBy(new TypeError("NetworkError when attempting to fetch resource."), "ours")).toBe("ours");
  });
  it("has something to say for anything else that was thrown", () => {
    expect(saidBy("gone", "ours")).toBe("ours");
    expect(saidBy(new Error(""), "ours")).toBe("ours");
  });
});
