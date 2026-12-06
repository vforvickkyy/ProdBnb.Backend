import { ForbiddenError, NotFoundError, ValidationError } from "../../errors/AppError";
import { adminClient } from "../../lib/supabase";
import { logBookingEvent } from "../bookingOps/events";
import { deliverSilentPush, notifyBookingPush } from "./notification.service";
import { shouldRing } from "./ringSettings.service";

/**
 * Ringing booking requests (December 2026).
 *
 *  - A new request rings the host's phones (see deliverPush: `ring` unless quiet hours / switched off).
 *  - Still unanswered after 5 minutes: it rings once more (`ring_again`, step 1).
 *  - Snooze (10 / 30 / 60 min) on the request screen: stops the ringing everywhere and rings again then.
 *  - Answered anywhere (accepted, declined, priced, cancelled): every phone stops ringing and nothing
 *    scheduled rings again.
 *
 * Ring-agains live in `booking_scheduled_messages` (kind `ring_again`) next to the host reminders,
 * so the team sees them on the booking's timeline. There is no Decline on the ringing screen on
 * purpose: a declined request can't be undone, and a pocket tap shouldn't do it.
 */

export const NUDGE_AFTER_MINUTES = 5;
export const SNOOZE_MINUTES = [10, 30, 60] as const;
export type SnoozeMinutes = (typeof SNOOZE_MINUTES)[number];

const SETTLED = ["success", "partially_refunded", "refunded"];

/** The host of a request that is waiting for them (paid request, or a price request), else null. */
export async function requestWaitingForHost(bookingId: string): Promise<{ hostId: string; pricingStatus: string | null } | null> {
  const { data, error } = await adminClient
    .from("bookings")
    .select("status, pricing_status, location:locations(host_id), payments(status)")
    .eq("id", bookingId)
    .maybeSingle();
  if (error) throw error;
  const b = data as unknown as { status: string; pricing_status: string | null; location: { host_id: string } | null; payments: { status: string }[] | null } | null;
  if (!b || b.status !== "requested" || !b.location) return null;
  const waiting = b.pricing_status === "awaiting_quote" || (b.payments ?? []).some((p) => SETTLED.includes(p.status));
  return waiting ? { hostId: b.location.host_id, pricingStatus: b.pricing_status } : null;
}

async function nextStep(bookingId: string): Promise<number> {
  const { data } = await adminClient
    .from("booking_scheduled_messages")
    .select("step")
    .eq("booking_id", bookingId)
    .eq("kind", "ring_again")
    .order("step", { ascending: false })
    .limit(1)
    .maybeSingle();
  return ((data as { step: number } | null)?.step ?? 0) + 1;
}

async function cancelRingAgains(bookingId: string, note: string): Promise<void> {
  await adminClient
    .from("booking_scheduled_messages")
    .update({ status: "skipped", note })
    .eq("booking_id", bookingId)
    .eq("kind", "ring_again")
    .eq("status", "scheduled");
}

/** Called with the first ring of a request. Idempotent (step 1 exists once). Never throws. */
export async function scheduleRingNudge(bookingId: string): Promise<void> {
  try {
    const waiting = await requestWaitingForHost(bookingId);
    // Quiet hours or ringing switched off: no second notification in the night either.
    if (!waiting || !(await shouldRing(waiting.hostId))) return;
    await adminClient.from("booking_scheduled_messages").upsert(
      {
        booking_id: bookingId,
        kind: "ring_again",
        step: 1,
        recipient_id: waiting.hostId,
        send_at: new Date(Date.now() + NUDGE_AFTER_MINUTES * 60_000).toISOString(),
      },
      { onConflict: "booking_id,kind,step", ignoreDuplicates: true }
    );
  } catch (error) {
    console.error(`Ring nudge for ${bookingId} not scheduled:`, error);
  }
}

/** The host's "Snooze": stop ringing on every phone now, ring again in `minutes`. */
export async function snoozeRequest(hostId: string, bookingId: string, minutes: SnoozeMinutes): Promise<{ ring_again_at: string }> {
  if (!SNOOZE_MINUTES.includes(minutes)) throw new ValidationError("Snooze for 10, 30 or 60 minutes.");
  const { data } = await adminClient.from("bookings").select("id, location:locations(host_id)").eq("id", bookingId).maybeSingle();
  const b = data as unknown as { id: string; location: { host_id: string } | null } | null;
  if (!b) throw new NotFoundError("Booking not found.");
  if (b.location?.host_id !== hostId) throw new ForbiddenError("Only the host can snooze this request.");
  const waiting = await requestWaitingForHost(bookingId);
  if (!waiting) throw new ValidationError("This request has already been answered.");

  await cancelRingAgains(bookingId, "Replaced by a snooze.");
  const at = new Date(Date.now() + minutes * 60_000).toISOString();
  const step = await nextStep(bookingId);
  const { error } = await adminClient
    .from("booking_scheduled_messages")
    .insert({ booking_id: bookingId, kind: "ring_again", step, recipient_id: hostId, send_at: at, note: `Snoozed for ${minutes} min.` });
  if (error) throw error;
  await logBookingEvent({ bookingId, kind: "snoozed", actorId: hostId, role: "host", data: { minutes } });
  await deliverSilentPush(hostId, stopData(bookingId, "snoozed"));
  return { ring_again_at: at };
}

