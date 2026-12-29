import type { PDFFont, PDFPage } from "pdf-lib";
import { loadPdfLib, loadQrCode, rgb } from "../../lib/lazy";
import { env } from "../../config/env";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../errors/AppError";
import { codeCore, parseBookingLookup } from "../../lib/bookingCode";
import { adminClient } from "../../lib/supabase";
import { BookingContext, loadBooking } from "../email/context";
import { drawLogo, inr, pdfSafe } from "../invoices/pdf";
import { paperLogo } from "../invoices/logo";
import { ActorRole, logBookingEvent } from "./events";

/**
 * The booking pass (like a cinema ticket) and check-in.
 *
 * The QR code holds a link: <website>/v/<booking code>?k=<pass token>. The token is random per
 * booking and only the booker (and the team) ever see it, so a pass can't be guessed from a code.
 * It stops working the moment the booking is cancelled or declined. Anyone who scans it sees only
 * that it's a valid booking and roughly when; the listing's host or the team, signed in, sees the
 * details and a Check in button.
 *
 * A booker without the pass is never turned away: the host can type the booking code, or check the
 * booking in by hand from its page. Every check-in records when, who, and how.
 */

export type PassAudience = "booker" | "host" | "admin";

export function passLink(code: string, token: string): string {
  return `${env.WEBSITE_URL.replace(/\/$/, "")}/v/${encodeURIComponent(code)}?k=${encodeURIComponent(token)}`;
}

export async function qrSvg(text: string): Promise<string> {
  const QRCode = await loadQrCode();
  return QRCode.toString(text, { type: "svg", errorCorrectionLevel: "M", margin: 1, color: { dark: "#111111", light: "#ffffff" } });
}

interface BookingRefRow {
  id: string;
  booking_code: string;
  pass_token: string;
  status: string;
  booker_id: string;
  start_at: string;
  end_at: string;
  checked_in_at: string | null;
  check_in_method: string | null;
  checked_in_by: string | null;
  completed_at: string | null;
  total_amount_minor_units: number;
  payments: { status: string }[] | null;
  location: { id: string; title: string; city: string | null; area: string | null; timezone: string | null; host_id: string } | null;
}
const REF_COLUMNS =
  "id, booking_code, pass_token, status, booker_id, start_at, end_at, checked_in_at, check_in_method, checked_in_by, completed_at, total_amount_minor_units, payments(status), location:locations(id, title, city, area, timezone, host_id)";

/** Paid for, or free. An unpaid booking has no pass: it can be confirmed (instant booking) before it is paid. */
function isPaid(row: BookingRefRow): boolean {
  return row.total_amount_minor_units <= 0 || (row.payments ?? []).some((p) => ["success", "partially_refunded", "refunded"].includes(p.status));
}

async function byId(id: string): Promise<BookingRefRow | null> {
  const { data, error } = await adminClient.from("bookings").select(REF_COLUMNS).eq("id", id).maybeSingle();
  if (error) throw error;
  return (data as unknown as BookingRefRow | null) ?? null;
}

/** The booking a code (any prefix) belongs to. */
export async function findByCode(code: string): Promise<BookingRefRow | null> {
  const parsed = parseBookingLookup(code);
  if (parsed.kind === "id") return byId(parsed.id);
  if (parsed.kind !== "code") return null;
  const { data, error } = await adminClient.from("bookings").select(REF_COLUMNS).like("booking_code", `%-${parsed.core}`).limit(2);
  if (error) throw error;
  const rows = (data ?? []) as unknown as BookingRefRow[];
  return rows.find((r) => codeCore(r.booking_code) === parsed.core) ?? null;
}

const LIVE = ["requested", "confirmed", "completed"];

