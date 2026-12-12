import { Request, Response, Router } from "express";
import { ValidationError } from "../../errors/AppError";
import { clientInfo } from "../../lib/clientInfo";
import { requireAuth } from "../../middleware/auth";
import { optionalAuth } from "../../middleware/optionalAuth";
import { messageSendLimiter } from "../../middleware/rateLimit";
import { validate } from "../../middleware/validate";
import { created, ok } from "../../utils/respond";
import { requirePermission as can } from "../admin/permissions";
import {
  adminCreateArticle,
  adminCreateCategory,
  adminDeleteArticle,
  adminDeleteCategory,
  adminListArticles,
  adminListCategories,
  adminUpdateArticle,
  adminUpdateCategory,
  getHelpArticle,
  helpHome,
  listHelpArticles,
  voteOnArticle,
} from "./help.service";
import {
  AdminTicketsQuery,
  adminTicketsQuerySchema,
  ArticleFeedbackInput,
  articleFeedbackSchema,
  ArticleInput,
  articleInputSchema,
  articleSlugParamSchema,
  ArticleUpdate,
  articleUpdateSchema,
  AttachmentUploadInput,
  attachmentUploadSchema,
  CategoryInput,
  categoryInputSchema,
  CategoryUpdate,
  categoryUpdateSchema,
  CreateTicketInput,
  createTicketSchema,
  HelpArticlesQuery,
  helpArticlesQuerySchema,
  HelpAudienceQuery,
  helpAudienceQuerySchema,
  IdParam,
  idParamSchema,
  ListMyTicketsQuery,
  listMyTicketsQuerySchema,
  SavedReplyInput,
  savedReplyInputSchema,
  savedReplyUpdateSchema,
  SendMessageInput,
  sendMessageSchema,
  SupportSettingsInput,
  supportSettingsSchema,
  TeamMessageInput,
  teamMessageSchema,
  TopicInput,
  topicInputSchema,
  TopicUpdate,
  topicUpdateSchema,
  UpdateTicketInput,
  updateTicketSchema,
} from "./support.schema";
import {
  adminCreateTopic,
  adminDeleteTopic,
  adminGetTicket,
  adminListTickets,
  adminListTopics,
  adminMarkRead,
  adminSendMessage,
  adminSupportSummary,
  adminUpdateTicket,
  adminUpdateTopic,
  authorizeAttachmentUpload,
  createSavedReply,
  createTicket,
  deleteSavedReply,
  getMyTicket,
  getSupportSettings,
  listMyTickets,
  listSavedReplies,
  markReadByCustomer,
  myUnreadCount,
  resolveByCustomer,
  sendCustomerMessage,
  supportAssignees,
  supportConfig,
  updateSavedReply,
  updateSupportSettings,
} from "./support.service";

function sourceOf(req: Request): "ios" | "android" | "web" {
  const platform = clientInfo(req).platform;
  return platform === "ios" || platform === "android" ? platform : "web";
}

// ---------------------------------------------------------------------------------------------------
// Help centre (FAQs): open to everyone, signed in or not.
// ---------------------------------------------------------------------------------------------------

export const supportRouter = Router();

supportRouter.get("/help", validate({ query: helpAudienceQuerySchema }), async (req: Request, res: Response) => {
  const { audience } = req.valid!.query as HelpAudienceQuery;
  ok(res, await helpHome(audience));
});

supportRouter.get("/help/articles", validate({ query: helpArticlesQuerySchema }), async (req: Request, res: Response) => {
  ok(res, await listHelpArticles(req.valid!.query as HelpArticlesQuery));
});

supportRouter.get("/help/articles/:slug", validate({ params: articleSlugParamSchema }), async (req: Request, res: Response) => {
  ok(res, await getHelpArticle((req.valid!.params as { slug: string }).slug));
});

supportRouter.post(
  "/help/articles/:id/feedback",
  optionalAuth,
  validate({ params: idParamSchema, body: articleFeedbackSchema }),
  async (req: Request, res: Response) => {
    const { id } = req.valid!.params as IdParam;
    const body = req.valid!.body as ArticleFeedbackInput;
    const voter = req.user ? `user:${req.user.id}` : body.voter_id ? `anon:${body.voter_id}` : null;
    if (!voter) throw new ValidationError("Missing voter_id.");
    await voteOnArticle(id, voter, body.helpful);
    ok(res, { recorded: true });
  }
);

// ---------------------------------------------------------------------------------------------------
// Chats with the support team: signed-in people, their own chats only.
// ---------------------------------------------------------------------------------------------------

