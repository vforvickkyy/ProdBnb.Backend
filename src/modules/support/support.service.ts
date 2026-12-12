import { randomUUID } from "node:crypto";
import { ConflictError, ForbiddenError, NotFoundError, ServiceUnavailableError, ValidationError } from "../../errors/AppError";
import { presignDownload, presignUpload } from "../../lib/r2";
import { adminClient } from "../../lib/supabase";
import { shortWhen } from "../notifications/copy";
import { notifySupportReply } from "../notifications/notification.service";
import { articlesByIds, HelpArticleSummary } from "./help.service";
import {
  AdminTicketsQuery,
  AttachmentInput,
  AttachmentUploadInput,
  CreateTicketInput,
  ListMyTicketsQuery,
  Priority,
  SavedReplyInput,
  SendMessageInput,
  SupportSettingsInput,
  TeamMessageInput,
  TicketStatus,
  TopicInput,
  TopicUpdate,
  UpdateTicketInput,
} from "./support.schema";

/**
 * Support chats between a signed-in person and the team (see the migration
 * 20261212100000_help_and_support.sql). Every read and write goes through the backend: a person
 * only ever reaches their own tickets, and internal notes never leave the team's endpoints.
 */

const UNIQUE_VIOLATION = "23505";
/** How many unresolved chats one person can have at once, and how many they can start a day. */
export const MAX_OPEN_TICKETS = 5;
export const MAX_TICKETS_PER_DAY = 10;

// -- Settings ---------------------------------------------------------------------------------------

export interface SupportSettings {
  hours_text: string;
  reply_time_text: string;
  auto_reply: string;
  support_email: string;
  chat_enabled: boolean;
  updated_at: string;
}

export async function getSupportSettings(): Promise<SupportSettings> {
  const { data, error } = await adminClient
    .from("support_settings")
    .select("hours_text, reply_time_text, auto_reply, support_email, chat_enabled, updated_at")
    .eq("id", true)
    .maybeSingle();
  if (error) throw error;
  return (
    (data as SupportSettings | null) ?? {
      hours_text: "Every day, 10am–7pm IST",
      reply_time_text: "We usually reply within a few hours",
      auto_reply: "Thanks for writing to us. Your chat number is {ref}. We'll reply as soon as we can.",
      support_email: "support@heken.co",
      chat_enabled: true,
      updated_at: new Date(0).toISOString(),
    }
  );
}

export async function updateSupportSettings(actorId: string, input: SupportSettingsInput): Promise<SupportSettings> {
  const { error } = await adminClient
    .from("support_settings")
    .upsert({ id: true, ...input, updated_by: actorId, updated_at: new Date().toISOString() });
  if (error) throw error;
  return getSupportSettings();
}

/** The automatic first reply, with {ref} and {hours} filled in. */
export function autoReplyText(template: string, ref: string, hours: string): string {
  return template.replace(/\{ref\}/g, ref).replace(/\{hours\}/g, hours).trim();
}

// -- Topics (contact reasons) -------------------------------------------------------------------------

export interface SupportTopic {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  icon: string;
  audience: string;
  booking: "none" | "optional" | "required";
  priority: Priority;
  sort_order: number;
}

export interface SupportTopicWithArticles extends SupportTopic {
  suggested_articles: HelpArticleSummary[];
}

const TOPIC_COLUMNS = "id, slug, title, description, icon, audience, booking, priority, sort_order";

/** What the app needs before someone starts a chat: reasons for their side, hours and the email. */
export async function supportConfig(audience: "booker" | "host" | undefined): Promise<{
  topics: SupportTopicWithArticles[];
  hours_text: string;
  reply_time_text: string;
  support_email: string;
  chat_enabled: boolean;
}> {
  const audiences = audience ? ["all", audience] : ["all", "booker", "host"];
  const [{ data, error }, settings] = await Promise.all([
    adminClient
      .from("support_topics")
      .select(`${TOPIC_COLUMNS}, suggested_article_ids`)
      .eq("is_active", true)
      .in("audience", audiences)
      .order("sort_order")
      .order("title"),
    getSupportSettings(),
  ]);
  if (error) throw error;
  const rows = (data ?? []) as (SupportTopic & { suggested_article_ids: string[] })[];
  const allIds = Array.from(new Set(rows.flatMap((r) => r.suggested_article_ids ?? [])));
  const articles = await articlesByIds(allIds);
  const byId = new Map(articles.map((a) => [a.id, a]));
  return {
    topics: rows.map(({ suggested_article_ids, ...t }) => ({
      ...t,
      suggested_articles: (suggested_article_ids ?? []).flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])),
    })),
    hours_text: settings.hours_text,
    reply_time_text: settings.reply_time_text,
    support_email: settings.support_email,
    chat_enabled: settings.chat_enabled,
  };
}

