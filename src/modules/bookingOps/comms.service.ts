import { randomUUID } from "crypto";
import { ConflictError, NotFoundError, ValidationError } from "../../errors/AppError";
import { adminClient } from "../../lib/supabase";
import { emailOf } from "../email/context";
import { queueEmail } from "../email/outbox.service";
import type { EmailTemplate } from "../email/templates";
import { copyFor, notifyBookingPush } from "../notifications/notification.service";
import { scheduleRingNudge } from "../notifications/ring.service";
import { smtpCredentials } from "../outreach/channels.service";
import { SMS_FOR_EMAIL } from "../sms/content";
import { phoneOf, queueSms } from "../sms/outbox.service";
import { smsSettings } from "../sms/settings.service";
import { logBookingEvent } from "./events";

/**
 * Messages about a booking: what was sent, to whom, how, when and by whom (the timeline), what the
 * team can send again from the booking page (the send menu), and the reminders a host gets when
 * they leave a paid request unanswered (2 h and 12 h after it came in; never an automatic decline).
 */

// -- Host reminders ----------------------------------------------------------------------------------

export const REMINDER_HOURS = [2, 12];

/** Called when a host is told about a paid request (or a price request). Idempotent. */
export async function scheduleHostReminders(bookingId: string): Promise<void> {
  try {
    const { data } = await adminClient.from("bookings").select("status, created_at, location:locations(host_id)").eq("id", bookingId).maybeSingle();
    const b = data as unknown as { status: string; location: { host_id: string } | null } | null;
    if (!b || b.status !== "requested" || !b.location) return;
    const now = Date.now();
    await adminClient.from("booking_scheduled_messages").upsert(
      REMINDER_HOURS.map((h, i) => ({
        booking_id: bookingId,
        kind: "host_reminder",
        step: i + 1,
        recipient_id: b.location!.host_id,
        send_at: new Date(now + h * 3_600_000).toISOString(),
      })),
      { onConflict: "booking_id,kind,step", ignoreDuplicates: true }
    );
  } catch (error) {
    console.error(`Host reminders for ${bookingId} not scheduled:`, error);
  }
  // The request rang just now: ring once more in 5 minutes if it's still unanswered.
  await scheduleRingNudge(bookingId);
}

async function sendHostReminder(row: { id: string; booking_id: string; step: number }, triggeredBy: string | null): Promise<"sent" | "skipped"> {
  const { data } = await adminClient.from("bookings").select("status, booking_code, pricing_status, location:locations(host_id)").eq("id", row.booking_id).maybeSingle();
  const b = data as unknown as { status: string; booking_code: string; pricing_status: string | null; location: { host_id: string } | null } | null;
  if (!b || b.status !== "requested" || !b.location) {
    await adminClient
      .from("booking_scheduled_messages")
      .update({ status: "skipped", note: b ? "The host answered (or the booking ended) before this was due." : "The booking no longer exists." })
      .eq("id", row.id)
      .eq("status", "scheduled");
    return "skipped";
  }
  const { data: claimed } = await adminClient
    .from("booking_scheduled_messages")
    .update({ status: "sent", sent_at: new Date().toISOString(), note: triggeredBy ? "Sent early by the team." : null })
    .eq("id", row.id)
    .eq("status", "scheduled")
    .select("id")
    .maybeSingle();
  if (!claimed) return "skipped";
  const key = `reminder:${row.booking_id}:host_request:${row.step}`;
  await queueEmail({ userId: b.location.host_id, template: "host_request_reminder", key: `${key}:host_request_reminder`, data: { bookingId: row.booking_id }, triggeredBy });
  await notifyBookingPush({
    userId: b.location.host_id,
    bookingId: row.booking_id,
    type: "booking_request_received",
    ...(await copyFor(row.booking_id, { kind: "host_waiting", priceRequest: b.pricing_status === "awaiting_quote" })),
    sourceEventId: key,
    triggeredBy,
  });
  return "sent";
}

/** For the job dispatcher (every minute): sends the reminders that are due. */
export async function processHostReminders(deadline: number): Promise<{ sent: number; skipped: number }> {
  const out = { sent: 0, skipped: 0 };
  const { data, error } = await adminClient
    .from("booking_scheduled_messages")
    .select("id, booking_id, step")
    .eq("kind", "host_reminder")
    .eq("status", "scheduled")
    .lte("send_at", new Date().toISOString())
    .order("send_at")
    .limit(50);
  if (error) throw error;
  for (const row of (data ?? []) as { id: string; booking_id: string; step: number }[]) {
    if (Date.now() > deadline) break;
    out[await sendHostReminder(row, null)]++;
  }
  return out;
}

