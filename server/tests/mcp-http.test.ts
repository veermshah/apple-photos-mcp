import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "@/mcp/server";
import { seeded } from "./helpers/fixtures";

describe("MCP over HTTP", () => {
  it("does not advertise listChanged (so clients never hold a listen stream open on serverless)", async () => {
    const { deps } = await seeded();
    const server = createMcpServer(deps);
    expect(server.server.getCapabilities().tools?.listChanged).toBe(false);
  });

  it("serves a full client session through the fetch handler and every response finishes", async () => {
    const { deps } = await seeded();
    const handler = createMcpHandler(() => createMcpServer(deps));
    const open: Promise<unknown>[] = [];
    const fetchLike = async (url: string | URL, init?: RequestInit) => {
      const res = await handler.fetch(new Request(url, init));
      // Every body must reach EOF on its own: a body that never ends is a function stuck until maxDuration.
      const [a, b] = res.body ? res.body.tee() : [null, null];
      if (a) open.push(new Response(a).arrayBuffer());
      return new Response(b, { status: res.status, headers: res.headers });
    };
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://local/api/mcp"), { fetch: fetchLike }));
    expect(client.getServerCapabilities()?.tools?.listChanged).toBe(false);
    const res = await client.callTool({ name: "library_stats", arguments: {} });
    expect(res.isError).toBeFalsy();
    await client.close();
    const finished = await Promise.race([
      Promise.all(open).then(() => true),
      new Promise((r) => setTimeout(() => r(false), 5000)),
    ]);
    expect(finished).toBe(true);
  });
});