function inTz(iso: string, tz: string, opts: Intl.DateTimeFormatOptions): string {
  return new Date(iso).toLocaleString("en-GB", { ...opts, timeZone: tz });
}
export function slotLabel(start: string, end: string, tz: string): string {
  const day = (x: string) => inTz(x, tz, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const t = (x: string) => inTz(x, tz, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return day(start) === day(end) ? `${day(start)}, ${t(start)}–${t(end)}` : `${day(start)} ${t(start)} – ${day(end)} ${t(end)}`;
}

// -- What a scan shows ----------------------------------------------------------------------------

export interface PassView {
  valid: boolean;
  /** Why it isn't valid, in plain words. */
  reason: string | null;
  booking_code: string;
  status: string;
  /** Rough place and day, enough for a guard at the gate; never the address or names. */
  listing_area: string | null;
  day: string | null;
  /** Only for the listing's host and the team. */
  details: null | {
    booking_id: string;
    listing: string;
    slot: string;
    booker_name: string;
    crew_size: number | null;
    shoot_type: string | null;
    checked_in_at: string | null;
    check_in_method: string | null;
    completed_at: string | null;
    can_check_in: boolean;
  };
}

async function isAdmin(userId: string): Promise<boolean> {
  const { data } = await adminClient.from("user_roles").select("role").eq("user_id", userId).eq("role", "admin").maybeSingle();
  return Boolean(data);
}

/** What the link in a QR code shows. `viewerId` is the signed-in person, if any. */
export async function viewPass(code: string, token: string | null, viewerId: string | null): Promise<PassView> {
  const row = await findByCode(code);
  if (!row) throw new NotFoundError("No booking has this code.");
  const tz = row.location?.timezone ?? "Asia/Kolkata";
  const viewerIsHost = Boolean(viewerId && row.location?.host_id === viewerId);
  const viewerIsTeam = Boolean(viewerId && !viewerIsHost && (await isAdmin(viewerId)));
  const tokenOk = Boolean(token && token === row.pass_token);
  // Without the token, only the host and the team learn anything about a code.
  if (!tokenOk && !viewerIsHost && !viewerIsTeam) throw new NotFoundError("This pass link isn't valid.");

  let reason: string | null = null;
  if (row.status === "cancelled") reason = "This booking was cancelled.";
  else if (row.status === "rejected") reason = "This booking was declined.";
  else if (row.status === "requested") reason = "This booking hasn't been confirmed yet.";
  else if (!isPaid(row)) reason = "This booking hasn't been paid for yet.";
  const valid = reason === null;

  let details: PassView["details"] = null;
  if (viewerIsHost || viewerIsTeam) {
    const ctx = await loadBooking(row.id);
    details = {
      booking_id: row.id,
      listing: row.location?.title ?? "Listing",
      slot: slotLabel(row.start_at, row.end_at, tz),
      booker_name: ctx?.booker.name ?? "Booker",
      crew_size: ctx?.crew_size ?? null,
      shoot_type: ctx?.shoot_type ?? null,
      checked_in_at: row.checked_in_at,
      check_in_method: row.check_in_method,
      completed_at: row.completed_at,
      can_check_in: valid && row.status === "confirmed" && !row.checked_in_at,
    };
  }
  return {
    valid,
    reason,
    booking_code: row.booking_code,
    status: row.status,
    listing_area: [row.location?.area, row.location?.city].filter(Boolean).join(", ") || null,
    day: inTz(row.start_at, tz, { weekday: "short", day: "numeric", month: "short" }),
    details,
  };
}

// -- Check-in ---------------------------------------------------------------------------------------

export type CheckInMethod = "qr" | "code" | "manual";

/**
 * Marks the booker as arrived. The host of the listing or the team only. Checking in again returns
 * the first check-in unchanged (two people at the gate scanning the same pass is fine).
 */
export async function checkIn(input: {
  callerId: string;
  callerIsAdmin: boolean;
  method: CheckInMethod;
  bookingId?: string;
  code?: string;
  token?: string | null;
  note?: string | null;
}): Promise<{ booking_id: string; booking_code: string; checked_in_at: string; method: CheckInMethod; already: boolean }> {
  const row = input.bookingId ? await byId(input.bookingId) : input.code ? await findByCode(input.code) : null;
  if (!row) throw new NotFoundError(input.code ? "No booking has this code. Check it and try again." : "Booking not found.");
  const isHost = row.location?.host_id === input.callerId;
  if (!isHost && !input.callerIsAdmin) throw new ForbiddenError("Only the host of this listing can check this booking in.");
  if (input.method === "qr" && input.token !== row.pass_token) throw new ValidationError("This pass isn't valid. Ask the booker for their booking code instead.");
  if (row.checked_in_at) {
    return { booking_id: row.id, booking_code: row.booking_code, checked_in_at: row.checked_in_at, method: (row.check_in_method as CheckInMethod) ?? "manual", already: true };
  }
  if (row.status !== "confirmed") {
    const why: Record<string, string> = {
      requested: "This booking isn't confirmed yet.",
      cancelled: "This booking was cancelled.",
      rejected: "This booking was declined.",
      completed: "This booking is already completed.",
    };
    throw new ConflictError(why[row.status] ?? `This booking can't be checked in (${row.status}).`);
  }
  if (!isPaid(row)) throw new ConflictError("This booking hasn't been paid for yet, so it can't be checked in.");
  // Arrivals are accepted from 12 hours before the start until the end of the slot.
  const now = Date.now();
  if (now < new Date(row.start_at).getTime() - 12 * 3_600_000) {
    throw new ValidationError(`This booking starts ${slotLabel(row.start_at, row.end_at, row.location?.timezone ?? "Asia/Kolkata")}. Check in on the day.`);
  }
  const at = new Date().toISOString();
  const { data, error } = await adminClient
    .from("bookings")
    .update({ checked_in_at: at, checked_in_by: input.callerId, check_in_method: input.method })
    .eq("id", row.id)
    .is("checked_in_at", null)
    .select("checked_in_at, check_in_method")
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    const again = await byId(row.id);
    return { booking_id: row.id, booking_code: row.booking_code, checked_in_at: again!.checked_in_at!, method: (again!.check_in_method as CheckInMethod) ?? "manual", already: true };
  }
  const role: ActorRole = isHost ? "host" : "admin";
  await logBookingEvent({ bookingId: row.id, kind: "checked_in", actorId: input.callerId, role, note: input.note ?? null, data: { method: input.method } });
  return { booking_id: row.id, booking_code: row.booking_code, checked_in_at: (data as { checked_in_at: string }).checked_in_at, method: input.method, already: false };
}

// -- The pass for the booker (and the team), and the booking sheet for the host ---------------------

export async function passFor(bookingId: string, viewer: { id: string; isAdmin: boolean }): Promise<{ audience: PassAudience; booking_code: string; link: string | null; qr_svg: string | null; valid: boolean }> {
  const row = await byId(bookingId);
  if (!row) throw new NotFoundError("Booking not found.");
  const audience = audienceOf(row, viewer);
  const valid = (row.status === "confirmed" || row.status === "completed") && isPaid(row);
  const withQr = audience !== "host" && LIVE.includes(row.status) && isPaid(row);
  const link = withQr ? passLink(row.booking_code, row.pass_token) : null;
  return { audience, booking_code: row.booking_code, link, qr_svg: link ? await qrSvg(link) : null, valid };
}

function audienceOf(row: BookingRefRow, viewer: { id: string; isAdmin: boolean }): PassAudience {
  if (row.booker_id === viewer.id) return "booker";
  if (row.location?.host_id === viewer.id) return "host";
  if (viewer.isAdmin) return "admin";
  throw new NotFoundError("Booking not found.");
}

const INK = rgb(0.07, 0.07, 0.07);
const MUTED = rgb(0.42, 0.42, 0.45);
const LINE = rgb(0.88, 0.88, 0.9);
const BRAND = rgb(0.69, 0.1, 0.14);

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of pdfSafe(text).split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) > width && line) {
        out.push(line);
        line = word;
      } else line = next;
    }
    out.push(line);
  }
  return out;
}

