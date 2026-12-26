import { queueEmail } from "../email/outbox.service";
import type { EmailTemplate } from "../email/templates";
import { SupabaseClient } from "@supabase/supabase-js";
import { NotFoundError } from "../../errors/AppError";
import { adminClient } from "../../lib/supabase";
import {
  ListNotificationsQuery,
  NotificationEntityType,
  NotificationType,
  PreferenceCategory,
} from "./notification.schema";
import { isPushEnabled } from "./preferences.service";
import { DevicePlatform } from "../devices/device.schema";
import { getNotificationProvider } from "./providers";
import { shouldRing } from "./ringSettings.service";
import { BookingEvent, bookingCopy } from "./copy";
import { loadBookingFacts, paymentAmount, refundRequestAmount, refundedAmount } from "./facts";

const UNIQUE_VIOLATION = "23505";

const NOTIFICATION_COLUMNS = `
  id, user_id, type, title, body, entity_type, entity_id, data,
  read_at, created_at, updated_at
`;

export interface NotificationDetail {
  id: string;
  user_id: string;
  type: string;
  title: string;
  body: string;
  entity_type: string;
  entity_id: string;
  data: Record<string, unknown>;
  read_at: string | null;
  created_at: string;
  updated_at: string;
}

// Which preference category gates push delivery for each type -- never
// consulted for whether to CREATE the in-app record, only whether to
// attempt a push (Phase 8 plan §5/§9).
const TYPE_CATEGORY: Record<NotificationType, PreferenceCategory> = {
  booking_request_received: "booking",
  booking_confirmed: "booking",
  booking_declined: "booking",
  booking_cancelled: "booking",
  booking_updated: "payment",
  payment_success: "payment",
  payment_failed: "payment",
  refund_processed: "payment",
  new_message: "message",
  announcement: "announcement",
  support_reply: "message",
};

interface NotifyParams {
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  /**
   * What this notification is about, and what the client deep-links to.
   *
   * Phase 27-8 replaced a required `bookingId` with this pair. Phase 8 could
   * assume every notification was about a booking; a message notification is
   * about a conversation, and hardcoding the entity meant every future
   * notification type would need its own migration and its own special case.
   */
  entityType: NotificationEntityType;
  entityId: string;
  data?: Record<string, unknown>;
  /** The email that goes with this notification, if any (queued once per event, see email/outbox). */
  email?: { template: EmailTemplate; data: Record<string, unknown> };
  /**
   * Idempotency key, unique per (user_id, source_event_id).
   *
   * The convention is `<trigger>:<trigger id>:<type>` -- the id of the thing
   * that CAUSED the event, which is not always `entityId`. notifyPaymentSuccess
   * has always used `payment:<payment_id>:...` while its entity is the booking,
   * and notifyNewMessage uses `message:<message_id>:...` while its entity is
   * the conversation. Keying a message notification on the conversation instead
   * would collapse every message in a thread into ONE notification, forever.
   */
  sourceEventId: string;
  /** Someone on the team who sent it by hand (messages-sent timeline); absent when automatic. */
  triggeredBy?: string | null;
  /** False = in the in-app list (and its email) only, no push: another push already says it. */
  push?: boolean;
}

/**
 * The single place a notification is created and delivery is fanned out to
 * every active device. Idempotent via (user_id, source_event_id): a
 * duplicate call for the same logical event is a safe no-op -- no second
 * notification row, no second round of delivery attempts. Never throws --
 * every notifyX() wrapper below guarantees this, so a bug or a transient
 * failure here can never fail the booking/payment operation that triggered
 * it (Phase 8 plan §15).
 */
async function notify(params: NotifyParams): Promise<void> {
  const { data, error } = await adminClient
    .from("notifications")
    .insert({
      user_id: params.userId,
      type: params.type,
      title: params.title,
      body: params.body,
      entity_type: params.entityType,
      entity_id: params.entityId,
      data: params.data ?? {},
      source_event_id: params.sourceEventId,
      triggered_by: params.triggeredBy ?? null,
    })
    .select(NOTIFICATION_COLUMNS)
    .single();

  if (error) {
    if (error.code === UNIQUE_VIOLATION) {
      return; // already notified for this exact event -- no new delivery attempts either
    }
    throw error;
  }

  if (params.push !== false) {
    await deliverPush(data as NotificationDetail);
  }
}

/**
 * Admin Console 2: create (or find, on a retry) one recipient's announcement row. Idempotent on
 * `campaign:<id>:announcement`, so a dispatcher that dies after inserting but before recording
 * success re-finds the same row instead of creating a second one.
 */
