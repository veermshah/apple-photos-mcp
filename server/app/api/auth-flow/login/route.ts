import { loginRedirect } from "@/auth-flow";
import { getAuth } from "@/server-auth";

export const dynamic = "force-dynamic";
export const GET = async (req: Request) => loginRedirect(await getAuth(), req);
