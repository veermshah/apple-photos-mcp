import type { Auth } from "@/auth";
import { isAllowedClient } from "@/auth";

/** Turns a Better Auth `{ url }` JSON response into a 302, keeping its Set-Cookie headers. */
async function toRedirect(res: Response): Promise<Response> {
  const body = (await res.clone().json().catch(() => ({}))) as { url?: string; redirect_uri?: string };
  const location = body.url ?? body.redirect_uri ?? res.headers.get("location");
  if (!location) return new Response("authorization failed", { status: 400 });
  const out = new Response(null, { status: 302, headers: { location } });
  for (const c of res.headers.getSetCookie()) out.headers.append("set-cookie", c);
  return out;
}

const signedQuery = (req: Request) => new URL(req.url).search.replace(/^\?/, "");

/** Login "page" with no HTML: starts Google sign-in carrying the signed authorization request. */
export async function loginRedirect(auth: Auth, req: Request): Promise<Response> {
  const oauth_query = signedQuery(req);
  if (!oauth_query) return new Response("missing authorization request", { status: 400 });
  const res = await auth.api.signInSocial({
    body: { provider: "google", oauth_query } as never,
    headers: req.headers,
    asResponse: true,
  });
  return toRedirect(res);
}

/** Consent "page" with no HTML: auto-approves claude.ai, denies every other client. */
export async function consentRedirect(auth: Auth, req: Request): Promise<Response> {
  const oauth_query = signedQuery(req);
  const clientId = new URLSearchParams(oauth_query).get("client_id") ?? "";
  const res = await auth.api.oauth2Consent({
    body: { accept: isAllowedClient(clientId), oauth_query } as never,
    headers: req.headers,
    asResponse: true,
  });
  return toRedirect(res);
}