export async function createAnnouncementNotification(params: {
  userId: string;
  campaignId: string;
  title: string;
  body: string;
  linkUrl: string | null;
}): Promise<NotificationDetail> {
  const sourceEventId = `campaign:${params.campaignId}:announcement`;
  const { data, error } = await adminClient
    .from("notifications")
    .insert({
      user_id: params.userId,
      type: "announcement",
      title: params.title,
      body: params.body,
      entity_type: "announcement",
      entity_id: params.campaignId,
      data: params.linkUrl ? { link_url: params.linkUrl } : {},
      source_event_id: sourceEventId,
    })
    .select(NOTIFICATION_COLUMNS)
    .single();
  if (!error) {
    return data as NotificationDetail;
  }
  if (error.code !== UNIQUE_VIOLATION) {
    throw error;
  }
  const { data: existing, error: readError } = await adminClient
    .from("notifications")
    .select(NOTIFICATION_COLUMNS)
    .eq("user_id", params.userId)
    .eq("source_event_id", sourceEventId)
    .single();
  if (readError) {
    throw readError;
  }
  return existing as NotificationDetail;
}

export interface PushFanOutResult {
  /** `opted_out`: the recipient turned this category off. `no_devices`: nothing registered. */
  outcome: "delivered" | "opted_out" | "no_devices";
  sent: number;
  failed: number;
}

/**
 * Push fan-out to every active device of the notification's recipient, each through the provider
 * for ITS platform (Admin Console 2: iOS -> APNs, Android -> FCM, web -> Web Push; a platform with
 * no connected provider records an honest 'skipped'). `platforms` narrows the fan-out -- an
 * announcement aimed at iOS only never touches the same user's Android phone.
 *
 * Exported for the campaign dispatcher; every transactional caller still goes through notify().
 */
export async function deliverPush(
  notification: NotificationDetail,
  options: { platforms?: readonly string[] } = {}
): Promise<PushFanOutResult> {
  const category = TYPE_CATEGORY[notification.type as NotificationType];
  const pushEnabled = await isPushEnabled(notification.user_id, category);
  if (!pushEnabled) {
    return { outcome: "opted_out", sent: 0, failed: 0 }; // the notification row above already exists
  }

  let query = adminClient
    .from("user_devices")
    .select("id, device_token, environment, platform, web_push_keys")
    .eq("user_id", notification.user_id)
    .eq("is_active", true);
  if (options.platforms) {
    query = query.in("platform", [...options.platforms]);
  }
  const { data: devices, error } = await query;
  if (error) {
    throw error;
  }
  if (!devices || devices.length === 0) {
    return { outcome: "no_devices", sent: 0, failed: 0 };
  }

  const data = pushDataFor(notification);
  // Grouping, action buttons and urgency (see pushPresentationFor), and the app-icon badge: the
  // person's unread count, which already includes this notification.
  const { threadId, category: pushCategory, interruptionLevel: presentedLevel } = pushPresentationFor(notification);
  // A booking request rings (December 2026) unless the host switched ringing off or it's their quiet
  // hours; then it's an ordinary notification that doesn't break through a Focus either.
  const ring = notification.type === "booking_request_received" ? await shouldRing(notification.user_id) : false;
  if (ring) data.prodbnb_ring = "1";
  const interruptionLevel = notification.type === "booking_request_received" ? (ring ? "time-sensitive" : "active") : presentedLevel;
  const badge = await unreadBadgeFor(notification.user_id);
  let sent = 0;
  let failed = 0;

  for (const device of devices) {
    // ONE TRY PER DEVICE, deliberately.
    //
    // Before Phase 27-8 this loop body was unguarded, so a failed
    // delivery-attempt INSERT threw, unwound all the way out to safeNotify(),
    // and every device LATER IN THE LIST silently received nothing. Nothing
    // user-visible broke -- which is exactly what made it hard to notice. One
    // device's bookkeeping failure must never suppress another device's push,
    // and messaging is what makes multi-device fan-out routine rather than rare.
    try {
      const provider = await getNotificationProvider(device.platform as DevicePlatform);
      const result = await provider.send({
        deviceToken: device.device_token,
        environment: (device.environment as "sandbox" | "production" | null) ?? null,
        title: notification.title,
        body: notification.body,
        data,
        threadId,
        category: pushCategory,
        badge,
        interruptionLevel,
        ring,
        webPushKeys: (device.web_push_keys as { p256dh: string; auth: string } | null) ?? null,
      });
      if (result.status === "sent") {
        sent += 1;
      } else if (result.status !== "skipped") {
        failed += 1;
      }

      // Logging is best-effort: losing the audit row is strictly better than
      // losing the delivery, and provider.send() has already happened by here.
      const { error: attemptError } = await adminClient.from("notification_delivery_attempts").insert({
        notification_id: notification.id,
        device_id: device.id,
        provider: provider.name,
        status: result.status,
        provider_message_id: result.providerMessageId,
        error_reason: result.errorReason,
      });
      if (attemptError) {
        console.error(`Failed to log delivery attempt (device=${device.id}):`, attemptError);
      }

      if (result.status === "invalid_token") {
        const { error: deactivateError } = await adminClient
          .from("user_devices")
          .update({ is_active: false })
          .eq("id", device.id);
        if (deactivateError) {
          console.error(`Failed to deactivate invalid device (device=${device.id}):`, deactivateError);
        }
      }
    } catch (err) {
      failed += 1;
      console.error(`Push delivery failed for device ${device.id}:`, err);
    }
  }
  return { outcome: "delivered", sent, failed };
}

