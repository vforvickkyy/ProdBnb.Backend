import { ValidationError } from "../../errors/AppError";
import { adminClient } from "../../lib/supabase";
import { getPlatformSettings, updatePlatformSettings } from "../platform/settings.service";

/**
 * Numbering (Settings -> Numbering in the admin).
 *
 * - Booking codes: a prefix (HKB) and a length (6 or 8 characters plus a check character). The code
 *   itself is made by the database from the booking's running number and a secret key, so it never
 *   reveals how many bookings there are. Changing the prefix or length affects new bookings only.
 * - Invoices, receipts and credit notes: a pattern, a prefix and when the counter starts again.
 *   Pattern tokens: {PREFIX}, {FY} (26-27), {YYYY}, {YY}, {MM}, {SEQ} or {SEQ:4} (at least 4 digits).
 *   GST rules: an invoice or credit note number is at most 16 characters, unique within the
 *   financial year, and uses only letters, digits, "-" and "/".
 */

export type DocumentKind = "invoice" | "receipt" | "credit_note";
export type ResetPeriod = "financial_year" | "calendar_year" | "never";

export interface DocumentSeries {
  kind: DocumentKind;
  prefix: string;
  pattern: string;
  reset: ResetPeriod;
  updated_at: string;
}

export const DOCUMENT_LABEL: Record<DocumentKind, string> = { invoice: "Tax invoice", receipt: "Receipt", credit_note: "Credit note" };
const GST_LIMITED: DocumentKind[] = ["invoice", "credit_note"];

/** Indian financial year (April-March) of an instant, as "26-27", in India time. */
export function financialYear(at: Date): string {
  const ist = new Date(at.getTime() + 330 * 60_000);
  const y = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? y : y - 1;
  return `${String(start % 100).padStart(2, "0")}-${String((start + 1) % 100).padStart(2, "0")}`;
}

/** The counter's period for a date: "26-27", "2026" or "all". */
export function periodFor(reset: ResetPeriod, at: Date): string {
  if (reset === "financial_year") return financialYear(at);
  if (reset === "calendar_year") return String(new Date(at.getTime() + 330 * 60_000).getUTCFullYear());
  return "all";
}

/** A number from a pattern, e.g. ("{PREFIX}/{FY}/{SEQ:4}", "INV", date, 7) -> "INV/26-27/0007". */
export function formatDocumentNumber(pattern: string, prefix: string, at: Date, seq: number): string {
  const ist = new Date(at.getTime() + 330 * 60_000);
  const yyyy = String(ist.getUTCFullYear());
  return pattern
    .replace(/\{PREFIX\}/g, prefix)
    .replace(/\{FY\}/g, financialYear(at))
    .replace(/\{YYYY\}/g, yyyy)
    .replace(/\{YY\}/g, yyyy.slice(2))
    .replace(/\{MM\}/g, String(ist.getUTCMonth() + 1).padStart(2, "0"))
    .replace(/\{SEQ(?::(\d))?\}/g, (_m, d: string | undefined) => String(seq).padStart(d ? Number(d) : 1, "0"));
}

/** What's wrong with a series, in plain words (empty when it's fine). */
export function seriesProblems(kind: DocumentKind, s: Pick<DocumentSeries, "prefix" | "pattern" | "reset">): string[] {
  const problems: string[] = [];
  if (!/^[A-Z0-9]{1,6}$/.test(s.prefix)) problems.push("The prefix can have 1 to 6 capital letters or digits.");
  const seqTokens = s.pattern.match(/\{SEQ(?::\d)?\}/g) ?? [];
  if (seqTokens.length !== 1) problems.push("The pattern needs the running number {SEQ} (or {SEQ:4}) exactly once.");
  const unknown = (s.pattern.match(/\{[^}]*\}/g) ?? []).filter((t) => !/^\{(PREFIX|FY|YYYY|YY|MM|SEQ(:\d)?)\}$/.test(t));
  if (unknown.length) problems.push(`Unknown parts: ${unknown.join(", ")}. Use {PREFIX}, {FY}, {YYYY}, {YY}, {MM} and {SEQ}.`);
  const literal = s.pattern.replace(/\{[^}]*\}/g, "");
  if (/[^A-Za-z0-9/-]/.test(literal)) problems.push("Only letters, digits, / and - can go between the parts.");
  if (s.reset === "financial_year" && !s.pattern.includes("{FY}")) problems.push("Numbers start again each financial year, so the pattern needs {FY}.");
  if (s.reset === "calendar_year" && !/\{YYYY\}|\{YY\}/.test(s.pattern)) problems.push("Numbers start again each year, so the pattern needs {YYYY} or {YY}.");
  if (!problems.length) {
    // The longest it gets in practice: a 5-digit running number.
    const sample = formatDocumentNumber(s.pattern, s.prefix, new Date("2027-03-31T12:00:00Z"), 99_999);
    if (GST_LIMITED.includes(kind) && sample.length > 16) {
      problems.push(`GST allows at most 16 characters; this can reach ${sample.length} (${sample}). Shorten the prefix or the pattern.`);
    }
    if (sample.length > 30) problems.push(`Too long (${sample.length} characters).`);
  }
  return problems;
}

