import { env } from "../../config/env";
import { adminClient } from "../../lib/supabase";
import { emailActionUrl } from "./actions";
import { BookingContext, loadBooking, loadLocation, personOf } from "./context";
import { Block, money, renderLayout, RenderedEmail, siteUrl, whenLabel } from "./layout";

/**
 * Every transactional email, by name. Each one is rendered when it is sent, from ids in `data`,
 * so it shows the booking as it is now -- and returns null ("skip") when the moment has passed
 * (for example a request the host already answered).
 */

export const EMAIL_TEMPLATES = [
  // Booker
  "quote_request_sent",
  "quote_ready",
  "booking_confirmed",
  "booking_declined",
  "booking_cancelled",
  "payment_success",
  "payment_failed",
  "refund_processed",
  "booking_reminder",
  // Host
  "host_booking_request",
  "host_quote_request",
  "host_booking_confirmed",
  "host_booking_cancelled",
  "listing_submitted",
  "listing_approved",
  "listing_rejected",
  "listing_suspended",
  "listing_restored",
  "payout_sent",
  "host_booking_reminder",
  // Booking management (December 2026): reminders to answer, and things the team re-sends by hand
  "host_request_reminder",
  "booking_details",
  "host_booking_details",
  "receipt_document",
  "invoice_document",
  "credit_note_document",
  // Account
  "welcome",
  // Help & Support: the team answered a chat the person hasn't read in the app
  "support_reply",
  // Sign-in emails (sent straight away by the auth hook; never re-sent: they carry one-time links)
  "auth_signup",
  "auth_recovery",
  "auth_magiclink",
  "auth_invite",
  "auth_email_change",
  "auth_reauthentication",
] as const;
export type EmailTemplate = (typeof EMAIL_TEMPLATES)[number];

export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

export interface BuiltEmail extends RenderedEmail {
  attachments?: EmailAttachment[];
  /** The tax invoice among the attachments, so its sending is recorded with it. */
  invoiceId?: string;
}

type Data = Record<string, unknown>;
const brand = () => env.BRAND_NAME;
const str = (v: unknown) => (typeof v === "string" ? v : "");

function place(b: BookingContext, exact: boolean): string {
  const where = exact && b.location.address ? b.location.address : b.location.area || null;
  return [where, b.location.city].filter(Boolean).join(", ") || b.location.title;
}

/** The facts both sides see about a booking. `exact` adds the street address (after confirming). */
function bookingRows(b: BookingContext, opts: { exact?: boolean; forHost?: boolean } = {}): [string, string][] {
  const rows: [string, string][] = [
    ["Place", b.location.title],
    ["When", whenLabel(b.start_at, b.end_at, b.location.timezone)],
    ["Where", place(b, Boolean(opts.exact))],
  ];
  if (b.crew_size) rows.push(["People on set", String(b.crew_size)]);
  if (b.shoot_type) rows.push(["Shoot", b.shoot_type]);
  if (b.production_name || b.project_name) rows.push(["Production", [b.production_name, b.project_name].filter(Boolean).join(" · ")]);
  if (opts.forHost) {
    rows.push(["Booked by", b.booker.name]);
  }
  rows.push(["Booking ref", b.ref]);
  return rows;
}

function amountRows(b: BookingContext): [string, string][] {
  const rows: [string, string][] = [["Price", money(b.base_amount_minor_units, b.currency)]];
  if (b.discount_minor_units) rows.push(["Discount", `− ${money(b.discount_minor_units, b.currency)}`]);
  if (b.platform_fee_minor_units) rows.push(["Service fee", money(b.platform_fee_minor_units, b.currency)]);
  if (b.tax_minor_units) rows.push(["Taxes", money(b.tax_minor_units, b.currency)]);
  rows.push(["Total", money(b.total_amount_minor_units, b.currency)]);
  return rows;
}

const bookerBooking = (b: BookingContext) => siteUrl(`/account/bookings/${b.id}`);
const hostBooking = (b: BookingContext) => siteUrl(`/host/bookings/${b.id}`);
const hostListing = (id: string) => siteUrl(`/host/listings/${id}`);

function page(subject: string, preheader: string, blocks: Block[]): BuiltEmail {
  return renderLayout({ subject, preheader, blocks });
}

async function booking(data: Data): Promise<BookingContext | null> {
  return loadBooking(str(data.bookingId));
}

