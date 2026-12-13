import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { Auth } from "@/auth";
import { isAllowedEmail } from "@/auth";
import { log } from "@/lib/log";
import { createMcpServer, type ToolDeps } from "./server";

type Options = { allowedEmail: string; resource: string; buildDeps: () => ToolDeps };

const forbidden = () =>
  Response.json({ jsonrpc: "2.0", error: { code: -32001, message: "forbidden" }, id: null }, { status: 403 });

/**
 * POST /api/mcp: verifies the OAuth access token (signature, issuer, audience, expiry),
 * then re-checks that the token belongs to the owner before serving any tool.
 */
export function mcpRouteHandler(auth: Auth, opts: Options) {
  const mcpHandler = createMcpHandler(() => createMcpServer(opts.buildDeps()));
  return requireMcpAuth(
    auth,
    async (request, claims) => {
      const ctx = await auth.$context;
      const user = claims.sub ? await ctx.internalAdapter.findUserById(String(claims.sub)) : null;
      if (!user || !isAllowedEmail(user.email, opts.allowedEmail)) {
        log.error("mcp_forbidden_user");
        return forbidden();
      }
      const started = Date.now();
      const rpc = await request
        .clone()
        .json()
        .then((b: { method?: string; params?: { name?: string } }) => ({ method: b?.method, tool: b?.params?.name }))
        .catch(() => ({ method: undefined, tool: undefined }));
      const res = await mcpHandler.fetch(request);
      log.info("mcp_request", {
        method: rpc.method,
        tool: rpc.method === "tools/call" ? rpc.tool : undefined,
        status: res.status,
        sse: res.headers.get("content-type")?.includes("event-stream") ?? false,
        ms: Date.now() - started,
      });
      return res;
    },
    { resource: opts.resource },
  );
}
