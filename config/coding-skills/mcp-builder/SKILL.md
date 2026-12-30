---
name: mcp-builder
description: Use when building or extending an MCP (Model Context Protocol) server that gives agents tools for an external API or service - in TypeScript (MCP SDK v2) or Python (MCP SDK 2.x)
---

<!-- Adapted for ClawBox coding runs from Anthropic's skill of the same name. Source, licence and changes: NOTICE. -->

# MCP Server Development

An MCP server is good when an agent can do a real job with its tools: find the right one, call it correctly the first time, and recover from an error by reading it.

## 1. Research, briefly

- **The service's API:** the endpoints the task needs, authentication, rate limits, the shape of the data. Read its documentation; do not write calls from memory.
- **The SDK you will use.** Both changed their names in version 2, so most examples you remember are out of date. When something does not match, read the current page:
  - TypeScript: `https://ts.sdk.modelcontextprotocol.io/v2/llms.txt` (index), `https://raw.githubusercontent.com/modelcontextprotocol/typescript-sdk/main/README.md`
  - Python: `https://raw.githubusercontent.com/modelcontextprotocol/python-sdk/main/README.md`

**Language:** the project's own. A new project with no preference: TypeScript. **An existing v1 server** (`@modelcontextprotocol/sdk`, or `FastMCP` from `mcp` 1.x) stays on v1 unless the task asks for a migration; never mix the two. Mention the newer version in the report.

**Transport:** stdio for a server that runs beside its client, which is the usual case. Streamable HTTP only when several clients or another computer must reach it. Not SSE, which is deprecated.

**Which tools:** the operations the task names, then the ones needed to use them (a search that finds the ID a "get" needs). Nobody can answer you during a run: write down what you left out.

## 2. Design each tool

- **Name:** snake_case with the service first and a verb: `github_create_issue`, `slack_send_message`. The server is `<service>-mcp-server` in TypeScript, `<service>_mcp` in Python.
- **Description:** what it does, what it returns, when to use a sibling tool instead. It is all the agent reads when it chooses.
- **Input schema:** Zod or Pydantic, with limits (`min`, `max`, enums), a default where one makes sense, and a description for every field.
- **Output:** short and relevant. Readable text by default; structured data where a program reads it. Names together with IDs.
- **Lists:** `limit` (default 20) and an offset or cursor; return `has_more`, the next offset and the total. A long answer returns fewer items, never a text cut in the middle.
- **Errors:** return them as a tool result the agent can act on: "Rate limit exceeded. Wait a minute before trying again.", "Not found. Use example_search_users to find valid IDs." No stack traces, no internal details.
- **Annotations:** `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`, set truthfully.

**Safety:** keys come from environment variables, are checked at the start, and are never written in code, logs or answers. Validate paths, URLs and IDs before use, and build no shell command from input. An HTTP server binds to `127.0.0.1` and checks `Host` and `Origin`; one that others can reach needs authentication.

## 3a. TypeScript (Node 20.3+)

```bash
npm install @modelcontextprotocol/server@2 zod@4
npm install -D typescript @types/node
```

`package.json` needs `"type": "module"` and `"build": "tsc"`. `tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022", "module": "Node16", "moduleResolution": "Node16",
    "outDir": "dist", "rootDir": "src", "types": ["node"], "strict": true, "skipLibCheck": true
  },
  "include": ["src"]
}
```

`src/index.ts`:

```typescript
#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";

const API_KEY = process.env.EXAMPLE_API_KEY;
if (!API_KEY) {
  console.error("EXAMPLE_API_KEY is required");
  process.exit(1);
}

const User = z.object({ id: z.string(), name: z.string() });

/** One helper for every call to the service. What it throws reaches the agent as the tool's error text. */
async function api(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(`https://api.example.com/v1/${path}`, {
    headers: { Authorization: `Bearer ${API_KEY}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (response.status === 404) throw new Error("Not found. Use example_search_users to find valid IDs.");
  if (response.status === 429) throw new Error("Rate limit exceeded. Wait a minute before trying again.");
  if (!response.ok) throw new Error(`The Example API answered HTTP ${response.status}.`);
  return response.json();
}

// A new server from every call: never one shared instance.
function createServer(): McpServer {
  const server = new McpServer({ name: "example-mcp-server", version: "1.0.0" });
  server.registerTool(
    "example_get_user",
    {
      title: "Get user",
      description: "Get one Example user by ID. Use example_search_users to find IDs.",
      inputSchema: z.strictObject({ user_id: z.string().regex(/^[A-Za-z0-9_-]+$/).describe("User ID, e.g. 'U123'") }),
      outputSchema: User,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ user_id }, ctx) => {
      const user = User.parse(await api(`users/${encodeURIComponent(user_id)}`, ctx.mcpReq.signal));
      return { content: [{ type: "text", text: JSON.stringify(user) }], structuredContent: user };
    },
  );
  return server;
}

serveStdio(createServer);
console.error("example-mcp-server running on stdio");
```

- stdout carries the protocol: one `console.log` breaks it. Log with `console.error`.
- v1 to v2: `server.tool()` is now `registerTool()`, `inputSchema` is a whole `z.object()`, Zod is version 4, `new StdioServerTransport()` is now `serveStdio(createServer)`.
- An ID that goes into a URL gets a pattern of the characters the service uses, as here. Encoding alone lets `..` through, and that reaches another endpoint with your key.
- With an `outputSchema`, every successful result needs a matching `structuredContent`.
- Streamable HTTP: `createMcpHandler(createServer)` from the same package, with `@modelcontextprotocol/express` and `@modelcontextprotocol/node`. Read the page on serving in the index above first.

## 3b. Python (3.10+)

In a virtual environment inside the project, never into the system:

```bash
python3 -m venv .venv && .venv/bin/pip install 'mcp>=2,<3' httpx
```

```python
import os
from typing import Annotated

import httpx
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from pydantic import BaseModel, Field

API_KEY = os.environ.get("EXAMPLE_API_KEY")
if not API_KEY:
    raise SystemExit("EXAMPLE_API_KEY is required")

mcp = MCPServer("example_mcp")


class User(BaseModel):
    id: str
    name: str


@mcp.tool(name="example_get_user", annotations={"title": "Get user", "readOnlyHint": True, "openWorldHint": True})
async def example_get_user(user_id: Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]+$", description="User ID, e.g. 'U123'")]) -> User:
    """Get one Example user by ID. Use example_search_users to find IDs."""
    async with httpx.AsyncClient(base_url="https://api.example.com/v1/", timeout=30) as client:
        response = await client.get(f"users/{user_id}", headers={"Authorization": f"Bearer {API_KEY}"})
    if response.status_code == 404:
        raise ToolError("Not found. Use example_search_users to find valid IDs.")
    if response.status_code == 429:
        raise ToolError("Rate limit exceeded. Wait a minute before trying again.")
    if response.is_error:
        raise ToolError(f"The Example API answered HTTP {response.status_code}.")
    return User.model_validate(response.json())


if __name__ == "__main__":
    mcp.run()
```

- The function's docstring is the tool's description, the type hints are its schema.
- stdout carries the protocol here too: print nothing, log to stderr.
- Only a `ToolError`'s message reaches the agent; any other exception becomes "Error executing tool".
- `from mcp.server.fastmcp import FastMCP` is version 1.x and fails on 2.x.

## 4. Check it

Build it, then ask the built server for its tools and call one, with the inspector's command line. Its web page is for a person; a run uses `--cli`:

```bash
npm run build   # TypeScript only
npx -y @modelcontextprotocol/inspector@2.21.0 --cli -e EXAMPLE_API_KEY=test node dist/index.js --method tools/list
npx -y @modelcontextprotocol/inspector@2.21.0 --cli -e EXAMPLE_API_KEY=test node dist/index.js \
  --method tools/call --tool-name example_get_user --tool-arg user_id=U123
```

For Python there is no build, and the command is `.venv/bin/python server.py` instead of `node dist/index.js`. The inspector itself needs a current Node 22 or 24, also for a Python server. Where it refuses the Node it finds, call the server with a small client from the SDK instead. The version is the one these commands were checked with: keep it.

Look at one good call, one bad argument and one error of the service. No key for the real service: put a small local stand-in behind the API address and say in the report that the real one was not called. Never call a tool that writes, sends or deletes on somebody's real account to test it.

That is the run's one verification pass: once it passes, report and stop. A set of evaluation questions for an agent is only for a task that asks for one; each question then needs several calls, changes nothing, and has one short answer that can be checked and does not change over time.

## In the report

The tools and what each is for, the environment variables it needs, the command a client starts it with, what was called to check it, and what is left out.