async function scheduledRow(id: string, bookingId: string) {
  const { data } = await adminClient.from("booking_scheduled_messages").select("id, booking_id, step, status").eq("id", id).eq("booking_id", bookingId).eq("kind", "host_reminder").maybeSingle();
  if (!data) throw new NotFoundError("That scheduled message wasn't found.");
  if ((data as { status: string }).status !== "scheduled") throw new ConflictError("That message isn't scheduled any more.");
  return data as { id: string; booking_id: string; step: number };
}

export async function sendScheduledNow(bookingId: string, id: string, actorId: string): Promise<"sent" | "skipped"> {
  const row = await scheduledRow(id, bookingId);
  const result = await sendHostReminder(row, actorId);
  if (result === "sent") await logBookingEvent({ bookingId, kind: "message_sent", actorId, role: "admin", data: { message: "request_reminder", audience: "host", early: true } });
  return result;
}

export async function cancelScheduled(bookingId: string, id: string, actorId: string): Promise<void> {
  await scheduledRow(id, bookingId);
  await adminClient
    .from("booking_scheduled_messages")
    .update({ status: "cancelled", cancelled_at: new Date().toISOString(), cancelled_by: actorId })
    .eq("id", id)
    .eq("status", "scheduled");
  await logBookingEvent({ bookingId, kind: "reminder_cancelled", actorId, role: "admin" });
}

// -- The send menu ---------------------------------------------------------------------------------

export type Channel = "email" | "sms" | "push";
export type Audience = "booker" | "host";

interface MessageDef {
  key: string;
  audience: Audience;
  label: string;
  description: string;
  email: EmailTemplate;
  /** Push copy when there's no detailed wording for it (see adminPushCopy). Null = no push for this. */
  push: { title: string; body: string } | null;
  /** When it makes sense; otherwise the reason it can't be sent. */
  when: (b: BookingFacts) => string | null;
}

interface BookingFacts {
  id: string;
  status: string;
  booker_id: string;
  host_id: string;
  latestPaymentId: string | null;
  receiptPaymentId: string | null;
  invoiceId: string | null;
  creditNoteId: string | null;
}

const MESSAGES: MessageDef[] = [
  {
    key: "confirmation",
    audience: "booker",
    label: "Booking confirmation",
    description: "The confirmation with the address, host contact and booking pass.",
    email: "booking_confirmed",
    push: { title: "Booking confirmed", body: "Your booking is confirmed. Your pass is in the app." },
    when: (b) => (b.status === "confirmed" ? null : "Only for confirmed bookings."),
  },
  {
    key: "details",
    audience: "booker",
    label: "Booking details and pass",
    description: "Where things stand now, with the booking pass attached.",
    email: "booking_details",
    push: { title: "Your booking details", body: "Tap to see your booking and pass." },
    when: () => null,
  },
  {
    key: "receipt",
    audience: "booker",
    label: "Payment receipt",
    description: "The numbered receipt for the payment, as a PDF.",
    email: "receipt_document",
    push: null,
    when: (b) => (b.receiptPaymentId ? null : "No payment received yet."),
  },
  {
    key: "invoice",
    audience: "booker",
    label: "Tax invoice",
    description: "The tax invoice, as a PDF.",
    email: "invoice_document",
    push: null,
    when: (b) => (b.invoiceId ? null : "No invoice issued yet (issued once the booking is confirmed and paid)."),
  },
  {
    key: "credit_note",
    audience: "booker",
    label: "Credit note",
    description: "The latest credit note for a refund, as a PDF.",
    email: "credit_note_document",
    push: null,
    when: (b) => (b.creditNoteId ? null : "No refund on an invoiced booking yet."),
  },
  {
    key: "cancellation",
    audience: "booker",
    label: "Cancellation notice",
    description: "Tells the booker this booking was cancelled.",
    email: "booking_cancelled",
    push: { title: "Booking cancelled", body: "A booking has been cancelled." },
    when: (b) => (b.status === "cancelled" ? null : "Only for cancelled bookings."),
  },
  {
    key: "request_reminder",
    audience: "host",
    label: "Reminder to answer",
    description: "Asks the host to accept or decline (or send a price).",
    email: "host_request_reminder",
    push: { title: "A booker is waiting for you", body: "Please accept or decline the booking request." },
    when: (b) => (b.status === "requested" ? null : "Only while the request is waiting for the host."),
  },
  {
    key: "details",
    audience: "host",
    label: "Booking details",
    description: "The booking's details, with the booking sheet attached.",
    email: "host_booking_details",
    push: { title: "Booking details", body: "Tap to see the booking." },
    when: () => null,
  },
  {
    key: "cancellation",
    audience: "host",
    label: "Cancellation notice",
    description: "Tells the host this booking was cancelled and the hours are free.",
    email: "host_booking_cancelled",
    push: { title: "Booking cancelled", body: "A booking has been cancelled." },
    when: (b) => (b.status === "cancelled" ? null : "Only for cancelled bookings."),
  },
];

