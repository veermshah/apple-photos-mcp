import { describe, expect, it } from "vitest";
import { createAuth, isAllowedClient, isAllowedEmail, rejectOtherUsers } from "@/auth";
import { mcpRouteHandler } from "@/mcp/route";
import { createTestDb } from "../helpers/db";

const RESOURCE = "https://photos.example.com/api/mcp";
const authEnv = {
  BETTER_AUTH_SECRET: "s".repeat(40),
  BETTER_AUTH_URL: "https://photos.example.com",
  GOOGLE_CLIENT_ID: "g",
  GOOGLE_CLIENT_SECRET: "gs",
  ALLOWED_EMAIL: "owner@example.com",
};

describe("allowlists", () => {
  it("accepts only the owner's email, case-insensitively", () => {
    expect(isAllowedEmail("owner@example.com", authEnv.ALLOWED_EMAIL)).toBe(true);
    expect(isAllowedEmail("Owner@Example.com", authEnv.ALLOWED_EMAIL)).toBe(true);
    expect(isAllowedEmail("someone@example.org", authEnv.ALLOWED_EMAIL)).toBe(false);
    expect(isAllowedEmail("", authEnv.ALLOWED_EMAIL)).toBe(false);
  });

  it("accepts only https claude.ai / claude.com client id URLs", () => {
    expect(isAllowedClient("https://claude.ai/oauth/mcp-oauth-client-metadata")).toBe(true);
    expect(isAllowedClient("https://claude.com/oauth/metadata.json")).toBe(true);
    expect(isAllowedClient("https://evil.example/claude.ai")).toBe(false);
    expect(isAllowedClient("https://claude.ai.evil.example/x")).toBe(false);
    expect(isAllowedClient("http://claude.ai/x")).toBe(false);
    expect(isAllowedClient("not a url")).toBe(false);
  });

  it("refuses to create any user other than the owner", async () => {
    await expect(rejectOtherUsers({ email: "intruder@example.org" }, authEnv.ALLOWED_EMAIL)).rejects.toThrow();
    await expect(rejectOtherUsers({ email: "owner@example.com" }, authEnv.ALLOWED_EMAIL)).resolves.toBeUndefined();
  });
});

describe("MCP route protection", () => {
  it("returns 401 with a WWW-Authenticate challenge without a token", async () => {
    const db = await createTestDb();
    const auth = createAuth(db, authEnv);
    const handler = mcpRouteHandler(auth, { allowedEmail: authEnv.ALLOWED_EMAIL, resource: RESOURCE, buildDeps: () => { throw new Error("must not build deps"); } });
    const res = await handler(new Request(RESOURCE, { method: "POST", body: "{}", headers: { "content-type": "application/json" } }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/Bearer/i);
  });

  it("returns 401 for a garbage token", async () => {
    const db = await createTestDb();
    const auth = createAuth(db, authEnv);
    const handler = mcpRouteHandler(auth, { allowedEmail: authEnv.ALLOWED_EMAIL, resource: RESOURCE, buildDeps: () => { throw new Error("must not build deps"); } });
    const res = await handler(new Request(RESOURCE, { method: "POST", body: "{}", headers: { "content-type": "application/json", authorization: "Bearer nope" } }));
    expect(res.status).toBe(401);
  });
});

describe("OAuth discovery", () => {
  it("serves protected-resource metadata at the path the 401 challenge points to", async () => {
    const auth = createAuth(await createTestDb(), authEnv);
    const handler = mcpRouteHandler(auth, { allowedEmail: authEnv.ALLOWED_EMAIL, resource: RESOURCE, buildDeps: () => { throw new Error("no"); } });
    const challenge = (await handler(new Request(RESOURCE, { method: "POST", body: "{}" }))).headers.get("www-authenticate") ?? "";
    const metaUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
    expect(metaUrl).toBe("https://photos.example.com/.well-known/oauth-protected-resource/api/mcp");
    const res = await auth.handler(new Request(metaUrl!));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { resource: string; authorization_servers: string[] };
    expect(body.resource).toBe(RESOURCE);
    expect(body.authorization_servers).toEqual(["https://photos.example.com/api/auth"]);
  });

  it("serves authorization-server metadata at the RFC 8414 path, advertising CIMD and no open registration", async () => {
    const auth = createAuth(await createTestDb(), authEnv);
    const res = await auth.handler(new Request("https://photos.example.com/.well-known/oauth-authorization-server/api/auth"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.client_id_metadata_document_supported).toBe(true);
    expect(body.registration_endpoint).toBeUndefined();
    expect(body.code_challenge_methods_supported).toContain("S256");
  });
});

describe("consent", () => {
  it("approves claude.ai and denies any other client", async () => {
    const { consentRedirect } = await import("@/auth-flow");
    const seen: boolean[] = [];
    const fake = { api: { oauth2Consent: async ({ body }: { body: { accept: boolean } }) => { seen.push(body.accept); return Response.json({ url: "https://claude.ai/api/mcp/auth_callback?code=x" }); } } };
    const ok = await consentRedirect(fake as never, new Request("https://x/api/auth-flow/consent?client_id=https%3A%2F%2Fclaude.ai%2Foauth%2Fmeta&sig=abc"));
    await consentRedirect(fake as never, new Request("https://x/api/auth-flow/consent?client_id=https%3A%2F%2Fevil.example%2Fmeta&sig=abc"));
    expect(seen).toEqual([true, false]);
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toContain("claude.ai");
  });
});
