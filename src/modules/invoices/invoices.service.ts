import { NotFoundError, ValidationError } from "../../errors/AppError";
import { renderLayout } from "../email/layout";
import { adminClient } from "../../lib/supabase";
import { sendEmail } from "../outreach/email";
import { smtpCredentials } from "../outreach/channels.service";
import { amountInWords, renderPdf, type PdfDocInput } from "./pdf";
import { clearLogoCache, logoFromRow, paperLogo, type LogoMode } from "./logo";
import { financialYear, nextDocumentNumber } from "../numbering/numbering.service";
export { financialYear } from "../numbering/numbering.service";

/**
 * Invoices: one tax invoice per paid booking, for the full amount the booker paid. See the
 * migration (20261118120000_invoices.sql) for the rules.
 */

export interface InvoiceSettings {
  id: string;
  legal_name: string | null;
  trade_name: string | null;
  gstin: string | null;
  pan: string | null;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state: string | null;
  state_code: string | null;
  postal_code: string | null;
  country: string;
  email: string | null;
  phone: string | null;
  website: string | null;
  number_prefix: string;
  sac_code: string | null;
  tax_label: string;
  notes: string | null;
  terms: string | null;
  signatory: string | null;
  auto_send: boolean;
  /** The logo on the papers: the brand wordmark, an uploaded image, or none (see ./logo). */
  logo_mode: LogoMode;
  logo_mime: string | null;
  logo_updated_at: string | null;
  updated_at: string;
}

const SETTINGS_COLUMNS = `id, legal_name, trade_name, gstin, pan, address_line1, address_line2, city, state, state_code, postal_code, country,
  email, phone, website, number_prefix, sac_code, tax_label, notes, terms, signatory, auto_send, logo_mode, logo_mime, logo_updated_at, updated_at`;

export async function getInvoiceSettings(): Promise<InvoiceSettings> {
  const { data, error } = await adminClient.from("invoice_settings").select(SETTINGS_COLUMNS).eq("singleton", true).maybeSingle();
  if (error) throw error;
  if (data) return data as InvoiceSettings;
  const { data: created, error: e2 } = await adminClient.from("invoice_settings").insert({ singleton: true }).select(SETTINGS_COLUMNS).single();
  if (e2) throw e2;
  return created as InvoiceSettings;
}

/** What's still missing before invoices can be issued (company name and address). */
export function missingSettings(s: InvoiceSettings): string[] {
  const missing: string[] = [];
  if (!s.legal_name) missing.push("legal name");
  if (!s.address_line1 || !s.city || !s.state || !s.postal_code) missing.push("address");
  return missing;
}

export async function updateInvoiceSettings(patch: Partial<Omit<InvoiceSettings, "id" | "updated_at">>, adminId: string): Promise<InvoiceSettings> {
  const current = await getInvoiceSettings();
  if (patch.logo_mode === "custom" && current.logo_mode !== "custom") {
    const { data } = await adminClient.from("invoice_settings").select("logo_image").eq("id", current.id).maybeSingle();
    if (!(data as { logo_image?: string | null } | null)?.logo_image) throw new ValidationError("Upload a logo first.");
  }
  const { error } = await adminClient.from("invoice_settings").update({ ...patch, updated_by: adminId }).eq("id", current.id);
  if (error) {
    if (error.code === "23514") throw new ValidationError("Some details aren't valid. Check the GSTIN, PAN, state code and SAC code.");
    throw error;
  }
  if (patch.logo_mode) clearLogoCache();
  return getInvoiceSettings();
}

// -- Financial year and numbers --------------------------------------------------------------------

/** The default pattern, for the template preview (Settings -> Numbering decides real numbers). */
export function invoiceNumber(prefix: string, fy: string, seq: number): string {
  return `${prefix}/${fy}/${String(seq).padStart(4, "0")}`;
}

// -- Shapes ------------------------------------------------------------------------------------------

export interface Party {
  name: string;
  legal_name?: string | null;
  company?: string | null;
  gstin?: string | null;
  pan?: string | null;
  address: string[];
  state?: string | null;
  state_code?: string | null;
  email?: string | null;
  phone?: string | null;
  website?: string | null;
}

export interface InvoiceDetails {
  booking_ref: string;
  listing: string;
  city: string | null;
  booking_type: string;
  when: string;
  payment_ref: string | null;
  payment_method: string | null;
  paid_at: string | null;
}

export interface Invoice {
  id: string;
  number: string;
  fy: string;
  booking_id: string;
  payment_id: string | null;
  user_id: string | null;
  issued_at: string;
  seller: Party;
  billed_to: Party;
  details: InvoiceDetails;
  currency: string;
  subtotal_minor_units: number;
  discount_minor_units: number;
  coupon_code: string | null;
  service_fee_minor_units: number;
  tax_minor_units: number;
  tax_rate_bps: number | null;
  total_minor_units: number;
  tax_label: string;
  sac_code: string | null;
  delivery_status: "pending" | "sent" | "failed";
  sent_via: "auto" | "manual" | null;
  sent_at: string | null;
  sent_to: string | null;
  send_count: number;
  last_error: string | null;
}

const INVOICE_COLUMNS = `id, number, fy, booking_id, payment_id, user_id, issued_at, seller, billed_to, details, currency, subtotal_minor_units,
  discount_minor_units, coupon_code, service_fee_minor_units, tax_minor_units, tax_rate_bps, total_minor_units, tax_label, sac_code,
  delivery_status, sent_via, sent_at, sent_to, send_count, last_error`;

const TYPE_LABEL: Record<string, string> = { hourly: "Hourly", half_day: "Half day", day: "Full day", multi_day: "Multiple days" };
const METHOD_LABEL: Record<string, string> = { upi: "UPI", credit_card: "Credit card", debit_card: "Debit card", net_banking: "Net banking", wallet: "Wallet" };

function when(start: string, end: string, tz: string): string {
  const d = (x: string) => new Date(x).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: tz });
  const t = (x: string) => new Date(x).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: tz });
  return d(start) === d(end) ? `${d(start)}, ${t(start)}–${t(end)}` : `${d(start)} ${t(start)} – ${d(end)} ${t(end)}`;
}

const SETTLED = ["success", "partially_refunded", "refunded"];

