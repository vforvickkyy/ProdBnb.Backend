import { Request, Response, Router } from "express";
import { z } from "zod";
import { NotFoundError } from "../../errors/AppError";
import { adminClient } from "../../lib/supabase";
import { requireAuth } from "../../middleware/auth";
import { optionalAuth } from "../../middleware/optionalAuth";
import { validate } from "../../middleware/validate";
import { ok } from "../../utils/respond";
import { callerHasAdminPermission } from "../admin/permissions";
import { bookingPapers, myCreditNotePdf, myCreditNotes, myReceiptPdf, myReceipts } from "../invoices/invoices.service";
import { checkIn, findByCode, passFor, passPdf, viewPass } from "./pass.service";

/**
 * Booking pass, check-in and the booker's papers (receipts, invoice, credit notes).
 *
 *   GET  /v1/bookings/:id/pass          the code, the pass link and its QR (booker / team); code only for the host
 *   GET  /v1/bookings/:id/pass.pdf      the pass PDF (booker / team) or booking sheet (host)
 *   GET  /v1/bookings/:id/papers        the booking's invoice, receipts and credit notes (booker / team)
 *   GET  /v1/bookings/lookup/:code      the booking a code belongs to, for its booker, host or the team
 *   GET  /v1/passes/:code?k=            what a scanned QR shows (anyone with the link; more for the host)
 *   POST /v1/bookings/check-in          check in by scanned pass ("qr") or typed code ("code")
 *   POST /v1/bookings/:id/check-in      check in by hand, from the booking's page ("manual")
 *   GET  /v1/me/receipts[/:id/pdf], /v1/me/credit-notes[/:id/pdf]
 */
export const bookingOpsRouter = Router();

const idParam = z.object({ id: z.string().uuid() });
const codeParam = z.object({ code: z.string().trim().min(4).max(200) });

async function viewer(req: Request) {
  return { id: req.user!.id, isAdmin: await callerHasAdminPermission(req, "bookings.view") };
}

function sendPdf(res: Response, pdf: Uint8Array, filename: string): void {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.status(200).end(Buffer.from(pdf));
}

bookingOpsRouter.get("/bookings/lookup/:code", requireAuth, validate({ params: codeParam }), async (req: Request, res: Response) => {
  const row = await findByCode((req.valid!.params as { code: string }).code);
  const v = await viewer(req);
  if (!row || (row.booker_id !== v.id && row.location?.host_id !== v.id && !v.isAdmin)) throw new NotFoundError("No booking has this code.");
  ok(res, { id: row.id, booking_code: row.booking_code, status: row.status, role: row.booker_id === v.id ? "booker" : row.location?.host_id === v.id ? "host" : "admin" });
});

bookingOpsRouter.get("/bookings/:id/pass", requireAuth, validate({ params: idParam }), async (req: Request, res: Response) => {
  ok(res, await passFor((req.valid!.params as { id: string }).id, await viewer(req)));
});

bookingOpsRouter.get("/bookings/:id/pass.pdf", requireAuth, validate({ params: idParam }), async (req: Request, res: Response) => {
  const out = await passPdf((req.valid!.params as { id: string }).id, await viewer(req));
  sendPdf(res, out.pdf, out.filename);
});

bookingOpsRouter.get("/bookings/:id/papers", requireAuth, validate({ params: idParam }), async (req: Request, res: Response) => {
  const id = (req.valid!.params as { id: string }).id;
  const v = await viewer(req);
  const { data } = await adminClient.from("bookings").select("booker_id").eq("id", id).maybeSingle();
  // Payment papers are the booker's (and the team's); the host sees none of them.
  if (!data || ((data as { booker_id: string }).booker_id !== v.id && !v.isAdmin)) throw new NotFoundError("Booking not found.");
  ok(res, await bookingPapers(id));
});

const passQuery = z.object({ k: z.string().max(100).optional() });
bookingOpsRouter.get("/passes/:code", optionalAuth, validate({ params: codeParam, query: passQuery }), async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  const { code } = req.valid!.params as { code: string };
  const { k } = req.valid!.query as { k?: string };
  ok(res, await viewPass(code, k ?? null, req.user?.id ?? null));
});

const checkInBody = z
  .object({
    method: z.enum(["qr", "code"]),
    code: z.string().trim().min(4).max(300),
    token: z.string().max(100).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();
bookingOpsRouter.post("/bookings/check-in", requireAuth, validate({ body: checkInBody }), async (req: Request, res: Response) => {
  const body = req.valid!.body as z.infer<typeof checkInBody>;
  // A scanned link carries the token after "k=": take it from there when the app sent the whole link.
  let token = body.token ?? null;
  if (!token) {
    const m = body.code.match(/[?&]k=([^&#\s]+)/);
    if (m) token = decodeURIComponent(m[1]!);
  }
  ok(res, await checkIn({ callerId: req.user!.id, callerIsAdmin: await callerHasAdminPermission(req, "bookings.manage"), method: body.method, code: body.code, token, note: body.note ?? null }));
});

const manualBody = z.object({ note: z.string().trim().max(500).optional() }).strict();
bookingOpsRouter.post("/bookings/:id/check-in", requireAuth, validate({ params: idParam, body: manualBody }), async (req: Request, res: Response) => {
  const { id } = req.valid!.params as { id: string };
  const { note } = req.valid!.body as z.infer<typeof manualBody>;
  ok(res, await checkIn({ callerId: req.user!.id, callerIsAdmin: await callerHasAdminPermission(req, "bookings.manage"), method: "manual", bookingId: id, note: note ?? null }));
});

bookingOpsRouter.get("/me/receipts", requireAuth, async (req: Request, res: Response) => ok(res, await myReceipts(req.user!.id)));
bookingOpsRouter.get("/me/receipts/:id/pdf", requireAuth, validate({ params: idParam }), async (req: Request, res: Response) => {
  const out = await myReceiptPdf(req.user!.id, (req.valid!.params as { id: string }).id);
  sendPdf(res, out.pdf, out.filename);
});
bookingOpsRouter.get("/me/credit-notes", requireAuth, async (req: Request, res: Response) => ok(res, await myCreditNotes(req.user!.id)));
bookingOpsRouter.get("/me/credit-notes/:id/pdf", requireAuth, validate({ params: idParam }), async (req: Request, res: Response) => {
  const out = await myCreditNotePdf(req.user!.id, (req.valid!.params as { id: string }).id);
  sendPdf(res, out.pdf, out.filename);
});