/**
 * A silent update to every phone of one person: no alert, no inbox row, no delivery log. Used to
 * stop a request ringing on a host's other phones once it's answered or snoozed on one of them.
 * Never throws.
 */
export async function deliverSilentPush(userId: string, data: Record<string, string>): Promise<number> {
  try {
    const { data: devices, error } = await adminClient
      .from("user_devices")
      .select("id, device_token, environment, platform")
      .eq("user_id", userId)
      .eq("is_active", true)
      .in("platform", ["ios", "android"]);
    if (error) throw error;
    let sent = 0;
    for (const device of devices ?? []) {
      try {
        const provider = await getNotificationProvider(device.platform as DevicePlatform);
        const result = await provider.send({
          deviceToken: device.device_token,
          environment: (device.environment as "sandbox" | "production" | null) ?? null,
          title: "",
          body: "",
          data,
          silent: true,
        });
        if (result.status === "sent") sent += 1;
      } catch (err) {
        console.error(`Silent push failed for device ${device.id}:`, err);
      }
    }
    return sent;
  } catch (err) {
    console.error(`Silent push to ${userId} failed:`, err);
    return 0;
  }
}

/**
 * The flattened custom keys that ride alongside `aps` and become the iOS
 * `userInfo` bag. The shape is fixed by the client: Phase 26-K's
 * `NotificationPayload` reads these exact `prodbnb_*` names, and
 * `NotificationRouter` deep-links on them.
 *
 * The entity-specific id is emitted under BOTH `prodbnb_entity_id` and a
 * type-specific alias, because the router reads the alias
 * (`payload.bookingID` / `payload.conversationID`) rather than the generic one.
 *
 * `notification.data` is deliberately NOT spread in wholesale. It holds
 * internal values under non-prefixed keys (`payment_id`), none of which the
 * client reads, and merging it would silently change the payload of every
 * booking and payment push that has already shipped. Only `message_id` is
 * lifted out, and only for a conversation.
 */
/**
 * How a push is presented on a phone (November 2026):
 *  - messages stack per conversation and offer Reply / View conversation (`PRODBNB_MESSAGE`);
 *  - booking updates stack per booking and offer View booking (`PRODBNB_BOOKING`);
 *  - a new booking request is time-sensitive, so a host in a Focus still sees it;
 *  - announcements are plain.
 * The category names are the ones the iPhone app registers.
 */
export function pushPresentationFor(notification: Pick<NotificationDetail, "type" | "entity_type" | "entity_id">): {
  threadId: string | null;
  category: string | null;
  interruptionLevel: "active" | "time-sensitive" | null;
} {
  if (notification.entity_type === "conversation") {
    return { threadId: notification.entity_id, category: "PRODBNB_MESSAGE", interruptionLevel: null };
  }
  if (notification.entity_type === "support_ticket") {
    return { threadId: `support-${notification.entity_id}`, category: null, interruptionLevel: null };
  }
  if (notification.entity_type === "booking") {
    return {
      threadId: `booking-${notification.entity_id}`,
      category: "PRODBNB_BOOKING",
      interruptionLevel: notification.type === "booking_request_received" ? "time-sensitive" : null,
    };
  }
  return { threadId: null, category: null, interruptionLevel: null };
}