export async function listSeries(): Promise<DocumentSeries[]> {
  const { data, error } = await adminClient.from("document_series").select("kind, prefix, pattern, reset, updated_at").order("kind");
  if (error) throw error;
  return (data ?? []) as DocumentSeries[];
}

async function series(kind: DocumentKind): Promise<DocumentSeries> {
  const { data, error } = await adminClient.from("document_series").select("kind, prefix, pattern, reset, updated_at").eq("kind", kind).maybeSingle();
  if (error) throw error;
  if (data) return data as DocumentSeries;
  const fallback: Record<DocumentKind, string> = { invoice: "INV", receipt: "RCPT", credit_note: "CN" };
  return { kind, prefix: fallback[kind], pattern: "{PREFIX}/{FY}/{SEQ:4}", reset: "financial_year", updated_at: new Date(0).toISOString() };
}

/** Takes the next number in a series. Never reused, even if what it was for is later abandoned. */
export async function nextDocumentNumber(kind: DocumentKind, at = new Date()): Promise<{ number: string; period: string; sequence: number }> {
  const s = await series(kind);
  const period = periodFor(s.reset, at);
  const { data, error } = await adminClient.rpc("next_document_number", { _kind: kind, _period: period });
  if (error) throw error;
  const sequence = data as number;
  return { number: formatDocumentNumber(s.pattern, s.prefix, at, sequence), period, sequence };
}

/** The number the next document would get, without taking it (for the settings preview). */
async function peekNext(s: DocumentSeries, at: Date): Promise<string> {
  const period = periodFor(s.reset, at);
  const { data } = await adminClient.from("document_counters").select("last_number").eq("kind", s.kind).eq("period", period).maybeSingle();
  return formatDocumentNumber(s.pattern, s.prefix, at, ((data?.last_number as number | undefined) ?? 0) + 1);
}

export interface NumberingSettings {
  booking: { prefix: string; length: 6 | 8; example: string; issued: number };
  documents: (DocumentSeries & { label: string; next: string })[];
}

export async function getNumbering(): Promise<NumberingSettings> {
  const [platform, all, { count }] = await Promise.all([
    getPlatformSettings({ fresh: true }),
    listSeries(),
    adminClient.from("bookings").select("id", { count: "exact", head: true }),
  ]);
  const { data: latest } = await adminClient.from("bookings").select("booking_code").order("booking_number", { ascending: false }).limit(1).maybeSingle();
  const now = new Date();
  return {
    booking: {
      prefix: platform.booking_code_prefix,
      length: platform.booking_code_length as 6 | 8,
      example: (latest?.booking_code as string | undefined) ?? `${platform.booking_code_prefix}-${"7Q4M9KX".slice(0, platform.booking_code_length + 1).padEnd(platform.booking_code_length + 1, "X")}`,
      issued: count ?? 0,
    },
    documents: await Promise.all(all.map(async (s) => ({ ...s, label: DOCUMENT_LABEL[s.kind], next: await peekNext(s, now) }))),
  };
}

export interface NumberingPatch {
  booking?: { prefix?: string; length?: 6 | 8 };
  documents?: { kind: DocumentKind; prefix?: string; pattern?: string; reset?: ResetPeriod }[];
}

export async function updateNumbering(patch: NumberingPatch, adminId: string): Promise<NumberingSettings> {
  if (patch.booking) {
    const prefix = patch.booking.prefix?.trim().toUpperCase();
    if (prefix !== undefined && !/^[A-Z]{1,6}$/.test(prefix)) throw new ValidationError("The booking code prefix can have 1 to 6 capital letters.");
    await updatePlatformSettings(adminId, {
      ...(prefix !== undefined ? { booking_code_prefix: prefix } : {}),
      ...(patch.booking.length ? { booking_code_length: patch.booking.length } : {}),
    });
  }
  for (const d of patch.documents ?? []) {
    const current = await series(d.kind);
    const next = {
      prefix: (d.prefix ?? current.prefix).trim().toUpperCase(),
      pattern: (d.pattern ?? current.pattern).trim(),
      reset: d.reset ?? current.reset,
    };
    const problems = seriesProblems(d.kind, next);
    if (problems.length) throw new ValidationError(`${DOCUMENT_LABEL[d.kind]}: ${problems[0]}`);
    const { error } = await adminClient.from("document_series").update({ ...next, updated_by: adminId }).eq("kind", d.kind);
    if (error) throw error;
    if (d.kind === "invoice" && /^[A-Z0-9]{1,4}$/.test(next.prefix)) {
      // Kept in step with the invoice template's own prefix field.
      await adminClient.from("invoice_settings").update({ number_prefix: next.prefix }).eq("singleton", true);
    }
  }
  return getNumbering();
}