/** The detailed words (place, slot) for a resent push, where the event has them; else the fixed copy. */
async function adminPushCopy(bookingId: string, def: MessageDef, userId: string): Promise<{ title: string; body: string }> {
  const fixed = def.push ?? { title: "", body: "" };
  if (def.key === "confirmation") return copyFor(bookingId, { kind: "confirmed" });
  if (def.key === "cancellation") return copyFor(bookingId, { kind: "cancelled", recipientId: userId, role: def.audience === "host" ? "host" : "booker" });
  if (def.key === "request_reminder") {
    const { data } = await adminClient.from("bookings").select("pricing_status").eq("id", bookingId).maybeSingle();
    return copyFor(bookingId, { kind: "host_waiting", priceRequest: data?.pricing_status === "awaiting_quote" });
  }
  return fixed;
}

async function facts(bookingId: string): Promise<BookingFacts> {
  const { data } = await adminClient.from("bookings").select("id, status, booker_id, location:locations(host_id)").eq("id", bookingId).maybeSingle();
  if (!data) throw new NotFoundError("Booking not found.");
  const b = data as unknown as { id: string; status: string; booker_id: string; location: { host_id: string } | null };
  const [{ data: pays }, { data: rec }, { data: inv }, { data: cn }] = await Promise.all([
    adminClient.from("payments").select("id").eq("booking_id", bookingId).order("created_at", { ascending: false }).limit(1),
    adminClient.from("receipts").select("payment_id").eq("booking_id", bookingId).order("issued_at", { ascending: false }).limit(1),
    adminClient.from("invoices").select("id").eq("booking_id", bookingId).maybeSingle(),
    adminClient.from("credit_notes").select("id").eq("booking_id", bookingId).order("issued_at", { ascending: false }).limit(1),
  ]);
  // A settled payment without a receipt row yet (paid before receipts were numbered) still counts.
  let receiptPaymentId = (rec?.[0] as { payment_id: string } | undefined)?.payment_id ?? null;
  if (!receiptPaymentId) {
    const { data: settled } = await adminClient.from("payments").select("id").eq("booking_id", bookingId).in("status", ["success", "partially_refunded", "refunded"]).limit(1);
    receiptPaymentId = (settled?.[0] as { id: string } | undefined)?.id ?? null;
  }
  return {
    id: b.id,
    status: b.status,
    booker_id: b.booker_id,
    host_id: b.location?.host_id ?? "",
    latestPaymentId: (pays?.[0] as { id: string } | undefined)?.id ?? null,
    receiptPaymentId,
    invoiceId: (inv as { id: string } | null)?.id ?? null,
    creditNoteId: (cn?.[0] as { id: string } | undefined)?.id ?? null,
  };
}

export interface SendOption {
  key: string;
  audience: Audience;
  label: string;
  description: string;
  /** Null when it can be sent now; otherwise why not. */
  unavailable: string | null;
  channels: Record<Channel, { available: boolean; reason: string | null }>;
}

async function channelState(userId: string) {
  const [email, phone, sms, smtp, { count: devices }] = await Promise.all([
    emailOf(userId),
    phoneOf(userId),
    smsSettings(),
    smtpCredentials().catch(() => null),
    adminClient.from("user_devices").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("is_active", true),
  ]);
  return { email, phone: phone.phone, smsMode: sms.mode, smtp: Boolean(smtp), devices: devices ?? 0 };
}

