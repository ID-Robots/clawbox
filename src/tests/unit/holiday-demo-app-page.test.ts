import { describe, expect, it } from "vitest";
import { appAddress, appPageHtml } from "@/lib/holiday-demo/app-page";

describe("an app's page on the pretend box", () => {
  it("is found on the app's own path, in the reader's language", () => {
    expect(appAddress("garden-planner")).toBe("/apps/garden-planner/");
    expect(appPageHtml("garden-planner", "en")).toContain("<h1>Garden planner</h1>");
    expect(appPageHtml("garden-planner", "bg")).toContain("<h1>Градински планер</h1>");
  });

  it("has something to show for an app nobody wrote a page for, with no script in it", () => {
    const html = appPageHtml("bird-notes", "en");
    expect(html).toContain("<h1>Bird Notes</h1>");
    expect(html.match(/type="checkbox"/g)?.length).toBeGreaterThan(1);
    expect(html).not.toContain("<script");
  });
});