/** "Pine forest cottage, Chail", without repeating a city the title already names. */
export function placeLabel(title: string | null | undefined, city: string | null | undefined): string {
  const t = (title ?? "").trim();
  const c = (city ?? "").trim();
  if (!c || t.toLowerCase().includes(c.toLowerCase())) return t || c;
  return t ? `${t}, ${c}` : c;
}

async function emailOf(userId: string): Promise<string | null> {
  const { data } = await adminClient.auth.admin.getUserById(userId);
  return data?.user?.email ?? null;
}

interface PaidBooking {
  payment: { id: string; booking_id: string; status: string; amount_minor_units: number; currency: string; method: string | null; provider_order_id: string | null; updated_at: string; created_at: string };
  booking: {
    id: string;
    booking_code: string;
    status: string;
    booker_id: string;
    booking_type: string;
    start_at: string;
    end_at: string;
    base_amount_minor_units: number;
    platform_fee_minor_units: number;
    tax_minor_units: number;
    discount_minor_units: number;
    total_amount_minor_units: number;
    currency: string;
    coupon: { code: string } | null;
    location: { id: string; title: string; city: string | null; timezone: string } | null;
  };
}

async function loadPaid(paymentId: string): Promise<PaidBooking | null> {
  const { data, error } = await adminClient
    .from("payments")
    .select(
      `id, booking_id, status, amount_minor_units, currency, method, provider_order_id, created_at, updated_at,
       booking:bookings(id, booking_code, status, booker_id, booking_type, start_at, end_at, base_amount_minor_units, platform_fee_minor_units, tax_minor_units,
         discount_minor_units, total_amount_minor_units, currency, coupon:coupons(code), location:locations(id, title, city, timezone))`
    )
    .eq("id", paymentId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const { booking, ...payment } = data as unknown as PaidBooking["payment"] & { booking: PaidBooking["booking"] | null };
  if (!booking || !SETTLED.includes(payment.status)) return null;
  return { payment, booking };
}

function sellerFrom(s: InvoiceSettings): Party {
  return {
    name: s.trade_name || s.legal_name || "",
    legal_name: s.legal_name,
    gstin: s.gstin,
    pan: s.pan,
    address: [s.address_line1, s.address_line2, [s.city, s.state, s.postal_code].filter(Boolean).join(", "), s.country].filter((x): x is string => Boolean(x)),
    state: s.state,
    state_code: s.state_code,
    email: s.email,
    phone: s.phone,
    website: s.website,
  };
}

async function billedToFor(userId: string): Promise<Party> {
  const [{ data: p }, { data: billing }, email] = await Promise.all([
    adminClient
      .from("profiles")
      .select("first_name, last_name, phone, address_line1, address_line2, address_city, address_region, address_postal_code, address_country")
      .eq("id", userId)
      .maybeSingle(),
    adminClient.from("user_billing_profiles").select("company_name, gst_number").eq("user_id", userId).maybeSingle(),
    emailOf(userId),
  ]);
  const prof = (p ?? {}) as Record<string, string | null>;
  const bill = (billing ?? {}) as { company_name?: string | null; gst_number?: string | null };
  const name = [prof.first_name, prof.last_name].filter(Boolean).join(" ") || email || "Customer";
  return {
    name,
    company: bill.company_name ?? null,
    gstin: bill.gst_number ?? null,
    address: [prof.address_line1, prof.address_line2, [prof.address_city, prof.address_region, prof.address_postal_code].filter(Boolean).join(", "), prof.address_country].filter(
      (x): x is string => Boolean(x)
    ),
    state: prof.address_region ?? null,
    email,
    phone: prof.phone ?? null,
  };
}

/** Bookings that have been accepted: an invoice is due once they are paid too. */
const INVOICEABLE = ["confirmed", "completed"];

/**
 * Issues the tax invoice for a booking (once), then emails it if sending is on and email works.
 *
 * A tax invoice is due when the booking is BOTH confirmed and paid, whichever comes last: an
 * instant booking is confirmed first and paid after; a request is paid first (that money is an
 * advance, covered by a receipt) and confirmed when the host accepts. A request the host never
 * accepts gets a receipt and, on refund, no invoice at all.
 *
 * Returns null when nothing is due yet, or when the template isn't complete: those bookings are
 * listed as waiting and can be issued in one go once it is. Never throws into the booking or
 * payment flow (callers guard it too).
 */
export async function issueInvoiceForBooking(bookingId: string, opts: { send?: boolean } = {}): Promise<Invoice | null> {
  const existing = await adminClient.from("invoices").select(INVOICE_COLUMNS).eq("booking_id", bookingId).maybeSingle();
  if (existing.data) return existing.data as Invoice;
  const { data: pay } = await adminClient
    .from("payments")
    .select("id")
    .eq("booking_id", bookingId)
    .in("status", SETTLED)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!pay) return null;
  return issueInvoiceForPayment((pay as { id: string }).id, opts);
}

