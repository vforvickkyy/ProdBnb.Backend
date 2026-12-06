import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The admin bookings list and booking page: search by code / #number / name, the overview (people,
 * papers, pass), check-in by the team, cancelling with a reason, refund choice and who is told, and
 * the numbering settings. Cashfree and SMTP are faked; everything else is the local stack.
 */
const mock = vi.hoisted(() => ({
  orders: new Map<string, { amount: number; currency: string; settled: boolean }>(),
  smtp: { connected: true, fail: false },
  sent: [] as { to: string; subject: string; attachments?: { filename: string; content: Buffer }[] }[],
}));

vi.mock("../src/modules/payments/providers/CashfreeProvider", () => ({
  CashfreeProvider: class {
    name = "cashfree" as const;
    async createOrder(input: { merchantOrderId: string; amountMinorUnits: number; currency: string }) {
      mock.orders.set(input.merchantOrderId, { amount: input.amountMinorUnits, currency: input.currency, settled: false });
      return {
        providerReferenceId: `cf_${input.merchantOrderId}`,
        status: "pending" as const,
        checkout: { payment_session_id: `session_${input.merchantOrderId}`, order_id: input.merchantOrderId },
        raw: { mocked: true },
      };
    }
    async fetchOrder(orderId: string) {
      const order = mock.orders.get(orderId)!;
      return {
        status: "pending" as const,
        settledAttempt: order.settled
          ? { id: `att_${orderId}`, status: "success", rawStatus: "SUCCESS", amountMinorUnits: order.amount, currency: order.currency, attemptedAt: null, completedAt: null, method: "upi", errorCode: null, errorDescription: null }
          : null,
        lastAttempt: null,
        providerReferenceId: `cf_${orderId}`,
        checkout: { payment_session_id: `session_again_${orderId}`, order_id: orderId },
        amountMinorUnits: order.amount,
        currency: order.currency,
        raw: { mocked: true },
      };
    }
    async terminateOrder() {}
    async createRefund(input: { merchantRefundId: string }) {
      return { providerReferenceId: `cf_${input.merchantRefundId}`, status: "success" as const, raw: { mocked: true } };
    }
    verifyAndParseWebhook() {
      return null;
    }
  },
}));

vi.mock("../src/modules/outreach/channels.service", async (original) => ({
  ...(await original<typeof import("../src/modules/outreach/channels.service")>()),
  smtpCredentials: async () => (mock.smtp.connected ? { config: { from_name: "Team", from_email: "team@example.com" }, password: "x", version: "1" } : null),
}));
vi.mock("../src/modules/outreach/email", async (original) => ({
  ...(await original<typeof import("../src/modules/outreach/email")>()),
  sendEmail: async (message: { to: string; subject: string; attachments?: { filename: string; content: Buffer }[] }) => {
    if (mock.smtp.fail) throw new Error("Mailbox unavailable");
    mock.sent.push(message);
    return "msg-1";
  },
}));

import { createApp } from "../src/app";
import { processEmailOutbox } from "../src/modules/email/outbox.service";
import { adminClient, createTestUser, deleteTestUser, grantAdminRole, TestUser } from "./setup";

const app = createApp();
const auth = (u: TestUser) => ({ Authorization: `Bearer ${u.accessToken}` });

function mondayFromNow(weeks: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 7 * weeks + ((8 - d.getUTCDay()) % 7));
  return d.toISOString().slice(0, 10);
}

