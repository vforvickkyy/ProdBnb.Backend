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

  const { data, error } = await anonClient.auth.getClaims(token);
  const claims = data?.claims;
  if (error || !claims || typeof claims.sub !== "string" || !claims.sub) return null;
  // Only real signed-in users: never the anon or service keys, which are JWTs too.
  if (claims.role !== "authenticated") return null;

  const user: VerifiedUser = { id: claims.sub, email: typeof claims.email === "string" && claims.email ? claims.email : null };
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

/** Tests only. */
export function clearAuthCache(): void {
  tokens.clear();
  statuses.clear();
}