supportRouter.get("/support/config", requireAuth, validate({ query: helpAudienceQuerySchema }), async (req: Request, res: Response) => {
  const { audience } = req.valid!.query as HelpAudienceQuery;
  ok(res, await supportConfig(audience));
});

supportRouter.get("/support/unread", requireAuth, async (req: Request, res: Response) => {
  ok(res, { unread: await myUnreadCount(req.user!.id) });
});

supportRouter.get("/support/tickets", requireAuth, validate({ query: listMyTicketsQuerySchema }), async (req: Request, res: Response) => {
  const query = req.valid!.query as ListMyTicketsQuery;
  const { data, total } = await listMyTickets(req.user!.id, query);
  ok(res, data, 200, { page: query.page, pageSize: query.pageSize, total });
});

supportRouter.post(
  "/support/tickets",
  requireAuth,
  messageSendLimiter,
  validate({ body: createTicketSchema }),
  async (req: Request, res: Response) => {
    const result = await createTicket(req.user!.id, req.valid!.body as CreateTicketInput, sourceOf(req));
    const payload = { ticket: result.ticket, messages: result.messages };
    if (result.created) created(res, payload);
    else ok(res, payload);
  }
);

supportRouter.get("/support/tickets/:id", requireAuth, validate({ params: idParamSchema }), async (req: Request, res: Response) => {
  ok(res, await getMyTicket(req.user!.id, (req.valid!.params as IdParam).id));
});

supportRouter.post(
  "/support/tickets/:id/messages",
  requireAuth,
  messageSendLimiter,
  validate({ params: idParamSchema, body: sendMessageSchema }),
  async (req: Request, res: Response) => {
    const message = await sendCustomerMessage(req.user!.id, (req.valid!.params as IdParam).id, req.valid!.body as SendMessageInput);
    created(res, message);
  }
);

supportRouter.post("/support/tickets/:id/read", requireAuth, validate({ params: idParamSchema }), async (req: Request, res: Response) => {
  await markReadByCustomer(req.user!.id, (req.valid!.params as IdParam).id);
  ok(res, { read: true });
});

supportRouter.post("/support/tickets/:id/resolve", requireAuth, validate({ params: idParamSchema }), async (req: Request, res: Response) => {
  ok(res, await resolveByCustomer(req.user!.id, (req.valid!.params as IdParam).id));
});

supportRouter.post(
  "/support/attachments",
  requireAuth,
  messageSendLimiter,
  validate({ body: attachmentUploadSchema }),
  async (req: Request, res: Response) => {
    created(res, await authorizeAttachmentUpload(req.user!.id, req.valid!.body as AttachmentUploadInput));
  }
);

// ---------------------------------------------------------------------------------------------------
// Admin side. Mounted inside the admin router (already admin-gated); every route needs support.manage.
// ---------------------------------------------------------------------------------------------------

export const adminSupportRouter = Router();
const manage = can("support.manage");

adminSupportRouter.get("/support/summary", manage, async (req: Request, res: Response) => {
  ok(res, await adminSupportSummary(req.user!.id));
});

adminSupportRouter.get("/support/tickets", manage, validate({ query: adminTicketsQuerySchema }), async (req: Request, res: Response) => {
  const query = req.valid!.query as AdminTicketsQuery;
  const { data, total } = await adminListTickets(req.user!.id, query);
  ok(res, data, 200, { page: query.page, pageSize: query.pageSize, total });
});

adminSupportRouter.get("/support/tickets/:id", manage, validate({ params: idParamSchema }), async (req: Request, res: Response) => {
  ok(res, await adminGetTicket((req.valid!.params as IdParam).id));
});

adminSupportRouter.post(
  "/support/tickets/:id/messages",
  manage,
  validate({ params: idParamSchema, body: teamMessageSchema }),
  async (req: Request, res: Response) => {
    created(res, await adminSendMessage(req.user!.id, (req.valid!.params as IdParam).id, req.valid!.body as TeamMessageInput));
  }
);

adminSupportRouter.post("/support/tickets/:id/read", manage, validate({ params: idParamSchema }), async (req: Request, res: Response) => {
  await adminMarkRead((req.valid!.params as IdParam).id);
  ok(res, { read: true });
});

adminSupportRouter.patch(
  "/support/tickets/:id",
  manage,
  validate({ params: idParamSchema, body: updateTicketSchema }),
  async (req: Request, res: Response) => {
    ok(res, await adminUpdateTicket((req.valid!.params as IdParam).id, req.valid!.body as UpdateTicketInput));
  }
);

adminSupportRouter.get("/support/assignees", manage, async (_req: Request, res: Response) => {
  ok(res, await supportAssignees());
});

