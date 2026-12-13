import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt } from "better-auth/plugins";
import type { Db } from "@/db/client";
import * as schema from "@/db/schema";

export type AuthEnv = {
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  ALLOWED_EMAIL: string;
};

const ALLOWED_CLIENT_HOSTS = new Set(["claude.ai", "claude.com"]);

export function isAllowedEmail(email: string | null | undefined, allowed: string): boolean {
  return !!email && email.trim().toLowerCase() === allowed.trim().toLowerCase();
}

/** Only claude.ai / claude.com may act as OAuth clients (via their Client ID Metadata Document). */
export function isAllowedClient(clientIdUrl: string): boolean {
  try {
    const u = new URL(clientIdUrl);
    return u.protocol === "https:" && ALLOWED_CLIENT_HOSTS.has(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** Database hook: no account other than the owner can ever be created. */
export async function rejectOtherUsers(user: { email?: string | null }, allowed: string): Promise<void> {
  if (!isAllowedEmail(user.email, allowed)) throw new Error("sign-up is restricted to the owner");
}

export function mcpResource(baseUrl: string) {
  return `${baseUrl.replace(/\/$/, "")}/api/mcp`;
}

export function createAuth(db: Db, env: AuthEnv) {
  return betterAuth({
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    database: drizzleAdapter(db, { provider: "pg", schema }),
    emailAndPassword: { enabled: false },
    socialProviders: {
      google: { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, prompt: "select_account" },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            await rejectOtherUsers(user, env.ALLOWED_EMAIL);
            return { data: user };
          },
        },
      },
    },
    // The MCP access token is issued at /oauth2/token; Better Auth's legacy /token endpoint is not needed.
    disabledPaths: ["/token"],
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        loginPage: "/api/auth-flow/login",
        consentPage: "/api/auth-flow/consent",
        resource: mcpResource(env.BETTER_AUTH_URL),
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
        isMetadataDocumentUrlAllowed: (url) => isAllowedClient(url),
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
