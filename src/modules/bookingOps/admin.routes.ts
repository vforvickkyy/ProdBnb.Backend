import { Request, Response, Router } from "express";
import { z } from "zod";
import { validate } from "../../middleware/validate";
import { ok } from "../../utils/respond";
import { writeAuditLog } from "../admin/audit.service";
import { requirePermission as can } from "../admin/permissions";
import { bookingTimeline, cancelScheduled, personTimeline, sendBookingMessage, sendOptions, sendScheduledNow } from "./comms.service";

/**
 * Admin: what was sent about a booking (and to a person), the send menu, and the scheduled host
 * reminders. Mounted inside the admin router (auth + admin role already checked).
 */
export const adminBookingOpsRouter = Router();

const idParam = z.object({ id: z.string().uuid() });
const scheduledParam = z.object({ id: z.string().uuid(), messageId: z.string().uuid() });
const sendBody = z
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