/** As issueInvoiceForBooking, starting from the payment. Nothing happens until the booking is accepted. */
export async function issueInvoiceForPayment(paymentId: string, opts: { send?: boolean } = {}): Promise<Invoice | null> {
  const paid = await loadPaid(paymentId);
  if (!paid) return null;
  const existing = await adminClient.from("invoices").select(INVOICE_COLUMNS).eq("booking_id", paid.booking.id).maybeSingle();
  if (existing.data) return existing.data as Invoice;
  if (!INVOICEABLE.includes(paid.booking.status)) return null;

  const settings = await getInvoiceSettings();
  if (missingSettings(settings).length) return null;

  const issuedAt = new Date();
  const next = await nextDocumentNumber("invoice", issuedAt);
  const b = paid.booking;
  const taxable = b.base_amount_minor_units - b.discount_minor_units + b.platform_fee_minor_units;
  const row = {
    number: next.number,
    fy: financialYear(issuedAt),
    period: next.period,
    sequence: next.sequence,
    booking_id: b.id,
    payment_id: paid.payment.id,
    user_id: b.booker_id,
    issued_at: issuedAt.toISOString(),
    seller: sellerFrom(settings),
    billed_to: await billedToFor(b.booker_id),
    details: {
      booking_ref: b.booking_code,
      listing: b.location?.title ?? "Location booking",
      city: b.location?.city ?? null,
      booking_type: TYPE_LABEL[b.booking_type] ?? b.booking_type,
      when: when(b.start_at, b.end_at, b.location?.timezone ?? "Asia/Kolkata"),
      payment_ref: paid.payment.provider_order_id,
      payment_method: paid.payment.method ? (METHOD_LABEL[paid.payment.method] ?? paid.payment.method) : null,
      paid_at: paid.payment.updated_at,
    } satisfies InvoiceDetails,
    currency: b.currency,
    subtotal_minor_units: b.base_amount_minor_units,
    discount_minor_units: b.discount_minor_units,
    coupon_code: b.coupon?.code ?? null,
    service_fee_minor_units: b.platform_fee_minor_units,
    tax_minor_units: b.tax_minor_units,
    tax_rate_bps: taxable > 0 && b.tax_minor_units > 0 ? Math.round((b.tax_minor_units * 10_000) / taxable / 25) * 25 : null,
    total_minor_units: b.total_amount_minor_units,
    tax_label: settings.tax_label,
    sac_code: settings.sac_code,
  };
  const { data: inserted, error } = await adminClient.from("invoices").insert(row).select(INVOICE_COLUMNS).single();
  if (error) {
    // Two paths raced (payment settled as the host accepted): the other one issued it.
    if (error.code === "23505") return ((await adminClient.from("invoices").select(INVOICE_COLUMNS).eq("booking_id", b.id).single()).data as Invoice) ?? null;
    throw error;
  }
  const invoice = inserted as Invoice;
  await adminClient.from("invoice_events").insert({ invoice_id: invoice.id, kind: "issued" });
  if ((opts.send ?? true) && settings.auto_send) {
    return (await sendInvoice(invoice.id, { via: "auto" }).catch(() => null)) ?? invoice;
  }
  return invoice;
}

// -- PDF ---------------------------------------------------------------------------------------------

function partyLines(p: Party, kind: "seller" | "buyer"): string[] {
  return [
    ...(kind === "seller" && p.legal_name && p.legal_name !== p.name ? [p.legal_name] : []),
    ...(kind === "buyer" && p.company ? [p.company] : []),
    ...p.address,
    ...(p.gstin ? [`GSTIN: ${p.gstin}`] : []),
    ...(kind === "seller" && p.pan ? [`PAN: ${p.pan}`] : []),
    ...(p.state_code ? [`State code: ${p.state_code}`] : []),
    [p.email, p.phone].filter(Boolean).join(" · "),
    ...(p.website ? [p.website] : []),
  ].filter(Boolean);
}

const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

export function invoicePdfInput(inv: Invoice, settings: Pick<InvoiceSettings, "notes" | "terms" | "signatory">): PdfDocInput {
  const intraState = Boolean(inv.seller.state && inv.billed_to.state && inv.seller.state.trim().toLowerCase() === inv.billed_to.state.trim().toLowerCase());
  const rate = inv.tax_rate_bps ? inv.tax_rate_bps / 100 : null;
  const taxable = inv.subtotal_minor_units - inv.discount_minor_units + inv.service_fee_minor_units;
  const taxLines: PdfDocInput["totals"] = [];
  if (inv.tax_minor_units > 0) {
    if (intraState) {
      const cgst = Math.round(inv.tax_minor_units / 2);
      taxLines.push({ label: `CGST${rate ? ` @ ${rate / 2}%` : ""}`, amount: cgst }, { label: `SGST${rate ? ` @ ${rate / 2}%` : ""}`, amount: inv.tax_minor_units - cgst });
    } else {
      taxLines.push({ label: `${inv.tax_label === "GST" ? "IGST" : inv.tax_label}${rate ? ` @ ${rate}%` : ""}`, amount: inv.tax_minor_units });
    }
  }
  return {
    title: "TAX INVOICE",
    number: inv.number,
    date: fmtDate(inv.issued_at),
    seller: { name: inv.seller.name, lines: partyLines(inv.seller, "seller") },
    billedTo: { name: inv.billed_to.name, lines: partyLines(inv.billed_to, "buyer") },
    details: [
      ["Booking", inv.details.booking_ref],
      ["Location", placeLabel(inv.details.listing, inv.details.city)],
      ["When", inv.details.when],
      ["Type", inv.details.booking_type],
      ...(inv.details.paid_at ? ([["Paid", `${fmtDate(inv.details.paid_at)}${inv.details.payment_method ? ` · ${inv.details.payment_method}` : ""}`]] as [string, string][]) : []),
      ...(inv.details.payment_ref ? ([["Payment ref", inv.details.payment_ref]] as [string, string][]) : []),
    ],
    lines: [
      { description: `Location booking: ${inv.details.listing} (${inv.details.booking_type}, ${inv.details.when})`, sac: inv.sac_code, amount: inv.subtotal_minor_units },
      ...(inv.discount_minor_units > 0 ? [{ description: `Discount${inv.coupon_code ? ` (offer ${inv.coupon_code})` : ""}`, amount: inv.discount_minor_units, negative: true }] : []),
      ...(inv.service_fee_minor_units > 0 ? [{ description: "Service fee", sac: inv.sac_code, amount: inv.service_fee_minor_units }] : []),
    ],
    totals: [{ label: "Taxable value", amount: taxable }, ...taxLines, { label: "Total (INR)", amount: inv.total_minor_units, strong: true }],
    amountInWords: amountInWords(inv.total_minor_units),
    notes: settings.notes,
    terms: settings.terms,
    signatory: settings.signatory,
    footer: `${inv.number} · This is a computer-generated invoice.`,
  };
}

export async function invoicePdf(inv: Invoice): Promise<Uint8Array> {
  return renderPdf({ ...invoicePdfInput(inv, await getInvoiceSettings()), logo: await paperLogo() });
}

