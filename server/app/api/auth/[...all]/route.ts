import { getAuth } from "@/server-auth";

export const dynamic = "force-dynamic";

export const GET = async (req: Request) => (await getAuth()).handler(req);
export const POST = async (req: Request) => (await getAuth()).handler(req);
