import { adminClient } from "../../lib/supabase";

/**
 * The booking activity log (public.booking_events): what happened to a booking, who did it and how.
 * Shown on the admin booking page next to the messages that were sent. Writing it never fails the
 * action it records.
 */
export type ActorRole = "booker" | "host" | "admin" | "system";

export type BookingEventKind =
  | "created"
  | "paid"
  | "confirmed"
  | "declined"
  | "cancelled"
  | "checked_in"
  | "completed"
  | "quote_sent"
  | "message_sent"
  | "reminder_cancelled"
  | "document_issued"
  | "snoozed";

export async function logBookingEvent(input: {
  bookingId: string;
  kind: BookingEventKind;
  actorId?: string | null;
  role: ActorRole;
  note?: string | null;
  data?: Record<string, unknown>;
}): Promise<void> {
  const { error } = await adminClient.from("booking_events").insert({
    booking_id: input.bookingId,
    kind: input.kind,
    actor_id: input.actorId ?? null,
    actor_role: input.role,
    note: input.note?.slice(0, 1000) ?? null,
    data: input.data ?? {},
  });
  if (error) console.error(`Booking event ${input.kind} for ${input.bookingId} not logged:`, error.message);
}
