import { consentRedirect } from "@/auth-flow";
import { getAuth } from "@/server-auth";

export const dynamic = "force-dynamic";
export const GET = async (req: Request) => consentRedirect(await getAuth(), req);
