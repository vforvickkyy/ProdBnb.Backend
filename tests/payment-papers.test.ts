import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Receipt and invoice in one email when paying confirms the booking; apart when the host accepts later.
 * No database: the booking, the papers and the outbox table are faked.
 */
const mock = vi.hoisted(() => ({
  status: "confirmed",
  invoiceFails: false,
  recorded: [] as unknown[][],
  updates: [] as Record<string, unknown>[],
}));

vi.mock("../src/modules/email/context", async (original) => ({
  ...(await original<typeof import("../src/modules/email/context")>()),
  emailOf: async () => "riya@example.com",
  loadBooking: async () => ({
    id: "b1", ref: "HKB-TEST01", status: mock.status, pricing_status: null, booking_type: "hourly",
    start_at: "2027-03-05T04:30:00Z", end_at: "2027-03-05T05:30:00Z",
    base_amount_minor_units: 180000, platform_fee_minor_units: 9000, tax_minor_units: 34020, discount_minor_units: 0, total_amount_minor_units: 223020,
    currency: "INR", crew_size: 4, shoot_type: "Photography", project_name: null, production_name: null, shoot_notes: null, cancellation_reason: null, cancelled_by: null,
    booker_id: "u1",
    location: { id: "l1", title: "Test Kitchen", city: "Mohali", area: "Sector 71", address: null, timezone: "Asia/Kolkata", host_id: "h1", instant_booking_enabled: true },
    booker: { name: "Riya Menon", first_name: "Riya", phone: null }, host: { name: "Jas B", first_name: "Jas", phone: null },
  }),
}));
vi.mock("../src/modules/invoices/invoices.service", () => ({
  receiptPdf: async () => ({ pdf: new Uint8Array([1]), filename: "RCPT-26-27-0001.pdf", number: "RCPT/26-27/0001" }),
  getInvoice: async (id: string) => ({ id, number: "INV/26-27/0001" }),
  invoicePdf: async () => {
    if (mock.invoiceFails) throw new Error("No font");
    return new Uint8Array([2]);
  },
  recordAttachedInvoice: async (...args: unknown[]) => void mock.recorded.push(args),
}));
vi.mock("../src/modules/sms/outbox.service", () => ({ queueSmsForEmail: async () => undefined }));
vi.mock("../src/lib/supabase", () => {
  const table = () => {
    let row: Record<string, unknown> = {};
    const q: Record<string, unknown> = {};
    for (const k of ["select", "eq"]) q[k] = () => q;
    q.insert = (r: Record<string, unknown>) => ((row = { id: "e1", status: "queued", attempts: 0, ...r }), q);
    q.update = (r: Record<string, unknown>) => (mock.updates.push(r), (row = { id: "e1" }), q);
    q.single = async () => ({ data: row, error: null });
    q.maybeSingle = async () => ({ data: Object.keys(row).length ? row : null, error: null });
    q.then = (done: (v: unknown) => unknown) => done({ data: null, error: null });
    return q;
  };
  return { adminClient: { from: table }, anonClient: { from: table } };
});

import { queueEmail, setEmailSenderForTesting } from "../src/modules/email/outbox.service";
import { buildEmail } from "../src/modules/email/templates";
import type { OutgoingEmail } from "../src/modules/outreach/email";

const paid = { bookingId: "b1", paymentId: "p1" };
const files = (e: { attachments?: { filename: string }[] } | null) => e!.attachments!.map((a) => a.filename);

describe("the payment email's papers", () => {
  beforeEach(() => {
    Object.assign(mock, { status: "confirmed", invoiceFails: false, recorded: [], updates: [] });
  });

  it("carries the receipt and the invoice together when paying confirmed the booking", async () => {
    const e = await buildEmail("payment_success", { ...paid, invoiceId: "i1" }, "u1");
    expect(files(e)).toEqual(["RCPT-26-27-0001.pdf", "INV-26-27-0001.pdf"]);
    expect(e!.html).toContain("Your receipt and tax invoice are attached.");
    expect(e!.html).not.toContain("separate email");
    expect(e!.invoiceId).toBe("i1");
  });

  it("carries only the receipt for a request, and says when the invoice comes", async () => {
    mock.status = "requested";
    const e = await buildEmail("payment_success", paid, "u1");
    expect(files(e)).toEqual(["RCPT-26-27-0001.pdf"]);
    expect(e!.html).toContain("Your tax invoice comes in a separate email once your booking is confirmed.");
    expect(e!.invoiceId).toBeUndefined();
  });

  it("still goes with the receipt if the invoice PDF fails, and doesn't claim the invoice was sent", async () => {
    mock.invoiceFails = true;
    const e = await buildEmail("payment_success", { ...paid, invoiceId: "i1" }, "u1");
    expect(files(e)).toEqual(["RCPT-26-27-0001.pdf"]);
    expect(e!.invoiceId).toBeUndefined();
  });

  it("records the invoice as sent once the email went, or as failed if it didn't", async () => {
    const sent: OutgoingEmail[] = [];
    setEmailSenderForTesting(async (m) => (sent.push(m), "msg-1"));
    await queueEmail({ userId: "u1", template: "payment_success", key: "k1", data: { ...paid, invoiceId: "i1" } });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.attachments).toHaveLength(2);
    expect(mock.recorded).toEqual([["i1", "riya@example.com", undefined]]);

    mock.recorded = [];
    setEmailSenderForTesting(async () => Promise.reject(new Error("Mailbox unavailable")));
    await queueEmail({ userId: "u1", template: "payment_success", key: "k2", data: { ...paid, invoiceId: "i1" } });
    expect(mock.recorded).toEqual([["i1", "riya@example.com", "Mailbox unavailable"]]);
    expect(mock.updates.at(-1)).toMatchObject({ status: "queued", last_error: "Mailbox unavailable" });

    mock.recorded = [];
    setEmailSenderForTesting(async () => "msg-2");
    await queueEmail({ userId: "u1", template: "payment_success", key: "k3", data: paid });
    expect(mock.recorded).toEqual([]);
    setEmailSenderForTesting(null);
  });
});
