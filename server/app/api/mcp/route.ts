import { getDeps } from "@/deps";
import { getEnv } from "@/env";
import { mcpRouteHandler } from "@/mcp/route";
import { getAuth, getMcpResource } from "@/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

let handler: Promise<(req: Request) => Promise<Response>> | undefined;

function get() {
  handler ??= (async () => {
    const deps = await getDeps();
    return mcpRouteHandler(await getAuth(), {
      allowedEmail: getEnv().ALLOWED_EMAIL,
      resource: getMcpResource(),
      buildDeps: () => deps,
    });
  })();
  return handler;
}

export const POST = async (req: Request) => (await get())(req);
export const GET = async (req: Request) => (await get())(req);
export const DELETE = async (req: Request) => (await get())(req);
