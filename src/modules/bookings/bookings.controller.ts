import { Request, Response } from "express";
import { writeAuditLog } from "../admin/audit.service";
import { callerHasAdminPermission } from "../admin/permissions";
import { created, ok } from "../../utils/respond";
import { getPlatformSettings } from "../platform/settings.service";
import { withContacts } from "./contacts";
import { withHoldDeadline } from "./holds";
import {
  cancelBooking,
  completeBooking,
  confirmBooking,
  createBooking,
  quoteBooking,
  getBooking,
  listBookings,
  rejectBooking,
  sendQuote,
} from "./bookings.service";
import { BookingActionInput, BookingIdParam, CreateBookingInput, ListBookingsQuery, SendQuoteInput } from "./bookings.schema";

// Admin Console: "may this caller act as an administrator here" is a team-role permission,
// not bare admin-role membership -- see src/modules/admin/permissions.ts.
async function isCallerAdmin(req: Request): Promise<boolean> {
  return callerHasAdminPermission(req, "bookings.manage");
}

/** Minutes an unpaid booking is kept. The deadline is only information: never fail a booking over it. */
async function holdMinutes(): Promise<number | null> {
  try {
    return (await getPlatformSettings()).unpaid_hold_minutes;
  } catch {
    return null;
  }
}

export async function postBooking(req: Request, res: Response): Promise<void> {
  const input = req.valid!.body as CreateBookingInput;
  const booking = await createBooking(req.supabase!, req.user!.id, input);
  created(res, withHoldDeadline(booking, await holdMinutes()));
}

export async function postBookingQuote(req: Request, res: Response): Promise<void> {
  const input = req.valid!.body as CreateBookingInput;
  ok(res, await quoteBooking(req.supabase!, req.user!.id, input));
}

export async function getBookings(req: Request, res: Response): Promise<void> {
  const query = req.valid!.query as ListBookingsQuery;
  const [{ data, total }, minutes] = await Promise.all([listBookings(req.supabase!, query), holdMinutes()]);
  ok(res, data.map((b) => withHoldDeadline(b, minutes)), 200, { page: query.page, pageSize: query.pageSize, total });
}

export async function getBookingDetail(req: Request, res: Response): Promise<void> {
  const { id } = req.valid!.params as BookingIdParam;
  const booking = await getBooking(req.supabase!, id);
  const [withPeople, minutes] = await Promise.all([withContacts(booking, req.user!.id), holdMinutes()]);
  ok(res, withHoldDeadline(withPeople, minutes));
}

export async function postConfirmBooking(req: Request, res: Response): Promise<void> {
  const { id } = req.valid!.params as BookingIdParam;
  const isAdmin = await isCallerAdmin(req);
  const booking = await confirmBooking(req.supabase!, req.user!.id, isAdmin, id);
  ok(res, booking);
}

export async function postRejectBooking(req: Request, res: Response): Promise<void> {
  const { id } = req.valid!.params as BookingIdParam;
  const input = req.valid!.body as BookingActionInput;
  const isAdmin = await isCallerAdmin(req);
  const booking = await rejectBooking(req.supabase!, req.user!.id, isAdmin, id, input);
  ok(res, booking);
}

/** The host's price for a request on a price-on-request listing. */
export async function postSendQuote(req: Request, res: Response): Promise<void> {
  const { id } = req.valid!.params as BookingIdParam;
  const input = req.valid!.body as SendQuoteInput;
  const isAdmin = await isCallerAdmin(req);
  ok(res, await sendQuote(req.supabase!, req.user!.id, isAdmin, id, input));
}

export async function postCancelBooking(req: Request, res: Response): Promise<void> {
  const { id } = req.valid!.params as BookingIdParam;
  const input = req.valid!.body as BookingActionInput;
  const isAdmin = await isCallerAdmin(req);
  const booking = await cancelBooking(req.supabase!, req.user!.id, isAdmin, id, input);
  // This route accepts the same admin-cancel capability as the dedicated
  // POST /v1/admin/bookings/:id/cancel (Phase 11) -- audited identically
  // here so an admin can't get a silent, unaudited cancellation just by
  // using the older route instead of the newer one (Phase 12).
  if (isAdmin) {
    await writeAuditLog(req.user!.id, "ADMIN_CANCELLED_BOOKING", "booking", id, input.reason ?? null, {});
  }
  ok(res, booking);
}

export async function postCompleteBooking(req: Request, res: Response): Promise<void> {
  const { id } = req.valid!.params as BookingIdParam;
  const isAdmin = await isCallerAdmin(req);
  const booking = await completeBooking(req.supabase!, req.user!.id, isAdmin, id);
  ok(res, booking);
}
