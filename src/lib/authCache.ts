import { SupabaseClient } from "@supabase/supabase-js";
import { anonClient } from "./supabase";

/**
 * Speed for signed-in requests. Before this, every signed-in API call made two extra trips to
 * Supabase before doing its own work: one to Supabase Auth to check the token, one to read the
 * account's status. Both are now remembered for a short while on the server instance:
 *
 * - Tokens are checked with `getClaims`: when the project signs tokens with its asymmetric keys
 *   the signature is verified right here (no network trip; the public keys are fetched once and
 *   kept). With the older shared-secret keys it falls back to asking Supabase Auth, as before.
 *   A checked token is remembered for up to TOKEN_TTL_MS (never past its own expiry).
 * - The account status (active / suspended) is remembered for STATUS_TTL_MS. Suspending someone
 *   from the admin clears it on that instance at once; other instances catch up within that time.
 */
const TOKEN_TTL_MS = 60_000;
const STATUS_TTL_MS = 30_000;
const MAX_ENTRIES = 5_000;

export interface VerifiedUser {
  id: string;
  email: string | null;
  /** "aal2" when this session was confirmed with an authenticator app (admin two-step sign-in). */
  aal: string | null;
}

const tokens = new Map<string, { user: VerifiedUser; until: number }>();
const statuses = new Map<string, { status: string | null; until: number }>();

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= MAX_ENTRIES) {
    // Drop the oldest entry (Maps keep insertion order).
    const first = map.keys().next();
    if (!first.done) map.delete(first.value);
  }
  map.set(key, value);
}

/** The user an access token belongs to, or null when it is invalid or expired. */
export async function verifyAccessToken(token: string): Promise<VerifiedUser | null> {
  const now = Date.now();
  const hit = tokens.get(token);
  if (hit && hit.until > now) return hit.user;
  if (hit) tokens.delete(token);

  // A malformed token makes getClaims throw rather than return an error; either way it's "not signed in"
  // (401), never a server error.
  let result: Awaited<ReturnType<typeof anonClient.auth.getClaims>>;
  try {
    result = await anonClient.auth.getClaims(token);
  } catch {
    return null;
  }
  const { data, error } = result;
  const claims = data?.claims;
  if (error || !claims || typeof claims.sub !== "string" || !claims.sub) return null;
  // Only real signed-in users: never the anon or service keys, which are JWTs too.
  if (claims.role !== "authenticated") return null;

  const user: VerifiedUser = {
    id: claims.sub,
    email: typeof claims.email === "string" && claims.email ? claims.email : null,
    aal: typeof claims.aal === "string" ? claims.aal : null,
  };
  const expiresAt = typeof claims.exp === "number" ? claims.exp * 1000 : now + TOKEN_TTL_MS;
  remember(tokens, token, { user, until: Math.min(now + TOKEN_TTL_MS, expiresAt) });
  return user;
}

/** The account's status ("active", "suspended", ...) or null when it has no profile row yet. */
export async function profileStatus(userId: string, client: SupabaseClient): Promise<string | null> {
  const now = Date.now();
  const hit = statuses.get(userId);
  if (hit && hit.until > now) return hit.status;

  const { data, error } = await client.from("profiles").select("status").eq("id", userId).maybeSingle();
  if (error) throw error;
  const status = (data?.status as string | undefined) ?? null;
  remember(statuses, userId, { status, until: now + STATUS_TTL_MS });
  return status;
}

/** Call after changing someone's status, so this instance stops trusting the remembered one. */
export function forgetProfileStatus(userId: string): void {
  statuses.delete(userId);
}

/**
 * Roles a user is known to hold, remembered briefly so an admin screen that fires several requests at
 * once doesn't ask the database "is this person an admin, and which kind" again for every one of them.
 * Only answers that GRANT access are remembered (a role just given works at once); a role taken away
 * stops working at once on this server (forgetAccess) and within ACCESS_TTL_MS everywhere else.
 */
const ACCESS_TTL_MS = 30_000;
/** Tests change roles straight in the database between requests, so they always ask it. */
const NO_ACCESS_CACHE = process.env.NODE_ENV === "test";
const roleGrants = new Map<string, number>();
const teamRoles = new Map<string, { role: string; until: number }>();

export function rememberedRole(userId: string, role: string): boolean {
  const until = roleGrants.get(`${userId}|${role}`);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  roleGrants.delete(`${userId}|${role}`);
  return false;
}

export function rememberRole(userId: string, role: string): void {
  if (NO_ACCESS_CACHE) return;
  remember(roleGrants, `${userId}|${role}`, Date.now() + ACCESS_TTL_MS);
}

export function rememberedTeamRole(userId: string): string | null {
  const hit = teamRoles.get(userId);
  if (!hit) return null;
  if (hit.until > Date.now()) return hit.role;
  teamRoles.delete(userId);
  return null;
}

export function rememberTeamRole(userId: string, role: string): void {
  if (NO_ACCESS_CACHE) return;
  remember(teamRoles, userId, { role, until: Date.now() + ACCESS_TTL_MS });
}

/** Call after someone's roles or team role change. */
export function forgetAccess(userId: string): void {
  teamRoles.delete(userId);
  for (const key of roleGrants.keys()) if (key.startsWith(`${userId}|`)) roleGrants.delete(key);
}

/** Tests only. */
export function clearAuthCache(): void {
  tokens.clear();
  statuses.clear();
  roleGrants.clear();
  teamRoles.clear();
}