// ---------------------------------------------------------------------------------------------
// Booker
// ---------------------------------------------------------------------------------------------

async function quoteRequestSent(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b) return null;
  return page(`Price request sent: ${b.location.title}`, `The host will send you a price. Nothing to pay yet.`, [
    { kind: "heading", text: "Your price request is with the host" },
    { kind: "text", text: `Hi ${b.booker.first_name}, ${b.host.first_name} will look at your shoot details and send you a price. You'll pay only if you accept it.` },
    { kind: "details", rows: bookingRows(b) },
    { kind: "button", label: "View request", url: bookerBooking(b) },
  ]);
}

async function quoteReady(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b || b.status !== "requested") return null;
  return page(`Your price is ready: ${money(b.total_amount_minor_units, b.currency)}`, `Pay to confirm your shoot at ${b.location.title}.`, [
    { kind: "heading", text: "Your price is ready" },
    { kind: "text", text: `Hi ${b.booker.first_name}, ${b.host.first_name} sent a price for your shoot. Pay to confirm it before someone else books these hours.` },
    { kind: "details", rows: [...bookingRows(b), ...amountRows(b)] },
    { kind: "button", label: "Review and pay", url: bookerBooking(b) },
  ]);
}

async function bookingConfirmed(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b || b.status !== "confirmed") return null;
  const contact: [string, string][] = [["Host", b.host.name]];
  if (b.host.phone) contact.push(["Host phone", b.host.phone]);
  const email = page(`Confirmed: ${b.location.title}, ${whenLabel(b.start_at, b.end_at, b.location.timezone)}`, `Your shoot is booked. Address and host contact inside.`, [
    { kind: "heading", text: "Your booking is confirmed" },
    { kind: "text", text: `Hi ${b.booker.first_name}, you're all set. Here's everything for the day.` },
    { kind: "details", rows: [...bookingRows(b, { exact: true }), ...contact] },
    { kind: "button", label: "View booking", url: bookerBooking(b) },
    { kind: "text", muted: true, text: "Your booking pass is attached: show its QR code at the gate, or just give the host your booking code. Need to change something? Message your host from the booking page." },
  ]);
  return withPass(email, b, "booker");
}

/** Attaches the booking pass (booker) or booking sheet (host). The email still goes if the PDF fails. */
async function withPass(email: BuiltEmail, b: BookingContext, who: "booker" | "host"): Promise<BuiltEmail> {
  try {
    const { passPdf } = await import("../bookingOps/pass.service");
    const out = await passPdf(b.id, { id: who === "booker" ? b.booker_id : b.location.host_id, isAdmin: false });
    return { ...email, attachments: [...(email.attachments ?? []), { filename: out.filename, content: Buffer.from(out.pdf), contentType: "application/pdf" }] };
  } catch (error) {
    console.error(`Booking pass for ${b.id} not attached:`, error);
    return email;
  }
}

const STATUS_LINE: Record<string, string> = {
  requested: "Waiting for the host to accept",
  confirmed: "Confirmed",
  completed: "Completed",
  cancelled: "Cancelled",
  rejected: "Declined by the host",
};

/** Everything about a booking, sent again by the team (or on request). Pass attached for the booker. */
async function bookingDetails(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b) return null;
  const confirmed = b.status === "confirmed" || b.status === "completed";
  const contact: [string, string][] = confirmed ? [["Host", b.host.name], ...(b.host.phone ? ([["Host phone", b.host.phone]] as [string, string][]) : [])] : [];
  const email = page(`Your booking ${b.ref}: ${b.location.title}`, `Status: ${STATUS_LINE[b.status] ?? b.status}.`, [
    { kind: "heading", text: "Your booking details" },
    { kind: "text", text: `Hi ${b.booker.first_name}, here are the details of your booking.` },
    { kind: "details", rows: [["Status", STATUS_LINE[b.status] ?? b.status], ...bookingRows(b, { exact: confirmed }), ...contact, ...amountRows(b)] },
    { kind: "button", label: "View booking", url: bookerBooking(b) },
  ]);
  return b.status === "cancelled" || b.status === "rejected" ? email : withPass(email, b, "booker");
}

