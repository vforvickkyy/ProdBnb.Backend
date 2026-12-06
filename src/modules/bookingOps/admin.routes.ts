import { Request, Response, Router } from "express";
import { z } from "zod";
import { validate } from "../../middleware/validate";
import { ok } from "../../utils/respond";
import { writeAuditLog } from "../admin/audit.service";
import { requirePermission as can } from "../admin/permissions";
import { creditNotePdf, getCreditNote, sendCreditNote } from "../invoices/invoices.service";
import { getNumbering, updateNumbering } from "../numbering/numbering.service";
import { adminBookingOverview, adminCancelBooking } from "./adminBookings.service";
import { checkIn, passPdf } from "./pass.service";
import { bookingTimeline, cancelScheduled, personTimeline, sendBookingMessage, sendOptions, sendScheduledNow } from "./comms.service";

/**
 * Admin: what was sent about a booking (and to a person), the send menu, and the scheduled host
 * reminders. Mounted inside the admin router (auth + admin role already checked).
 */
export const adminBookingOpsRouter = Router();

export const idParam = z.object({ id: z.string().uuid() });
export const scheduledParam = z.object({ id: z.string().uuid(), messageId: z.string().uuid() });
export const sendBody = z
  .object({
    message: z.string().min(1).max(40),
    audience: z.enum(["booker", "host"]),
    channels: z.array(z.enum(["email", "sms", "push"])).min(1).max(3),
  })
  .strict();

adminBookingOpsRouter.get("/bookings/:id/timeline", can("bookings.view"), validate({ params: idParam }), async (req: Request, res: Response) => {
  const { id } = req.valid!.params as z.infer<typeof idParam>;
  ok(res, await bookingTimeline(id));
});

adminBookingOpsRouter.get("/bookings/:id/send-options", can("bookings.view"), validate({ params: idParam }), async (req: Request, res: Response) => {
  const { id } = req.valid!.params as z.infer<typeof idParam>;
  ok(res, await sendOptions(id));
});

adminBookingOpsRouter.post(
  "/bookings/:id/messages",
  can("bookings.manage"),
  validate({ params: idParam, body: sendBody }),
  async (req: Request, res: Response) => {
    const { id } = req.valid!.params as z.infer<typeof idParam>;
    const body = req.valid!.body as z.infer<typeof sendBody>;
    const result = await sendBookingMessage({ bookingId: id, ...body, channels: [...new Set(body.channels)], actorId: req.user!.id });
    if (result.sent.length) {
      await writeAuditLog(req.user!.id, "ADMIN_SENT_BOOKING_MESSAGE", "booking", id, null, { message: body.message, audience: body.audience, ...result });
    }
    ok(res, result);
  }
);

adminBookingOpsRouter.post(
  "/bookings/:id/scheduled/:messageId/send-now",
  can("bookings.manage"),
  validate({ params: scheduledParam }),
  async (req: Request, res: Response) => {
    const { id, messageId } = req.valid!.params as z.infer<typeof scheduledParam>;
    const result = await sendScheduledNow(id, messageId, req.user!.id);
    if (result === "sent") {
      await writeAuditLog(req.user!.id, "ADMIN_SENT_BOOKING_MESSAGE", "booking", id, null, { message: "request_reminder", audience: "host", scheduled_id: messageId, early: true });
    }
    ok(res, { result });
  }
);

adminBookingOpsRouter.post(
  "/bookings/:id/scheduled/:messageId/cancel",
  can("bookings.manage"),
  validate({ params: scheduledParam }),
  async (req: Request, res: Response) => {
    const { id, messageId } = req.valid!.params as z.infer<typeof scheduledParam>;
    await cancelScheduled(id, messageId, req.user!.id);
    await writeAuditLog(req.user!.id, "ADMIN_CANCELLED_SCHEDULED_MESSAGE", "booking", id, null, { scheduled_id: messageId });
    ok(res, { result: "cancelled" });
  }
);

adminBookingOpsRouter.get("/users/:id/timeline", can("users.view"), validate({ params: idParam }), async (req: Request, res: Response) => {
  const { id } = req.valid!.params as z.infer<typeof idParam>;
  ok(res, await personTimeline(id));
});

// -- Booking page -----------------------------------------------------------------------------------

adminBookingOpsRouter.get("/bookings/:id/overview", can("bookings.view"), validate({ params: idParam }), async (req: Request, res: Response) => {
  const { id } = req.valid!.params as z.infer<typeof idParam>;
  ok(res, await adminBookingOverview(id, req.user!.id));
});