const STATUS_WORDS: Record<string, string> = {
  requested: "Waiting for the host",
  confirmed: "Confirmed",
  completed: "Completed",
  cancelled: "Cancelled",
  rejected: "Declined",
};

/**
 * The booking pass as a PDF. The booker's (and the team's) has the QR code; the host's is a booking
 * sheet with the same details and no QR (the host checks people in, they don't get checked in).
 */
export async function passPdf(bookingId: string, viewer: { id: string; isAdmin: boolean }): Promise<{ pdf: Uint8Array; filename: string }> {
  const row = await byId(bookingId);
  if (!row) throw new NotFoundError("Booking not found.");
  const audience = audienceOf(row, viewer);
  const ctx = await loadBooking(bookingId);
  if (!ctx) throw new NotFoundError("Booking not found.");
  const pdf = await renderPassPdf(ctx, row, audience);
  return { pdf, filename: `${row.booking_code}${audience === "host" ? "-booking-sheet" : "-pass"}.pdf` };
}

async function renderPassPdf(ctx: BookingContext, row: BookingRefRow, audience: PassAudience): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts } = await loadPdfLib();
  const doc = await PDFDocument.create();
  doc.setTitle(`${row.booking_code} booking ${audience === "host" ? "sheet" : "pass"}`);
  doc.setAuthor(env.BRAND_NAME);
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const M = 48;
  const W = 595 - 2 * M;
  let y = 842 - M;

  const text = (p: PDFPage, s: string, x: number, yy: number, size: number, f = font, color = INK) => p.drawText(pdfSafe(s), { x, y: yy, size, font: f, color });

  // Header: the logo (or the brand name when the logo is off) and what this paper is.
  const logo = await paperLogo();
  const logoH = logo ? await drawLogo(doc, page, logo, M, y + 8, 130, 34) : 0;
  if (!logoH) text(page, env.BRAND_NAME.toUpperCase(), M, y - 4, 12, bold, BRAND);
  const kind = audience === "host" ? "BOOKING SHEET" : "BOOKING PASS";
  // Vertically centred on the logo; on the brand-name baseline without one.
  const kindY = logoH ? y + 8 - logoH / 2 - 3.5 : y - 4;
  text(page, kind, 595 - M - bold.widthOfTextAtSize(kind, 10), kindY, 10, bold, MUTED);
  y -= logoH ? logoH + 16 : 34;
  page.drawLine({ start: { x: M, y }, end: { x: 595 - M, y }, thickness: 1, color: LINE });
  y -= 36;

  const status = STATUS_WORDS[row.status] ?? row.status;
  // Address and phone numbers go on paper only once it is paid as well as confirmed.
  const confirmed = (row.status === "confirmed" || row.status === "completed") && isPaid(row);
  const withQr = audience !== "host" && LIVE.includes(row.status);

  // Code, listing, slot (left) and the QR (right)
  const leftW = withQr ? W - 190 : W;
  text(page, "Booking code", M, y, 9, font, MUTED);
  y -= 26;
  text(page, row.booking_code, M, y, 26, bold);
  y -= 22;
  text(page, status, M, y, 11, bold, confirmed ? rgb(0.1, 0.5, 0.25) : row.status === "requested" ? MUTED : BRAND);
  const topOfQr = y + 70;
  y -= 30;
  for (const l of wrap(ctx.location.title, bold, 15, leftW)) {
    text(page, l, M, y, 15, bold);
    y -= 19;
  }
  const tz = ctx.location.timezone;
  text(page, slotLabel(ctx.start_at, ctx.end_at, tz), M, y, 11);
  y -= 16;
  const place = confirmed && ctx.location.address ? `${ctx.location.address}${ctx.location.city ? `, ${ctx.location.city}` : ""}` : [ctx.location.area, ctx.location.city].filter(Boolean).join(", ");
  for (const l of wrap(place || "", font, 10, leftW)) {
    text(page, l, M, y, 10, font, MUTED);
    y -= 14;
  }
  if (!confirmed) {
    text(page, "The full address appears once the booking is confirmed.", M, y, 9, font, MUTED);
    y -= 14;
  }

  if (withQr) {
    const link = passLink(row.booking_code, row.pass_token);
    const QRCode = await loadQrCode();
    const qr = QRCode.create(link, { errorCorrectionLevel: "M" });
    const n = qr.modules.size;
    const size = 170;
    const cell = size / (n + 2);
    const x0 = 595 - M - size;
    const y0 = topOfQr - size;
    page.drawRectangle({ x: x0, y: y0, width: size, height: size, color: rgb(1, 1, 1), borderColor: LINE, borderWidth: 1 });
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (qr.modules.get(r, c)) page.drawRectangle({ x: x0 + (c + 1) * cell, y: y0 + size - (r + 2) * cell, width: cell + 0.2, height: cell + 0.2, color: INK });
      }
    }
    const hint = row.status === "requested" ? "Works once confirmed" : "Show this at the gate";
    text(page, hint, x0 + (size - font.widthOfTextAtSize(hint, 9)) / 2, y0 - 14, 9, font, MUTED);
    y = Math.min(y, y0 - 28);
  }

  // Sections
  const section = (title: string, rows: [string, string][]) => {
    y -= 18;
    page.drawLine({ start: { x: M, y: y + 8 }, end: { x: 595 - M, y: y + 8 }, thickness: 0.5, color: LINE });
    y -= 10;
    text(page, title.toUpperCase(), M, y, 9, bold, MUTED);
    y -= 16;
    for (const [k, v] of rows) {
      if (!v) continue;
      text(page, k, M, y, 10, font, MUTED);
      const lines = wrap(v, font, 10, W - 150);
      lines.forEach((l, i) => text(page, l, M + 150, y - i * 13, 10));
      y -= Math.max(1, lines.length) * 13 + 4;
    }
  };

  section("Shoot", [
    ["Shoot type", ctx.shoot_type ?? ""],
    ["People on set", ctx.crew_size ? String(ctx.crew_size) : ""],
    ["Project", ctx.project_name ?? ""],
    ["Production", ctx.production_name ?? ""],
    ["Notes", ctx.shoot_notes ?? ""],
  ]);

  if (audience === "host" || audience === "admin") {
    section("Booker", [
      ["Name", ctx.booker.name],
      ["Phone", confirmed ? (ctx.booker.phone ?? "") : "Shown once confirmed"],
      ["Email", confirmed ? (ctx.booker.email ?? "") : ""],
    ]);
  }
  if (audience === "booker" || audience === "admin") {
    section("Host", [
      ["Name", ctx.host.name],
      ["Phone", confirmed ? (ctx.host.phone ?? "Message them in the app") : "Shown once confirmed"],
    ]);
  }

  const { data: pays } = await adminClient.from("payments").select("status, amount_minor_units").eq("booking_id", ctx.id);
  const paid = ((pays ?? []) as { status: string; amount_minor_units: number }[]).some((p) => ["success", "partially_refunded", "refunded"].includes(p.status));
  if (audience === "host") {
    section("Booking", [
      ["Status", status],
      ["Paid", paid ? "Yes, through the platform" : "Not yet"],
    ]);
  } else {
    section("Payment", [
      ["Total", `INR ${inr(ctx.total_amount_minor_units)}`],
      ["Status", paid ? "Paid" : "Not paid yet"],
    ]);
  }

  const { data: rules } = await adminClient
    .from("location_amenities")
    .select("amenity:amenities(name, kind)")
    .eq("location_id", ctx.location.id);
  const ruleNames = ((rules ?? []) as unknown as { amenity: { name: string; kind: string } | null }[])
    .filter((r) => r.amenity?.kind === "rule")
    .map((r) => r.amenity!.name);
  if (ruleNames.length) section("Location rules", [["", ruleNames.join(" · ")]]);

  // Footer
  const footer = `Need help? ${env.SUPPORT_EMAIL} · ${env.WEBSITE_URL.replace(/^https?:\/\//, "")}`;
  page.drawLine({ start: { x: M, y: 70 }, end: { x: 595 - M, y: 70 }, thickness: 0.5, color: LINE });
  text(page, footer, M, 54, 9, font, MUTED);
  const small = audience === "host" ? "Check the booker in by scanning their pass or typing the booking code." : "No pass? Give the host your booking code.";
  text(page, small, M, 40, 9, font, MUTED);
  return doc.save();
}