/** A made-up invoice with the given template, for the template editor's preview. */
export async function previewPdf(settings: InvoiceSettings): Promise<Uint8Array> {
  const now = new Date().toISOString();
  const sample: Invoice = {
    id: "preview",
    number: invoiceNumber(settings.number_prefix, financialYear(new Date()), 1),
    fy: financialYear(new Date()),
    booking_id: "preview",
    payment_id: null,
    user_id: null,
    issued_at: now,
    seller: sellerFrom(settings),
    billed_to: { name: "Aditi Sharma", company: "Lantern Films Pvt Ltd", gstin: "27AABCL1234F1Z5", address: ["4th Floor, Kamala Mills", "Lower Parel, Mumbai, Maharashtra 400013", "India"], state: "Maharashtra", email: "aditi@example.com", phone: "+91 98765 43210" },
    details: { booking_ref: "HKB-7Q4M9KX", listing: "Sunlit heritage bungalow", city: "Mumbai", booking_type: "Hourly", when: "21 Nov 2026, 10:00–14:00", payment_ref: "pb_3f2a9c1b", payment_method: "UPI", paid_at: now },
    currency: "INR",
    subtotal_minor_units: 600_000,
    discount_minor_units: 60_000,
    coupon_code: "MONSOON10",
    service_fee_minor_units: 27_000,
    tax_minor_units: 102_060,
    tax_rate_bps: 1800,
    total_minor_units: 669_060,
    tax_label: settings.tax_label,
    sac_code: settings.sac_code,
    delivery_status: "pending",
    sent_via: null,
    sent_at: null,
    sent_to: null,
    send_count: 0,
    last_error: null,
  };
  // The draft's logo choice, with the uploaded image if it picks "custom".
  const { data: img } = await adminClient.from("invoice_settings").select("logo_image, logo_mime").eq("singleton", true).maybeSingle();
  const logo = logoFromRow({ logo_mode: settings.logo_mode, ...((img as { logo_image: string | null; logo_mime: string | null } | null) ?? { logo_image: null, logo_mime: null }) });
  return renderPdf({ ...invoicePdfInput(sample, settings), logo });
}

// -- Sending -------------------------------------------------------------------------------------------

export async function getInvoice(id: string): Promise<Invoice> {
  const { data, error } = await adminClient.from("invoices").select(INVOICE_COLUMNS).eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data) throw new NotFoundError("Invoice not found.");
  return data as Invoice;
}

export async function emailReady(): Promise<boolean> {
  return Boolean(await smtpCredentials().catch(() => null));
}

function invoiceEmail(name: string, listing: string, when: string, number: string, total: string, seller: string): { html: string; text: string } {
  const e = renderLayout({
    subject: `Invoice ${number}`,
    preheader: `Your tax invoice for ${listing} is attached.`,
    blocks: [
      { kind: "heading", text: "Your invoice" },
      { kind: "text", text: `Hi ${name.split(" ")[0] || "there"}, thanks for booking ${listing}. Your tax invoice is attached as a PDF.` },
      { kind: "details", rows: [["Invoice", number], ["Booking", when], ["Total", total], ["Issued by", seller]] },
    ],
  });
  return { html: e.html, text: e.text };
}

function receiptEmail(name: string): { html: string; text: string } {
  const e = renderLayout({
    subject: "Your payment receipt",
    preheader: "Your payment receipt is attached.",
    blocks: [
      { kind: "heading", text: "Your payment receipt" },
      { kind: "text", text: `Hi ${name.split(" ")[0] || "there"}, your payment receipt is attached as a PDF.` },
    ],
  });
  return { html: e.html, text: e.text };
}

/** Emails the invoice PDF. `via: "auto"` on issue; "manual" when someone on the team sends it. */
export async function sendInvoice(id: string, opts: { via: "auto" | "manual"; to?: string | null; actorId?: string }): Promise<Invoice> {
  const invoice = await getInvoice(id);
  const to = opts.to?.trim() || invoice.billed_to.email;
  if (!to) throw new ValidationError("This booker has no email address. Enter one to send it to.");
  if (!(await emailReady())) {
    if (opts.via === "manual") throw new ValidationError("Email isn't connected. Connect an SMTP server under Messaging → Email first.");
    return invoice; // stays pending
  }
  const pdf = Buffer.from(await invoicePdf(invoice));
  const sellerName = invoice.seller.name;
  const total = `INR ${(invoice.total_minor_units / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;
  try {
    await sendEmail({
      to,
      subject: `Invoice ${invoice.number} from ${sellerName}`,
      ...invoiceEmail(invoice.billed_to.name, invoice.details.listing, invoice.details.when, invoice.number, total, sellerName),
      attachments: [{ filename: `${invoice.number.replace(/\//g, "-")}.pdf`, content: pdf, contentType: "application/pdf" }],
    });
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 300) : "Sending failed.";
    await adminClient.from("invoices").update({ delivery_status: "failed", last_error: message }).eq("id", id);
    await adminClient.from("invoice_events").insert({ invoice_id: id, kind: "failed", to_email: to, actor_id: opts.actorId ?? null, error: message });
    if (opts.via === "manual") throw new ValidationError(`The email didn't go: ${message}`);
    return getInvoice(id);
  }
  await adminClient
    .from("invoices")
    .update({ delivery_status: "sent", sent_via: opts.via, sent_at: new Date().toISOString(), sent_to: to, send_count: invoice.send_count + 1, last_error: null })
    .eq("id", id);
  await adminClient.from("invoice_events").insert({ invoice_id: id, kind: opts.via === "auto" ? "sent_auto" : "sent_manual", to_email: to, actor_id: opts.actorId ?? null });
  return getInvoice(id);
}

/**
 * The invoice went out attached to another email: an instant booking gets its receipt and invoice together
 * in the "Payment received" email. Records it the way `sendInvoice` does. Never throws into the send.
 */
export async function recordAttachedInvoice(id: string, to: string, failure?: string): Promise<void> {
  try {
    const invoice = await getInvoice(id);
    if (failure !== undefined) {
      if (invoice.delivery_status === "sent") return; // the team sent it by hand meanwhile
      await adminClient.from("invoices").update({ delivery_status: "failed", last_error: failure.slice(0, 300) }).eq("id", id);
      await adminClient.from("invoice_events").insert({ invoice_id: id, kind: "failed", to_email: to, error: failure.slice(0, 300) });
      return;
    }
    await adminClient
      .from("invoices")
      .update({ delivery_status: "sent", sent_via: invoice.sent_via ?? "auto", sent_at: new Date().toISOString(), sent_to: to, send_count: invoice.send_count + 1, last_error: null })
      .eq("id", id);
    await adminClient.from("invoice_events").insert({ invoice_id: id, kind: "sent_auto", to_email: to });
  } catch (error) {
    console.error(`Sending of invoice ${id} not recorded:`, error);
  }
}

// -- Lists -----------------------------------------------------------------------------------------------

export type InvoiceFilter = "all" | "pending" | "sent_auto" | "sent_manual" | "failed";

