import { getDeps } from "@/deps";
import { runsRoute } from "@/lib/routes";
export const dynamic = "force-dynamic";
export const maxDuration = 300; // one-time text maintenance can take a while
export const POST = async (req: Request) => runsRoute(await getDeps(), req);
