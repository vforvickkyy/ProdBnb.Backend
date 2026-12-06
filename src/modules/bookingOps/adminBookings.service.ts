import type { SupabaseClient } from "@supabase/supabase-js";
import { ValidationError } from "../../errors/AppError";
import { parseBookingLookup } from "../../lib/bookingCode";
import { adminClient } from "../../lib/supabase";
import { cancelBooking } from "../bookings/bookings.service";
import { emailOf } from "../email/context";
import { bookingPapers } from "../invoices/invoices.service";
import { createRefund } from "../payments/payment.service";
import { passFor } from "./pass.service";

/**
 * What the admin bookings list and booking page need beyond the shared booking shape: search by
 * code / number / name / listing, the running number (#42, team only), full details of both people,
 * papers, pass, check-in, and cancelling with a recorded reason, a refund choice and a choice of who
 * is told.
 */

const SEARCH_CAP = 500;

/**
 * Booking ids matching what someone typed in the admin search box. Null = no search. A booking code,
 * pass link, #number or id is an exact match; anything else matches the booker's or host's name,
 * email or phone, or the listing's title or ID.
 */
export async function searchBookingIds(q: string | undefined): Promise<string[] | null> {
  const text = q?.trim();
  if (!text) return null;
  const parsed = parseBookingLookup(text, { allowNumber: true });
  if (parsed.kind === "code") {
    const { data } = await adminClient.from("bookings").select("id").like("booking_code", `%-${parsed.core}`).limit(5);
    return ((data ?? []) as { id: string }[]).map((r) => r.id);
  }
  if (parsed.kind === "number") {
    const { data } = await adminClient.from("bookings").select("id").eq("booking_number", parsed.number);
    return ((data ?? []) as { id: string }[]).map((r) => r.id);
  }
  if (parsed.kind === "id") return [parsed.id];

  const like = `%${text.replace(/[%_,()]/g, " ").trim()}%`;
  const words = text.split(/\s+/).filter(Boolean);
  const [{ data: byName }, { data: byPhone }, { data: byListing }, emailIds] = await Promise.all([
    words.length > 1
      ? adminClient.from("profiles").select("id").ilike("first_name", `%${words[0]}%`).ilike("last_name", `%${words.slice(1).join(" ")}%`).limit(SEARCH_CAP)
      : adminClient.from("profiles").select("id").or(`first_name.ilike.${like},last_name.ilike.${like}`).limit(SEARCH_CAP),
    /\d{4,}/.test(text) ? adminClient.from("profiles").select("id").ilike("phone", `%${text.replace(/\D/g, "").slice(-10)}%`).limit(SEARCH_CAP) : Promise.resolve({ data: [] }),
    adminClient.from("locations").select("id").or(`title.ilike.${like},listing_code.ilike.${like}`).limit(SEARCH_CAP),
    text.includes("@") ? usersByEmail(text) : Promise.resolve([] as string[]),
  ]);
  const people = [...new Set([...((byName ?? []) as { id: string }[]).map((p) => p.id), ...((byPhone ?? []) as { id: string }[]).map((p) => p.id), ...emailIds])];
  const listings = ((byListing ?? []) as { id: string }[]).map((l) => l.id);
  const ids = new Set<string>();
  if (people.length) {
    const [{ data: asBooker }, { data: hosted }] = await Promise.all([
      adminClient.from("bookings").select("id").in("booker_id", people).limit(SEARCH_CAP),
      adminClient.from("locations").select("id").in("host_id", people).limit(SEARCH_CAP),
    ]);
    for (const r of (asBooker ?? []) as { id: string }[]) ids.add(r.id);
    listings.push(...((hosted ?? []) as { id: string }[]).map((l) => l.id));
  }
  if (listings.length) {
    const { data } = await adminClient.from("bookings").select("id").in("location_id", [...new Set(listings)]).limit(SEARCH_CAP);
    for (const r of (data ?? []) as { id: string }[]) ids.add(r.id);
  }
  return [...ids].slice(0, SEARCH_CAP);
}

/** Exact email match (profiles keep no email; auth.users does). */
async function usersByEmail(text: string): Promise<string[]> {
  const { data } = await adminClient.rpc("admin_find_user_id_by_email", { _email: text });
  return typeof data === "string" ? [data] : [];
}

export interface AdminBookingExtras {
  booking_number: number;
  booking_code: string;
  listing_code: string | null;
  checked_in_at: string | null;
  check_in_method: string | null;
  completed_at: string | null;
  cancelled_by_role: string | null;
  invoice_number: string | null;
}

