import { getDeps } from "@/deps";
import { downloadRoute } from "@/lib/routes";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const GET = async (req: Request, ctx: { params: Promise<{ id: string }> }) => downloadRoute(await getDeps(), req, (await ctx.params).id);