adminBookingOpsRouter.get("/bookings/:id/pass.pdf", can("bookings.view"), validate({ params: idParam }), async (req: Request, res: Response) => {
  const { id } = req.valid!.params as z.infer<typeof idParam>;
  const out = await passPdf(id, { id: req.user!.id, isAdmin: true });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${out.filename}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.status(200).end(Buffer.from(out.pdf));
});

export const cancelBody = z
  .object({
    reason: z.string().trim().min(3).max(500),
    refund: z.enum(["none", "full", "partial"]),
    refund_amount_minor_units: z.number().int().positive().optional(),
    notify: z.object({ booker: z.boolean(), host: z.boolean() }).strict(),
  })
  .strict();

adminBookingOpsRouter.post(
  "/bookings/:id/cancellation",
  can("bookings.manage"),
  validate({ params: idParam, body: cancelBody }),
  async (req: Request, res: Response) => {
    const { id } = req.valid!.params as z.infer<typeof idParam>;
    const body = req.valid!.body as z.infer<typeof cancelBody>;
    const result = await adminCancelBooking(req.supabase!, req.user!.id, id, body);
    await writeAuditLog(req.user!.id, "ADMIN_CANCELLED_BOOKING", "booking", id, body.reason, {
      refund: body.refund,
      refund_amount_minor_units: body.refund_amount_minor_units ?? null,
      notify: body.notify,
      refund_error: result.refund_error,
    });
    ok(res, result);
  }
);

export const checkInBody = z.object({ note: z.string().trim().max(500).optional() }).strict().default({});

adminBookingOpsRouter.post(
  "/bookings/:id/check-in",
  can("bookings.manage"),
  validate({ params: idParam, body: checkInBody }),
  async (req: Request, res: Response) => {
    const { id } = req.valid!.params as z.infer<typeof idParam>;
    const body = req.valid!.body as z.infer<typeof checkInBody>;
    const result = await checkIn({ callerId: req.user!.id, callerIsAdmin: true, method: "manual", bookingId: id, note: body.note ?? null });
    if (!result.already) await writeAuditLog(req.user!.id, "ADMIN_CHECKED_IN_BOOKING", "booking", id, body.note ?? null, {});
    ok(res, result);
  }
);

adminBookingOpsRouter.get("/credit-notes/:id/pdf", can("payments.view"), validate({ params: idParam }), async (req: Request, res: Response) => {
  const { id } = req.valid!.params as z.infer<typeof idParam>;
  const note = await getCreditNote(id);
  const pdf = await creditNotePdf(note);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${note.number.replace(/\//g, "-")}.pdf"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.status(200).end(Buffer.from(pdf));
});

adminBookingOpsRouter.post(
  "/credit-notes/:id/send",
  can("invoices.manage"),
  validate({ params: idParam, body: z.object({ to: z.string().email().optional() }).strict().default({}) }),
  async (req: Request, res: Response) => {
    const { id } = req.valid!.params as z.infer<typeof idParam>;
    const { to } = req.valid!.body as { to?: string };
    ok(res, await sendCreditNote(id, { to, actorId: req.user!.id }));
  }
);

// -- Numbering (Settings -> Numbering) --------------------------------------------------------------

adminBookingOpsRouter.get("/numbering", can("settings.view"), async (_req: Request, res: Response) => {
  ok(res, await getNumbering());
});

export const numberingBody = z
  .object({
    booking: z.object({ prefix: z.string().trim().min(1).max(6).optional(), length: z.union([z.literal(6), z.literal(8)]).optional() }).strict().optional(),
    documents: z
      .array(
        z
          .object({
            kind: z.enum(["invoice", "receipt", "credit_note"]),
            prefix: z.string().trim().min(1).max(8).optional(),
            pattern: z.string().trim().min(5).max(40).optional(),
            reset: z.enum(["financial_year", "calendar_year", "never"]).optional(),
          })
          .strict()
      )
      .max(3)
      .optional(),
  })
  .strict();

adminBookingOpsRouter.patch("/numbering", can("settings.manage"), validate({ body: numberingBody }), async (req: Request, res: Response) => {
  const body = req.valid!.body as z.infer<typeof numberingBody>;
  const result = await updateNumbering(body, req.user!.id);
  await writeAuditLog(req.user!.id, "ADMIN_UPDATED_NUMBERING", "document_series", "00000000-0000-0000-0000-000000000000", null, body as Record<string, unknown>);
  ok(res, result);
});