function stopData(bookingId: string, reason: "answered" | "snoozed"): Record<string, string> {
  return {
    prodbnb_type: "request_answered",
    prodbnb_entity_type: "booking",
    prodbnb_entity_id: bookingId,
    prodbnb_booking_id: bookingId,
    prodbnb_reason: reason,
  };
}

/**
 * The request left "waiting for the host" (accepted, declined, priced, cancelled, expired): stop every
 * phone ringing and drop the ring-agains. Never throws, never fails the action that answered it.
 */
export async function stopRinging(bookingId: string): Promise<void> {
  try {
    const { data } = await adminClient
      .from("booking_scheduled_messages")
      .select("id")
      .eq("booking_id", bookingId)
      .eq("kind", "ring_again")
      .limit(1);
    const { data: booking } = await adminClient.from("bookings").select("location:locations(host_id)").eq("id", bookingId).maybeSingle();
    const hostId = (booking as unknown as { location: { host_id: string } | null } | null)?.location?.host_id;
    // Only requests that ever rang have ring_again rows; others have nothing to stop.
    if (!data?.length || !hostId) return;
    await cancelRingAgains(bookingId, "The request was answered.");
    await deliverSilentPush(hostId, stopData(bookingId, "answered"));
  } catch (error) {
    console.error(`Stopping the ring for ${bookingId} failed:`, error);
  }
}

/** For the job dispatcher (every minute): rings again where a snooze or the 5-minute nudge is due. */
export async function processRingAgains(deadline: number): Promise<{ rang: number; skipped: number }> {
  const out = { rang: 0, skipped: 0 };
  const { data, error } = await adminClient
    .from("booking_scheduled_messages")
    .select("id, booking_id, step")
    .eq("kind", "ring_again")
    .eq("status", "scheduled")
    .lte("send_at", new Date().toISOString())
    .order("send_at")
    .limit(50);
  if (error) throw error;
  for (const row of (data ?? []) as { id: string; booking_id: string; step: number }[]) {
    if (Date.now() > deadline) break;
    const waiting = await requestWaitingForHost(row.booking_id).catch(() => null);
    if (!waiting) {
      await adminClient
        .from("booking_scheduled_messages")
        .update({ status: "skipped", note: "The request was answered before this was due." })
        .eq("id", row.id)
        .eq("status", "scheduled");
      out.skipped++;
      continue;
    }
    const { data: claimed } = await adminClient
      .from("booking_scheduled_messages")
      .update({ status: "sent", sent_at: new Date().toISOString() })
      .eq("id", row.id)
      .eq("status", "scheduled")
      .select("id")
      .maybeSingle();
    if (!claimed) continue;
    const priceRequest = waiting.pricingStatus === "awaiting_quote";
    await notifyBookingPush({
      userId: waiting.hostId,
      bookingId: row.booking_id,
      type: "booking_request_received",
      title: priceRequest ? "A price request is waiting" : "A booking request is waiting",
      body: priceRequest ? "A booker is waiting for your price." : "A booker is waiting for your answer.",
      sourceEventId: `ring:${row.booking_id}:${row.step}`,
    });
    out.rang++;
  }
  return out;
}

/**
 * What a host sees about the booker on the ringing request screen: how long they've been on the
 * platform and how many shoots they've done. (There are no reviews yet, so no rating.)
 */
export async function bookerSummaryForHost(hostId: string, bookingId: string): Promise<{
  member_since: string | null;
  completed_bookings: number;
  total_bookings: number;
}> {
  const { data } = await adminClient.from("bookings").select("booker_id, location:locations(host_id)").eq("id", bookingId).maybeSingle();
  const b = data as unknown as { booker_id: string; location: { host_id: string } | null } | null;
  if (!b) throw new NotFoundError("Booking not found.");
  if (b.location?.host_id !== hostId) throw new ForbiddenError("Only the host can see this.");
  const [profile, completed, total] = await Promise.all([
    adminClient.from("profiles").select("created_at").eq("id", b.booker_id).maybeSingle(),
    adminClient.from("bookings").select("id", { count: "exact", head: true }).eq("booker_id", b.booker_id).eq("status", "completed"),
    adminClient.from("bookings").select("id", { count: "exact", head: true }).eq("booker_id", b.booker_id).in("status", ["confirmed", "completed"]),
  ]);
  const p = profile.data as { created_at?: string } | null;
  return {
    member_since: p?.created_at ?? null,
    completed_bookings: completed.count ?? 0,
    total_bookings: total.count ?? 0,
  };
}
