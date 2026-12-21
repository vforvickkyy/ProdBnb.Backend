import { Router } from "express";
import { requireAuth } from "../../middleware/auth";
import { bookingCreationLimiter } from "../../middleware/rateLimit";
import { requireRole } from "../../middleware/requireRole";
import { validate } from "../../middleware/validate";
import {
  getBookingDetail,
  getBookings,
  postBooking,
  postBookingQuote,
  postCancelBooking,
  postCompleteBooking,
  postConfirmBooking,
  postRejectBooking,
  postSendQuote,
} from "./bookings.controller";
import {
  bookingActionSchema,
  bookingIdParamSchema,
  createBookingSchema,
  listBookingsQuerySchema,
  sendQuoteSchema,
} from "./bookings.schema";

export const bookingsRouter = Router();

// "Create a new resource for yourself" — same requireRole precedent as
// POST /v1/locations + requireRole('host').
bookingsRouter.post("/bookings", requireAuth, bookingCreationLimiter, requireRole("booker"), validate({ body: createBookingSchema }), postBooking);

// Website checkout: what that booking would cost and whether the time is free, without creating
// it. Any signed-in account may ask (the booker role is added when they actually book).
bookingsRouter.post("/bookings/quote", requireAuth, validate({ body: createBookingSchema }), postBookingQuote);

// RLS-scoped: booker sees own, host sees bookings on owned locations, admin
// sees all — no app-layer filtering needed beyond the optional query params.
bookingsRouter.get("/bookings", requireAuth, validate({ query: listBookingsQuerySchema }), getBookings);

bookingsRouter.get("/bookings/:id", requireAuth, validate({ params: bookingIdParamSchema }), getBookingDetail);

bookingsRouter.post(
  "/bookings/:id/confirm",
  requireAuth,
  validate({ params: bookingIdParamSchema }),
  postConfirmBooking
);

bookingsRouter.post(
  "/bookings/:id/reject",
  requireAuth,
  validate({ params: bookingIdParamSchema, body: bookingActionSchema }),
  postRejectBooking
);

// Price-on-request listings: the host answers a request with a price (the booker then pays).
bookingsRouter.post(
  "/bookings/:id/send-quote",
  requireAuth,
  validate({ params: bookingIdParamSchema, body: sendQuoteSchema }),
  postSendQuote
);

bookingsRouter.post(
  "/bookings/:id/cancel",
  requireAuth,
  validate({ params: bookingIdParamSchema, body: bookingActionSchema }),
  postCancelBooking
);

bookingsRouter.post(
  "/bookings/:id/complete",
  requireAuth,
  validate({ params: bookingIdParamSchema }),
  postCompleteBooking
);