async function hostBookingDetails(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b) return null;
  const confirmed = b.status === "confirmed" || b.status === "completed";
  const rows = bookingRows(b, { forHost: true, exact: true });
  if (confirmed && b.booker.phone) rows.push(["Booker phone", b.booker.phone]);
  const email = page(`Booking ${b.ref}: ${b.location.title}`, `Status: ${STATUS_LINE[b.status] ?? b.status}.`, [
    { kind: "heading", text: "Booking details" },
    { kind: "text", text: `Hi ${b.host.first_name}, here are the details of this booking at your place.` },
    { kind: "details", rows: [["Status", STATUS_LINE[b.status] ?? b.status], ...rows, ["Your price", money(b.base_amount_minor_units, b.currency)]] },
    { kind: "button", label: "View booking", url: hostBooking(b) },
    { kind: "text", muted: true, text: "On the day, scan the booker's pass or type their booking code to check them in." },
  ]);
  return withPass(email, b, "host");
}

/** The host hasn't answered a paid request: sent 2 h and 12 h after it came in, or by the team. */
async function hostRequestReminder(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b || b.status !== "requested") return null; // answered (or cancelled) in the meantime
  const quote = b.pricing_status === "awaiting_quote";
  const [accept, decline] = quote ? [null, null] : await Promise.all([emailActionUrl(b.id, b.location.host_id, "accept"), emailActionUrl(b.id, b.location.host_id, "decline")]);
  const blocks: Block[] = [
    { kind: "heading", text: quote ? "A price request is waiting for you" : "A booking request is waiting for you" },
    { kind: "text", text: `Hi ${b.host.first_name}, ${b.booker.name} is still waiting to hear from you about ${b.location.title}.${quote ? " Send a price or decline." : " They've paid; accept to confirm it, or decline so they're refunded."}` },
    { kind: "details", rows: [...bookingRows(b, { forHost: true }), ["Your price", money(b.base_amount_minor_units, b.currency)]] },
  ];
  if (accept && decline) blocks.push({ kind: "buttons", items: [{ label: "Accept", url: accept }, { label: "Decline", url: decline, secondary: true }] });
  else blocks.push({ kind: "button", label: "Send a price", url: hostBooking(b) });
  return page(`Reminder: ${b.booker.name} is waiting (${b.ref})`, "Please answer this request.", blocks);
}

/** A payment paper sent again by the team: receipt, tax invoice or credit note, as a PDF. */
async function documentEmail(template: "receipt_document" | "invoice_document" | "credit_note_document", data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b) return null;
  const inv = await import("../invoices/invoices.service");
  let attachment: { filename: string; pdf: Uint8Array; number: string } | null = null;
  try {
    if (template === "receipt_document") {
      const r = await inv.receiptPdf(str(data.paymentId));
      attachment = { filename: r.filename, pdf: r.pdf, number: r.number };
    } else if (template === "invoice_document") {
      const i = await inv.getInvoice(str(data.invoiceId));
      attachment = { filename: `${i.number.replace(/\//g, "-")}.pdf`, pdf: await inv.invoicePdf(i), number: i.number };
    } else {
      const n = await inv.getCreditNote(str(data.creditNoteId));
      attachment = { filename: `${n.number.replace(/\//g, "-")}.pdf`, pdf: await inv.creditNotePdf(n), number: n.number };
    }
  } catch (error) {
    console.error(`${template} for ${b.id} not built:`, error);
    return null;
  }
  const word = template === "receipt_document" ? "payment receipt" : template === "invoice_document" ? "tax invoice" : "credit note";
  const email = page(`Your ${word} ${attachment.number}`, `Your ${word} for booking ${b.ref} is attached.`, [
    { kind: "heading", text: `Your ${word}` },
    { kind: "text", text: `Hi ${b.booker.first_name}, your ${word} for ${b.location.title} (booking ${b.ref}) is attached as a PDF.` },
    { kind: "details", rows: [[word[0]!.toUpperCase() + word.slice(1), attachment.number], ["Booking", b.ref], ["When", whenLabel(b.start_at, b.end_at, b.location.timezone)]] },
    { kind: "button", label: "View booking", url: bookerBooking(b), secondary: true },
  ]);
  return { ...email, attachments: [{ filename: attachment.filename, content: Buffer.from(attachment.pdf), contentType: "application/pdf" }] };
}

