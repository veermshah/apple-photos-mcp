import { and, sql } from "drizzle-orm";
import { photos } from "@/db/schema";
import { hamming, haversineKm } from "./geo";
import { isMe, otherIdentifiablePeople, searchConditions, summarize, type Ctx, type PhotoRow, type SearchArgs } from "./photosQuery";

export type SuggestArgs = Omit<SearchArgs, "sort" | "cursor" | "limit" | "collapse_similar"> & {
  count?: number;
  purpose?: string;
  prefer_me?: boolean;
  include_videos?: boolean;
  allow_recently_used?: boolean;
};

/**
 * Picks post-ready photos: drops screenshots, documents, receipts, sensitive, excluded and already-used
 * photos; ranks by Photos' aesthetic score, favorites, you being in it; then greedily enforces variety.
 */
export async function suggestPostPhotos(ctx: Ctx, a: SuggestArgs) {
  const count = Math.min(Math.max(a.count ?? 10, 8), 12);
  const conds = searchConditions({ ...a, collapse_similar: true });
  conds.push(sql`NOT (photos.kinds && ARRAY['screenshot']::text[])`);
  conds.push(sql`photos.is_document = false`);
  conds.push(sql`photos.preview_key IS NOT NULL`);
  conds.push(sql`NOT EXISTS (SELECT 1 FROM receipts r WHERE r.uuid = photos.uuid)`);
  conds.push(sql`NOT (photos.labels && ARRAY['Receipt','Document','Credit Card','Passport','Driver’s License','Driver''s License']::text[])`);
  if (!a.include_videos) conds.push(sql`NOT ('video' = ANY(photos.kinds))`);
  if (!a.allow_recently_used) conds.push(sql`NOT EXISTS (SELECT 1 FROM post_usage u WHERE u.uuid = photos.uuid)`);
  const pool = await ctx.db
    .select()
    .from(photos)
    .where(and(...conds))
    .orderBy(sql`(coalesce(photos.score_overall, 0) + CASE WHEN photos.favorite THEN 0.15 ELSE 0 END) DESC`)
    .limit(400);

  const preferMe = a.prefer_me ?? true;
  const base = (p: PhotoRow) =>
    (p.scoreOverall ?? 0) +
    (p.favorite ? 0.15 : 0) +
    (preferMe && isMe(p, ctx.mePerson) ? 0.2 : 0) +
    ((p.scores?.promotion ?? p.scores?.curation ?? 0) as number) * 0.1 -
    (otherIdentifiablePeople(p, ctx.mePerson) > 2 ? 0.05 : 0);

  const chosen: PhotoRow[] = [];
  const reasons = new Map<string, string[]>();
  const remaining = [...pool];
  while (chosen.length < count && remaining.length) {
    let bestIdx = 0;
    let bestScore = -Infinity;
    remaining.forEach((p, i) => {
      let s = base(p);
      for (const c of chosen) {
        if (hamming(p.dhash, c.dhash) <= 14) s -= 0.4;
        if (Math.abs(p.takenAt.getTime() - c.takenAt.getTime()) < 2 * 3600_000) s -= 0.15;
        if (p.lat != null && c.lat != null && haversineKm(p.lat, p.lon!, c.lat, c.lon!) < 0.5) s -= 0.08;
      }
      if (s > bestScore) {
        bestScore = s;
        bestIdx = i;
      }
    });
    const p = remaining.splice(bestIdx, 1)[0]!;
    chosen.push(p);
    const why: string[] = [];
    if (p.scoreOverall != null) why.push(`aesthetic score ${p.scoreOverall.toFixed(2)}`);
    if (p.favorite) why.push("favorite");
    if (isMe(p, ctx.mePerson)) why.push("you're in it");
    if (p.kinds.includes("selfie")) why.push("selfie");
    if (p.placeText) why.push(`at ${p.placeText.split(",")[0]}`);
    reasons.set(p.uuid, why);
  }
  return {
    purpose: a.purpose ?? null,
    me_person_configured: !!ctx.mePerson,
    pool_size: pool.length,
    suggestions: chosen.map((p, i) => {
      const others = otherIdentifiablePeople(p, ctx.mePerson);
      return {
        n: i + 1,
        ...summarize(p, ctx),
        reasons: reasons.get(p.uuid),
        other_identifiable_people: others,
        flag: others > 0 ? `${others} other identifiable ${others === 1 ? "person" : "people"}: check consent before posting` : undefined,
      };
    }),
    rows: chosen,
  };
}