export async function sendOptions(bookingId: string): Promise<SendOption[]> {
  const f = await facts(bookingId);
  const [booker, host] = await Promise.all([channelState(f.booker_id), f.host_id ? channelState(f.host_id) : null]);
  return MESSAGES.map((m) => {
    const st = m.audience === "booker" ? booker : host;
    const unavailable = !st ? "This listing has no host." : m.when(f);
    const smsTemplate = SMS_FOR_EMAIL[m.email];
    const email = !st?.email ? "No email address on this account." : !st.smtp ? "Email isn't connected (Messaging → Email)." : null;
    const sms = !smsTemplate ? "There's no text version of this message." : st?.smsMode === "off" ? "SMS is switched off (Messaging → SMS)." : !st?.phone ? "No mobile number on this account." : null;
    const push = !m.push ? "Documents go by email only." : !st?.devices ? "No phone or browser with notifications turned on. It still shows in their in-app notifications." : null;
    return {
      key: m.key,
      audience: m.audience,
      label: m.label,
      description: m.description,
      unavailable,
      channels: {
        email: { available: !email, reason: email },
        sms: { available: !sms, reason: sms },
        // A push with no device still lands in the in-app inbox, so it stays sendable.
        push: { available: Boolean(m.push), reason: push },
      },
    };
  });
}

const DOUBLE_SEND_MS = 60_000;

/**
 * Sends one message about a booking through the chosen channels, now, on behalf of someone on the
 * team. Refused if the same message went to the same person by hand less than a minute ago (a
 * double click, or two people on the same booking).
 */
export async function sendBookingMessage(input: {
  bookingId: string;
  message: string;
  audience: Audience;
  channels: Channel[];
  actorId: string;
}): Promise<{ sent: Channel[]; skipped: { channel: Channel; reason: string }[] }> {
  const def = MESSAGES.find((m) => m.key === input.message && m.audience === input.audience);
  if (!def) throw new ValidationError("Unknown message.");
  if (!input.channels.length) throw new ValidationError("Pick at least one way to send it.");
  const f = await facts(input.bookingId);
  const why = def.when(f);
  if (why) throw new ValidationError(why);
  const userId = input.audience === "booker" ? f.booker_id : f.host_id;
  if (!userId) throw new ValidationError("This listing has no host.");

  const since = new Date(Date.now() - DOUBLE_SEND_MS).toISOString();
  const [{ count: recentEmail }, { count: recentSms }, { count: recentPush }] = await Promise.all([
    adminClient.from("email_outbox").select("id", { count: "exact", head: true }).eq("booking_id", input.bookingId).eq("user_id", userId).eq("template", def.email).not("triggered_by", "is", null).gte("created_at", since),
    adminClient.from("sms_outbox").select("id", { count: "exact", head: true }).eq("booking_id", input.bookingId).eq("user_id", userId).eq("template", SMS_FOR_EMAIL[def.email] ?? "-").not("triggered_by", "is", null).gte("created_at", since),
    adminClient.from("notifications").select("id", { count: "exact", head: true }).eq("entity_id", input.bookingId).eq("user_id", userId).like("source_event_id", `admin:${input.bookingId}:${def.audience}:${def.key}:%`).gte("created_at", since),
  ]);
  if ((recentEmail ?? 0) + (recentSms ?? 0) + (recentPush ?? 0) > 0) {
    throw new ConflictError("This was sent to them less than a minute ago. Check the timeline before sending it again.");
  }

  const options = (await sendOptions(input.bookingId)).find((o) => o.key === def.key && o.audience === def.audience)!;
  const sent: Channel[] = [];
  const skipped: { channel: Channel; reason: string }[] = [];
  const stamp = randomUUID();
  const data: Record<string, unknown> = { bookingId: input.bookingId };
  if (def.email === "receipt_document") data.paymentId = f.receiptPaymentId;
  if (def.email === "invoice_document") data.invoiceId = f.invoiceId;
  if (def.email === "credit_note_document") data.creditNoteId = f.creditNoteId;
  if (def.email === "booking_cancelled" || def.email === "host_booking_cancelled") data.paymentId = f.latestPaymentId;

  const wantsEmail = input.channels.includes("email");
  const wantsSms = input.channels.includes("sms");
  for (const ch of input.channels) {
    const c = options.channels[ch];
    if (!c.available) skipped.push({ channel: ch, reason: c.reason ?? "Not available." });
  }
  const key = `admin:${input.bookingId}:${def.audience}:${def.key}:${stamp}`;
  if (wantsEmail && options.channels.email.available) {
    // queueEmail also queues the matching text; it's left out unless SMS was picked too.
    await queueEmail({ userId, template: def.email, key: `${key}:${def.email}`, data, triggeredBy: input.actorId, noSms: !(wantsSms && options.channels.sms.available) });
    sent.push("email");
    if (wantsSms && options.channels.sms.available) sent.push("sms");
  } else if (wantsSms && options.channels.sms.available) {
    await queueSms({ userId, template: SMS_FOR_EMAIL[def.email]!, key: `${key}:sms`, data, triggeredBy: input.actorId });
    sent.push("sms");
  }
  if (input.channels.includes("push") && def.push) {
    await notifyBookingPush({
      userId,
      bookingId: input.bookingId,
      type: def.audience === "host" && def.key === "request_reminder" ? "booking_request_received" : "booking_updated",
      ...(await adminPushCopy(input.bookingId, def, userId)),
      sourceEventId: key,
      triggeredBy: input.actorId,
    });
    sent.push("push");
  }
  if (sent.length) {
    await logBookingEvent({ bookingId: input.bookingId, kind: "message_sent", actorId: input.actorId, role: "admin", data: { message: def.key, audience: def.audience, channels: sent } });
  }
  return { sent, skipped };
}

