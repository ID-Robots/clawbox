export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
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
  projectPath,
  validateProjectId,
  NotFoundError,
  ValidationError,
} from "@/lib/code-projects";

function err(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

function ok(data: Record<string, unknown>) {
  return NextResponse.json(data);
}

/**
 * POST /setup-api/code — action-based dispatch for code project operations.
 *
 * Actions:
 *   init, list-projects, get-project, delete-project,
 *   file-list, file-read, file-write, file-edit, file-delete,
 *   search, build
 */
export async function POST(request: NextRequest) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let body: any;
  try {
    body = await request.json();
  } catch {
    return err("Invalid JSON payload", 400);
  }
  try {
    const { action } = body;

    switch (action) {
      // ── Project CRUD ──

      case "init": {
        const { projectId, name, color, description, template, style } = body;
        if (!projectId || !validateProjectId(projectId)) return err("Invalid project ID");
        if (!name) return err("Project name required");
        // Also checked in initProject, before anything is written.
        const meta = await initProject(projectId, name, { color, description, template, style });
        // `path` is ABSOLUTE on purpose: whoever edits these files next (the
        // agent's own file tools, a terminal) has a different working directory
        // than this route, so a relative path resolves somewhere else entirely.
        return ok({ success: true, project: meta, path: projectPath(projectId) });
      }

      case "list-projects": {
        const projects = await listProjects();
        return ok({
          projects: projects.map((p) => ({ ...p, path: projectPath(p.projectId) })),
        });
      }

      case "get-project": {
        const { projectId } = body;
        if (!projectId || !validateProjectId(projectId)) return err("Invalid project ID");
        const meta = await getProject(projectId);
        return ok({ project: meta, path: projectPath(projectId) });
      }

      case "delete-project": {
        const { projectId } = body;
        if (!projectId || !validateProjectId(projectId)) return err("Invalid project ID");
        await deleteProject(projectId);
        return ok({ success: true });
      }

      // ── File Operations ──

      case "file-list": {
        const { projectId, directory } = body;
        if (!projectId || !validateProjectId(projectId)) return err("Invalid project ID");
        const files = await listFiles(projectId, directory);
        return ok({ files, path: projectPath(projectId) });
      }

      case "file-read": {
        const { projectId, filePath } = body;
        if (!projectId || !validateProjectId(projectId)) return err("Invalid project ID");
        if (!filePath) return err("filePath required");
        const content = await readFile(projectId, filePath);
        return ok({ content, filePath });
      }

      case "file-write": {
        const { projectId, filePath, content } = body;
        if (!projectId || !validateProjectId(projectId)) return err("Invalid project ID");
        if (!filePath) return err("filePath required");
        if (typeof content !== "string") return err("content must be a string");
        await writeFile(projectId, filePath, content);
        return ok({ success: true, filePath });
      }

      case "file-edit": {
        const { projectId, filePath, oldString, newString, replaceAll: ra } = body;
        if (!projectId || !validateProjectId(projectId)) return err("Invalid project ID");
        if (!filePath) return err("filePath required");
        if (typeof oldString !== "string" || typeof newString !== "string")
          return err("oldString and newString must be strings");
        if (oldString === newString) return err("oldString and newString must differ");
        const result = await editFile(projectId, filePath, oldString, newString, !!ra);
        return ok({ success: true, filePath, replacements: result.applied });
      }

      case "file-delete": {
        const { projectId, filePath } = body;
        if (!projectId || !validateProjectId(projectId)) return err("Invalid project ID");
        if (!filePath) return err("filePath required");
        await deleteFile(projectId, filePath);
        return ok({ success: true, filePath });
      }

      // ── Search ──

      case "search": {
        const { projectId, pattern, regex, caseSensitive, maxResults } = body;
        if (!projectId || !validateProjectId(projectId)) return err("Invalid project ID");
        // A string, checked BEFORE the empty check: `!pattern` lets `{}` and
        // `42` through, and searchFiles then calls `.toLowerCase()` on them —
        // a caller's typo answered as a 500 from the box rather than a 400
        // naming the field.
        if (pattern !== undefined && typeof pattern !== "string") {
          return NextResponse.json(
            { error: "Search pattern must be a string", code: "invalid_pattern" },
            { status: 400 },
          );
        }
        if (!pattern) return err("Search pattern required");
        // The regex branch is gone (see searchFiles): a pattern like "(a+)+$"
        // pinned the whole web server for as long as the longest line took to
        // backtrack. Refused rather than quietly matched as text, because a
        // caller that asked for a regex would otherwise read the wrong lines
        // as the right ones. Any truthy value, not only `true`: the old code
        // treated "false" as on, and that caller deserves the same honesty.
        if (regex) {
          return NextResponse.json(
            { error: "Regex search is not supported — use a plain-text pattern", code: "regex_unsupported" },
            { status: 400 },
          );
        }
        const matches = await searchFiles(projectId, pattern, { caseSensitive, maxResults });
        return ok({ matches, total: matches.length });
      }

      // ── Build & Deploy ──

      case "build": {
        const { projectId, name, color } = body;
        if (!projectId || !validateProjectId(projectId)) return err("Invalid project ID");
        const result = await buildProject(projectId, { name, color });
        return ok({
          success: true,
          url: result.url,
          filesInlined: result.filesInlined,
          color: result.color,
        });
      }

      default:
        return err(`Unknown action: ${action}`, 400);
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : "Internal error";
    const status =
      e instanceof NotFoundError || (e instanceof Error && "code" in e && (e as NodeJS.ErrnoException).code === "ENOENT") ? 404 :
      e instanceof ValidationError ? 400 :
      500;
    return NextResponse.json({ error: message }, { status });
  }
}