/** The person's unread notifications (the number on the app icon). Null when it can't be read: no badge is sent. */
async function unreadBadgeFor(userId: string): Promise<number | null> {
  const { count, error } = await adminClient
    .from("notifications")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .is("read_at", null)
    .is("deleted_at", null);
  if (error) {
    console.error("Unread count for the badge failed:", error.message);
    return null;
  }
  return count ?? null;
}

function pushDataFor(notification: NotificationDetail): Record<string, string> {
  const data: Record<string, string> = {
    prodbnb_type: notification.type,
    prodbnb_entity_type: notification.entity_type,
    prodbnb_entity_id: notification.entity_id,
  };

  if (notification.entity_type === "conversation") {
    data.prodbnb_conversation_id = notification.entity_id;
    const messageId = notification.data?.message_id;
    if (typeof messageId === "string") {
      data.prodbnb_message_id = messageId;
    }
  } else if (notification.entity_type === "announcement") {
    // Admin Console 2. The client opens `prodbnb_link_url` when present, otherwise its inbox.
    data.prodbnb_campaign_id = notification.entity_id;
    const link = notification.data?.link_url;
    if (typeof link === "string") {
      data.prodbnb_link_url = link;
    }
  } else if (notification.entity_type === "support_ticket") {
    data.prodbnb_support_ticket_id = notification.entity_id;
  } else {
    data.prodbnb_booking_id = notification.entity_id;
  }

  return data;
}

/**
 * Types an older client can't read. The iOS build in the field rejects the WHOLE list if it meets
 * a type it does not know, so newer types are listed (and cleared) only for clients that say they
 * understand them through `X-ProdBnb-Capabilities`.
 */
export interface TypeVisibility {
  includeAnnouncements?: boolean;
  includeSupport?: boolean;
}

function hiddenTypes(options: TypeVisibility): NotificationType[] {
  const hidden: NotificationType[] = [];
  if (!options.includeAnnouncements) hidden.push("announcement");
  if (!options.includeSupport) hidden.push("support_reply");
  return hidden;
}

/** Wraps `notify()` so a notification failure can never fail its caller. */
async function safeNotify(params: NotifyParams): Promise<void> {
  try {
    await notify(params);
  } catch (err) {
    console.error(
      `Failed to create/deliver notification (type=${params.type}, ${params.entityType}=${params.entityId}):`,
      err
    );
  }
  // The email is independent of the in-app row: queued once per event (same key), never throws.
  if (params.email) {
    await queueEmail({
      userId: params.userId,
      template: params.email.template,
      key: `${params.sourceEventId}:${params.email.template}`,
      data: params.email.data,
    });
  }
}

// ---------------------------------------------------------------------------
// Per-event helpers -- called from bookings.service.ts / payment.service.ts
// at the exact point each transition already commits. The words come from
// copy.ts: what happened, at which place, on which slot, and the amount when
// money moved. Never the street address, contact details or message text.
// ---------------------------------------------------------------------------

/**
 * A push (and in-app notification) about a booking, without an email: used by the team's "send
 * again" menu and by the host reminders, which queue their email and text themselves.
 */
export function notifyBookingPush(params: {
  userId: string;
  bookingId: string;
  type: NotificationType;
  title: string;
  body: string;
  sourceEventId: string;
  triggeredBy?: string | null;
}): Promise<void> {
  return safeNotify({ ...params, entityType: "booking", entityId: params.bookingId });
}

/** Words for one booking event, with the booking's details when they can be read. */
export async function copyFor(bookingId: string, event: BookingEvent) {
  return bookingCopy(event, await loadBookingFacts(bookingId));
}

export async function notifyBookingRequestReceived(hostId: string, bookingId: string): Promise<void> {
  const copy = await copyFor(bookingId, { kind: "request_received" });
  return safeNotify({
    userId: hostId,
    type: "booking_request_received",
    ...copy,
    entityType: "booking",
    entityId: bookingId,
    sourceEventId: `booking:${bookingId}:booking_request_received`,
    email: { template: "host_booking_request", data: { bookingId } },
  });
}

/** A request on a price-on-request listing: the host prices it (or declines). Nothing paid yet. */
export async function notifyQuoteRequested(hostId: string, bookingId: string): Promise<void> {
  await notifyQuoteRequestedHost(hostId, bookingId);
  const { data } = await adminClient.from("bookings").select("booker_id").eq("id", bookingId).maybeSingle();
  if (data?.booker_id) {
    await queueEmail({ userId: data.booker_id as string, template: "quote_request_sent", key: `booking:${bookingId}:quote_request_sent`, data: { bookingId } });
  }
}