export async function listInvoices(q: { filter: InvoiceFilter; search?: string; page: number; pageSize: number }): Promise<{ data: Invoice[]; total: number }> {
  const from = (q.page - 1) * q.pageSize;
  let query = adminClient.from("invoices").select(INVOICE_COLUMNS, { count: "exact" }).order("issued_at", { ascending: false }).range(from, from + q.pageSize - 1);
  if (q.filter === "pending") query = query.eq("delivery_status", "pending");
  if (q.filter === "failed") query = query.eq("delivery_status", "failed");
  if (q.filter === "sent_auto") query = query.eq("delivery_status", "sent").eq("sent_via", "auto");
  if (q.filter === "sent_manual") query = query.eq("delivery_status", "sent").eq("sent_via", "manual");
  if (q.search) {
    const term = q.search.replace(/[%,()]/g, "");
    query = query.or(`number.ilike.%${term}%,sent_to.ilike.%${term}%,billed_to->>name.ilike.%${term}%,billed_to->>email.ilike.%${term}%`);
  }
  const { data, error, count } = await query;
  if (error) throw error;
  return { data: (data ?? []) as Invoice[], total: count ?? 0 };
}

export async function invoiceCounts(): Promise<Record<InvoiceFilter | "waiting", number>> {
  const count = async (f: (q: ReturnType<typeof base>) => ReturnType<typeof base>) => (await f(base())).count ?? 0;
  const base = () => adminClient.from("invoices").select("id", { count: "exact", head: true });
  const [all, pending, failed, sentAuto, sentManual, waiting] = await Promise.all([
    count((q) => q),
    count((q) => q.eq("delivery_status", "pending")),
    count((q) => q.eq("delivery_status", "failed")),
    count((q) => q.eq("delivery_status", "sent").eq("sent_via", "auto")),
    count((q) => q.eq("delivery_status", "sent").eq("sent_via", "manual")),
    paymentsWithoutInvoice().then((p) => p.length),
  ]);
  return { all, pending, failed, sent_auto: sentAuto, sent_manual: sentManual, waiting };
}

export async function invoiceEvents(id: string) {
  const { data, error } = await adminClient
    .from("invoice_events")
    .select("id, kind, to_email, error, created_at, actor:profiles!actor_id(first_name, last_name)")
    .eq("invoice_id", id)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data ?? [];
}

/** Accepted, paid bookings that don't have an invoice yet (e.g. paid before the template was filled in). */
async function paymentsWithoutInvoice(): Promise<string[]> {
  const [{ data: pays, error }, { data: invs, error: e2 }] = await Promise.all([
    adminClient
      .from("payments")
      .select("id, booking_id, booking:bookings!inner(status)")
      .in("status", SETTLED)
      .in("booking.status", INVOICEABLE)
      .order("created_at", { ascending: true })
      .limit(5000),
    adminClient.from("invoices").select("booking_id").limit(20000),
  ]);
  if (error) throw error;
  if (e2) throw e2;
  const have = new Set((invs ?? []).map((i: { booking_id: string }) => i.booking_id));
  const out: string[] = [];
  for (const p of (pays ?? []) as { id: string; booking_id: string }[]) {
    if (have.has(p.booking_id)) continue;
    have.add(p.booking_id);
    out.push(p.id);
  }
  return out;
}

/**
 * Issues every missing invoice. They're left "pending to send" rather than emailed, so bookings paid
 * long ago don't all get an email at once: the team reviews them and sends them from the list.
 */
export async function issueMissingInvoices(): Promise<{ issued: number }> {
  const settings = await getInvoiceSettings();
  const missing = missingSettings(settings);
  if (missing.length) throw new ValidationError(`Fill in the invoice template first (${missing.join(", ")}).`);
  let issued = 0;
  for (const paymentId of await paymentsWithoutInvoice()) {
    if (await issueInvoiceForPayment(paymentId, { send: false })) issued++;
  }
  return { issued };
}

/** Sends every invoice still waiting to be emailed. */
export async function sendPending(actorId: string): Promise<{ sent: number; failed: number }> {
  if (!(await emailReady())) throw new ValidationError("Email isn't connected. Connect an SMTP server under Messaging → Email first.");
  const { data } = await adminClient.from("invoices").select("id").in("delivery_status", ["pending", "failed"]).limit(500);
  let sent = 0;
  let failed = 0;
  for (const { id } of (data ?? []) as { id: string }[]) {
    const inv = await sendInvoice(id, { via: "manual", actorId }).catch(() => null);
    if (inv?.delivery_status === "sent") sent++;
    else failed++;
  }
  return { sent, failed };
}

// -- The booker's own ------------------------------------------------------------------------------------

export async function myInvoices(userId: string): Promise<Pick<Invoice, "id" | "number" | "booking_id" | "issued_at" | "total_minor_units" | "currency">[]> {
  const { data, error } = await adminClient.from("invoices").select("id, number, booking_id, issued_at, total_minor_units, currency").eq("user_id", userId).order("issued_at", { ascending: false });
  if (error) throw error;
  return (data ?? []) as Pick<Invoice, "id" | "number" | "booking_id" | "issued_at" | "total_minor_units" | "currency">[];
}

export async function myInvoice(userId: string, id: string): Promise<Invoice> {
  const invoice = await getInvoice(id);
  if (invoice.user_id !== userId) throw new NotFoundError("Invoice not found.");
  return invoice;
}

// -- Receipts (proof of payment, one numbered receipt per settled payment) -----------------------------

export interface ReceiptRow {
  payment_id: string;
  booking_id: string;
  receipt_number: string | null;
  booking_code: string | null;
  amount_minor_units: number;
  refunded_minor_units: number;
  currency: string;
  status: string;
  method: string | null;
  paid_at: string;
  booker: { id: string; first_name: string | null; last_name: string | null } | null;
  listing: string | null;
  invoice_number: string | null;
  last_sent_at: string | null;
}

export interface Receipt {
  id: string;
  number: string;
  payment_id: string;
  booking_id: string;
  user_id: string | null;
  issued_at: string;
  amount_minor_units: number;
  currency: string;
  method: string | null;
  seller: Party;
  received_from: Party;
  details: InvoiceDetails;
}
const RECEIPT_COLUMNS = "id, number, payment_id, booking_id, user_id, issued_at, amount_minor_units, currency, method, seller, received_from, details";

/**
 * The numbered receipt for a settled payment, issued the first time it's asked for (normally the
 * moment the payment succeeds). A receipt needs no complete template: if the company details are
 * still empty it shows the trade name the brand uses, and the invoice follows once they're filled in.
 */
