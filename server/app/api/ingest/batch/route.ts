import { getDeps } from "@/deps";
import { batchRoute } from "@/lib/routes";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const POST = async (req: Request) => batchRoute(await getDeps(), req);
