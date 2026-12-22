import { Request, Response, Router } from "express";
import { z } from "zod";
import { optionalAuth } from "../../middleware/optionalAuth";
import { validate } from "../../middleware/validate";
import { ok } from "../../utils/respond";
import { listingIds } from "../discover/discover.routes";
import { home } from "./home.service";

export const homeQuerySchema = z
  .object({
    /** A city from `cities` ("Manali"). Wins over lat/lng when it is known. */
    place: z.string().trim().min(1).max(120).optional(),
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
    /** What to call lat/lng ("Sector 17"). Leave out for the phone's own position. */
    label: z.string().trim().min(1).max(120).optional(),
    viewed: listingIds,
    saved: listingIds,
  })
  .refine((q) => (q.lat === undefined) === (q.lng === undefined), { message: "Send lat and lng together.", path: ["lat"] });

export const homeRouter = Router();

/** The home screen's rows, as arranged in the admin. Works signed out. */
homeRouter.get("/home", optionalAuth, validate({ query: homeQuerySchema }), async (req: Request, res: Response) => {
  const q = req.valid!.query as z.infer<typeof homeQuerySchema>;
  const result = await home({ userId: req.user?.id ?? null, ...q });
  res.set("Cache-Control", "private, no-store");
  ok(res, result);
});