describe("admin bookings", () => {
  let host: TestUser;
  let booker: TestUser;
  let admin: TestUser;
  let support: TestUser;
  let locationId: string;
  let slot = 0;

  async function paidBooking(): Promise<{ id: string; code: string; paymentId: string; total: number }> {
    const day = mondayFromNow(7 + Math.floor(slot / 7));
    const hour = 8 + 2 * (slot++ % 7);
    const res = await request(app)
      .post("/v1/bookings")
      .set(auth(booker))
      .send({ location_id: locationId, start_at: `${day}T${String(hour).padStart(2, "0")}:00:00Z`, end_at: `${day}T${String(hour + 1).padStart(2, "0")}:00:00Z` });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.data.id as string;
    const pay = await request(app).post(`/v1/bookings/${id}/payment`).set(auth(booker)).send({ customer_phone: "9876543210" });
    mock.orders.get(pay.body.data.checkout.order_id)!.settled = true;
    expect((await request(app).post(`/v1/payments/${pay.body.data.payment_id}/verify`).set(auth(booker))).body.data.status).toBe("success");
    return { id, code: res.body.data.booking_code, paymentId: pay.body.data.payment_id, total: res.body.data.pricing.total_amount_minor_units };
  }

  beforeAll(async () => {
    [host, booker, admin, support] = await Promise.all([createTestUser(), createTestUser(), createTestUser(), createTestUser()]);
    expect((await request(app).post("/v1/me/roles").set(auth(host)).send({ role: "host" })).status).toBe(201);
    expect((await request(app).post("/v1/me/roles").set(auth(booker)).send({ role: "booker" })).status).toBe(201);
    await grantAdminRole(admin.id);
    await grantAdminRole(support.id);
    await adminClient.from("admin_team_members").update({ team_role: "support" }).eq("user_id", support.id);
    await adminClient.from("profiles").update({ first_name: "Zubin", last_name: "Qadri", phone: "+919811122233" }).eq("id", booker.id);
    const loc = await request(app).post("/v1/locations").set(auth(host)).send({ title: "Admin page test terrace", city: "Delhi", country: "India", timezone: "UTC", address_line1: "4 Lodhi Road" });
    locationId = loc.body.data.id;
    await request(app).post(`/v1/locations/${locationId}/availability/rules`).set(auth(host)).send({ day_of_week: "monday", start_time: "06:00", end_time: "23:00" });
    await request(app).post(`/v1/locations/${locationId}/pricing`).set(auth(host)).send({ booking_type: "hourly", amount_minor_units: 60000 });
    await adminClient.from("locations").update({ status: "published", instant_booking_enabled: true }).eq("id", locationId);
  });

  beforeEach(() => {
    mock.smtp.connected = true;
    mock.sent.length = 0;
  });

  afterAll(async () => {
    await adminClient.from("bookings").delete().eq("location_id", locationId);
    await adminClient.from("locations").delete().eq("id", locationId);
    for (const u of [host, booker, admin, support]) await deleteTestUser(u.id).catch(() => undefined);
  });

  it("finds bookings by code, #number, name and phone, with the number and code on each row", async () => {
    const b = await paidBooking();
    const { data } = await adminClient.from("bookings").select("booking_number").eq("id", b.id).single();
    const n = (data as { booking_number: number }).booking_number;
    const search = async (q: string) => (await request(app).get("/v1/admin/bookings").query({ q }).set(auth(admin))).body;

    const byCode = await search(b.code.toLowerCase());
    expect(byCode.data.map((r: { id: string }) => r.id)).toEqual([b.id]);
    expect(byCode.data[0]).toMatchObject({ booking_code: b.code, booking_number: n });
    expect((await search(`#${n}`)).data.map((r: { id: string }) => r.id)).toEqual([b.id]);
    expect((await search("Zubin Qadri")).data.some((r: { id: string }) => r.id === b.id)).toBe(true);
    expect((await search("98111 22233")).data.some((r: { id: string }) => r.id === b.id)).toBe(true);
    expect((await search("terrace")).data.some((r: { id: string }) => r.id === b.id)).toBe(true);
    expect((await search(booker.email)).data.some((r: { id: string }) => r.id === b.id)).toBe(true);
    expect(await search("no such thing anywhere")).toMatchObject({ data: [], meta: { total: 0 } });
  });

  it("shows both people, the pass and the papers, and lets the team check the booker in", async () => {
    const b = await paidBooking();
    const o = await request(app).get(`/v1/admin/bookings/${b.id}/overview`).set(auth(support));
    expect(o.status, JSON.stringify(o.body)).toBe(200);
    expect(o.body.data).toMatchObject({
      booking_code: b.code,
      booker: { name: "Zubin Qadri", email: booker.email, phone: "+919811122233" },
      host: { email: host.email },
      listing: { title: "Admin page test terrace" },
      pass: { audience: "admin", booking_code: b.code },
      refund: { refundable_minor_units: b.total },
    });
    expect(o.body.data.pass.link).toMatch(/\/v\//);
    expect(o.body.data.booker.bookings).toBeGreaterThanOrEqual(1);

    const pdf = await request(app).get(`/v1/admin/bookings/${b.id}/pass.pdf`).set(auth(support));
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");

    // Not days before the shoot.
    const early = await request(app).post(`/v1/admin/bookings/${b.id}/check-in`).set(auth(admin)).send({});
    expect(early.status).toBe(400);
    const start = new Date(Date.now() + 3_600_000);
    await adminClient.from("bookings").update({ start_at: start.toISOString(), end_at: new Date(start.getTime() + 3_600_000).toISOString() }).eq("id", b.id);
    const ci = await request(app).post(`/v1/admin/bookings/${b.id}/check-in`).set(auth(admin)).send({ note: "Called the gate" });
    expect(ci.status, JSON.stringify(ci.body)).toBe(200);
    expect(ci.body.data).toMatchObject({ method: "manual", already: false });
    const after = await request(app).get(`/v1/admin/bookings/${b.id}/overview`).set(auth(admin));
    expect(after.body.data.check_in).toMatchObject({ method: "manual", by: { id: admin.id } });
  });

  it("cancels with a required reason, a part refund and only the chosen people told", async () => {
    const b = await paidBooking();
    const url = `/v1/admin/bookings/${b.id}/cancellation`;
    expect((await request(app).post(url).set(auth(admin)).send({ refund: "none", notify: { booker: true, host: true } })).status).toBe(400);
    expect((await request(app).post(url).set(auth(admin)).send({ reason: "Venue flooded", refund: "partial", notify: { booker: true, host: false } })).status).toBe(400);

    const r = await request(app)
      .post(url)
      .set(auth(admin))
      .send({ reason: "Venue flooded", refund: "partial", refund_amount_minor_units: 10000, notify: { booker: true, host: false } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.refund_error).toBeNull();
    expect(r.body.data.booking).toMatchObject({ status: "cancelled", cancellation_reason: "Venue flooded", cancelled_by_role: "admin" });
    const { data: refunds } = await adminClient.from("payment_refunds").select("amount_minor_units").eq("payment_id", b.paymentId);
    expect(refunds).toEqual([{ amount_minor_units: 10000 }]);

    await processEmailOutbox(Date.now() + 5_000);
    const { data: mails } = await adminClient.from("email_outbox").select("template, user_id").eq("booking_id", b.id).in("template", ["booking_cancelled", "host_booking_cancelled"]);
    expect((mails ?? []).map((m) => m.template)).toEqual(["booking_cancelled"]);
    const { data: audit } = await adminClient.from("admin_audit_log").select("reason, metadata").eq("target_id", b.id).eq("action", "ADMIN_CANCELLED_BOOKING").single();
    expect(audit).toMatchObject({ reason: "Venue flooded", metadata: { refund: "partial" } });

    const o = await request(app).get(`/v1/admin/bookings/${b.id}/overview`).set(auth(admin));
    expect(o.body.data.cancelled_by).toMatchObject({ role: "admin" });
    expect(o.body.data.refund).toMatchObject({ refunded_minor_units: 10000, refundable_minor_units: b.total - 10000 });
    expect(o.body.data.pass.valid).toBe(false);
  });

  it("reads and changes numbering, refusing patterns that break the rules", async () => {
    const before = await request(app).get("/v1/admin/numbering").set(auth(admin));
    expect(before.status).toBe(200);
    expect(before.body.data.booking.prefix).toMatch(/^[A-Z]+$/);
    const original = before.body.data.documents.find((d: { kind: string }) => d.kind === "receipt");

    expect((await request(app).patch("/v1/admin/numbering").set(auth(support)).send({ booking: { prefix: "HX" } })).status).toBe(403);
    const bad = await request(app).patch("/v1/admin/numbering").set(auth(admin)).send({ documents: [{ kind: "invoice", pattern: "{PREFIX}/{SEQ:4}" }] });
    expect(bad.status).toBe(400);
    const good = await request(app).patch("/v1/admin/numbering").set(auth(admin)).send({ documents: [{ kind: "receipt", pattern: "{PREFIX}-{YYYY}-{SEQ:5}", reset: "calendar_year" }] });
    expect(good.status, JSON.stringify(good.body)).toBe(200);
    expect(good.body.data.documents.find((d: { kind: string }) => d.kind === "receipt").next).toMatch(/^RCPT-\d{4}-\d{5}$/);
    await request(app).patch("/v1/admin/numbering").set(auth(admin)).send({ documents: [{ kind: "receipt", pattern: original.pattern, reset: original.reset }] });
  });
});
