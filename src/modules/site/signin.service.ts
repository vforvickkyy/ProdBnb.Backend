import { ValidationError } from "../../errors/AppError";
import { adminClient } from "../../lib/supabase";
import { writeAuditLog } from "../admin/audit.service";
import { clearSiteConfigCache } from "./integrations.service";

/**
 * Sign-in methods (admin: Settings -> Sign-in methods): which ways to log in the website and apps
 * show. The providers themselves live in Supabase Auth (Google and Apple keys, SMS, the code
 * length); these switches only decide which buttons people see, so a button is never shown for
 * something that isn't set up -- and a method can be paused without touching Supabase.
 */

export const SIGN_IN_METHODS = ["email_password", "email_code", "phone", "google", "apple"] as const;
export type SignInMethod = (typeof SIGN_IN_METHODS)[number];
export type SignInMethods = Record<SignInMethod, boolean>;

export const DEFAULT_METHODS: SignInMethods = { email_password: true, email_code: true, phone: true, google: false, apple: false };

export interface SignInSettings {
  methods: SignInMethods;
  /** Digits in an email sign-in code, learned from the codes Supabase sends. */
  email_code_length: number;
}

export function normalizeMethods(raw: unknown): SignInMethods {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_METHODS };
  for (const key of SIGN_IN_METHODS) if (typeof obj[key] === "boolean") out[key] = obj[key] as boolean;
  return out;
}

export async function getSignInSettings(): Promise<SignInSettings> {
  const { data, error } = await adminClient.from("site_settings").select("auth_methods, email_code_length").eq("singleton", true).single();
  if (error) throw error;
  return { methods: normalizeMethods(data.auth_methods), email_code_length: (data.email_code_length as number) ?? 6 };
}

export async function updateSignInMethods(actorId: string, changes: Partial<SignInMethods>, reason?: string | null): Promise<SignInSettings> {
  const before = await getSignInSettings();
  const methods = { ...before.methods, ...changes };
  // Somebody must always be able to get in: email + password or an email code stays on.
  if (!methods.email_password && !methods.email_code) {
    throw new ValidationError("Keep email + password or the email code switched on, so everyone can still log in.");
  }
  const { error } = await adminClient.from("site_settings").update({ auth_methods: methods, updated_by: actorId }).eq("singleton", true);
  if (error) throw error;
  clearSiteConfigCache();
  const diff = Object.fromEntries(
    SIGN_IN_METHODS.filter((k) => before.methods[k] !== methods[k]).map((k) => [k, { from: before.methods[k], to: methods[k] }])
  );
  if (Object.keys(diff).length) {
    const { data } = await adminClient.from("site_settings").select("id").eq("singleton", true).single();
    await writeAuditLog(actorId, "ADMIN_UPDATED_SETTINGS", "site", (data?.id as string) ?? null, reason ?? null, { changes: { sign_in_methods: diff } });
  }
  return { methods, email_code_length: before.email_code_length };
}

let lastSeenLength: number | null = null;

/**
 * Called by the send-email hook with each code Supabase issues: if the code length changed (it is
 * a Supabase setting), remember the new one so the website and apps show matching boxes.
 */
export async function noteEmailCodeLength(code: string | undefined): Promise<void> {
  if (!code || !/^\d{6,10}$/.test(code) || code.length === lastSeenLength) return;
  lastSeenLength = code.length;
  const { error } = await adminClient
    .from("site_settings")
    .update({ email_code_length: code.length })
    .eq("singleton", true)
    .neq("email_code_length", code.length);
  if (!error) clearSiteConfigCache();
}

/** Tests only. */
export function resetCodeLengthMemoForTesting(): void {
  lastSeenLength = null;
}