/** Number, codes, check-in and invoice number for a page of bookings (merged into the admin list). */
export async function extrasFor(ids: string[]): Promise<Map<string, AdminBookingExtras>> {
  const map = new Map<string, AdminBookingExtras>();
  if (!ids.length) return map;
  const [{ data }, { data: invoices }] = await Promise.all([
    adminClient
      .from("bookings")
      .select("id, booking_number, booking_code, checked_in_at, check_in_method, completed_at, cancelled_by_role, location:locations(listing_code)")
      .in("id", ids),
    adminClient.from("invoices").select("booking_id, number").in("booking_id", ids),
  ]);
  const inv = new Map(((invoices ?? []) as { booking_id: string; number: string }[]).map((i) => [i.booking_id, i.number]));
  for (const r of (data ?? []) as unknown as (Omit<AdminBookingExtras, "listing_code" | "invoice_number"> & { id: string; location: { listing_code: string | null } | null })[]) {
    map.set(r.id, {
      booking_number: r.booking_number,
      booking_code: r.booking_code,
      listing_code: r.location?.listing_code ?? null,
      checked_in_at: r.checked_in_at,
      check_in_method: r.check_in_method,
      completed_at: r.completed_at,
      cancelled_by_role: r.cancelled_by_role,
      invoice_number: inv.get(r.id) ?? null,
    });
  }
  return map;
}

interface PersonCard {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  joined_at: string | null;
  status: string | null;
  city: string | null;
  /** Bookings they made (booker) or received (host), and how many of those completed. */
  bookings: number;
  completed: number;
  cancelled: number;
}

async function personCard(userId: string, as: "booker" | "host"): Promise<PersonCard> {
  const [{ data: p }, email, counts] = await Promise.all([
    adminClient.from("profiles").select("first_name, last_name, phone, created_at, status, address_city").eq("id", userId).maybeSingle(),
    emailOf(userId),
    (async () => {
      let q = adminClient.from("bookings").select("status, location:locations!inner(host_id)");
      q = as === "booker" ? q.eq("booker_id", userId) : q.eq("location.host_id", userId);
      const { data } = await q.limit(5000);
      const rows = (data ?? []) as { status: string }[];
      return { bookings: rows.length, completed: rows.filter((r) => r.status === "completed").length, cancelled: rows.filter((r) => r.status === "cancelled").length };
    })(),
  ]);
  const prof = p as { first_name: string | null; last_name: string | null; phone: string | null; created_at: string; status: string | null; address_city: string | null } | null;
  return {
    id: userId,
    name: [prof?.first_name, prof?.last_name].filter(Boolean).join(" ") || "(no name)",
    email,
    phone: prof?.phone ?? null,
    joined_at: prof?.created_at ?? null,
    status: prof?.status ?? null,
    city: prof?.address_city ?? null,
    ...counts,
  };
}

