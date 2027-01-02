import { describe, expect, it, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/code-projects", () => ({
  initProject: vi.fn(),
  listProjects: vi.fn().mockResolvedValue([]),
  getProject: vi.fn(),
  deleteProject: vi.fn().mockResolvedValue(undefined),
  listFiles: vi.fn().mockResolvedValue([]),
  readFile: vi.fn().mockResolvedValue("content"),
  writeFile: vi.fn().mockResolvedValue(undefined),
  editFile: vi.fn().mockResolvedValue({ applied: 1 }),
  deleteFile: vi.fn().mockResolvedValue(undefined),
  searchFiles: vi.fn().mockResolvedValue([]),
  buildProject: vi.fn().mockResolvedValue({ url: "/test", filesInlined: 0 }),
  // Absolute, and stubbed as such: the agent edits these files from a process
  // with a different working directory, so a relative path resolves elsewhere.
  projectPath: vi.fn((id: string) => `/home/clawbox/clawbox/data/code-projects/${id}`),
  validateProjectId: vi.fn((id: string) => /^[a-zA-Z0-9_-]{1,64}$/.test(id)),
  NotFoundError: class extends Error { constructor(m: string) { super(m); this.name = "NotFoundError"; } },
  ValidationError: class extends Error { constructor(m: string) { super(m); this.name = "ValidationError"; } },
}));

import {
  initProject,
  listProjects,
  getProject,
  deleteProject,
  listFiles,
  readFile,
  writeFile,
  editFile,
  deleteFile,
  searchFiles,
  buildProject,
} from "@/lib/code-projects";

const mockInitProject = vi.mocked(initProject);
const mockGetProject = vi.mocked(getProject);
const mockSearchFiles = vi.mocked(searchFiles);