// -- The timeline ----------------------------------------------------------------------------------

export type TimelineStatus = "scheduled" | "queued" | "sent" | "delivered" | "opened" | "failed" | "bounced" | "skipped" | "cancelled" | "done";

export interface TimelineItem {
  id: string;
  at: string;
  /** "message": something sent; "action": something someone did; "scheduled": a message waiting to go. */
  type: "message" | "action" | "scheduled";
  channel: Channel | null;
  title: string;
  audience: "booker" | "host" | "team" | "other" | null;
  recipient: { id: string; name: string } | null;
  to: string | null;
  status: TimelineStatus;
  /** Why it was skipped or failed, or a note. */
  detail: string | null;
  /** Who did it: a person (with role) or null for automatic. */
  by: { id: string; name: string; role: string } | null;
  booking: { id: string; code: string } | null;
  /** For scheduled items: what the team can do. */
  actions?: ("send_now" | "cancel")[];
}

export const TEMPLATE_LABELS: Record<string, string> = {
  quote_request_sent: "Price request sent",
  quote_ready: "Price ready to pay",
  booking_confirmed: "Booking confirmation",
  booking_declined: "Request declined",
  booking_cancelled: "Cancellation notice",
  payment_success: "Payment received (with receipt)",
  payment_failed: "Payment failed",
  refund_processed: "Refund processed",
  booking_reminder: "Reminder the day before",
  host_booking_request: "New booking request",
  host_quote_request: "New price request",
  host_booking_confirmed: "New instant booking",
  host_booking_cancelled: "Cancellation notice",
  host_booking_reminder: "Reminder the day before",
  host_request_reminder: "Reminder to answer",
  booking_details: "Booking details and pass",
  host_booking_details: "Booking details",
  receipt_document: "Payment receipt",
  invoice_document: "Tax invoice",
  credit_note_document: "Credit note",
};

const NOTIFICATION_LABELS: Record<string, string> = {
  booking_request_received: "Booking request",
  booking_confirmed: "Booking confirmed",
  booking_declined: "Booking declined",
  booking_cancelled: "Booking cancelled",
  booking_updated: "Booking update",
  payment_success: "Payment successful",
  payment_failed: "Payment failed",
  refund_processed: "Refund processed",
};

const EVENT_LABELS: Record<string, string> = {
  created: "Booking made",
  paid: "Paid",
  confirmed: "Accepted",
  declined: "Declined",
  cancelled: "Cancelled",
  checked_in: "Checked in",
  completed: "Marked completed",
  quote_sent: "Price sent",
  message_sent: "Sent a message by hand",
  reminder_cancelled: "Cancelled a scheduled reminder",
  document_issued: "Issued a document",
  snoozed: "Snoozed the request",
};

type Names = Map<string, { name: string; role: string }>;

async function namesFor(ids: (string | null | undefined)[]): Promise<Names> {
  const unique = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  const map: Names = new Map();
  if (!unique.length) return map;
  const [{ data: profiles }, { data: admins }] = await Promise.all([
    adminClient.from("profiles").select("id, first_name, last_name").in("id", unique),
    adminClient.from("user_roles").select("user_id").eq("role", "admin").in("user_id", unique),
  ]);
  const team = new Set(((admins ?? []) as { user_id: string }[]).map((a) => a.user_id));
  for (const p of (profiles ?? []) as { id: string; first_name: string | null; last_name: string | null }[]) {
    map.set(p.id, { name: [p.first_name, p.last_name].filter(Boolean).join(" ") || "Someone", role: team.has(p.id) ? "team" : "user" });
  }
  return map;
}

function emailStatus(r: { status: string; send_after: string; delivered_at: string | null; opened_at: string | null; bounced_at: string | null }): TimelineStatus {
  if (r.bounced_at) return "bounced";
  if (r.status === "failed") return "failed";
  if (r.status === "skipped") return "skipped";
  if (r.opened_at) return "opened";
  if (r.delivered_at) return "delivered";
  if (r.status === "sent") return "sent";
  return new Date(r.send_after).getTime() > Date.now() + 60_000 ? "scheduled" : "queued";
}

