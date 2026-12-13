import { getDeps } from "@/deps";
import { deletePreviewRoute, previewRoute } from "@/lib/routes";
export const dynamic = "force-dynamic";
export const PUT = async (req: Request, ctx: { params: Promise<{ uuid: string }> }) => previewRoute(await getDeps(), req, await ctx.params);
export const DELETE = async (req: Request, ctx: { params: Promise<{ uuid: string }> }) => deletePreviewRoute(await getDeps(), req, await ctx.params);