describe("/setup-api/code", () => {
  let POST: (req: NextRequest) => Promise<Response>;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.mocked(listProjects).mockResolvedValue([]);
    vi.mocked(readFile).mockResolvedValue("content");
    vi.mocked(editFile).mockResolvedValue({ applied: 1 });
    vi.mocked(searchFiles).mockResolvedValue([]);
    vi.mocked(buildProject).mockResolvedValue({ url: "/test", filesInlined: 0, html: "", color: "#f97316" });
    vi.mocked(listFiles).mockResolvedValue([]);
    const mod = await import("@/app/setup-api/code/route");
    POST = mod.POST;
  });

  function req(body: object) {
    return new NextRequest(new URL("http://localhost/setup-api/code"), {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  it("init: creates a project", async () => {
    mockInitProject.mockResolvedValue({ projectId: "test", name: "Test", color: "#f97316", description: "", created: "", updated: "" });
    const res = await POST(req({ action: "init", projectId: "test", name: "Test" }));
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.project.projectId).toBe("test");
    // The path the agent is handed has to be absolute — see
    // src/tests/unit/mcp-code-project-paths.test.ts for why.
    expect(body.path).toBe("/home/clawbox/clawbox/data/code-projects/test");
  });

  it("init: rejects invalid ID", async () => {
    const res = await POST(req({ action: "init", projectId: "../hack", name: "Bad" }));
    expect(res.status).toBe(400);
  });

  it("init: rejects missing name", async () => {
    const res = await POST(req({ action: "init", projectId: "test" }));
    expect(res.status).toBe(400);
  });

  it("list-projects: returns list", async () => {
    const res = await POST(req({ action: "list-projects" }));
    const body = await res.json();
    expect(body.projects).toEqual([]);
  });

  it("list-projects: carries an absolute path per project", async () => {
    vi.mocked(listProjects).mockResolvedValueOnce([
      { projectId: "notes", name: "Notes", color: "", description: "", created: "", updated: "" },
    ]);
    const res = await POST(req({ action: "list-projects" }));
    const body = await res.json();
    expect(body.projects[0].path).toBe("/home/clawbox/clawbox/data/code-projects/notes");
  });

  it("get-project: returns project", async () => {
    mockGetProject.mockResolvedValue({ projectId: "test", name: "Test", color: "", description: "", created: "", updated: "" });
    const res = await POST(req({ action: "get-project", projectId: "test" }));
    const body = await res.json();
    expect(body.project.projectId).toBe("test");
    expect(body.path).toBe("/home/clawbox/clawbox/data/code-projects/test");
  });

  it("delete-project: deletes", async () => {
    const res = await POST(req({ action: "delete-project", projectId: "test" }));
    const body = await res.json();
    expect(body.success).toBe(true);
  });

  it("file-list: returns files", async () => {
    const res = await POST(req({ action: "file-list", projectId: "test" }));
    const body = await res.json();
    expect(body.files).toEqual([]);
    expect(body.path).toBe("/home/clawbox/clawbox/data/code-projects/test");
  });

  it("file-read: returns content", async () => {
    const res = await POST(req({ action: "file-read", projectId: "test", filePath: "index.html" }));
    const body = await res.json();
    expect(body.content).toBe("content");
  });

  it("file-write: writes file", async () => {
    const res = await POST(req({ action: "file-write", projectId: "test", filePath: "test.js", content: "code" }));
    const body = await res.json();
    expect(body.success).toBe(true);
  });

  it("file-edit: edits file", async () => {
    const res = await POST(req({ action: "file-edit", projectId: "test", filePath: "test.js", oldString: "old", newString: "new" }));
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.replacements).toBe(1);
  });

  it("file-edit: rejects same strings", async () => {
    const res = await POST(req({ action: "file-edit", projectId: "test", filePath: "test.js", oldString: "same", newString: "same" }));
    expect(res.status).toBe(400);
  });

  it("file-delete: deletes file", async () => {
    const res = await POST(req({ action: "file-delete", projectId: "test", filePath: "old.js" }));
    const body = await res.json();
    expect(body.success).toBe(true);
  });

  it("search: returns matches", async () => {
    mockSearchFiles.mockResolvedValue([{ file: "test.js", line: 1, content: "match" }]);
    const res = await POST(req({ action: "search", projectId: "test", pattern: "match" }));
    const body = await res.json();
    expect(body.matches).toHaveLength(1);
    expect(body.total).toBe(1);
  });

  it("search: forwards caseSensitive and maxResults, and no regex option", async () => {
    await POST(req({ action: "search", projectId: "test", pattern: "x", caseSensitive: true, maxResults: 5, regex: false }));
    expect(mockSearchFiles).toHaveBeenCalledWith("test", "x", { caseSensitive: true, maxResults: 5 });
    expect(mockSearchFiles.mock.calls[0][2]).not.toHaveProperty("regex");
  });

  it("search: refuses regex:true with 400 regex_unsupported rather than quietly matching text", async () => {
    // The regex branch was the ReDoS: "(a+)+$" pinned the whole web server.
    // An old caller that still asks gets an honest refusal, never a search
    // that silently means something else.
    const res = await POST(req({ action: "search", projectId: "test", pattern: "(a+)+$", regex: true }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Regex search is not supported — use a plain-text pattern",
      code: "regex_unsupported",
    });
    expect(mockSearchFiles).not.toHaveBeenCalled();
  });

  it("search: a non-string pattern is 400 invalid_pattern, not a 500 from searchFiles", async () => {
    // `!pattern` let `{}` and `42` through, and searchFiles' `.toLowerCase()`
    // turned the caller's typo into a server error.
    for (const pattern of [{}, 42, ["a"], true]) {
      const res = await POST(req({ action: "search", projectId: "test", pattern }));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "Search pattern must be a string",
        code: "invalid_pattern",
      });
    }
    expect(mockSearchFiles).not.toHaveBeenCalled();
  });

  it("search: a missing or empty pattern is still the plain 400 it always was", async () => {
    for (const body of [{ action: "search", projectId: "test" }, { action: "search", projectId: "test", pattern: "" }]) {
      const res = await POST(req(body));
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Search pattern required");
    }
    expect(mockSearchFiles).not.toHaveBeenCalled();
  });

  it("search: any truthy regex value is refused — the string \"false\" switched the old branch on", async () => {
    const res = await POST(req({ action: "search", projectId: "test", pattern: "x", regex: "false" }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("regex_unsupported");
    expect(mockSearchFiles).not.toHaveBeenCalled();
  });

  it("build: builds project", async () => {
    const res = await POST(req({ action: "build", projectId: "test" }));
    const body = await res.json();
    expect(body.success).toBe(true);
  });

  it("unknown action: returns 400", async () => {
    const res = await POST(req({ action: "unknown" }));
    expect(res.status).toBe(400);
  });
});
