import { Request, Response, Router } from "express";
import { z } from "zod";
import { optionalAuth } from "../../middleware/optionalAuth";
import { validate } from "../../middleware/validate";
import { ok } from "../../utils/respond";
import { discover } from "./discover.service";

export const listingIds = z
  .string()
  .max(1200)
  .optional()
  .transform((v) => (v ? v.split(",").map((x) => x.trim()).filter(Boolean) : []))
  .pipe(z.array(z.guid()).max(30));

export const discoverQuerySchema = z
  .object({
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
    /** Listings this phone opened lately, newest first. */
    viewed: listingIds,
    /** Listings saved on this phone. */
    saved: listingIds,
  })
  .refine((q) => (q.lat === undefined) === (q.lng === undefined), { message: "Send lat and lng together.", path: ["lat"] });

export const discoverRouter = Router();

/** The rows on Discover, ranked. Works signed out; signed in, it uses their answers and bookings too. */
discoverRouter.get("/discover", optionalAuth, validate({ query: discoverQuerySchema }), async (req: Request, res: Response) => {
  const q = req.valid!.query as z.infer<typeof discoverQuerySchema>;
  const result = await discover({ userId: req.user?.id ?? null, ...q });
  // Different for each person, so never kept by the CDN.
  res.set("Cache-Control", "private, no-store");
  ok(res, result);
});