export async function issueReceiptForPayment(paymentId: string): Promise<Receipt | null> {
  const existing = await adminClient.from("receipts").select(RECEIPT_COLUMNS).eq("payment_id", paymentId).maybeSingle();
  if (existing.data) return existing.data as Receipt;
  const paid = await loadPaid(paymentId);
  if (!paid) return null;
  const settings = await getInvoiceSettings();
  const b = paid.booking;
  const paidAt = new Date(paid.payment.updated_at);
  const next = await nextDocumentNumber("receipt", paidAt);
  const method = paid.payment.method ? (METHOD_LABEL[paid.payment.method] ?? paid.payment.method) : null;
  const { data, error } = await adminClient
    .from("receipts")
    .insert({
      number: next.number,
      period: next.period,
      sequence: next.sequence,
      payment_id: paid.payment.id,
      booking_id: b.id,
      user_id: b.booker_id,
      issued_at: paidAt.toISOString(),
      amount_minor_units: paid.payment.amount_minor_units,
      currency: paid.payment.currency,
      method,
      seller: sellerFrom(settings),
      received_from: await billedToFor(b.booker_id),
      details: {
        booking_ref: b.booking_code,
        listing: b.location?.title ?? "Location booking",
        city: b.location?.city ?? null,
        booking_type: TYPE_LABEL[b.booking_type] ?? b.booking_type,
        when: when(b.start_at, b.end_at, b.location?.timezone ?? "Asia/Kolkata"),
        payment_ref: paid.payment.provider_order_id,
        payment_method: method,
        paid_at: paid.payment.updated_at,
      } satisfies InvoiceDetails,
    })
    .select(RECEIPT_COLUMNS)
    .single();
  if (error) {
    if (error.code === "23505") return ((await adminClient.from("receipts").select(RECEIPT_COLUMNS).eq("payment_id", paymentId).single()).data as Receipt) ?? null;
    throw error;
  }
  return data as Receipt;
}

export async function listReceipts(q: { page: number; pageSize: number }): Promise<{ data: ReceiptRow[]; total: number }> {
  const from = (q.page - 1) * q.pageSize;
  const { data, error, count } = await adminClient
    .from("payments")
    .select(
      `id, booking_id, amount_minor_units, currency, status, method, updated_at,
       payment_refunds(amount_minor_units, status),
       receipts(number),
       booking:bookings(booking_code, booker:profiles!booker_id(id, first_name, last_name), location:locations(title)),
       invoice_events(kind, created_at)`,
      { count: "exact" }
    )
    .in("status", SETTLED)
    .order("updated_at", { ascending: false })
    .range(from, from + q.pageSize - 1);
  if (error) throw error;
  const rows = (data ?? []) as unknown as {
    id: string;
    booking_id: string;
    amount_minor_units: number;
    currency: string;
    status: string;
    method: string | null;
    updated_at: string;
    payment_refunds: { amount_minor_units: number; status: string }[] | null;
    receipts: { number: string }[] | { number: string } | null;
    booking: { booking_code: string; booker: ReceiptRow["booker"]; location: { title: string } | null } | null;
    invoice_events: { kind: string; created_at: string }[] | null;
  }[];
  const { data: invs } = await adminClient.from("invoices").select("booking_id, number").in("booking_id", rows.map((r) => r.booking_id));
  const numbers = new Map((invs ?? []).map((i: { booking_id: string; number: string }) => [i.booking_id, i.number]));
  return {
    total: count ?? 0,
    data: rows.map((r) => ({
      payment_id: r.id,
      booking_id: r.booking_id,
      receipt_number: (Array.isArray(r.receipts) ? r.receipts[0]?.number : r.receipts?.number) ?? null,
      booking_code: r.booking?.booking_code ?? null,
      amount_minor_units: r.amount_minor_units,
      refunded_minor_units: (r.payment_refunds ?? []).filter((x) => x.status === "success").reduce((s, x) => s + x.amount_minor_units, 0),
      currency: r.currency,
      status: r.status,
      method: r.method,
      paid_at: r.updated_at,
      booker: r.booking?.booker ?? null,
      listing: r.booking?.location?.title ?? null,
      invoice_number: numbers.get(r.booking_id) ?? null,
      last_sent_at: (r.invoice_events ?? []).filter((e) => e.kind === "receipt_sent").map((e) => e.created_at).sort().at(-1) ?? null,
    })),
  };
}

export async function receiptPdf(paymentId: string): Promise<{ pdf: Uint8Array; to: string | null; name: string; filename: string; number: string }> {
  const receipt = await issueReceiptForPayment(paymentId);
  if (!receipt) throw new NotFoundError("Payment not found.");
  const settings = await getInvoiceSettings();
  const { data: refunds } = await adminClient.from("payment_refunds").select("amount_minor_units, status").eq("payment_id", paymentId);
  const refunded = ((refunds ?? []) as { amount_minor_units: number; status: string }[]).filter((r) => r.status === "success").reduce((s, r) => s + r.amount_minor_units, 0);
  const { data: inv } = await adminClient.from("invoices").select("number").eq("booking_id", receipt.booking_id).maybeSingle();
  const seller = receipt.seller.name ? receipt.seller : sellerFrom(settings);
  const d = receipt.details;
  const pdf = await renderPdf({
    logo: await paperLogo(),
    title: "PAYMENT RECEIPT",
    number: receipt.number,
    date: fmtDate(receipt.issued_at),
    seller: { name: seller.name || "Receipt", lines: partyLines(seller, "seller") },
    billedTo: { name: receipt.received_from.name, lines: partyLines(receipt.received_from, "buyer") },
    details: [
      ["Booking", d.booking_ref],
      ["Location", placeLabel(d.listing, d.city)],
      ["When", d.when],
      ["Method", d.payment_method ?? "Online"],
      ...(d.payment_ref ? ([["Payment ref", d.payment_ref]] as [string, string][]) : []),
      ...(inv ? ([["Invoice", (inv as { number: string }).number]] as [string, string][]) : []),
    ],
    lines: [{ description: `Payment received for booking ${d.booking_ref}`, amount: receipt.amount_minor_units }],
    totals: [
      { label: "Paid", amount: receipt.amount_minor_units },
      ...(refunded
        ? [{ label: "Refunded", amount: refunded, negative: true }, { label: "Net paid (INR)", amount: receipt.amount_minor_units - refunded, strong: true }]
        : [{ label: "Total paid (INR)", amount: receipt.amount_minor_units, strong: true }]),
    ],
    amountInWords: amountInWords(receipt.amount_minor_units - refunded),
    footer: `${receipt.number} · This receipt confirms the payment above.${inv ? "" : " The tax invoice is issued once the booking is confirmed."}`,
  });
  return { pdf, to: receipt.received_from.email ?? null, name: receipt.received_from.name, filename: `${receipt.number.replace(/\//g, "-")}.pdf`, number: receipt.number };
}

