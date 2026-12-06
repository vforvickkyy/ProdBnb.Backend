import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Messages about a booking: the host's reminders to answer a paid request (2 h and 12 h), the admin
 * send menu (with unavailable channels and the double-send guard) and the timeline of what went
 * out. Cashfree and SMTP are faked; everything else is the local stack.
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
import { processHostReminders } from "../src/modules/bookingOps/comms.service";
import { processEmailOutbox } from "../src/modules/email/outbox.service";
import { adminClient, createTestUser, deleteTestUser, grantAdminRole, TestUser } from "./setup";

const app = createApp();
const auth = (u: TestUser) => ({ Authorization: `Bearer ${u.accessToken}` });

function mondayFromNow(weeks: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 7 * weeks + ((8 - d.getUTCDay()) % 7));
  return d.toISOString().slice(0, 10);
}

describe("booking messages, reminders and timeline", () => {
  let host: TestUser;
  let booker: TestUser;
  let admin: TestUser;
  let locationId: string;
  let slot = 0;

  async function paidRequest(): Promise<string> {
    const day = mondayFromNow(5 + Math.floor(slot / 7));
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
    return id;
  }
  const scheduledFor = async (bookingId: string) =>
    ((await adminClient.from("booking_scheduled_messages").select("*").eq("booking_id", bookingId).eq("kind", "host_reminder").order("step")).data ?? []) as {
      id: string;
      step: number;
      status: string;
      send_at: string;
    }[];

  beforeAll(async () => {
    [host, booker, admin] = await Promise.all([createTestUser(), createTestUser(), createTestUser()]);
    expect((await request(app).post("/v1/me/roles").set(auth(host)).send({ role: "host" })).status).toBe(201);
    expect((await request(app).post("/v1/me/roles").set(auth(booker)).send({ role: "booker" })).status).toBe(201);
    await grantAdminRole(admin.id);
    await adminClient.from("profiles").update({ first_name: "Asha", last_name: "Team" }).eq("id", admin.id);
    // Ringing has its own test (ringing-requests.test.ts); keep this host's timeline to the reminders.
    await adminClient.from("host_ring_settings").insert({ user_id: host.id, ring_enabled: false });
    const loc = await request(app).post("/v1/locations").set(auth(host)).send({ title: "Reminder test studio", city: "Pune", country: "India", timezone: "UTC" });
    locationId = loc.body.data.id;
    await request(app).post(`/v1/locations/${locationId}/availability/rules`).set(auth(host)).send({ day_of_week: "monday", start_time: "06:00", end_time: "23:00" });
    await request(app).post(`/v1/locations/${locationId}/pricing`).set(auth(host)).send({ booking_type: "hourly", amount_minor_units: 50000 });
    // Request booking: the host must accept, so the reminders apply.
    await adminClient.from("locations").update({ status: "published", instant_booking_enabled: false }).eq("id", locationId);
  });

  beforeEach(() => {
    mock.smtp.connected = true;
    mock.smtp.fail = false;
    mock.sent.length = 0;
  });

  afterAll(async () => {
    await adminClient.from("bookings").delete().eq("location_id", locationId);
    await adminClient.from("locations").delete().eq("id", locationId);
    for (const u of [host, booker, admin]) await deleteTestUser(u.id).catch(() => undefined);
  });

  it("schedules two reminders for a paid request, sends the due one, and skips them once answered", async () => {
    const id = await paidRequest();
    const rows = await scheduledFor(id);
    expect(rows.map((r) => [r.step, r.status])).toEqual([
      [1, "scheduled"],
      [2, "scheduled"],
    ]);
    const hoursAway = (new Date(rows[0].send_at).getTime() - Date.now()) / 3_600_000;
    expect(hoursAway).toBeGreaterThan(1.9);
    expect(hoursAway).toBeLessThan(2.1);

    // The first one comes due.
    await adminClient.from("booking_scheduled_messages").update({ send_at: new Date(Date.now() - 1000).toISOString() }).eq("id", rows[0].id);
    const run = await processHostReminders(Date.now() + 10_000);
    expect(run.sent).toBeGreaterThanOrEqual(1);
    await processEmailOutbox(Date.now() + 5_000);
    expect(mock.sent.some((m) => m.to === host.email)).toBe(true);
    const { data: push } = await adminClient.from("notifications").select("source_event_id").eq("user_id", host.id).eq("source_event_id", `reminder:${id}:host_request:1`);
    expect(push).toHaveLength(1);
    expect((await scheduledFor(id))[0].status).toBe("sent");
    // Running again doesn't send it twice.
    await processHostReminders(Date.now() + 10_000);
    expect((await adminClient.from("email_outbox").select("id").eq("booking_id", id).eq("template", "host_request_reminder")).data).toHaveLength(1);

    // The host accepts; the second reminder is skipped when it comes due.
    expect((await request(app).post(`/v1/bookings/${id}/confirm`).set(auth(host))).status).toBe(200);
    await adminClient.from("booking_scheduled_messages").update({ send_at: new Date(Date.now() - 1000).toISOString() }).eq("id", rows[1].id);
    await processHostReminders(Date.now() + 10_000);
    expect((await scheduledFor(id))[1].status).toBe("skipped");
  });

  it("lets the team send a reminder early or cancel it", async () => {
    const id = await paidRequest();
    const [first, second] = await scheduledFor(id);
    const now = await request(app).post(`/v1/admin/bookings/${id}/scheduled/${first.id}/send-now`).set(auth(admin));
    expect(now.status, JSON.stringify(now.body)).toBe(200);
    expect(now.body.data.result).toBe("sent");
    const { data: email } = await adminClient.from("email_outbox").select("triggered_by").eq("booking_id", id).eq("template", "host_request_reminder").single();
    expect(email!.triggered_by).toBe(admin.id);

    expect((await request(app).post(`/v1/admin/bookings/${id}/scheduled/${second.id}/cancel`).set(auth(admin))).status).toBe(200);
    expect((await request(app).post(`/v1/admin/bookings/${id}/scheduled/${second.id}/cancel`).set(auth(admin))).status).toBe(409);
    expect((await request(app).post(`/v1/admin/bookings/${id}/scheduled/${second.id}/cancel`).set(auth(booker))).status).toBe(403);
    expect((await scheduledFor(id))[1].status).toBe("cancelled");
  });

  it("offers messages with the reasons a channel can't be used, and blocks double sends", async () => {
    const id = await paidRequest();
    const opts = await request(app).get(`/v1/admin/bookings/${id}/send-options`).set(auth(admin));
    expect(opts.status).toBe(200);
    const find = (key: string, audience: string) => opts.body.data.find((o: { key: string; audience: string }) => o.key === key && o.audience === audience);
    expect(find("confirmation", "booker").unavailable).toMatch(/confirmed/);
    expect(find("request_reminder", "host").unavailable).toBeNull();
    expect(find("receipt", "booker")).toMatchObject({ unavailable: null, channels: { push: { available: false } } });
    expect(find("details", "booker").channels.email.available).toBe(true);

    expect((await request(app).post(`/v1/admin/bookings/${id}/messages`).set(auth(admin)).send({ message: "confirmation", audience: "booker", channels: ["email"] })).status).toBe(400);
    const sent = await request(app).post(`/v1/admin/bookings/${id}/messages`).set(auth(admin)).send({ message: "receipt", audience: "booker", channels: ["email", "push"] });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.data.sent).toEqual(["email"]);
    expect(sent.body.data.skipped).toEqual([{ channel: "push", reason: "Documents go by email only." }]);
    const again = await request(app).post(`/v1/admin/bookings/${id}/messages`).set(auth(admin)).send({ message: "receipt", audience: "booker", channels: ["email"] });
    expect(again.status).toBe(409);

    const pushed = await request(app).post(`/v1/admin/bookings/${id}/messages`).set(auth(admin)).send({ message: "details", audience: "host", channels: ["push"] });
    expect(pushed.body.data.sent).toEqual(["push"]);
    const { data: audit } = await adminClient.from("admin_audit_log").select("action").eq("target_id", id).eq("action", "ADMIN_SENT_BOOKING_MESSAGE");
    expect(audit!.length).toBe(2);
  });

  it("shows what was sent, how, to whom and by whom", async () => {
    const id = await paidRequest();
    await request(app).post(`/v1/admin/bookings/${id}/messages`).set(auth(admin)).send({ message: "details", audience: "booker", channels: ["email"] });
    await processEmailOutbox(Date.now() + 5_000);
    const t = await request(app).get(`/v1/admin/bookings/${id}/timeline`).set(auth(admin));
    expect(t.status).toBe(200);
    const items = t.body.data as { type: string; channel: string | null; title: string; audience: string | null; status: string; by: { name: string } | null; actions?: string[] }[];
    const byHand = items.find((i) => i.channel === "email" && i.title === "Booking details and pass");
    expect(byHand).toMatchObject({ audience: "booker", status: "sent", by: { name: "Asha Team" } });
    const automatic = items.find((i) => i.channel === "email" && i.title === "New booking request");
    expect(automatic).toMatchObject({ audience: "host", by: null });
    expect(items.filter((i) => i.type === "scheduled" && i.status === "scheduled")).toHaveLength(2);
    expect(items.find((i) => i.type === "scheduled")!.actions).toEqual(["send_now", "cancel"]);
    expect(items.some((i) => i.type === "action" && i.title === "Sent a message by hand")).toBe(true);

    const person = await request(app).get(`/v1/admin/users/${host.id}/timeline`).set(auth(admin));
    expect(person.status).toBe(200);
    expect((person.body.data as { audience: string }[]).some((i) => i.audience === "host")).toBe(true);
  });
});
