import { getDeps } from "@/deps";
import { getEnv } from "@/env";
import { cronExpireRoute } from "@/lib/routes";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const GET = async (req: Request) => cronExpireRoute(await getDeps(), getEnv().CRON_SECRET, req);