async function notifyQuoteRequestedHost(hostId: string, bookingId: string): Promise<void> {
  const copy = await copyFor(bookingId, { kind: "quote_requested" });
  return safeNotify({
    userId: hostId,
    type: "booking_request_received",
    ...copy,
    entityType: "booking",
    entityId: bookingId,
    // Distinct from the paid-request event, so the "booking paid" notice later still arrives.
    sourceEventId: `booking:${bookingId}:quote_requested`,
    email: { template: "host_quote_request", data: { bookingId } },
  });
}

/** The host priced a request: the booker pays to confirm. */
export async function notifyQuoteReady(bookerId: string, bookingId: string): Promise<void> {
  const copy = await copyFor(bookingId, { kind: "quote_ready" });
  return safeNotify({
    userId: bookerId,
    type: "booking_updated",
    ...copy,
    entityType: "booking",
    entityId: bookingId,
    sourceEventId: `booking:${bookingId}:quote_ready`,
    email: { template: "quote_ready", data: { bookingId } },
  });
}

/**
 * The booking is confirmed. For an instant booking or an accepted price this is called when the
 * payment settles (never at creation: the booker hasn't paid yet), with the amount paid.
 */
export async function notifyBookingConfirmed(bookerId: string, bookingId: string, paid: string | null = null): Promise<void> {
  await notifyBookingConfirmedBooker(bookerId, bookingId, paid);
  // Instant bookings: the host hears about it too (the template skips bookings the host accepted).
  const { data } = await adminClient.from("bookings").select("location:locations(host_id)").eq("id", bookingId).maybeSingle();
  const hostId = (data as { location?: { host_id?: string } } | null)?.location?.host_id;
  if (hostId) {
    await queueEmail({ userId: hostId, template: "host_booking_confirmed", key: `booking:${bookingId}:host_booking_confirmed`, data: { bookingId } });
  }
}

async function notifyBookingConfirmedBooker(bookerId: string, bookingId: string, paid: string | null): Promise<void> {
  const copy = await copyFor(bookingId, { kind: "confirmed", paid });
  return safeNotify({
    userId: bookerId,
    type: "booking_confirmed",
    ...copy,
    entityType: "booking",
    entityId: bookingId,
    sourceEventId: `booking:${bookingId}:booking_confirmed`,
    email: { template: "booking_confirmed", data: { bookingId } },
  });
}

export async function notifyBookingDeclined(bookerId: string, bookingId: string): Promise<void> {
  const copy = await copyFor(bookingId, { kind: "declined" });
  return safeNotify({
    userId: bookerId,
    type: "booking_declined",
    ...copy,
    entityType: "booking",
    entityId: bookingId,
    sourceEventId: `booking:${bookingId}:booking_declined`,
    email: { template: "booking_declined", data: { bookingId } },
  });
}

export async function notifyBookingCancelled(recipientId: string, bookingId: string, role: "booker" | "host" = "booker"): Promise<void> {
  const copy = await copyFor(bookingId, { kind: "cancelled", recipientId, role });
  return safeNotify({
    userId: recipientId,
    type: "booking_cancelled",
    ...copy,
    entityType: "booking",
    entityId: bookingId,
    sourceEventId: `booking:${bookingId}:booking_cancelled`,
    email: { template: role === "host" ? "host_booking_cancelled" : "booking_cancelled", data: { bookingId } },
  });
}

/**
 * The booker paid. When that payment is what confirms the booking (an instant booking, or a price
 * the host sent), the booker gets ONE push, "Booking confirmed ... ₹X is paid", plus the
 * confirmation email; the payment itself goes in the in-app list and its receipt email without a
 * second push. For a request still waiting for the host, the payment push says so.
 *
 * `invoiceId`: the tax invoice to attach next to the receipt, when paying also confirmed the booking.
 */
export async function notifyPaymentSuccess(bookerId: string, bookingId: string, paymentId: string, invoiceId: string | null = null): Promise<void> {
  const amount = await paymentAmount(paymentId);
  const facts = await loadBookingFacts(bookingId);
  const confirmsBooking = facts?.status === "confirmed";
  await safeNotify({
    userId: bookerId,
    type: "payment_success",
    ...bookingCopy({ kind: "payment_success", amount }, facts),
    entityType: "booking",
    entityId: bookingId,
    data: { payment_id: paymentId },
    sourceEventId: `payment:${paymentId}:payment_success`,
    email: { template: "payment_success", data: { bookingId, paymentId, ...(invoiceId ? { invoiceId } : {}) } },
    push: !confirmsBooking,
  });
  if (confirmsBooking) {
    await notifyBookingConfirmed(bookerId, bookingId, amount);
  }
}

