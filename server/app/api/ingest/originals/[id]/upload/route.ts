import { getDeps } from "@/deps";
import { uploadRoute } from "@/lib/routes";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const PUT = async (req: Request, ctx: { params: Promise<{ id: string }> }) => uploadRoute(await getDeps(), req, await ctx.params);