export interface AdminTopic extends SupportTopic {
  suggested_article_ids: string[];
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export async function adminListTopics(): Promise<AdminTopic[]> {
  const { data, error } = await adminClient.from("support_topics").select("*").order("sort_order").order("title");
  if (error) throw error;
  return (data ?? []) as AdminTopic[];
}

function rethrowSlug(error: { code?: string } | null): void {
  if (!error) return;
  if (error.code === UNIQUE_VIOLATION) throw new ConflictError("That address (slug) is already used by another reason.");
  throw error;
}

export async function adminCreateTopic(input: TopicInput): Promise<AdminTopic> {
  const { data, error } = await adminClient.from("support_topics").insert(input).select("*").single();
  rethrowSlug(error);
  return data as AdminTopic;
}

export async function adminUpdateTopic(id: string, input: TopicUpdate): Promise<AdminTopic> {
  const { data, error } = await adminClient
    .from("support_topics")
    .update({ ...input, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select("*")
    .maybeSingle();
  rethrowSlug(error);
  if (!data) throw new NotFoundError("Reason not found.");
  return data as AdminTopic;
}

/** Removing a reason keeps old chats (they keep its title); it just can't be picked any more. */
export async function adminDeleteTopic(id: string): Promise<void> {
  const { error } = await adminClient.from("support_topics").delete().eq("id", id);
  if (error) throw error;
}

// -- Saved replies -----------------------------------------------------------------------------------

export interface SavedReply {
  id: string;
  title: string;
  body: string;
  created_at: string;
  updated_at: string;
}

export async function listSavedReplies(): Promise<SavedReply[]> {
  const { data, error } = await adminClient.from("support_saved_replies").select("id, title, body, created_at, updated_at").order("title");
  if (error) throw error;
  return (data ?? []) as SavedReply[];
}

export async function createSavedReply(actorId: string, input: SavedReplyInput): Promise<SavedReply> {
  const { data, error } = await adminClient
    .from("support_saved_replies")
    .insert({ ...input, created_by: actorId })
    .select("id, title, body, created_at, updated_at")
    .single();
  if (error) throw error;
  return data as SavedReply;
}

export async function updateSavedReply(id: string, input: Partial<SavedReplyInput>): Promise<SavedReply> {
  const { data, error } = await adminClient
    .from("support_saved_replies")
    .update({ ...input, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select("id, title, body, created_at, updated_at")
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new NotFoundError("Saved reply not found.");
  return data as SavedReply;
}

export async function deleteSavedReply(id: string): Promise<void> {
  const { error } = await adminClient.from("support_saved_replies").delete().eq("id", id);
  if (error) throw error;
}

// -- Photos ------------------------------------------------------------------------------------------

/** A signed upload for one photo. The key is tied to the person, so nobody can attach another's. */
export async function authorizeAttachmentUpload(
  userId: string,
  input: AttachmentUploadInput
): Promise<{ key: string; upload_url: string; method: "PUT"; headers: Record<string, string>; expires_at: string }> {
  const key = `support/${userId}/${randomUUID()}`;
  const { url, expiresAt } = await presignUpload(key, input.content_type, input.size_bytes);
  return {
    key,
    upload_url: url,
    method: "PUT",
    headers: { "Content-Type": input.content_type, "Content-Length": String(input.size_bytes) },
    expires_at: expiresAt.toISOString(),
  };
}

interface StoredAttachment {
  key: string;
  width?: number;
  height?: number;
}

export interface MessageAttachment extends StoredAttachment {
  /** A signed link, good for an hour. */
  url: string;
}

/** Only photos this person uploaded. The team may attach their own (keyed to the team member). */
function checkAttachments(ownerId: string, attachments: AttachmentInput[]): StoredAttachment[] {
  return attachments.map((a) => {
    if (!a.key.startsWith(`support/${ownerId}/`)) throw new ForbiddenError("That photo can't be attached.");
    return { key: a.key, ...(a.width ? { width: a.width } : {}), ...(a.height ? { height: a.height } : {}) };
  });
}

async function withUrls(attachments: StoredAttachment[]): Promise<MessageAttachment[]> {
  return Promise.all(attachments.map(async (a) => ({ ...a, url: await presignDownload(a.key) })));
}

// -- Tickets: shapes ---------------------------------------------------------------------------------

export interface TicketBooking {
  id: string;
  ref: string;
  status: string;
  place: string;
  when: string;
}

export interface SupportTicket {
  id: string;
  ref: string;
  topic_id: string | null;
  topic_title: string;
  audience: "booker" | "host";
  booking: TicketBooking | null;
  subject: string;
  status: TicketStatus;
  last_message_at: string;
  last_message_preview: string;
  /** Replies from the team the person hasn't read yet. */
  unread_count: number;
  resolved_at: string | null;
  created_at: string;
}

export interface SupportMessage {
  id: string;
  ticket_id: string;
  author: "customer" | "team" | "system";
  /** "Priya" for a team reply; null for the person's own messages and the automatic reply. */
  sender_name: string | null;
  body: string;
  attachments: MessageAttachment[];
  client_message_id: string | null;
  created_at: string;
}

export interface TeamSupportMessage extends SupportMessage {
  sender_id: string | null;
  is_internal: boolean;
}

interface TicketRow {
  id: string;
  ref: string;
  user_id: string;
  audience: "booker" | "host";
  topic_id: string | null;
  topic_title: string;
  booking_id: string | null;
  subject: string;
  status: TicketStatus;
  priority: Priority;
  assigned_to: string | null;
  source: string;
  last_message_at: string;
  last_message_preview: string;
  last_customer_message_at: string | null;
  last_team_message_at: string | null;
  customer_last_read_at: string | null;
  team_last_read_at: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

const TICKET_COLUMNS = `id, ref, user_id, audience, topic_id, topic_title, booking_id, subject, status, priority, assigned_to, source,
  last_message_at, last_message_preview, last_customer_message_at, last_team_message_at, customer_last_read_at, team_last_read_at,
  resolved_at, created_at, updated_at`;

const MESSAGE_COLUMNS = "id, ticket_id, author, sender_id, body, attachments, is_internal, client_message_id, created_at";

interface MessageRow {
  id: string;
  ticket_id: string;
  author: "customer" | "team" | "system";
  sender_id: string | null;
  body: string;
  attachments: StoredAttachment[];
  is_internal: boolean;
  client_message_id: string | null;
  created_at: string;
}

/** "First line of what they wrote", for list rows and the ticket subject. */
export function previewOf(body: string, attachments: number, max = 120): string {
  const text = body.replace(/\s+/g, " ").trim();
  if (!text) return attachments === 1 ? "Photo" : `${attachments} photos`;
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

async function bookingsFor(ids: string[]): Promise<Map<string, TicketBooking>> {
  const out = new Map<string, TicketBooking>();
  if (ids.length === 0) return out;
  const { data, error } = await adminClient
    .from("bookings")
    .select("id, status, start_at, end_at, booking_code, location:locations(title, timezone)")
    .in("id", ids);
  if (error) throw error;
  for (const b of (data ?? []) as unknown as {
    id: string;
    status: string;
    start_at: string;
    end_at: string;
    booking_code: string | null;
    location: { title: string; timezone: string | null } | null;
  }[]) {
    out.set(b.id, {
      id: b.id,
      ref: b.booking_code ?? b.id.slice(0, 8).toUpperCase(),
      status: b.status,
      place: b.location?.title ?? "",
      when: shortWhen(b.start_at, b.end_at, b.location?.timezone ?? "Asia/Kolkata"),
    });
  }
  return out;
}

async function customerUnread(tickets: TicketRow[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const candidates = tickets.filter((t) => t.last_team_message_at && (!t.customer_last_read_at || t.last_team_message_at > t.customer_last_read_at));
  if (candidates.length === 0) return out;
  const { data, error } = await adminClient
    .from("support_messages")
    .select("ticket_id, created_at")
    .in("ticket_id", candidates.map((t) => t.id))
    .eq("author", "team")
    .eq("is_internal", false);
  if (error) throw error;
  const readAt = new Map(candidates.map((t) => [t.id, t.customer_last_read_at ?? ""]));
  for (const m of (data ?? []) as { ticket_id: string; created_at: string }[]) {
    if (m.created_at > (readAt.get(m.ticket_id) ?? "")) out.set(m.ticket_id, (out.get(m.ticket_id) ?? 0) + 1);
  }
  return out;
}

function toTicket(row: TicketRow, booking: TicketBooking | null, unread: number): SupportTicket {
  return {
    id: row.id,
    ref: row.ref,
    topic_id: row.topic_id,
    topic_title: row.topic_title,
    audience: row.audience,
    booking,
    subject: row.subject,
    status: row.status,
    last_message_at: row.last_message_at,
    last_message_preview: row.last_message_preview,
    unread_count: unread,
    resolved_at: row.resolved_at,
    created_at: row.created_at,
  };
}

async function teamNames(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = Array.from(new Set(ids.filter(Boolean)));
  if (unique.length === 0) return out;
  const { data } = await adminClient.from("profiles").select("id, first_name, last_name").in("id", unique);
  for (const p of (data ?? []) as { id: string; first_name: string | null; last_name: string | null }[]) {
    out.set(p.id, p.first_name?.trim() || p.last_name?.trim() || "Support");
  }
  return out;
}

async function toMessages(rows: MessageRow[], forTeam: true): Promise<TeamSupportMessage[]>;
async function toMessages(rows: MessageRow[], forTeam: false): Promise<SupportMessage[]>;
async function toMessages(rows: MessageRow[], forTeam: boolean): Promise<SupportMessage[] | TeamSupportMessage[]> {
  const names = await teamNames(rows.filter((r) => r.author === "team").map((r) => r.sender_id ?? ""));
  return Promise.all(
    rows.map(async (r) => {
      const base: SupportMessage = {
        id: r.id,
        ticket_id: r.ticket_id,
        author: r.author,
        sender_name: r.author === "team" ? (r.sender_id ? names.get(r.sender_id) ?? "Support" : "Support") : null,
        body: r.body,
        attachments: await withUrls(r.attachments ?? []),
        client_message_id: r.client_message_id,
        created_at: r.created_at,
      };
      return forTeam ? { ...base, sender_id: r.sender_id, is_internal: r.is_internal } : base;
    })
  );
}

// -- Tickets: the customer ---------------------------------------------------------------------------

async function ownTicket(userId: string, ticketId: string): Promise<TicketRow> {
  const { data, error } = await adminClient.from("support_tickets").select(TICKET_COLUMNS).eq("id", ticketId).eq("user_id", userId).maybeSingle();
  if (error) throw error;
  if (!data) throw new NotFoundError("Support chat not found.");
  return data as TicketRow;
}

/** A booking the person booked, or one at a place they host. */
async function assertBookingBelongs(userId: string, bookingId: string): Promise<void> {
  const { data, error } = await adminClient.from("bookings").select("booker_id, location:locations(host_id)").eq("id", bookingId).maybeSingle();
  if (error) throw error;
  const row = data as unknown as { booker_id: string; location: { host_id: string } | null } | null;
  if (!row || (row.booker_id !== userId && row.location?.host_id !== userId)) {
    throw new ValidationError("Pick one of your own bookings.");
  }
}

export async function listMyTickets(userId: string, query: ListMyTicketsQuery): Promise<{ data: SupportTicket[]; total: number }> {
  let q = adminClient.from("support_tickets").select(TICKET_COLUMNS, { count: "exact" }).eq("user_id", userId);
  if (query.status === "open") q = q.in("status", ["open", "waiting"]);
  if (query.status === "resolved") q = q.eq("status", "resolved");
  const from = (query.page - 1) * query.pageSize;
  const { data, error, count } = await q.order("last_message_at", { ascending: false }).range(from, from + query.pageSize - 1);
  if (error) throw error;
  const rows = (data ?? []) as TicketRow[];
  const [bookings, unread] = await Promise.all([bookingsFor(rows.flatMap((r) => (r.booking_id ? [r.booking_id] : []))), customerUnread(rows)]);
  return {
    data: rows.map((r) => toTicket(r, r.booking_id ? bookings.get(r.booking_id) ?? null : null, unread.get(r.id) ?? 0)),
    total: count ?? rows.length,
  };
}

/** How many support replies the person hasn't read, across all their chats (for a badge). */
export async function myUnreadCount(userId: string): Promise<number> {
  const { data, error } = await adminClient
    .from("support_tickets")
    .select(TICKET_COLUMNS)
    .eq("user_id", userId)
    .not("last_team_message_at", "is", null)
    .order("last_message_at", { ascending: false })
    .limit(50);
  if (error) throw error;
  const unread = await customerUnread((data ?? []) as TicketRow[]);
  return Array.from(unread.values()).reduce((a, b) => a + b, 0);
}

export async function getMyTicket(userId: string, ticketId: string): Promise<{ ticket: SupportTicket; messages: SupportMessage[] }> {
  const row = await ownTicket(userId, ticketId);
  const [{ data, error }, bookings, unread] = await Promise.all([
    adminClient.from("support_messages").select(MESSAGE_COLUMNS).eq("ticket_id", ticketId).eq("is_internal", false).order("created_at"),
    bookingsFor(row.booking_id ? [row.booking_id] : []),
    customerUnread([row]),
  ]);
  if (error) throw error;
  return {
    ticket: toTicket(row, row.booking_id ? bookings.get(row.booking_id) ?? null : null, unread.get(row.id) ?? 0),
    messages: await toMessages((data ?? []) as MessageRow[], false),
  };
}

export async function createTicket(
  userId: string,
  input: CreateTicketInput,
  source: "ios" | "android" | "web"
): Promise<{ ticket: SupportTicket; messages: SupportMessage[]; created: boolean }> {
  const settings = await getSupportSettings();
  if (!settings.chat_enabled) {
    throw new ServiceUnavailableError(`Chat is paused right now. Please email us at ${settings.support_email}.`);
  }

  // A retried send (same client id) returns the chat it already started.
  if (input.client_message_id) {
    const { data: existing } = await adminClient
      .from("support_messages")
      .select("ticket_id, support_tickets!inner(user_id)")
      .eq("client_message_id", input.client_message_id)
      .eq("support_tickets.user_id", userId)
      .eq("author", "customer")
      .limit(1)
      .maybeSingle();
    if (existing) {
      return { ...(await getMyTicket(userId, (existing as { ticket_id: string }).ticket_id)), created: false };
    }
  }

  const { data: topic, error: topicError } = await adminClient
    .from("support_topics")
    .select("id, title, audience, booking, priority, is_active")
    .eq("id", input.topic_id)
    .maybeSingle();
  if (topicError) throw topicError;
  if (!topic || !topic.is_active) throw new ValidationError("Pick a reason from the list.");
  if (topic.audience !== "all" && topic.audience !== input.audience) throw new ValidationError("Pick a reason from the list.");
  if (topic.booking === "required" && !input.booking_id) throw new ValidationError("Pick the booking this is about.");
  if (input.booking_id) await assertBookingBelongs(userId, input.booking_id);

  const [{ count: openCount }, { count: todayCount }] = await Promise.all([
    adminClient.from("support_tickets").select("id", { count: "exact", head: true }).eq("user_id", userId).in("status", ["open", "waiting"]),
    adminClient
      .from("support_tickets")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId)
      .gte("created_at", new Date(Date.now() - 24 * 3600 * 1000).toISOString()),
  ]);
  if ((openCount ?? 0) >= MAX_OPEN_TICKETS) {
    throw new ConflictError("You already have several open chats. Please continue in one of them.");
  }
  if ((todayCount ?? 0) >= MAX_TICKETS_PER_DAY) {
    throw new ConflictError("You've started a lot of chats today. Please continue in one of them.");
  }

  const attachments = checkAttachments(userId, input.attachments);
  const preview = previewOf(input.body, attachments.length);
  const now = new Date().toISOString();
  const { data: ticket, error } = await adminClient
    .from("support_tickets")
    .insert({
      user_id: userId,
      audience: input.audience,
      topic_id: topic.id,
      topic_title: topic.title,
      booking_id: input.booking_id ?? null,
      subject: previewOf(input.body, attachments.length, 100),
      priority: topic.priority,
      source,
      last_message_at: now,
      last_message_preview: preview,
      last_customer_message_at: now,
      customer_last_read_at: now,
    })
    .select("id, ref")
    .single();
  if (error) throw error;
  const t = ticket as { id: string; ref: string };

  const { error: msgError } = await adminClient.from("support_messages").insert({
    ticket_id: t.id,
    author: "customer",
    sender_id: userId,
    body: input.body,
    attachments,
    client_message_id: input.client_message_id ?? null,
    created_at: now,
  });
  if (msgError) throw msgError;

  // The automatic first reply: they know it arrived, their chat number and when to expect an answer.
  const auto = autoReplyText(settings.auto_reply, t.ref, settings.hours_text);
  const autoAt = new Date(Date.parse(now) + 1).toISOString();
  await adminClient.from("support_messages").insert({ ticket_id: t.id, author: "system", body: auto, created_at: autoAt });
  await adminClient.from("support_tickets").update({ customer_last_read_at: autoAt }).eq("id", t.id);

  return { ...(await getMyTicket(userId, t.id)), created: true };
}

export async function sendCustomerMessage(userId: string, ticketId: string, input: SendMessageInput): Promise<SupportMessage> {
  const ticket = await ownTicket(userId, ticketId);
  const settings = await getSupportSettings();
  if (!settings.chat_enabled) {
    throw new ServiceUnavailableError(`Chat is paused right now. Please email us at ${settings.support_email}.`);
  }
  const attachments = checkAttachments(userId, input.attachments);
  const { data, error } = await adminClient
    .from("support_messages")
    .insert({
      ticket_id: ticket.id,
      author: "customer",
      sender_id: userId,
      body: input.body,
      attachments,
      client_message_id: input.client_message_id ?? null,
    })
    .select(MESSAGE_COLUMNS)
    .single();
  if (error) {
    if (error.code === UNIQUE_VIOLATION && input.client_message_id) {
      const { data: again } = await adminClient
        .from("support_messages")
        .select(MESSAGE_COLUMNS)
        .eq("ticket_id", ticket.id)
        .eq("client_message_id", input.client_message_id)
        .single();
      return (await toMessages([again as MessageRow], false))[0]!;
    }
    throw error;
  }
  const row = data as MessageRow;
  // Writing again reopens a resolved chat.
  await adminClient
    .from("support_tickets")
    .update({
      status: "open",
      resolved_at: null,
      last_message_at: row.created_at,
      last_message_preview: previewOf(row.body, attachments.length),
      last_customer_message_at: row.created_at,
      customer_last_read_at: row.created_at,
      updated_at: new Date().toISOString(),
    })
    .eq("id", ticket.id);
  return (await toMessages([row], false))[0]!;
}

export async function markReadByCustomer(userId: string, ticketId: string): Promise<void> {
  await ownTicket(userId, ticketId);
  const { error } = await adminClient.from("support_tickets").update({ customer_last_read_at: new Date().toISOString() }).eq("id", ticketId);
  if (error) throw error;
}

/** "My problem is solved." Writing again reopens it. */
export async function resolveByCustomer(userId: string, ticketId: string): Promise<SupportTicket> {
  const row = await ownTicket(userId, ticketId);
  if (row.status !== "resolved") {
    const now = new Date().toISOString();
    await adminClient.from("support_tickets").update({ status: "resolved", resolved_at: now, updated_at: now }).eq("id", ticketId);
    await adminClient.from("support_messages").insert({ ticket_id: ticketId, author: "system", body: "You marked this chat as solved. Write again any time to reopen it." });
  }
  return (await getMyTicket(userId, ticketId)).ticket;
}

// -- Tickets: the team -------------------------------------------------------------------------------

export interface TeamTicket extends SupportTicket {
  user_id: string;
  priority: Priority;
  assigned_to: { id: string; name: string } | null;
  source: string;
  customer: { id: string; name: string; email: string | null; phone: string | null } | null;
  /** The customer wrote after the team last opened it. */
  needs_reply: boolean;
  last_customer_message_at: string | null;
  last_team_message_at: string | null;
  updated_at: string;
}

async function customersFor(ids: string[]): Promise<Map<string, { id: string; name: string; email: string | null; phone: string | null }>> {
  const out = new Map<string, { id: string; name: string; email: string | null; phone: string | null }>();
  const unique = Array.from(new Set(ids));
  if (unique.length === 0) return out;
  // The email lives on the sign-in record, not the profile: the chat page fills it in.
  const { data } = await adminClient.from("profiles").select("id, first_name, last_name, phone").in("id", unique);
  for (const p of (data ?? []) as { id: string; first_name: string | null; last_name: string | null; phone: string | null; email?: string | null }[]) {
    out.set(p.id, {
      id: p.id,
      name: [p.first_name, p.last_name].filter((s) => s && s.trim()).join(" ") || "Customer",
      email: p.email ?? null,
      phone: p.phone ?? null,
    });
  }
  return out;
}

async function toTeamTickets(rows: TicketRow[]): Promise<TeamTicket[]> {
  const [bookings, customers, assignees] = await Promise.all([
    bookingsFor(rows.flatMap((r) => (r.booking_id ? [r.booking_id] : []))),
    customersFor(rows.map((r) => r.user_id)),
    teamNames(rows.flatMap((r) => (r.assigned_to ? [r.assigned_to] : []))),
  ]);
  return rows.map((r) => ({
    ...toTicket(r, r.booking_id ? bookings.get(r.booking_id) ?? null : null, 0),
    user_id: r.user_id,
    priority: r.priority,
    assigned_to: r.assigned_to ? { id: r.assigned_to, name: assignees.get(r.assigned_to) ?? "Team member" } : null,
    source: r.source,
    customer: customers.get(r.user_id) ?? null,
    needs_reply: Boolean(r.last_customer_message_at && (!r.team_last_read_at || r.last_customer_message_at > r.team_last_read_at)),
    last_customer_message_at: r.last_customer_message_at,
    last_team_message_at: r.last_team_message_at,
    updated_at: r.updated_at,
  }));
}

/** Escape a value for a PostgREST `or` filter. */
function orValue(v: string): string {
  return `"${v.replace(/["\\]/g, "")}"`;
}

export async function adminListTickets(callerId: string, query: AdminTicketsQuery): Promise<{ data: TeamTicket[]; total: number }> {
  let q = adminClient.from("support_tickets").select(TICKET_COLUMNS, { count: "exact" });
  if (query.status === "active") q = q.in("status", ["open", "waiting"]);
  else if (query.status) q = q.eq("status", query.status);
  if (query.priority) q = q.eq("priority", query.priority);
  if (query.assigned === "me") q = q.eq("assigned_to", callerId);
  else if (query.assigned === "none") q = q.is("assigned_to", null);
  else if (query.assigned) q = q.eq("assigned_to", query.assigned);
  if (query.topic_id) q = q.eq("topic_id", query.topic_id);
  if (query.user_id) q = q.eq("user_id", query.user_id);
  if (query.booking_id) q = q.eq("booking_id", query.booking_id);
  if (query.search) {
    const s = query.search.trim();
    if (/^sup-?\d+$/i.test(s)) {
      q = q.eq("ref", `SUP-${s.replace(/^sup-?/i, "")}`);
    } else {
      const like = `%${s.replace(/[%_,()"\\]/g, " ").trim()}%`;
      const { data: people } = await adminClient
        .from("profiles")
        .select("id")
        .or(`first_name.ilike.${orValue(like)},last_name.ilike.${orValue(like)},phone.ilike.${orValue(like)}`)
        .limit(50);
      const ids = ((people ?? []) as { id: string }[]).map((p) => p.id);
      q = ids.length
        ? q.or(`subject.ilike.${orValue(like)},user_id.in.(${ids.join(",")})`)
        : q.ilike("subject", like);
    }
  }
  const from = (query.page - 1) * query.pageSize;
  // Urgent first among active chats, then the most recent activity.
  const { data, error, count } = await q
    .order("priority", { ascending: false })
    .order("last_message_at", { ascending: false })
    .range(from, from + query.pageSize - 1);
  if (error) throw error;
  return { data: await toTeamTickets((data ?? []) as TicketRow[]), total: count ?? 0 };
}

/** Counts for the inbox tabs and the sidebar badge. */
export async function adminSupportSummary(callerId: string): Promise<{
  open: number;
  waiting: number;
  resolved: number;
  urgent: number;
  unassigned: number;
  mine: number;
  needs_reply: number;
}> {
  const head = () => adminClient.from("support_tickets").select("id", { count: "exact", head: true });
  const [open, waiting, resolved, urgent, unassigned, mine, active] = await Promise.all([
    head().eq("status", "open"),
    head().eq("status", "waiting"),
    head().eq("status", "resolved"),
    head().in("status", ["open", "waiting"]).eq("priority", "urgent"),
    head().in("status", ["open", "waiting"]).is("assigned_to", null),
    head().in("status", ["open", "waiting"]).eq("assigned_to", callerId),
    adminClient.from("support_tickets").select("last_customer_message_at, team_last_read_at").eq("status", "open").limit(1000),
  ]);
  for (const r of [open, waiting, resolved, urgent, unassigned, mine, active]) if (r.error) throw r.error;
  const needsReply = ((active.data ?? []) as { last_customer_message_at: string | null; team_last_read_at: string | null }[]).filter(
    (t) => t.last_customer_message_at && (!t.team_last_read_at || t.last_customer_message_at > t.team_last_read_at)
  ).length;
  return {
    open: open.count ?? 0,
    waiting: waiting.count ?? 0,
    resolved: resolved.count ?? 0,
    urgent: urgent.count ?? 0,
    unassigned: unassigned.count ?? 0,
    mine: mine.count ?? 0,
    needs_reply: needsReply,
  };
}

async function teamTicketRow(ticketId: string): Promise<TicketRow> {
  const { data, error } = await adminClient.from("support_tickets").select(TICKET_COLUMNS).eq("id", ticketId).maybeSingle();
  if (error) throw error;
  if (!data) throw new NotFoundError("Support chat not found.");
  return data as TicketRow;
}

export interface CustomerContext {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  member_since: string | null;
  roles: string[];
  bookings: { id: string; ref: string; status: string; place: string; when: string; total_minor_units: number; currency: string; as: "booker" | "host" }[];
  listings: { id: string; title: string; status: string }[];
  other_tickets: { id: string; ref: string; topic_title: string; status: string; created_at: string }[];
}

async function customerContext(userId: string, ticketId: string): Promise<CustomerContext> {
  const [{ data: profile }, { data: auth }, { data: roles }, { data: asBooker }, { data: listings }, { data: tickets }] = await Promise.all([
    adminClient.from("profiles").select("id, first_name, last_name, phone, created_at").eq("id", userId).maybeSingle(),
    adminClient.auth.admin.getUserById(userId),
    adminClient.from("user_roles").select("role").eq("user_id", userId),
    adminClient
      .from("bookings")
      .select("id, status, start_at, end_at, booking_code, total_amount_minor_units, currency, location:locations(title, timezone)")
      .eq("booker_id", userId)
      .order("start_at", { ascending: false })
      .limit(10),
    adminClient.from("locations").select("id, title, status").eq("host_id", userId).order("created_at", { ascending: false }).limit(10),
    adminClient
      .from("support_tickets")
      .select("id, ref, topic_title, status, created_at")
      .eq("user_id", userId)
      .neq("id", ticketId)
      .order("created_at", { ascending: false })
      .limit(10),
  ]);
  const p = profile as { first_name: string | null; last_name: string | null; phone: string | null; created_at: string } | null;
  type B = { id: string; status: string; start_at: string; end_at: string; booking_code: string | null; total_amount_minor_units: number; currency: string; location: { title: string; timezone: string | null } | null };
  const bookingRows = ((asBooker ?? []) as unknown as B[]).map((b) => ({
    id: b.id,
    ref: b.booking_code ?? b.id.slice(0, 8).toUpperCase(),
    status: b.status,
    place: b.location?.title ?? "",
    when: shortWhen(b.start_at, b.end_at, b.location?.timezone ?? "Asia/Kolkata"),
    total_minor_units: b.total_amount_minor_units ?? 0,
    currency: b.currency ?? "INR",
    as: "booker" as "booker" | "host",
  }));
  const listingRows = (listings ?? []) as { id: string; title: string; status: string }[];
  if (listingRows.length) {
    const { data: hosted } = await adminClient
      .from("bookings")
      .select("id, status, start_at, end_at, booking_code, total_amount_minor_units, currency, location:locations!inner(title, timezone, host_id)")
      .eq("location.host_id", userId)
      .order("start_at", { ascending: false })
      .limit(10);
    for (const b of (hosted ?? []) as unknown as B[]) {
      bookingRows.push({
        id: b.id,
        ref: b.booking_code ?? b.id.slice(0, 8).toUpperCase(),
        status: b.status,
        place: b.location?.title ?? "",
        when: shortWhen(b.start_at, b.end_at, b.location?.timezone ?? "Asia/Kolkata"),
        total_minor_units: b.total_amount_minor_units ?? 0,
        currency: b.currency ?? "INR",
        as: "host",
      });
    }
  }
  return {
    id: userId,
    name: [p?.first_name, p?.last_name].filter((s) => s && s.trim()).join(" ") || auth?.user?.email?.split("@")[0] || "Customer",
    email: auth?.user?.email ?? null,
    phone: p?.phone ?? auth?.user?.phone ?? null,
    member_since: p?.created_at ?? null,
    roles: ((roles ?? []) as { role: string }[]).map((r) => r.role),
    bookings: bookingRows,
    listings: listingRows,
    other_tickets: (tickets ?? []) as CustomerContext["other_tickets"],
  };
}

export async function adminGetTicket(ticketId: string): Promise<{ ticket: TeamTicket; messages: TeamSupportMessage[]; customer: CustomerContext }> {
  const row = await teamTicketRow(ticketId);
  const [[ticket], { data, error }, customer] = await Promise.all([
    toTeamTickets([row]),
    adminClient.from("support_messages").select(MESSAGE_COLUMNS).eq("ticket_id", ticketId).order("created_at"),
    customerContext(row.user_id, ticketId),
  ]);
  if (error) throw error;
  if (ticket!.customer) {
    ticket!.customer.email = customer.email;
    ticket!.customer.phone = customer.phone;
  }
  return { ticket: ticket!, messages: await toMessages((data ?? []) as MessageRow[], true), customer };
}

export async function adminMarkRead(ticketId: string): Promise<void> {
  await teamTicketRow(ticketId);
  const { error } = await adminClient.from("support_tickets").update({ team_last_read_at: new Date().toISOString() }).eq("id", ticketId);
  if (error) throw error;
}

export async function adminSendMessage(actorId: string, ticketId: string, input: TeamMessageInput): Promise<TeamSupportMessage> {
  const ticket = await teamTicketRow(ticketId);
  const attachments = checkAttachments(actorId, input.attachments);
  const { data, error } = await adminClient
    .from("support_messages")
    .insert({
      ticket_id: ticket.id,
      author: "team",
      sender_id: actorId,
      body: input.body,
      attachments,
      is_internal: input.internal,
      client_message_id: input.client_message_id ?? null,
    })
    .select(MESSAGE_COLUMNS)
    .single();
  if (error) {
    if (error.code === UNIQUE_VIOLATION) throw new ConflictError("That message was already sent.");
    throw error;
  }
  const row = data as MessageRow;
  const now = new Date().toISOString();
  const patch: Record<string, unknown> = { team_last_read_at: now, updated_at: now };
  if (!ticket.assigned_to) patch.assigned_to = actorId; // whoever answers first owns it
  if (!input.internal) {
    // A reply waits on the customer unless the team chose otherwise ("Reply and resolve").
    const status = input.status ?? "waiting";
    Object.assign(patch, {
      status,
      resolved_at: status === "resolved" ? now : null,
      last_message_at: row.created_at,
      last_message_preview: previewOf(row.body, attachments.length),
      last_team_message_at: row.created_at,
    });
  } else if (input.status) {
    Object.assign(patch, { status: input.status, resolved_at: input.status === "resolved" ? now : null });
  }
  await adminClient.from("support_tickets").update(patch).eq("id", ticket.id);
  if (!input.internal) {
    await notifySupportReply({ userId: ticket.user_id, ticketId: ticket.id, ref: ticket.ref, topicTitle: ticket.topic_title, messageId: row.id, body: row.body });
  }
  return (await toMessages([row], true))[0]!;
}

export async function adminUpdateTicket(ticketId: string, input: UpdateTicketInput): Promise<TeamTicket> {
  const ticket = await teamTicketRow(ticketId);
  if (input.assigned_to) {
    const { data: member } = await adminClient.from("admin_team_members").select("user_id").eq("user_id", input.assigned_to).maybeSingle();
    if (!member) throw new ValidationError("Assign the chat to someone on the team.");
  }
  const now = new Date().toISOString();
  const patch: Record<string, unknown> = { updated_at: now };
  if (input.priority) patch.priority = input.priority;
  if (input.assigned_to !== undefined) patch.assigned_to = input.assigned_to;
  if (input.status && input.status !== ticket.status) {
    patch.status = input.status;
    patch.resolved_at = input.status === "resolved" ? now : null;
  }
  const { data, error } = await adminClient.from("support_tickets").update(patch).eq("id", ticketId).select(TICKET_COLUMNS).single();
  if (error) throw error;
  return (await toTeamTickets([data as TicketRow]))[0]!;
}

/** Team members who can be assigned a chat. */
export async function supportAssignees(): Promise<{ id: string; name: string; team_role: string }[]> {
  const { data, error } = await adminClient.from("admin_team_members").select("user_id, team_role").in("team_role", ["super_admin", "support"]);
  if (error) throw error;
  const rows = (data ?? []) as { user_id: string; team_role: string }[];
  const names = await customersFor(rows.map((r) => r.user_id));
  return rows.map((r) => ({ id: r.user_id, name: names.get(r.user_id)?.name ?? "Team member", team_role: r.team_role }));
}