export async function notifyPaymentFailed(bookerId: string, bookingId: string, paymentId: string): Promise<void> {
  const copy = await copyFor(bookingId, { kind: "payment_failed", amount: await paymentAmount(paymentId) });
  return safeNotify({
    userId: bookerId,
    type: "payment_failed",
    ...copy,
    entityType: "booking",
    entityId: bookingId,
    data: { payment_id: paymentId },
    sourceEventId: `payment:${paymentId}:payment_failed`,
    email: { template: "payment_failed", data: { bookingId, paymentId } },
  });
}

export async function notifyRefundProcessed(bookerId: string, bookingId: string, paymentId: string): Promise<void> {
  const copy = await copyFor(bookingId, { kind: "refund_processed", amount: await refundedAmount(paymentId) });
  return safeNotify({
    userId: bookerId,
    type: "refund_processed",
    ...copy,
    entityType: "booking",
    entityId: bookingId,
    data: { payment_id: paymentId },
    sourceEventId: `payment:${paymentId}:refund_processed`,
    email: { template: "refund_processed", data: { bookingId, paymentId } },
  });
}

/**
 * Booker account: news about a refund request (opened, approved, declined). One notification per
 * request and outcome (`refund_request:<id>:<event>`), so a retried decision never notifies twice.
 * The approved amount is in the words; the team's note is read in the app.
 */
export async function notifyRefundRequestUpdate(
  bookerId: string,
  bookingId: string,
  requestId: string,
  event: "opened" | "approved" | "declined"
): Promise<void> {
  const amount = event === "approved" ? await refundRequestAmount(requestId) : null;
  const copy = await copyFor(bookingId, { kind: "refund_request", event, amount });
  return safeNotify({
    userId: bookerId,
    type: "booking_updated",
    ...copy,
    entityType: "booking",
    entityId: bookingId,
    data: { refund_request_id: requestId },
    sourceEventId: `refund_request:${requestId}:${event}`,
  });
}

// ---------------------------------------------------------------------------
// Messaging (Phase 27-8)
// ---------------------------------------------------------------------------

/**
 * Notifies the OTHER participant that a message was sent.
 *
 * Called from sendMessage() after the message row has already committed. Like
 * every notifyX() above it goes through safeNotify(), so the durable message
 * stands whether or not anyone was ever told about it -- Realtime (Phase 27-6)
 * and the history endpoint both remain able to deliver it.
 *
 * RECIPIENT RESOLUTION is structural rather than a filter: the recipient is
 * computed as "the participant who is not the sender", so a sender cannot be
 * notified of their own message by any code path. `conversations` does not
 * store the host -- it is derived through `locations.host_id`, which has had no
 * `authenticated` grant since Phase 12 -- so this reads through adminClient.
 * That is also necessary rather than convenient: the recipient's profile is
 * frequently unreadable by the sender (Phase 27-3 established that a host
 * cannot read a booker's profile at all).
 *
 * PRIVACY (decision N-1): this function never receives the message text. It
 * takes a message id, and the push carries the sender's NAME and nothing else.
 * A push is rendered on a locked screen and mirrored to paired devices, and
 * ProdBnb messages carry rates, addresses, schedules and client names -- so the
 * body is a fixed string, matching the deliberately generic copy Phase 8 chose
 * for bookings and payments. The client opens the thread and reads the real
 * message from the authoritative API.
 */
