export const dynamic = "force-dynamic";

import { handleAppAiRequest } from "@/lib/local-ai-app-route";

/**
 * The box's local model for its apps, each with its own key (TASK-3509).
 * Everything is in src/lib/local-ai-app-route.ts; every method is answered
 * there, so an unknown one gets the route's 404 with its CORS headers.
 */

type RouteContext = {
  params: Promise<{
    path: string[];
  }>;
};

async function handle(request: Request, context: RouteContext) {
  const { path } = await context.params;
  return await handleAppAiRequest(request, path);
}

export async function GET(request: Request, context: RouteContext) {
  return await handle(request, context);
}

export async function POST(request: Request, context: RouteContext) {
  return await handle(request, context);
}

export async function OPTIONS(request: Request, context: RouteContext) {
  return await handle(request, context);
}

export async function PUT(request: Request, context: RouteContext) {
  return await handle(request, context);
}

export async function PATCH(request: Request, context: RouteContext) {
  return await handle(request, context);
}

export async function DELETE(request: Request, context: RouteContext) {
  return await handle(request, context);
}

export async function HEAD(request: Request, context: RouteContext) {
  return await handle(request, context);
}
