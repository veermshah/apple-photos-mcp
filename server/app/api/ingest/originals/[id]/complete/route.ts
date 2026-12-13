import { getDeps } from "@/deps";
import { completeRoute } from "@/lib/routes";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const POST = async (req: Request, ctx: { params: Promise<{ id: string }> }) => completeRoute(await getDeps(), req, await ctx.params);