function smsStatus(r: { status: string; send_after: string }): TimelineStatus {
  if (r.status === "delivered") return "delivered";
  if (r.status === "sent") return "sent";
  if (r.status === "failed") return "failed";
  if (r.status === "skipped") return "skipped";
  return new Date(r.send_after).getTime() > Date.now() + 60_000 ? "scheduled" : "queued";
}

interface Scope {
  bookingIds: string[];
  /** For a person's timeline: everything addressed to them, booking or not. */
  userId?: string;
}

async function collect(scope: Scope, limit: number): Promise<TimelineItem[]> {
  const ids = scope.bookingIds;
  type Rows = { data: unknown[] | null };
  const none: Promise<Rows> = Promise.resolve({ data: [] });
  const run = (q: PromiseLike<Rows> | null): Promise<Rows> => (q ? Promise.resolve(q) : none);
  // Papers sent for these bookings (receipts are tied to payments, invoices to invoices).
  let paperFilter: string | null = null;
  if (ids.length && !scope.userId) {
    const [{ data: inv }, { data: pays }] = await Promise.all([
      adminClient.from("invoices").select("id").in("booking_id", ids),
      adminClient.from("payments").select("id").in("booking_id", ids),
    ]);
    const parts = [
      ...((inv ?? []) as { id: string }[]).map((r) => `invoice_id.eq.${r.id}`),
      ...((pays ?? []) as { id: string }[]).map((r) => `payment_id.eq.${r.id}`),
    ];
    paperFilter = parts.length ? parts.join(",") : null;
  }
  const emailQ = adminClient
    .from("email_outbox")
    .select("id, user_id, to_email, template, status, last_error, send_after, sent_at, delivered_at, opened_at, bounced_at, created_at, booking_id, audience, triggered_by")
    .order("created_at", { ascending: false })
    .limit(limit);
  const smsQ = adminClient
    .from("sms_outbox")
    .select("id, user_id, to_phone, template, status, mode, last_error, send_after, sent_at, delivered_at, created_at, booking_id, audience, triggered_by")
    .order("created_at", { ascending: false })
    .limit(limit);
  const pushQ = adminClient
    .from("notifications")
    .select("id, user_id, type, title, entity_type, entity_id, created_at, triggered_by, read_at, notification_delivery_attempts(status, error_reason, provider)")
    .order("created_at", { ascending: false })
    .limit(limit);
  const eventCols = "id, booking_id, kind, actor_id, actor_role, note, data, created_at";
  const [emails, sms, pushes, events, scheduled, invoiceEvents] = await Promise.all([
    run(scope.userId ? emailQ.eq("user_id", scope.userId) : ids.length ? emailQ.in("booking_id", ids) : null),
    run(scope.userId ? smsQ.eq("user_id", scope.userId) : ids.length ? smsQ.in("booking_id", ids) : null),
    run(scope.userId ? pushQ.eq("user_id", scope.userId) : ids.length ? pushQ.eq("entity_type", "booking").in("entity_id", ids) : null),
    run(
      scope.userId
        ? adminClient.from("booking_events").select(eventCols).eq("actor_id", scope.userId).order("created_at", { ascending: false }).limit(limit)
        : ids.length
          ? adminClient.from("booking_events").select(eventCols).in("booking_id", ids).order("created_at", { ascending: false }).limit(limit)
          : null
    ),
    run(
      scope.userId
        ? adminClient.from("booking_scheduled_messages").select("*").eq("recipient_id", scope.userId).order("send_at", { ascending: false }).limit(limit)
        : ids.length
          ? adminClient.from("booking_scheduled_messages").select("*").in("booking_id", ids).order("send_at", { ascending: false })
          : null
    ),
    run(
      paperFilter
        ? adminClient
            .from("invoice_events")
            .select("id, kind, to_email, error, created_at, actor_id, invoice:invoices(number, booking_id, user_id), payment:payments(booking_id)")
            .or(paperFilter)
            .neq("kind", "issued")
            .order("created_at", { ascending: false })
            .limit(limit)
        : null
    ),
  ]);

  const ev = (events.data ?? []) as { id: string; booking_id: string; kind: string; actor_id: string | null; actor_role: string; note: string | null; data: Record<string, unknown>; created_at: string }[];
  const sch = (scheduled.data ?? []) as { id: string; booking_id: string; kind: string; step: number; recipient_id: string | null; send_at: string; status: string; sent_at: string | null; cancelled_by: string | null; cancelled_at: string | null; note: string | null }[];
  const invEv = (invoiceEvents.data ?? []) as { id: string; kind: string; to_email: string | null; error: string | null; created_at: string; actor_id: string | null; invoice: { number: string; booking_id: string; user_id: string | null } | null; payment: { booking_id: string } | null }[];

  const allBookingIds = new Set<string>(ids);
  for (const r of [...(emails.data ?? []), ...(sms.data ?? [])] as { booking_id: string | null }[]) if (r.booking_id) allBookingIds.add(r.booking_id);
  for (const r of (pushes.data ?? []) as { entity_type: string; entity_id: string }[]) if (r.entity_type === "booking") allBookingIds.add(r.entity_id);
  for (const r of ev) allBookingIds.add(r.booking_id);
  const { data: codes } = allBookingIds.size
    ? await adminClient.from("bookings").select("id, booking_code, booker_id, location:locations(host_id)").in("id", [...allBookingIds])
    : { data: [] };
  const bookingInfo = new Map(((codes ?? []) as unknown as { id: string; booking_code: string; booker_id: string; location: { host_id: string } | null }[]).map((b) => [b.id, b]));
  const audienceOf = (bookingId: string | null | undefined, userId: string | null | undefined): TimelineItem["audience"] => {
    const b = bookingId ? bookingInfo.get(bookingId) : null;
    if (!b || !userId) return null;
    return b.booker_id === userId ? "booker" : b.location?.host_id === userId ? "host" : "other";
  };
  const ref = (id: string | null | undefined) => (id && bookingInfo.get(id) ? { id, code: bookingInfo.get(id)!.booking_code } : null);

  const people = await namesFor([
    ...((emails.data ?? []) as { user_id: string | null; triggered_by: string | null }[]).flatMap((r) => [r.user_id, r.triggered_by]),
    ...((sms.data ?? []) as { user_id: string | null; triggered_by: string | null }[]).flatMap((r) => [r.user_id, r.triggered_by]),
    ...((pushes.data ?? []) as { user_id: string; triggered_by: string | null }[]).flatMap((r) => [r.user_id, r.triggered_by]),
    ...ev.map((e) => e.actor_id),
    ...sch.flatMap((s) => [s.recipient_id, s.cancelled_by]),
    ...invEv.flatMap((e) => [e.actor_id, e.invoice?.user_id]),
    ...[...bookingInfo.values()].map((b) => b.booker_id),
  ]);
  const person = (id: string | null | undefined) => (id && people.get(id) ? { id, name: people.get(id)!.name } : null);
  const actor = (id: string | null | undefined, role?: string) => (id ? { id, name: people.get(id)?.name ?? "Someone", role: role ?? people.get(id)?.role ?? "user" } : null);

  const items: TimelineItem[] = [];
  for (const r of (emails.data ?? []) as Record<string, string | null>[]) {
    items.push({
      id: `email:${r.id}`,
      at: r.created_at!,
      type: "message",
      channel: "email",
      title: TEMPLATE_LABELS[r.template!] ?? r.template!,
      audience: (r.audience as TimelineItem["audience"]) ?? audienceOf(r.booking_id, r.user_id),
      recipient: person(r.user_id),
      to: r.to_email ?? null,
      status: emailStatus(r as never),
      detail: r.last_error ?? null,
      by: actor(r.triggered_by, "team"),
      booking: ref(r.booking_id),
    });
  }
  for (const r of (sms.data ?? []) as Record<string, string | null>[]) {
    items.push({
      id: `sms:${r.id}`,
      at: r.created_at!,
      type: "message",
      channel: "sms",
      title: TEMPLATE_LABELS[r.template!] ?? r.template!,
      audience: (r.audience as TimelineItem["audience"]) ?? audienceOf(r.booking_id, r.user_id),
      recipient: person(r.user_id),
      to: r.to_phone ?? null,
      status: smsStatus(r as never),
      detail: r.mode === "test" && r.status === "sent" ? "Test mode: logged, not sent to the phone." : (r.last_error ?? null),
      by: actor(r.triggered_by, "team"),
      booking: ref(r.booking_id),
    });
  }
  for (const r of (pushes.data ?? []) as { id: string; user_id: string; type: string; title: string; entity_type: string; entity_id: string; created_at: string; triggered_by: string | null; read_at: string | null; notification_delivery_attempts: { status: string; error_reason: string | null }[] | null }[]) {
    const attempts = r.notification_delivery_attempts ?? [];
    const sentCount = attempts.filter((a) => a.status === "sent").length;
    const status: TimelineStatus = r.read_at ? "opened" : sentCount ? "sent" : attempts.length && attempts.every((a) => a.status !== "skipped") ? "failed" : "skipped";
    const detail =
      sentCount > 0
        ? `To ${sentCount} device${sentCount === 1 ? "" : "s"}.${r.read_at ? " Read in the app." : ""}`
        : attempts.length
          ? (attempts.find((a) => a.error_reason)?.error_reason ?? "No device accepted it.")
          : "No device with notifications on (or turned off for this kind). Saved in their in-app notifications.";
    const bookingId = r.entity_type === "booking" ? r.entity_id : null;
    items.push({
      id: `push:${r.id}`,
      at: r.created_at,
      type: "message",
      channel: "push",
      title: r.title || NOTIFICATION_LABELS[r.type] || r.type,
      audience: audienceOf(bookingId, r.user_id),
      recipient: person(r.user_id),
      to: null,
      status,
      detail,
      by: actor(r.triggered_by, "team"),
      booking: ref(bookingId),
    });
  }
  for (const e of invEv) {
    const bookingId = e.invoice?.booking_id ?? e.payment?.booking_id ?? null;
    const title = e.kind === "receipt_sent" ? "Payment receipt" : `Tax invoice ${e.invoice?.number ?? ""}`.trim();
    items.push({
      id: `paper:${e.id}`,
      at: e.created_at,
      type: "message",
      channel: "email",
      title,
      audience: "booker",
      recipient: person(e.invoice?.user_id ?? (bookingId ? (bookingInfo.get(bookingId)?.booker_id ?? null) : null)),
      to: e.to_email,
      status: e.kind === "failed" ? "failed" : "sent",
      detail: e.error,
      by: e.kind === "sent_auto" ? null : actor(e.actor_id, "team"),
      booking: ref(bookingId),
    });
  }
  for (const e of ev) {
    const m = e.data?.message as string | undefined;
    const msgDef = m ? MESSAGES.find((d) => d.key === m && d.audience === e.data?.audience) : null;
    const detail = [e.note, msgDef ? `${msgDef.label} to the ${msgDef.audience} by ${((e.data?.channels as string[] | undefined) ?? []).join(", ") || "email"}` : null, e.kind === "checked_in" ? `By ${e.data?.method === "qr" ? "scanning the pass" : e.data?.method === "code" ? "typing the booking code" : "hand"}` : null]
      .filter(Boolean)
      .join(" · ");
    items.push({
      id: `event:${e.id}`,
      at: e.created_at,
      type: "action",
      channel: null,
      title: EVENT_LABELS[e.kind] ?? e.kind,
      audience: null,
      recipient: null,
      to: null,
      status: "done",
      detail: detail || null,
      by: e.actor_role === "system" ? null : actor(e.actor_id, e.actor_role),
      booking: ref(e.booking_id),
    });
  }
  for (const s of sch) {
    const status: TimelineStatus = s.status === "scheduled" ? "scheduled" : s.status === "sent" ? "sent" : s.status === "cancelled" ? "cancelled" : "skipped";
    items.push({
      id: `scheduled:${s.id}`,
      at: s.status === "scheduled" ? s.send_at : (s.sent_at ?? s.cancelled_at ?? s.send_at),
      type: "scheduled",
      channel: null,
      title: s.kind === "ring_again" ? "Ring the host again" : `Reminder to answer (${REMINDER_HOURS[s.step - 1] ?? "?"} h)`,
      audience: "host",
      recipient: person(s.recipient_id),
      to: null,
      status,
      detail:
        s.status === "scheduled"
          ? s.kind === "ring_again"
            ? `Rings the host's phone at ${s.send_at}`
            : `Push, email and text at ${s.send_at}`
          : s.status === "cancelled"
            ? `Cancelled by ${person(s.cancelled_by)?.name ?? "the team"}`
            : s.note,
      by: null,
      booking: ref(s.booking_id),
      actions: s.status === "scheduled" && s.kind === "host_reminder" ? ["send_now", "cancel"] : undefined,
    });
  }
  return items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, limit);
}

export async function bookingTimeline(bookingId: string): Promise<TimelineItem[]> {
  return collect({ bookingIds: [bookingId] }, 300);
}

/** Everything sent to one person (any booking), and what they did, newest first. */
export async function personTimeline(userId: string, limit = 200): Promise<TimelineItem[]> {
  return collect({ bookingIds: [], userId }, limit);
}
