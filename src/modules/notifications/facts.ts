import { adminClient } from "../../lib/supabase";
import { BookingFacts, formatMoney, shortWhen } from "./copy";

/**
 * The few booking details a notification shows, read fresh when it's sent. Never throws: a
 * notification must never fail the booking or payment that caused it, so any problem here just
 * means the plain wording is used (null).
 */
export async function loadBookingFacts(bookingId: string): Promise<BookingFacts | null> {
  try {
    const { data, error } = await adminClient
      .from("bookings")
      .select(
        `id, status, start_at, end_at, booking_code, crew_size, booker_id, currency,
         base_amount_minor_units, total_amount_minor_units, cancelled_by, cancelled_by_role,
         location:locations(title, timezone)`
      )
      .eq("id", bookingId)
      .maybeSingle();
    if (error || !data) return null;
    const row = data as unknown as {
      id: string;
      status: string;
      start_at: string;
      end_at: string;
      booking_code: string | null;
      crew_size: number | null;
      booker_id: string;
      currency: string | null;
      base_amount_minor_units: number | null;
      total_amount_minor_units: number | null;
      cancelled_by: string | null;
      cancelled_by_role: string | null;
      location: { title: string | null; timezone: string | null } | null;
    };
    const { data: profile } = await adminClient.from("profiles").select("first_name").eq("id", row.booker_id).maybeSingle();
    const currency = row.currency ?? "INR";
    return {
      place: row.location?.title?.trim() ?? "",
      when: shortWhen(row.start_at, row.end_at, row.location?.timezone ?? "Asia/Kolkata"),
      ref: row.booking_code ?? row.id.slice(0, 8).toUpperCase(),
      status: row.status,
      total: formatMoney(row.total_amount_minor_units, currency),
      hostAmount: formatMoney(row.base_amount_minor_units, currency),
      bookerFirstName: (profile?.first_name as string | null)?.trim() || null,
      crewSize: row.crew_size ?? null,
      cancelledBy: row.cancelled_by ?? null,
      cancelledByRole: row.cancelled_by_role ?? null,
    };
  } catch (err) {
    console.error(`Booking facts for notification not loaded (booking=${bookingId}):`, err);
    return null;
  }
}

/** The amount of one payment, formatted; null when it can't be read. */
export async function paymentAmount(paymentId: string): Promise<string | null> {
  try {
    const { data } = await adminClient.from("payments").select("amount_minor_units, currency").eq("id", paymentId).maybeSingle();
    return data ? formatMoney(data.amount_minor_units as number, (data.currency as string) ?? "INR") : null;
  } catch {
    return null;
  }
}

/** Everything refunded on one payment so far, formatted; null when nothing (or unreadable). */
export async function refundedAmount(paymentId: string): Promise<string | null> {
  try {
    const [{ data: refunds }, { data: payment }] = await Promise.all([
      adminClient.from("payment_refunds").select("amount_minor_units, status").eq("payment_id", paymentId),
      adminClient.from("payments").select("currency").eq("id", paymentId).maybeSingle(),
    ]);
    const total = ((refunds ?? []) as { amount_minor_units: number; status: string }[])
      .filter((r) => r.status === "success")
      .reduce((sum, r) => sum + r.amount_minor_units, 0);
    return formatMoney(total, (payment?.currency as string) ?? "INR");
  } catch {
    return null;
  }
}

/** The amount the team approved on a refund request, formatted; null when not set. */
export async function refundRequestAmount(requestId: string): Promise<string | null> {
  try {
    const { data } = await adminClient
      .from("refund_requests")
      .select("approved_amount_minor_units, payments(currency)")
      .eq("id", requestId)
      .maybeSingle();
    if (!data) return null;
    const currency = (data as unknown as { payments?: { currency?: string } | null }).payments?.currency ?? "INR";
    return formatMoney(data.approved_amount_minor_units as number | null, currency);
  } catch {
    return null;
  }
}