adminSupportRouter.post("/support/attachments", manage, validate({ body: attachmentUploadSchema }), async (req: Request, res: Response) => {
  created(res, await authorizeAttachmentUpload(req.user!.id, req.valid!.body as AttachmentUploadInput));
});

// FAQ categories
adminSupportRouter.get("/support/categories", manage, async (_req: Request, res: Response) => {
  ok(res, await adminListCategories());
});
adminSupportRouter.post("/support/categories", manage, validate({ body: categoryInputSchema }), async (req: Request, res: Response) => {
  created(res, await adminCreateCategory(req.valid!.body as CategoryInput));
});
adminSupportRouter.patch(
  "/support/categories/:id",
  manage,
  validate({ params: idParamSchema, body: categoryUpdateSchema }),
  async (req: Request, res: Response) => {
    ok(res, await adminUpdateCategory((req.valid!.params as IdParam).id, req.valid!.body as CategoryUpdate));
  }
);
adminSupportRouter.delete("/support/categories/:id", manage, validate({ params: idParamSchema }), async (req: Request, res: Response) => {
  const { id } = req.valid!.params as IdParam;
  await adminDeleteCategory(id);
  ok(res, { id, deleted: true });
});

// FAQ articles
adminSupportRouter.get("/support/articles", manage, async (req: Request, res: Response) => {
  const categoryId = typeof req.query.category_id === "string" && /^[0-9a-f-]{36}$/i.test(req.query.category_id) ? req.query.category_id : undefined;
  ok(res, await adminListArticles(categoryId));
});
adminSupportRouter.post("/support/articles", manage, validate({ body: articleInputSchema }), async (req: Request, res: Response) => {
  created(res, await adminCreateArticle(req.user!.id, req.valid!.body as ArticleInput));
});
adminSupportRouter.patch(
  "/support/articles/:id",
  manage,
  validate({ params: idParamSchema, body: articleUpdateSchema }),
  async (req: Request, res: Response) => {
    ok(res, await adminUpdateArticle(req.user!.id, (req.valid!.params as IdParam).id, req.valid!.body as ArticleUpdate));
  }
);
adminSupportRouter.delete("/support/articles/:id", manage, validate({ params: idParamSchema }), async (req: Request, res: Response) => {
  const { id } = req.valid!.params as IdParam;
  await adminDeleteArticle(id);
  ok(res, { id, deleted: true });
});

// Contact reasons
adminSupportRouter.get("/support/topics", manage, async (_req: Request, res: Response) => {
  ok(res, await adminListTopics());
});
adminSupportRouter.post("/support/topics", manage, validate({ body: topicInputSchema }), async (req: Request, res: Response) => {
  created(res, await adminCreateTopic(req.valid!.body as TopicInput));
});
adminSupportRouter.patch(
  "/support/topics/:id",
  manage,
  validate({ params: idParamSchema, body: topicUpdateSchema }),
  async (req: Request, res: Response) => {
    ok(res, await adminUpdateTopic((req.valid!.params as IdParam).id, req.valid!.body as TopicUpdate));
  }
);
adminSupportRouter.delete("/support/topics/:id", manage, validate({ params: idParamSchema }), async (req: Request, res: Response) => {
  const { id } = req.valid!.params as IdParam;
  await adminDeleteTopic(id);
  ok(res, { id, deleted: true });
});

// Saved replies
adminSupportRouter.get("/support/saved-replies", manage, async (_req: Request, res: Response) => {
  ok(res, await listSavedReplies());
});
adminSupportRouter.post("/support/saved-replies", manage, validate({ body: savedReplyInputSchema }), async (req: Request, res: Response) => {
  created(res, await createSavedReply(req.user!.id, req.valid!.body as SavedReplyInput));
});
adminSupportRouter.patch(
  "/support/saved-replies/:id",
  manage,
  validate({ params: idParamSchema, body: savedReplyUpdateSchema }),
  async (req: Request, res: Response) => {
    ok(res, await updateSavedReply((req.valid!.params as IdParam).id, req.valid!.body as Partial<SavedReplyInput>));
  }
);
adminSupportRouter.delete("/support/saved-replies/:id", manage, validate({ params: idParamSchema }), async (req: Request, res: Response) => {
  const { id } = req.valid!.params as IdParam;
  await deleteSavedReply(id);
  ok(res, { id, deleted: true });
});

// Hours, auto-reply, email, chat on/off
adminSupportRouter.get("/support/settings", manage, async (_req: Request, res: Response) => {
  ok(res, await getSupportSettings());
});
adminSupportRouter.patch("/support/settings", manage, validate({ body: supportSettingsSchema }), async (req: Request, res: Response) => {
  ok(res, await updateSupportSettings(req.user!.id, req.valid!.body as SupportSettingsInput));
});
