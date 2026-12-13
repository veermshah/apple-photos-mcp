import { getAuth } from "@/server-auth";

export const dynamic = "force-dynamic";
// OAuth discovery documents are served by Better Auth from the root .well-known paths.
export const GET = async (req: Request) => (await getAuth()).handler(req);