/** Everything the admin booking page shows next to the shared booking shape. */
export async function adminBookingOverview(bookingId: string, adminId: string) {
  const { data } = await adminClient
    .from("bookings")
    .select(
      "id, booking_number, booking_code, booker_id, status, created_at, checked_in_at, check_in_method, checked_in_by, completed_at, completed_by, cancelled_by_role, cancelled_by, location:locations(id, host_id, title, listing_code, address_line1, address_line2, city, region, postal_code, area, timezone, instant_booking_enabled, price_on_request)"
    )
    .eq("id", bookingId)
    .maybeSingle();
  if (!data) throw new ValidationError("Booking not found.");
  const b = data as unknown as {
    id: string;
    booking_number: number;
    booking_code: string;
    booker_id: string;
    status: string;
    checked_in_at: string | null;
    check_in_method: string | null;
    checked_in_by: string | null;
    completed_at: string | null;
    completed_by: string | null;
    cancelled_by_role: string | null;
    cancelled_by: string | null;
    location: { id: string; host_id: string; title: string; listing_code: string | null; address_line1: string | null; address_line2: string | null; city: string | null; region: string | null; postal_code: string | null; area: string | null; timezone: string; instant_booking_enabled: boolean; price_on_request: boolean } | null;
  };
  const [booker, host, papers, pass, refunds] = await Promise.all([
    personCard(b.booker_id, "booker"),
    b.location ? personCard(b.location.host_id, "host") : null,
    bookingPapers(bookingId),
    passFor(bookingId, { id: adminId, isAdmin: true }),
    adminClient.from("payments").select("id, status, amount_minor_units, payment_refunds(id, amount_minor_units, status, created_at, reason)").eq("booking_id", bookingId),
  ]);
  const names = new Map<string, string>();
  const ids = [b.checked_in_by, b.completed_by, b.cancelled_by].filter((x): x is string => Boolean(x));
  if (ids.length) {
    const { data: ps } = await adminClient.from("profiles").select("id, first_name, last_name").in("id", ids);
    for (const p of (ps ?? []) as { id: string; first_name: string | null; last_name: string | null }[]) names.set(p.id, [p.first_name, p.last_name].filter(Boolean).join(" ") || "Someone");
  }
  const payments = (refunds.data ?? []) as { id: string; status: string; amount_minor_units: number; payment_refunds: { amount_minor_units: number; status: string }[] }[];
  const settled = payments.find((p) => ["success", "partially_refunded", "refunded"].includes(p.status)) ?? null;
  const refunded = settled ? settled.payment_refunds.filter((r) => r.status === "success" || r.status === "pending").reduce((s, r) => s + r.amount_minor_units, 0) : 0;
  return {
    booking_number: b.booking_number,
    booking_code: b.booking_code,
    listing: b.location
      ? {
          id: b.location.id,
          title: b.location.title,
          listing_code: b.location.listing_code,
          address: [b.location.address_line1, b.location.address_line2, b.location.area, b.location.city, b.location.region, b.location.postal_code].filter(Boolean).join(", "),
          timezone: b.location.timezone,
          instant: b.location.instant_booking_enabled,
          price_on_request: b.location.price_on_request,
        }
      : null,
    booker,
    host,
    papers,
    pass,
    check_in: b.checked_in_at ? { at: b.checked_in_at, method: b.check_in_method, by: b.checked_in_by ? { id: b.checked_in_by, name: names.get(b.checked_in_by) ?? "Someone" } : null } : null,
    completed: b.completed_at ? { at: b.completed_at, by: b.completed_by ? { id: b.completed_by, name: names.get(b.completed_by) ?? "Someone" } : null } : null,
    cancelled_by: b.cancelled_by_role ? { role: b.cancelled_by_role, name: b.cancelled_by ? (names.get(b.cancelled_by) ?? null) : null } : null,
    refund: settled ? { payment_id: settled.id, paid_minor_units: settled.amount_minor_units, refunded_minor_units: refunded, refundable_minor_units: Math.max(0, settled.amount_minor_units - refunded) } : null,
  };
}

export interface AdminCancelInput {
  reason: string;
  refund: "none" | "full" | "partial";
  refund_amount_minor_units?: number;
  notify: { booker: boolean; host: boolean };
}

/**
 * Cancels on behalf of the team: the reason is required and recorded, the refund (none, the whole
 * remaining amount, or part of it) goes through the normal refund flow, and only the chosen people
 * are told.
 */
export async function adminCancelBooking(supabase: SupabaseClient, adminId: string, bookingId: string, input: AdminCancelInput) {
  const reason = input.reason.trim();
  if (reason.length < 3) throw new ValidationError("Write the reason for cancelling (it's kept on the booking).");
  let paymentId: string | null = null;
  if (input.refund !== "none") {
    const { data } = await adminClient.from("payments").select("id, status").eq("booking_id", bookingId).in("status", ["success", "partially_refunded"]).limit(1);
    paymentId = (data?.[0] as { id: string } | undefined)?.id ?? null;
    if (!paymentId) throw new ValidationError("There's no payment left to refund on this booking. Choose \"No refund\".");
    if (input.refund === "partial" && !input.refund_amount_minor_units) throw new ValidationError("Enter the amount to refund.");
  }
  const booking = await cancelBooking(supabase, adminId, true, bookingId, { reason }, { asAdmin: true, notify: input.notify });
  let refund: unknown = null;
  let refundError: string | null = null;
  if (paymentId) {
    try {
      refund = await createRefund(true, paymentId, {
        amount_minor_units: input.refund === "partial" ? input.refund_amount_minor_units : undefined,
        reason: `Booking cancelled by the team: ${reason}`.slice(0, 500),
      });
    } catch (e) {
      // The booking stays cancelled; the refund can be retried from the payment.
      refundError = e instanceof Error ? e.message : "The refund didn't go through.";
    }
  }
  return { booking, refund, refund_error: refundError };
}
