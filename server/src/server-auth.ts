import { createAuth, mcpResource, type Auth } from "@/auth";
import { getDbAsync } from "@/db/client";
import { getEnv } from "@/env";

let cached: Promise<Auth> | undefined;

export function getAuth(): Promise<Auth> {
  cached ??= (async () => {
    const env = getEnv();
    return createAuth(await getDbAsync(env.DATABASE_URL), env);
  })();
  return cached;
}

export const getMcpResource = () => mcpResource(getEnv().BETTER_AUTH_URL);