export async function notifyNewMessage(senderId: string, conversationId: string, messageId: string): Promise<void> {
  try {
    const { data: conversation, error } = await adminClient
      .from("conversations")
      .select("booker_id, locations!inner(host_id)")
      .eq("id", conversationId)
      .maybeSingle();
    if (error) {
      throw error;
    }
    if (!conversation) {
      return; // conversation vanished between insert and notify -- nothing to do
    }

    const bookerId = conversation.booker_id as string;
    const hostId = (conversation.locations as unknown as { host_id: string } | null)?.host_id;
    if (!hostId) {
      return;
    }

    const recipientId = senderId === bookerId ? hostId : bookerId;
    // A self-conversation is refused at creation (Phase 27-3), but never notify
    // someone about their own message even if an older row exists.
    if (recipientId === senderId) {
      return;
    }

    await safeNotify({
      userId: recipientId,
      type: "new_message",
      title: await senderDisplayName(senderId),
      body: "Sent you a message.",
      entityType: "conversation",
      entityId: conversationId,
      data: { message_id: messageId },
      // Keyed on the MESSAGE, not the conversation -- see NotifyParams. This
      // also composes with Phase 27-4's send idempotency: a retried POST
      // returns the same message id, so it yields the same key.
      sourceEventId: `message:${messageId}:new_message`,
    });
  } catch (err) {
    // Mirrors safeNotify(): resolving the recipient must be as incapable of
    // failing a message send as delivering to them is.
    console.error(`Failed to notify new message (conversation=${conversationId}, message=${messageId}):`, err);
  }
}

/**
 * The push title: who it is from. Falls back through the parts of the name that
 * exist -- `profiles.first_name` and `last_name` are both nullable -- and then
 * to a generic string, so a profile with no name at all still produces a
 * sensible notification rather than an empty title.
 */
async function senderDisplayName(senderId: string): Promise<string> {
  const { data } = await adminClient.from("profiles").select("first_name, last_name").eq("id", senderId).maybeSingle();

  const first = (data?.first_name as string | null)?.trim();
  const last = (data?.last_name as string | null)?.trim();

  if (first && last) return `${first} ${last}`;
  if (first) return first;
  if (last) return last;
  return "New message";
}

// ---------------------------------------------------------------------------
// Read-side: in-app notification list / read state.
// ---------------------------------------------------------------------------

export interface PaginatedNotifications {
  data: NotificationDetail[];
  total: number;
}

export async function listNotifications(
  supabase: SupabaseClient,
  query: ListNotificationsQuery,
  options: TypeVisibility = {}
): Promise<PaginatedNotifications> {
  const from = (query.page - 1) * query.pageSize;
  const to = from + query.pageSize - 1;

  // `count: "exact"` is what the iOS unread badge reads (it asks for the
  // smallest possible unread page and uses meta.total), so the soft-delete
  // filter below is what keeps a deleted unread notification out of the badge
  // as well as out of the list -- one filter, both concerns.
  let request = supabase.from("notifications").select(NOTIFICATION_COLUMNS, { count: "exact" }).is("deleted_at", null);
  if (query.unread === true) {
    request = request.is("read_at", null);
  }
  // Admin Console 2: the iOS build in the field rejects the WHOLE list if it meets a type it does
  // not know (NotificationDTO.toNotification throws). Announcements are therefore only listed --
  // and only counted in the badge -- for a client that says it understands them.
  const hidden = hiddenTypes(options);
  if (hidden.length > 0) {
    request = request.not("type", "in", `(${hidden.join(",")})`);
  }

  const { data, error, count } = await request.order("created_at", { ascending: false }).range(from, to);
  if (error) {
    throw error;
  }

  return { data: (data ?? []) as NotificationDetail[], total: count ?? 0 };
}

export async function getNotification(supabase: SupabaseClient, id: string): Promise<NotificationDetail> {
  const { data, error } = await supabase
    .from("notifications")
    .select(NOTIFICATION_COLUMNS)
    .eq("id", id)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) {
    throw error;
  }
  if (!data) {
    // Covers three cases that must be indistinguishable to the caller: no such
    // row, someone else's row (RLS hid it), and the caller's own soft-deleted
    // row. A deleted notification is gone as far as every read path is
    // concerned.
    throw new NotFoundError("Notification not found.");
  }
  return data as NotificationDetail;
}

