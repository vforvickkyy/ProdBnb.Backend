import { z } from "zod";

/** Help articles and support chats. See the migration 20261212100000_help_and_support.sql. */

export const AUDIENCES = ["all", "booker", "host"] as const;
export const TICKET_STATUSES = ["open", "waiting", "resolved"] as const;
export const PRIORITIES = ["normal", "urgent"] as const;
export const BOOKING_STEPS = ["none", "optional", "required"] as const;
export type Audience = (typeof AUDIENCES)[number];
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export type Priority = (typeof PRIORITIES)[number];

const uuid = z.guid();
const slug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lowercase letters, numbers and dashes.")
  .max(120);
const optionalText = (max: number) =>
  z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? null : v), z.string().trim().max(max).nullable().optional());
const icon = z.string().trim().min(1).max(40);

// -- Public: help ---------------------------------------------------------------------------------

/** Which side of the app is asking. Articles for `all` are always included. */
export const helpAudienceQuerySchema = z.object({ audience: z.enum(["booker", "host"]).optional() }).strict();
export type HelpAudienceQuery = z.infer<typeof helpAudienceQuerySchema>;

export const helpArticlesQuerySchema = z
  .object({
    audience: z.enum(["booker", "host"]).optional(),
    category: slug.optional(),
    search: z.string().trim().min(1).max(100).optional(),
    popular: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
  })
  .strict();
export type HelpArticlesQuery = z.infer<typeof helpArticlesQuerySchema>;

export const articleSlugParamSchema = z.object({ slug });
export const idParamSchema = z.object({ id: uuid });
export type IdParam = z.infer<typeof idParamSchema>;

export const articleFeedbackSchema = z
  .object({
    helpful: z.boolean(),
    /** For people who aren't signed in: an id the app or browser keeps (ignored when signed in). */
    voter_id: z.string().trim().min(8).max(80).optional(),
  })
  .strict();
export type ArticleFeedbackInput = z.infer<typeof articleFeedbackSchema>;

// -- The customer's chats -------------------------------------------------------------------------

export const attachmentInputSchema = z
  .object({
    /** From POST /v1/support/attachments. */
    key: z.string().trim().regex(/^support\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/, "Unknown attachment."),
    width: z.number().int().positive().max(20000).optional(),
    height: z.number().int().positive().max(20000).optional(),
  })
  .strict();
export type AttachmentInput = z.infer<typeof attachmentInputSchema>;

const messageBody = z.string().trim().max(4000);
const clientMessageId = z.string().trim().min(1).max(80).optional();

export const createTicketSchema = z
  .object({
    topic_id: uuid,
    booking_id: uuid.nullable().optional(),
    /** Which side of the app they're writing from. */
    audience: z.enum(["booker", "host"]).default("booker"),
    body: z.string().trim().min(1, "Tell us what happened.").max(4000),
    attachments: z.array(attachmentInputSchema).max(4).default([]),
    client_message_id: clientMessageId,
  })
  .strict();
export type CreateTicketInput = z.infer<typeof createTicketSchema>;

export const sendMessageSchema = z
  .object({
    body: messageBody.default(""),
    attachments: z.array(attachmentInputSchema).max(4).default([]),
    client_message_id: clientMessageId,
  })
  .strict()
  .refine((v) => v.body.length > 0 || v.attachments.length > 0, { message: "Write a message or add a photo." });
export type SendMessageInput = z.infer<typeof sendMessageSchema>;

export const attachmentUploadSchema = z
  .object({
    content_type: z.enum(["image/jpeg", "image/png", "image/heic", "image/webp"]),
    size_bytes: z.number().int().positive().max(10 * 1024 * 1024, "Photos can be up to 10 MB."),
  })
  .strict();
export type AttachmentUploadInput = z.infer<typeof attachmentUploadSchema>;

