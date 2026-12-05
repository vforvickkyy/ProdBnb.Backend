import { NextFunction, Request, Response } from "express";
import { ForbiddenError, UnauthenticatedError } from "../errors/AppError";
import { noteClientActivity } from "../lib/clientActivity";
import { profileStatus, verifyAccessToken } from "../lib/authCache";
import { createUserScopedClient } from "../lib/supabase";

const BEARER_PREFIX = "Bearer ";

/**
 * Identifies the caller from a Supabase access token.
 *
 * Checks the token with Supabase's own `getClaims` (signature verified locally
 * with the project's published keys, or by Supabase Auth for shared-secret
 * keys), remembered briefly so a page's burst of API calls doesn't each pay
 * for it (see lib/authCache). Attaches `req.user` and a
 * request-scoped `req.supabase` client (so downstream queries run under the
 * caller's own RLS context) for every authenticated request.
 *
 * Also enforces `profiles.status` (Phase 1 column, unenforced anywhere until
 * Phase 11's admin suspension capability made it meaningful): a `suspended`
 * account is rejected here, before any route-specific authorization runs.
 * Every existing user defaults to `'active'`, so this is a no-op for anyone
 * not explicitly suspended by an admin.
 */
export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const header = req.header("authorization");

  if (!header || !header.startsWith(BEARER_PREFIX)) {
    throw new UnauthenticatedError();
  }

  const accessToken = header.slice(BEARER_PREFIX.length).trim();
  if (!accessToken) {
    throw new UnauthenticatedError();
  }

  const user = await verifyAccessToken(accessToken);
  if (!user) {
    throw new UnauthenticatedError("Your session is invalid or has expired.");
  }

  req.user = user;
  req.supabase = createUserScopedClient(accessToken);

  const status = await profileStatus(user.id, req.supabase);
  if (status && status !== "active") {
    throw new ForbiddenError("Your account has been suspended.");
  }

  noteClientActivity(req, user.id);
  next();
}