async function bookingDeclined(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b) return null;
  const blocks: Block[] = [
    { kind: "heading", text: "Your request wasn't accepted" },
    { kind: "text", text: `Hi ${b.booker.first_name}, ${b.host.first_name} can't host this shoot.` },
  ];
  if (b.cancellation_reason) blocks.push({ kind: "note", text: `Host's note: ${b.cancellation_reason}` });
  blocks.push(
    { kind: "details", rows: bookingRows(b) },
    { kind: "text", text: "If you paid, your money is refunded to your original payment method. We'll email you when it's done." },
    { kind: "button", label: "Find another place", url: siteUrl(`/search${b.location.city ? `?city=${encodeURIComponent(b.location.city.split(",")[0]!)}` : ""}`) }
  );
  return page(`Not accepted: ${b.location.title}`, "Find another place for your shoot.", blocks);
}

async function bookingCancelled(data: Data, recipientId: string): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b) return null;
  const byYou = b.cancelled_by === recipientId;
  const blocks: Block[] = [
    { kind: "heading", text: "Booking cancelled" },
    { kind: "text", text: byYou ? `Hi ${b.booker.first_name}, you cancelled this booking.` : `Hi ${b.booker.first_name}, this booking was cancelled.` },
  ];
  if (b.cancellation_reason) blocks.push({ kind: "note", text: `Reason: ${b.cancellation_reason}` });
  blocks.push(
    { kind: "details", rows: bookingRows(b) },
    { kind: "text", text: "Any refund due goes back to your original payment method. We'll email you when it's processed." },
    { kind: "button", label: "View booking", url: bookerBooking(b) }
  );
  return page(`Cancelled: ${b.location.title}`, "Refund details inside.", blocks);
}

async function paymentSuccess(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b) return null;
  const confirmed = b.status === "confirmed";
  // `invoiceId` is there only when paying confirmed the booking: then both papers go in this one email.
  // A request gets its invoice in its own email, once the host accepts.
  const papers = await paymentPapers(str(data.paymentId), str(data.invoiceId));
  const papersNote = papers.invoiceId
    ? papers.receipt ? "Your receipt and tax invoice are attached." : "Your tax invoice is attached."
    : `${papers.receipt ? "Your receipt is attached. " : ""}Your tax invoice comes in a separate email${confirmed ? "" : " once your booking is confirmed"}.`;
  const email = page(
    confirmed ? `Payment received, you're booked: ${b.location.title}` : `Payment received: ${b.location.title}`,
    confirmed ? "Your booking is confirmed." : "Your request is with the host.",
    [
      { kind: "heading", text: "Payment received" },
      {
        kind: "text",
        text: confirmed
          ? `Hi ${b.booker.first_name}, thanks for your payment. Your booking is confirmed.`
          : `Hi ${b.booker.first_name}, thanks for your payment. Your request is now with ${b.host.first_name}, who'll accept or decline soon. If it's declined, you get a full refund.`,
      },
      { kind: "details", rows: [...bookingRows(b), ...amountRows(b)] },
      { kind: "text", muted: true, text: papersNote },
      { kind: "button", label: "View booking", url: bookerBooking(b) },
    ]
  );
  return { ...email, ...(papers.attachments.length ? { attachments: papers.attachments } : {}), ...(papers.invoiceId ? { invoiceId: papers.invoiceId } : {}) };
}

/** The receipt, and the invoice when there is one to send along. The email still goes if a PDF fails. */
async function paymentPapers(paymentId: string, invoiceId: string): Promise<{ attachments: EmailAttachment[]; receipt: boolean; invoiceId: string | null }> {
  const inv = await import("../invoices/invoices.service");
  const pdf = (filename: string, content: Uint8Array): EmailAttachment => ({ filename, content: Buffer.from(content), contentType: "application/pdf" });
  const [receipt, invoice] = await Promise.all([
    paymentId
      ? inv.receiptPdf(paymentId).then((r) => pdf(r.filename, r.pdf)).catch((error) => (console.error(`Receipt for payment ${paymentId} not attached:`, error), null))
      : null,
    invoiceId
      ? inv.getInvoice(invoiceId).then(async (i) => pdf(`${i.number.replace(/\//g, "-")}.pdf`, await inv.invoicePdf(i))).catch((error) => (console.error(`Invoice ${invoiceId} not attached:`, error), null))
      : null,
  ]);
  return { attachments: [receipt, invoice].filter((a) => a !== null), receipt: receipt !== null, invoiceId: invoice ? invoiceId : null };
}