export async function markNotificationRead(supabase: SupabaseClient, id: string): Promise<NotificationDetail> {
  const current = await getNotification(supabase, id);
  if (current.read_at) {
    return current; // idempotent -- already read
  }

  const { data, error } = await supabase
    .from("notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("id", id)
    .select(NOTIFICATION_COLUMNS)
    .single();
  if (error || !data) {
    throw error ?? new Error("Failed to mark notification read.");
  }
  return data as NotificationDetail;
}

export async function markAllNotificationsRead(supabase: SupabaseClient, userId: string): Promise<number> {
  const { data, error } = await supabase
    .from("notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("user_id", userId)
    .is("read_at", null)
    .is("deleted_at", null)
    .select("id");
  if (error) {
    throw error;
  }
  return (data ?? []).length;
}

/**
 * "Clear all": soft-deletes every notification in the caller's inbox (see deleteNotification for
 * why it is an UPDATE). Only what the caller's client lists is cleared -- announcements stay for a
 * client that cannot show them -- and, with `before`, only notifications created at or before it.
 * RLS (`notifications_update_own`) keeps this to the caller's own rows.
 */
export async function clearAllNotifications(
  supabase: SupabaseClient,
  userId: string,
  options: { before?: string } & TypeVisibility = {}
): Promise<number> {
  let request = supabase
    .from("notifications")
    .update({ deleted_at: new Date().toISOString() })
    .eq("user_id", userId)
    .is("deleted_at", null);
  if (options.before) {
    request = request.lte("created_at", options.before);
  }
  const hidden = hiddenTypes(options);
  if (hidden.length > 0) {
    request = request.not("type", "in", `(${hidden.join(",")})`);
  }
  const { data, error } = await request.select("id");
  if (error) {
    throw error;
  }
  return (data ?? []).length;
}

/**
 * Removes a notification from the caller's inbox -- a SOFT delete.
 *
 * Deliberately an UPDATE, not a DELETE. The full reasoning lives in the Phase
 * 29.12 migration; the short version is that
 * notification_delivery_attempts.notification_id is an unqualified FK (NO
 * ACTION), so a hard delete would raise 23503 for any notification that was
 * ever pushed, and removing the row would free the (user_id, source_event_id)
 * idempotency key and let a retried source event resurrect what the user
 * deleted.
 *
 * Authorisation is RLS's, not this function's: `notifications_update_own`
 * restricts the UPDATE to `user_id = auth.uid()`, so another user's
 * notification matches no row here and falls through to the NotFoundError
 * below -- the same answer a nonexistent id gets, which is what stops this
 * endpoint from being an existence oracle.
 *
 * Idempotent: deleting an already-deleted notification succeeds and reports
 * the existing `deleted_at` rather than throwing or re-stamping it.
 */
export async function deleteNotification(supabase: SupabaseClient, id: string): Promise<void> {
  // Read first so an already-deleted row is a success rather than a 404. Note
  // this cannot use getNotification(): that one filters `deleted_at is null`
  // by design, which is exactly the row we need to see here.
  const { data: existing, error: readError } = await supabase
    .from("notifications")
    .select("id, deleted_at")
    .eq("id", id)
    .maybeSingle();
  if (readError) {
    throw readError;
  }
  if (!existing) {
    throw new NotFoundError("Notification not found.");
  }
  if (existing.deleted_at) {
    return; // idempotent -- already removed from the inbox
  }

  const { data, error } = await supabase
    .from("notifications")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", id)
    .is("deleted_at", null)
    .select("id")
    .maybeSingle();
  if (error) {
    throw error;
  }
  if (!data) {
    // The row was visible a moment ago but the UPDATE matched nothing: either
    // a concurrent delete won the race (fine, the end state is what was asked
    // for) or the WITH CHECK refused it. Treating it as success is correct for
    // the first and harmless for the second, since nothing was mutated.
    return;
  }
}

/**
 * Help & Support: the team answered a chat. The push names the chat, never the reply itself (it
 * can hold account details), so it is safe on a lock screen. The email waits ten minutes and is
 * skipped if the person read the reply in the app; one email per ten-minute burst of replies.
 */
export async function notifySupportReply(params: {
  userId: string;
  ticketId: string;
  ref: string;
  topicTitle: string;
  messageId: string;
  body: string;
}): Promise<void> {
  const topic = params.topicTitle.trim() || "your question";
  try {
    await notify({
      userId: params.userId,
      type: "support_reply",
      title: `Support replied · ${params.ref}`,
      body: `We replied to your chat about ${topic.charAt(0).toLowerCase()}${topic.slice(1)}. Tap to read it.`,
      entityType: "support_ticket",
      entityId: params.ticketId,
      data: { message_id: params.messageId, ref: params.ref },
      sourceEventId: `support_message:${params.messageId}:support_reply`,
    });
  } catch (err) {
    console.error(`Failed to notify support reply (ticket=${params.ticketId}):`, err);
  }
  const bucket = Math.floor(Date.now() / (10 * 60_000));
  await queueEmail({
    userId: params.userId,
    template: "support_reply",
    key: `support_ticket:${params.ticketId}:${bucket}:support_reply`,
    data: { ticketId: params.ticketId },
    sendAfter: new Date(Date.now() + 10 * 60_000),
    noSms: true,
  });
}
