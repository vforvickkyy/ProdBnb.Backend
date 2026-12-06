import { Request, Response, Router } from "express";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth";
import { validate } from "../../middleware/validate";
import { ok } from "../../utils/respond";
import { bookerSummaryForHost, SNOOZE_MINUTES, SnoozeMinutes, snoozeRequest } from "./ring.service";
import { getRingSettings, isValidTimeZone, updateRingSettings } from "./ringSettings.service";

/**
 * Ringing booking requests (December 2026): the host's ring settings, Snooze on the ringing request
 * screen, and the booker facts that screen shows.
 */
export const ringRouter = Router();

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour HH:MM.");
const settingsBody = z
  .object({
    ring_enabled: z.boolean().optional(),
    quiet_enabled: z.boolean().optional(),
    quiet_start: time.optional(),
    quiet_end: time.optional(),
    timezone: z.string().min(1).max(64).refine(isValidTimeZone, "Unknown time zone.").optional(),
  })
  .strict();

ringRouter.get("/me/ring-settings", requireAuth, async (req: Request, res: Response) => {
  ok(res, await getRingSettings(req.user!.id));
});

ringRouter.patch("/me/ring-settings", requireAuth, validate({ body: settingsBody }), async (req: Request, res: Response) => {
  ok(res, await updateRingSettings(req.user!.id, req.valid!.body as z.infer<typeof settingsBody>));
});

const idParams = z.object({ id: z.string().uuid() });
const snoozeBody = z
  .object({ minutes: z.number().int().refine((m) => (SNOOZE_MINUTES as readonly number[]).includes(m), "Snooze for 10, 30 or 60 minutes.") })
  .strict();

ringRouter.post("/bookings/:id/snooze", requireAuth, validate({ params: idParams, body: snoozeBody }), async (req: Request, res: Response) => {
  const { id } = req.valid!.params as z.infer<typeof idParams>;
  const { minutes } = req.valid!.body as z.infer<typeof snoozeBody>;
  ok(res, await snoozeRequest(req.user!.id, id, minutes as SnoozeMinutes));
});

ringRouter.get("/bookings/:id/booker-summary", requireAuth, validate({ params: idParams }), async (req: Request, res: Response) => {
  const { id } = req.valid!.params as z.infer<typeof idParams>;
  ok(res, await bookerSummaryForHost(req.user!.id, id));
});