async function paymentFailed(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b) return null;
  return page(`Payment didn't go through: ${b.location.title}`, "Nothing was charged. Try again to keep these hours.", [
    { kind: "heading", text: "Your payment didn't go through" },
    { kind: "text", text: `Hi ${b.booker.first_name}, we couldn't complete your payment. If any money left your account, your bank returns it automatically.` },
    { kind: "details", rows: bookingRows(b) },
    { kind: "button", label: "Try again", url: bookerBooking(b) },
  ]);
}

async function refundProcessed(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b) return null;
  let amount = "";
  const paymentId = str(data.paymentId);
  if (paymentId) {
    const { data: refunds } = await adminClient.from("payment_refunds").select("amount_minor_units, status").eq("payment_id", paymentId);
    const total = ((refunds ?? []) as { amount_minor_units: number; status: string }[]).filter((r) => r.status === "success").reduce((s, r) => s + r.amount_minor_units, 0);
    if (total) amount = money(total, b.currency);
  }
  return page(`Refund processed${amount ? `: ${amount}` : ""}`, "It can take 5–7 working days to show in your account.", [
    { kind: "heading", text: "Your refund is on its way" },
    { kind: "text", text: `Hi ${b.booker.first_name}, we've refunded ${amount || "your payment"} to your original payment method. Banks usually take 5–7 working days to show it.` },
    { kind: "details", rows: bookingRows(b) },
    { kind: "button", label: "View booking", url: bookerBooking(b), secondary: true },
  ]);
}

// ---------------------------------------------------------------------------------------------
// Host
// ---------------------------------------------------------------------------------------------

async function hostBookingRequest(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b || b.status !== "requested") return null; // already answered or expired
  const [accept, decline] = await Promise.all([emailActionUrl(b.id, b.location.host_id, "accept"), emailActionUrl(b.id, b.location.host_id, "decline")]);
  const blocks: Block[] = [
    { kind: "heading", text: "New booking request" },
    { kind: "text", text: `Hi ${b.host.first_name}, ${b.booker.name} wants to book ${b.location.title}. They've paid; accept to confirm it.` },
    { kind: "details", rows: [...bookingRows(b, { forHost: true }), ["Your price", money(b.base_amount_minor_units, b.currency)]] },
  ];
  if (b.shoot_notes) blocks.push({ kind: "note", text: `Their notes: ${b.shoot_notes}` });
  blocks.push(
    { kind: "buttons", items: [{ label: "Accept", url: accept }, { label: "Decline", url: decline, secondary: true }] },
    { kind: "text", muted: true, text: "Each button opens a page where you confirm. Please answer soon: unanswered requests expire and the booker is refunded." },
    { kind: "button", label: "Open in your host dashboard", url: hostBooking(b), secondary: true }
  );
  return page(`New request: ${b.location.title}, ${whenLabel(b.start_at, b.end_at, b.location.timezone)}`, `${b.booker.name} wants to book. Accept or decline.`, blocks);
}

async function hostQuoteRequest(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b || b.status !== "requested") return null;
  const blocks: Block[] = [
    { kind: "heading", text: "Someone wants a price" },
    { kind: "text", text: `Hi ${b.host.first_name}, ${b.booker.name} wants to shoot at ${b.location.title} and asked for your price.` },
    { kind: "details", rows: bookingRows(b, { forHost: true }) },
  ];
  if (b.shoot_notes) blocks.push({ kind: "note", text: `Their notes: ${b.shoot_notes}` });
  blocks.push({ kind: "button", label: "Send a price", url: hostBooking(b) });
  return page(`Price request: ${b.location.title}`, `${b.booker.name} asked for your price.`, blocks);
}

async function hostBookingConfirmed(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  // Only for instant bookings: when the host accepted it themselves, they already know.
  if (!b || b.status !== "confirmed" || !b.location.instant_booking_enabled) return null;
  const rows = bookingRows(b, { forHost: true, exact: true });
  if (b.booker.phone) rows.push(["Booker phone", b.booker.phone]);
  return page(`New booking: ${b.location.title}, ${whenLabel(b.start_at, b.end_at, b.location.timezone)}`, `${b.booker.name} booked instantly.`, [
    { kind: "heading", text: "You have a new booking" },
    { kind: "text", text: `Hi ${b.host.first_name}, ${b.booker.name} booked ${b.location.title} with instant booking. It's confirmed.` },
    { kind: "details", rows: [...rows, ["Your price", money(b.base_amount_minor_units, b.currency)]] },
    { kind: "button", label: "View booking", url: hostBooking(b) },
  ]);
}

