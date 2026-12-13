import { getDeps } from "@/deps";
import { requestsRoute } from "@/lib/routes";
export const dynamic = "force-dynamic";
export const GET = async (req: Request) => requestsRoute(await getDeps(), req);