export const listMyTicketsQuerySchema = z
  .object({
    status: z.enum(["open", "resolved"]).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();
export type ListMyTicketsQuery = z.infer<typeof listMyTicketsQuerySchema>;

// -- The team --------------------------------------------------------------------------------------

export const adminTicketsQuerySchema = z
  .object({
    /** `active` = open + waiting. */
    status: z.enum([...TICKET_STATUSES, "active"]).optional(),
    priority: z.enum(PRIORITIES).optional(),
    /** `me` = assigned to the caller; `none` = nobody yet. */
    assigned: z.union([z.enum(["me", "none"]), uuid]).optional(),
    topic_id: uuid.optional(),
    user_id: uuid.optional(),
    booking_id: uuid.optional(),
    /** SUP-number, name, phone or words from the first message. */
    search: z.string().trim().min(1).max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(30),
  })
  .strict();
export type AdminTicketsQuery = z.infer<typeof adminTicketsQuerySchema>;

export const teamMessageSchema = z
  .object({
    body: messageBody.default(""),
    attachments: z.array(attachmentInputSchema).max(4).default([]),
    /** A note for the team only. */
    internal: z.boolean().default(false),
    /** Set the status in the same step ("Reply and mark resolved"). Defaults: a reply -> waiting. */
    status: z.enum(TICKET_STATUSES).optional(),
    client_message_id: clientMessageId,
  })
  .strict()
  .refine((v) => v.body.length > 0 || v.attachments.length > 0, { message: "Write a message or add a photo." });
export type TeamMessageInput = z.infer<typeof teamMessageSchema>;

export const updateTicketSchema = z
  .object({
    status: z.enum(TICKET_STATUSES).optional(),
    priority: z.enum(PRIORITIES).optional(),
    /** A team member's user id, or null for nobody. */
    assigned_to: uuid.nullable().optional(),
  })
  .strict()
  .refine((v) => v.status !== undefined || v.priority !== undefined || v.assigned_to !== undefined, { message: "Nothing to change." });
export type UpdateTicketInput = z.infer<typeof updateTicketSchema>;

/**
 * An edit schema from a create schema: every field optional and *without* its create-time default.
 * (zod 4 fills a default even inside an optional field, so a plain `.partial()` would reset, say,
 * is_published to true whenever an admin only renamed something.)
 */
function partialForUpdate<T extends z.ZodRawShape>(schema: z.ZodObject<T>) {
  const shape: Record<string, z.ZodType> = {};
  for (const [key, field] of Object.entries(schema.shape)) {
    const f = field as z.ZodType;
    shape[key] = (f instanceof z.ZodDefault ? (f.unwrap() as z.ZodType) : f).optional();
  }
  return z.object(shape).strict() as unknown as ReturnType<z.ZodObject<T>["partial"]>;
}

export const categoryInputSchema = z
  .object({
    slug,
    title: z.string().trim().min(1).max(80),
    description: optionalText(200),
    icon: icon.default("help"),
    audience: z.enum(AUDIENCES).default("all"),
    sort_order: z.number().int().min(0).max(100000).default(0),
    is_published: z.boolean().default(true),
  })
  .strict();
export const categoryUpdateSchema = partialForUpdate(categoryInputSchema);
export type CategoryInput = z.infer<typeof categoryInputSchema>;
export type CategoryUpdate = z.infer<typeof categoryUpdateSchema>;

export const articleInputSchema = z
  .object({
    category_id: uuid,
    slug,
    question: z.string().trim().min(1).max(200),
    answer: z.string().trim().min(1).max(6000),
    link_label: optionalText(60),
    link_url: optionalText(500),
    audience: z.enum(AUDIENCES).default("all"),
    is_popular: z.boolean().default(false),
    sort_order: z.number().int().min(0).max(100000).default(0),
    is_published: z.boolean().default(true),
  })
  .strict();
export const articleUpdateSchema = partialForUpdate(articleInputSchema);
export type ArticleInput = z.infer<typeof articleInputSchema>;
export type ArticleUpdate = z.infer<typeof articleUpdateSchema>;

export const topicInputSchema = z
  .object({
    slug,
    title: z.string().trim().min(1).max(80),
    description: optionalText(200),
    icon: icon.default("help"),
    audience: z.enum(AUDIENCES).default("all"),
    booking: z.enum(BOOKING_STEPS).default("none"),
    priority: z.enum(PRIORITIES).default("normal"),
    suggested_article_ids: z.array(uuid).max(5).default([]),
    sort_order: z.number().int().min(0).max(100000).default(0),
    is_active: z.boolean().default(true),
  })
  .strict();
export const topicUpdateSchema = partialForUpdate(topicInputSchema);
export type TopicInput = z.infer<typeof topicInputSchema>;
export type TopicUpdate = z.infer<typeof topicUpdateSchema>;

export const savedReplyInputSchema = z
  .object({ title: z.string().trim().min(1).max(80), body: z.string().trim().min(1).max(4000) })
  .strict();
export const savedReplyUpdateSchema = partialForUpdate(savedReplyInputSchema);
export type SavedReplyInput = z.infer<typeof savedReplyInputSchema>;

export const supportSettingsSchema = z
  .object({
    hours_text: z.string().trim().min(1).max(120).optional(),
    reply_time_text: z.string().trim().min(1).max(120).optional(),
    auto_reply: z.string().trim().min(1).max(1000).optional(),
    support_email: z.string().trim().email().max(200).optional(),
    chat_enabled: z.boolean().optional(),
  })
  .strict();
export type SupportSettingsInput = z.infer<typeof supportSettingsSchema>;