async function hostBookingCancelled(data: Data, recipientId: string): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b) return null;
  const blocks: Block[] = [
    { kind: "heading", text: "Booking cancelled" },
    { kind: "text", text: b.cancelled_by === recipientId ? `Hi ${b.host.first_name}, you cancelled this booking.` : `Hi ${b.host.first_name}, ${b.booker.name} cancelled this booking. These hours are free again.` },
  ];
  if (b.cancellation_reason) blocks.push({ kind: "note", text: `Reason: ${b.cancellation_reason}` });
  blocks.push({ kind: "details", rows: bookingRows(b, { forHost: true }) }, { kind: "button", label: "View booking", url: hostBooking(b), secondary: true });
  return page(`Cancelled: ${b.location.title}`, "These hours are free again.", blocks);
}

async function listingEmail(template: EmailTemplate, data: Data): Promise<BuiltEmail | null> {
  const loc = await loadLocation(str(data.locationId));
  if (!loc) return null;
  const host = await personOf(loc.host_id);
  const name = loc.title || "Your listing";
  const idLine: [string, string][] = [["Listing", name], ...(loc.listing_code ? ([["Listing ID", loc.listing_code]] as [string, string][]) : [])];
  switch (template) {
    case "listing_submitted":
      return page(`We're reviewing ${name}`, "We'll email you when it's live.", [
        { kind: "heading", text: "Thanks, your listing is in review" },
        { kind: "text", text: `Hi ${host.first_name}, our team checks every listing so bookers can trust what they see. We'll email you as soon as it's approved, or tell you what to change.` },
        { kind: "details", rows: idLine },
        { kind: "button", label: "View listing", url: hostListing(loc.id), secondary: true },
      ]);
    case "listing_approved":
      return page(`${name} is live on ${brand()}`, "Productions can now find and book it.", [
        { kind: "heading", text: "Your listing is live 🎉" },
        { kind: "text", text: `Hi ${host.first_name}, ${name} is approved and visible to productions. Keep your calendar and prices up to date to get more requests.` },
        { kind: "details", rows: idLine },
        { kind: "buttons", items: [{ label: "See it live", url: siteUrl(`/locations/${loc.id}`) }, { label: "Manage listing", url: hostListing(loc.id), secondary: true }] },
      ]);
    case "listing_rejected":
      return page(`Changes needed: ${name}`, "See what to change, then send it again.", [
        { kind: "heading", text: "Your listing needs a few changes" },
        { kind: "text", text: `Hi ${host.first_name}, we couldn't approve ${name} yet.` },
        ...(loc.moderation_reason ? ([{ kind: "note", text: `What to change: ${loc.moderation_reason}` }] as Block[]) : []),
        { kind: "details", rows: idLine },
        { kind: "button", label: "Edit listing", url: hostListing(loc.id) },
        { kind: "text", muted: true, text: "Stuck? Reply to this email or ask for a callback from your listings page." },
      ]);
    case "listing_suspended":
      return page(`${name} is paused`, "It's hidden from bookers for now.", [
        { kind: "heading", text: "Your listing is paused" },
        { kind: "text", text: `Hi ${host.first_name}, our team paused ${name}, so bookers can't see it for now.` },
        ...(loc.moderation_reason ? ([{ kind: "note", text: `Reason: ${loc.moderation_reason}` }] as Block[]) : []),
        { kind: "details", rows: idLine },
        { kind: "text", text: "Reply to this email if you'd like to talk about it." },
      ]);
    case "listing_restored":
      return page(`${name} is live again`, "Bookers can see it again.", [
        { kind: "heading", text: "Your listing is live again" },
        { kind: "text", text: `Hi ${host.first_name}, ${name} is visible to bookers again.` },
        { kind: "details", rows: idLine },
        { kind: "button", label: "Manage listing", url: hostListing(loc.id), secondary: true },
      ]);
    default:
      return null;
  }
}