export async function sendReceipt(paymentId: string, opts: { to?: string | null; actorId: string }): Promise<{ to: string }> {
  if (!(await emailReady())) throw new ValidationError("Email isn't connected. Connect an SMTP server under Messaging → Email first.");
  const r = await receiptPdf(paymentId);
  const to = opts.to?.trim() || r.to;
  if (!to) throw new ValidationError("This booker has no email address. Enter one to send it to.");
  await sendEmail({
    to,
    subject: `Your payment receipt ${r.number}`,
    ...receiptEmail(r.name),
    attachments: [{ filename: r.filename, content: Buffer.from(r.pdf), contentType: "application/pdf" }],
  });
  await adminClient.from("invoice_events").insert({ payment_id: paymentId, kind: "receipt_sent", to_email: to, actor_id: opts.actorId });
  return { to };
}

// -- Credit notes (a refund on an invoiced booking) -------------------------------------------------------

export interface CreditNote {
  id: string;
  number: string;
  invoice_id: string;
  booking_id: string;
  refund_id: string | null;
  user_id: string | null;
  issued_at: string;
  amount_minor_units: number;
  taxable_minor_units: number;
  tax_minor_units: number;
  currency: string;
  reason: string | null;
  seller: Party;
  billed_to: Party;
  details: InvoiceDetails & { invoice_number: string; invoice_date: string; tax_rate_bps: number | null; tax_label: string; sac_code: string | null };
}
const CREDIT_NOTE_COLUMNS =
  "id, number, invoice_id, booking_id, refund_id, user_id, issued_at, amount_minor_units, taxable_minor_units, tax_minor_units, currency, reason, seller, billed_to, details";

/**
 * Credit notes for every successful refund on a payment whose booking has a tax invoice (one per
 * refund, never twice). The refund is split into taxable value and tax in the same proportion as the
 * invoice. Refunds of a booking that was never invoiced (a request the host didn't accept) need none.
 */
export async function issueCreditNotesForPayment(paymentId: string): Promise<CreditNote[]> {
  const { data: pay } = await adminClient.from("payments").select("id, booking_id").eq("id", paymentId).maybeSingle();
  if (!pay) return [];
  const { data: inv } = await adminClient.from("invoices").select(INVOICE_COLUMNS).eq("booking_id", (pay as { booking_id: string }).booking_id).maybeSingle();
  if (!inv) return [];
  const invoice = inv as Invoice;
  const { data: refunds } = await adminClient
    .from("payment_refunds")
    .select("id, amount_minor_units, reason, updated_at, status")
    .eq("payment_id", paymentId)
    .eq("status", "success")
    .order("created_at");
  const out: CreditNote[] = [];
  for (const r of (refunds ?? []) as { id: string; amount_minor_units: number; reason: string | null; updated_at: string }[]) {
    const have = await adminClient.from("credit_notes").select(CREDIT_NOTE_COLUMNS).eq("refund_id", r.id).maybeSingle();
    if (have.data) {
      out.push(have.data as CreditNote);
      continue;
    }
    const issuedAt = new Date();
    const next = await nextDocumentNumber("credit_note", issuedAt);
    const share = invoice.total_minor_units > 0 ? r.amount_minor_units / invoice.total_minor_units : 0;
    const tax = Math.round(invoice.tax_minor_units * share);
    const { data, error } = await adminClient
      .from("credit_notes")
      .insert({
        number: next.number,
        period: next.period,
        sequence: next.sequence,
        invoice_id: invoice.id,
        booking_id: invoice.booking_id,
        refund_id: r.id,
        user_id: invoice.user_id,
        issued_at: issuedAt.toISOString(),
        amount_minor_units: r.amount_minor_units,
        taxable_minor_units: r.amount_minor_units - tax,
        tax_minor_units: tax,
        currency: invoice.currency,
        reason: r.reason,
        seller: invoice.seller,
        billed_to: invoice.billed_to,
        details: {
          ...invoice.details,
          invoice_number: invoice.number,
          invoice_date: invoice.issued_at,
          tax_rate_bps: invoice.tax_rate_bps,
          tax_label: invoice.tax_label,
          sac_code: invoice.sac_code,
        },
      })
      .select(CREDIT_NOTE_COLUMNS)
      .single();
    if (error) {
      if (error.code === "23505") continue;
      throw error;
    }
    out.push(data as CreditNote);
  }
  return out;
}

export async function getCreditNote(id: string): Promise<CreditNote> {
  const { data, error } = await adminClient.from("credit_notes").select(CREDIT_NOTE_COLUMNS).eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data) throw new NotFoundError("Credit note not found.");
  return data as CreditNote;
}