async function payoutSent(data: Data): Promise<BuiltEmail | null> {
  const { data: payout } = await adminClient
    .from("host_payouts")
    .select("id, host_id, amount_minor_units, currency, reference, paid_at, account_last4")
    .eq("id", str(data.payoutId))
    .maybeSingle();
  if (!payout) return null;
  const host = await personOf(payout.host_id as string);
  const { count } = await adminClient.from("host_payout_items").select("booking_id", { count: "exact", head: true }).eq("payout_id", payout.id as string);
  const amount = money(payout.amount_minor_units as number, (payout.currency as string) ?? "INR");
  const rows: [string, string][] = [
    ["Amount", amount],
    ["Paid on", new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }).format(new Date(payout.paid_at as string))],
  ];
  if (payout.account_last4) rows.push(["To account", `•••• ${payout.account_last4}`]);
  if (payout.reference) rows.push(["Bank reference (UTR)", payout.reference as string]);
  if (count) rows.push(["Bookings", String(count)]);
  return page(`Payout sent: ${amount}`, "It should reach your bank within 1–2 working days.", [
    { kind: "heading", text: "We've sent your payout" },
    { kind: "text", text: `Hi ${host.first_name}, your earnings are on their way to your bank account.` },
    { kind: "details", rows },
    { kind: "button", label: "See earnings", url: siteUrl("/host/earnings"), secondary: true },
  ]);
}

/** The day before the shoot: where to go and who to call, for the booker. */
async function bookingReminder(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b || b.status !== "confirmed" || new Date(b.start_at).getTime() < Date.now()) return null;
  const contact: [string, string][] = [["Host", b.host.name]];
  if (b.host.phone) contact.push(["Host phone", b.host.phone]);
  return page(`Tomorrow: ${b.location.title}`, `Your shoot is coming up. Address and host contact inside.`, [
    { kind: "heading", text: "Your shoot is tomorrow" },
    { kind: "text", text: `Hi ${b.booker.first_name}, a quick reminder with everything you need for the day.` },
    { kind: "details", rows: [...bookingRows(b, { exact: true }), ...contact] },
    { kind: "button", label: "View booking", url: bookerBooking(b) },
    { kind: "text", muted: true, text: "Running late or need something? Message your host from the booking page." },
  ]);
}

/** The day before the shoot, for the host: who is coming and how many. */
async function hostBookingReminder(data: Data): Promise<BuiltEmail | null> {
  const b = await booking(data);
  if (!b || b.status !== "confirmed" || new Date(b.start_at).getTime() < Date.now()) return null;
  const contact: [string, string][] = [["Booked by", b.booker.name]];
  if (b.booker.phone) contact.push(["Booker phone", b.booker.phone]);
  return page(`Tomorrow: shoot at ${b.location.title}`, `A shoot is coming up at your place.`, [
    { kind: "heading", text: "You have a shoot tomorrow" },
    { kind: "text", text: `Hi ${b.host.first_name}, here are the details so your place is ready.` },
    { kind: "details", rows: [...bookingRows(b, { exact: true, forHost: true }), ...contact] },
    { kind: "button", label: "View booking", url: hostBooking(b) },
  ]);
}

/** After onboarding: what to do first. Hosts (people who own a place) get the hosting version. */
async function welcome(recipientId: string): Promise<BuiltEmail | null> {
  const person = await personOf(recipientId);
  const { data: prefs } = await adminClient.from("user_preferences").select("professions, cities").eq("user_id", recipientId).maybeSingle();
  const owner = ((prefs?.professions as string[] | undefined) ?? []).includes("location_owner");
  const city = ((prefs?.cities as string[] | undefined) ?? [])[0];
  if (owner) {
    return page(`Welcome to ${brand()}, ${person.first_name}`, "List your place and start getting shoot bookings.", [
      { kind: "heading", text: `Welcome to ${brand()}, ${person.first_name}` },
      { kind: "text", text: `${brand()} is where film crews, photographers and creators find places to shoot. Here's how hosting works:` },
      { kind: "details", rows: [["1. List your place", "Photos, what's there, your prices and times."], ["2. We review it", "Usually within a couple of days."], ["3. Get bookings", "Accept requests, get paid after the shoot."]] },
      { kind: "button", label: "List your place", url: siteUrl("/host") },
      { kind: "text", muted: true, text: "Prefer a hand with it? Ask for a callback from the hosting page and our team will call you." },
    ]);
  }
  return page(`Welcome to ${brand()}, ${person.first_name}`, "Find a place for your next shoot.", [
    { kind: "heading", text: `Welcome to ${brand()}, ${person.first_name}` },
    { kind: "text", text: "Homes, studios, rooftops and more, ready for your next shoot." },
    { kind: "details", rows: [["Search", city ? `Start with places in ${city}, or anywhere you shoot.` : "By city, area or shoot type."], ["Ask", "Message hosts before you book."], ["Book", "Pay securely; the address comes with your confirmation."]] },
    { kind: "button", label: "Find a place", url: siteUrl(city ? `/search?city=${encodeURIComponent(city)}` : "/search") },
  ]);
}

/**
 * The team answered a support chat. Sent a little after the reply, and only if the person still
 * hasn't read it in the app; shows every team reply they haven't seen yet (never internal notes).
 */
async function supportReply(data: Data, recipientId: string): Promise<BuiltEmail | null> {
  const ticketId = str(data.ticketId);
  if (!ticketId) return null;
  const { data: ticket } = await adminClient
    .from("support_tickets")
    .select("id, ref, user_id, topic_title, customer_last_read_at")
    .eq("id", ticketId)
    .maybeSingle();
  if (!ticket || ticket.user_id !== recipientId) return null;
  let query = adminClient
    .from("support_messages")
    .select("body, created_at")
    .eq("ticket_id", ticketId)
    .eq("author", "team")
    .eq("is_internal", false)
    .order("created_at", { ascending: true })
    .limit(5);
  if (ticket.customer_last_read_at) query = query.gt("created_at", ticket.customer_last_read_at as string);
  const { data: unread } = await query;
  const replies = (unread ?? []) as { body: string; created_at: string }[];
  if (replies.length === 0) return null; // already read in the app
  const person = await personOf(recipientId);
  const ref = ticket.ref as string;
  const topic = (ticket.topic_title as string) || "your question";
  const blocks: Block[] = [
    { kind: "heading", text: `We replied to your chat` },
    { kind: "text", text: `Hi ${person.first_name}, here's our reply about ${topic.toLowerCase()} (${ref}).` },
  ];
  for (const reply of replies) {
    blocks.push({ kind: "note", text: reply.body.length > 1200 ? `${reply.body.slice(0, 1200)}…` : reply.body });
  }
  blocks.push(
    { kind: "button", label: "Open the chat", url: siteUrl(`/account/support/${ticketId}`) },
    { kind: "text", muted: true, text: "Reply in the app or on the website so the whole conversation stays in one place." }
  );
  return page(`${brand()} support replied (${ref})`, replies[replies.length - 1]!.body.slice(0, 90), blocks);
}

/** Renders a template for its recipient. Null means "don't send" (the moment has passed). */
export async function buildEmail(template: EmailTemplate, data: Data, recipientId: string): Promise<BuiltEmail | null> {
  switch (template) {
    case "quote_request_sent":
      return quoteRequestSent(data);
    case "quote_ready":
      return quoteReady(data);
    case "booking_confirmed":
      return bookingConfirmed(data);
    case "booking_declined":
      return bookingDeclined(data);
    case "booking_cancelled":
      return bookingCancelled(data, recipientId);
    case "payment_success":
      return paymentSuccess(data);
    case "payment_failed":
      return paymentFailed(data);
    case "refund_processed":
      return refundProcessed(data);
    case "host_booking_request":
      return hostBookingRequest(data);
    case "host_quote_request":
      return hostQuoteRequest(data);
    case "host_booking_confirmed":
      return hostBookingConfirmed(data);
    case "host_booking_cancelled":
      return hostBookingCancelled(data, recipientId);
    case "listing_submitted":
    case "listing_approved":
    case "listing_rejected":
    case "listing_suspended":
    case "listing_restored":
      return listingEmail(template, data);
    case "payout_sent":
      return payoutSent(data);
    case "booking_reminder":
      return bookingReminder(data);
    case "host_booking_reminder":
      return hostBookingReminder(data);
    case "host_request_reminder":
      return hostRequestReminder(data);
    case "booking_details":
      return bookingDetails(data);
    case "host_booking_details":
      return hostBookingDetails(data);
    case "receipt_document":
    case "invoice_document":
    case "credit_note_document":
      return documentEmail(template, data);
    case "welcome":
      return welcome(recipientId);
    case "support_reply":
      return supportReply(data, recipientId);
    default:
      // Sign-in emails are built and sent by the auth hook only.
      return null;
  }
}