export async function creditNotePdf(note: CreditNote): Promise<Uint8Array> {
  const settings = await getInvoiceSettings();
  const d = note.details;
  const intraState = Boolean(note.seller.state && note.billed_to.state && note.seller.state.trim().toLowerCase() === note.billed_to.state.trim().toLowerCase());
  const rate = d.tax_rate_bps ? d.tax_rate_bps / 100 : null;
  const taxLines: PdfDocInput["totals"] = [];
  if (note.tax_minor_units > 0) {
    if (intraState) {
      const cgst = Math.round(note.tax_minor_units / 2);
      taxLines.push({ label: `CGST${rate ? ` @ ${rate / 2}%` : ""}`, amount: cgst }, { label: `SGST${rate ? ` @ ${rate / 2}%` : ""}`, amount: note.tax_minor_units - cgst });
    } else {
      taxLines.push({ label: `${d.tax_label === "GST" ? "IGST" : d.tax_label}${rate ? ` @ ${rate}%` : ""}`, amount: note.tax_minor_units });
    }
  }
  return renderPdf({
    logo: await paperLogo(),
    title: "CREDIT NOTE",
    number: note.number,
    date: fmtDate(note.issued_at),
    seller: { name: note.seller.name, lines: partyLines(note.seller, "seller") },
    billedTo: { name: note.billed_to.name, lines: partyLines(note.billed_to, "buyer") },
    details: [
      ["Against invoice", `${d.invoice_number} (${fmtDate(d.invoice_date)})`],
      ["Booking", d.booking_ref],
      ["Location", placeLabel(d.listing, d.city)],
      ["When", d.when],
      ...(note.reason ? ([["Reason", note.reason]] as [string, string][]) : []),
    ],
    lines: [{ description: `Refund for booking ${d.booking_ref}`, sac: d.sac_code, amount: note.taxable_minor_units }],
    totals: [{ label: "Taxable value", amount: note.taxable_minor_units }, ...taxLines, { label: "Total credited (INR)", amount: note.amount_minor_units, strong: true }],
    amountInWords: amountInWords(note.amount_minor_units),
    signatory: settings.signatory,
    footer: `${note.number} · Credit note against invoice ${d.invoice_number}. This is a computer-generated document.`,
  });
}

export async function sendCreditNote(id: string, opts: { to?: string | null; actorId?: string }): Promise<{ to: string }> {
  if (!(await emailReady())) throw new ValidationError("Email isn't connected. Connect an SMTP server under Messaging → Email first.");
  const note = await getCreditNote(id);
  const to = opts.to?.trim() || note.billed_to.email;
  if (!to) throw new ValidationError("This booker has no email address. Enter one to send it to.");
  const e = renderLayout({
    subject: `Credit note ${note.number}`,
    preheader: "Your credit note for the refund is attached.",
    blocks: [
      { kind: "heading", text: "Your credit note" },
      { kind: "text", text: `Hi ${note.billed_to.name.split(" ")[0] || "there"}, here is the credit note for your refund on booking ${note.details.booking_ref}. It is attached as a PDF.` },
      { kind: "details", rows: [["Credit note", note.number], ["Against invoice", note.details.invoice_number], ["Amount", `INR ${(note.amount_minor_units / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`]] },
    ],
  });
  await sendEmail({
    to,
    subject: `Credit note ${note.number}`,
    html: e.html,
    text: e.text,
    attachments: [{ filename: `${note.number.replace(/\//g, "-")}.pdf`, content: Buffer.from(await creditNotePdf(note)), contentType: "application/pdf" }],
  });
  return { to };
}

// -- Everything for one booking (admin page and the booker's booking page) ----------------------------------

export interface BookingPapers {
  invoice: Pick<Invoice, "id" | "number" | "issued_at" | "total_minor_units" | "currency" | "delivery_status" | "sent_at" | "sent_to"> | null;
  receipts: Pick<Receipt, "id" | "number" | "payment_id" | "issued_at" | "amount_minor_units" | "currency" | "method">[];
  credit_notes: Pick<CreditNote, "id" | "number" | "issued_at" | "amount_minor_units" | "currency" | "reason">[];
  /** Why there's no invoice yet, in plain words (null when there is one). */
  invoice_pending_reason: string | null;
}

export async function bookingPapers(bookingId: string): Promise<BookingPapers> {
  const [{ data: inv }, { data: rec }, { data: cn }, { data: booking }, { data: pays }] = await Promise.all([
    adminClient.from("invoices").select("id, number, issued_at, total_minor_units, currency, delivery_status, sent_at, sent_to").eq("booking_id", bookingId).maybeSingle(),
    adminClient.from("receipts").select("id, number, payment_id, issued_at, amount_minor_units, currency, method").eq("booking_id", bookingId).order("issued_at"),
    adminClient.from("credit_notes").select("id, number, issued_at, amount_minor_units, currency, reason").eq("booking_id", bookingId).order("issued_at"),
    adminClient.from("bookings").select("status").eq("id", bookingId).maybeSingle(),
    adminClient.from("payments").select("id").eq("booking_id", bookingId).in("status", SETTLED),
  ]);
  let reason: string | null = null;
  if (!inv) {
    const status = (booking as { status?: string } | null)?.status;
    if (!pays?.length) reason = "Issued once the booking is paid.";
    else if (status && !INVOICEABLE.includes(status)) reason = status === "requested" ? "Issued when the host accepts the booking." : "Not issued: the booking was never confirmed.";
    else reason = "Waiting for the invoice template (Payments → Invoice template).";
  }
  return {
    invoice: (inv as BookingPapers["invoice"]) ?? null,
    receipts: (rec ?? []) as BookingPapers["receipts"],
    credit_notes: (cn ?? []) as BookingPapers["credit_notes"],
    invoice_pending_reason: reason,
  };
}

// -- The booker's own receipts and credit notes -------------------------------------------------------------

export async function myReceipts(userId: string): Promise<BookingPapers["receipts"]> {
  const { data, error } = await adminClient.from("receipts").select("id, number, payment_id, booking_id, issued_at, amount_minor_units, currency, method").eq("user_id", userId).order("issued_at", { ascending: false });
  if (error) throw error;
  return (data ?? []) as BookingPapers["receipts"];
}

export async function myReceiptPdf(userId: string, id: string): Promise<{ pdf: Uint8Array; filename: string }> {
  const { data } = await adminClient.from("receipts").select("payment_id, user_id").eq("id", id).maybeSingle();
  if (!data || (data as { user_id: string | null }).user_id !== userId) throw new NotFoundError("Receipt not found.");
  const r = await receiptPdf((data as { payment_id: string }).payment_id);
  return { pdf: r.pdf, filename: r.filename };
}

export async function myCreditNotes(userId: string): Promise<BookingPapers["credit_notes"]> {
  const { data, error } = await adminClient.from("credit_notes").select("id, number, booking_id, issued_at, amount_minor_units, currency, reason").eq("user_id", userId).order("issued_at", { ascending: false });
  if (error) throw error;
  return (data ?? []) as BookingPapers["credit_notes"];
}

export async function myCreditNotePdf(userId: string, id: string): Promise<{ pdf: Uint8Array; filename: string }> {
  const note = await getCreditNote(id);
  if (note.user_id !== userId) throw new NotFoundError("Credit note not found.");
  return { pdf: await creditNotePdf(note), filename: `${note.number.replace(/\//g, "-")}.pdf` };
}
