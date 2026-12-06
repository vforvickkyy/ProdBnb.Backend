import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Ringing booking requests: ring settings and quiet hours, the ring on a new paid request, the
 * 5-minute nudge, Snooze (10 / 30 / 60), ringing again when it runs out, and every phone going quiet
 * once the host answers. Cashfree and the push providers are faked; everything else is the local stack.
 */
const mock = vi.hoisted(() => ({
  orders: new Map<string, { amount: number; currency: string; settled: boolean }>(),
  pushes: [] as { platform: string; token: string; title: string; ring?: boolean; silent?: boolean; data: Record<string, string>; interruptionLevel?: string | null }[],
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

vi.mock("../src/modules/notifications/providers", () => ({
  getNotificationProvider: async (platform: string) => ({
    name: platform === "ios" ? "apns" : "fcm",
    async send(input: { deviceToken: string; title: string; ring?: boolean; silent?: boolean; data: Record<string, string>; interruptionLevel?: string | null }) {
      mock.pushes.push({ platform, token: input.deviceToken, title: input.title, ring: input.ring, silent: input.silent, data: input.data, interruptionLevel: input.interruptionLevel });
      return { status: "sent", providerMessageId: "m", errorReason: null };
    },
  }),
}));

import { createApp } from "../src/app";
import { processRingAgains } from "../src/modules/notifications/ring.service";
import { adminClient, createTestUser, deleteTestUser, TestUser } from "./setup";

const app = createApp();
const auth = (u: TestUser) => ({ Authorization: `Bearer ${u.accessToken}` });

function mondayFromNow(weeks: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 7 * weeks + ((8 - d.getUTCDay()) % 7));
  return d.toISOString().slice(0, 10);
}

describe("ringing booking requests", () => {
  let host: TestUser;
  let booker: TestUser;
  let locationId: string;
  let slot = 0;
  const tokens = { ios: `ios-ring-${Date.now()}`, android: `android-ring-${Date.now()}` };

  async function paidRequest(): Promise<string> {
    const day = mondayFromNow(6 + Math.floor(slot / 7));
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
  const ringAgains = async (bookingId: string) =>
    ((await adminClient.from("booking_scheduled_messages").select("*").eq("booking_id", bookingId).eq("kind", "ring_again").order("step")).data ?? []) as {
      id: string;
      step: number;
      status: string;
      send_at: string;
    }[];
  const hostPushes = () => mock.pushes.filter((p) => p.token === tokens.ios || p.token === tokens.android);

  beforeAll(async () => {
    [host, booker] = await Promise.all([createTestUser(), createTestUser()]);
    expect((await request(app).post("/v1/me/roles").set(auth(host)).send({ role: "host" })).status).toBe(201);
    expect((await request(app).post("/v1/me/roles").set(auth(booker)).send({ role: "booker" })).status).toBe(201);
    const loc = await request(app).post("/v1/locations").set(auth(host)).send({ title: "Ring test studio", city: "Pune", country: "India", timezone: "UTC" });
    locationId = loc.body.data.id;
    await request(app).post(`/v1/locations/${locationId}/availability/rules`).set(auth(host)).send({ day_of_week: "monday", start_time: "06:00", end_time: "23:00" });
    await request(app).post(`/v1/locations/${locationId}/pricing`).set(auth(host)).send({ booking_type: "hourly", amount_minor_units: 50000 });
    await adminClient.from("locations").update({ status: "published", instant_booking_enabled: false }).eq("id", locationId);
    await adminClient.from("user_devices").insert([
      { user_id: host.id, platform: "ios", device_token: tokens.ios, environment: "sandbox" },
      { user_id: host.id, platform: "android", device_token: tokens.android },
    ]);
  });

  afterAll(async () => {
    await adminClient.from("bookings").delete().eq("location_id", locationId);
    await adminClient.from("locations").delete().eq("id", locationId);
    for (const u of [host, booker]) await deleteTestUser(u.id).catch(() => undefined);
  });

  beforeEach(() => {
    mock.pushes.length = 0;
  });

  it("starts with ringing on and quiet hours 22:00-08:00, and lets the host change them", async () => {
    const get = await request(app).get("/v1/me/ring-settings").set(auth(host));
    expect(get.body.data).toEqual({ ring_enabled: true, quiet_enabled: true, quiet_start: "22:00", quiet_end: "08:00", timezone: "Asia/Kolkata" });
    expect((await request(app).patch("/v1/me/ring-settings").set(auth(host)).send({ quiet_start: "25:00" })).status).toBe(400);
    expect((await request(app).patch("/v1/me/ring-settings").set(auth(host)).send({ timezone: "Mars/Base" })).status).toBe(400);
    // Quiet hours off for the rest of the test, so it rings whatever the time of day.
    const patch = await request(app).patch("/v1/me/ring-settings").set(auth(host)).send({ quiet_enabled: false, quiet_start: "23:00" });
    expect(patch.body.data).toMatchObject({ ring_enabled: true, quiet_enabled: false, quiet_start: "23:00", quiet_end: "08:00" });
    expect((await request(app).get("/v1/me/ring-settings").set(auth(host))).body.data.quiet_start).toBe("23:00");
  });

  it("rings every phone for a paid request and rings again after 5 minutes", async () => {
    const id = await paidRequest();
    const rings = hostPushes().filter((p) => p.data.prodbnb_booking_id === id);
    expect(rings.map((p) => p.platform).sort()).toEqual(["android", "ios"]);
    expect(rings.every((p) => p.ring === true && p.data.prodbnb_ring === "1" && p.interruptionLevel === "time-sensitive")).toBe(true);
    const [nudge] = await ringAgains(id);
    expect(nudge).toMatchObject({ step: 1, status: "scheduled" });
    const inMinutes = (new Date(nudge.send_at).getTime() - Date.now()) / 60_000;
    expect(inMinutes).toBeGreaterThan(4);
    expect(inMinutes).toBeLessThanOrEqual(5);

    // It comes due: rings again.
    await adminClient.from("booking_scheduled_messages").update({ send_at: new Date(Date.now() - 1000).toISOString() }).eq("id", nudge.id);
    mock.pushes.length = 0;
    await processRingAgains(Date.now() + 5_000);
    expect(hostPushes().filter((p) => p.ring && p.title === "A booking request is waiting")).toHaveLength(2);
    expect((await ringAgains(id))[0].status).toBe("sent");
  });

  it("snoozes for 10, 30 or 60 minutes, quiets every phone, and rings again then", async () => {
    const id = await paidRequest();
    mock.pushes.length = 0;
    expect((await request(app).post(`/v1/bookings/${id}/snooze`).set(auth(host)).send({ minutes: 15 })).status).toBe(400);
    expect((await request(app).post(`/v1/bookings/${id}/snooze`).set(auth(booker)).send({ minutes: 10 })).status).toBe(403);

    const res = await request(app).post(`/v1/bookings/${id}/snooze`).set(auth(host)).send({ minutes: 30 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const inMinutes = (new Date(res.body.data.ring_again_at).getTime() - Date.now()) / 60_000;
    expect(inMinutes).toBeGreaterThan(29);
    const rows = await ringAgains(id);
    expect(rows.map((r) => [r.step, r.status])).toEqual([[1, "skipped"], [2, "scheduled"]]);
    const silent = hostPushes().filter((p) => p.silent);
    expect(silent).toHaveLength(2);
    expect(silent[0].data).toMatchObject({ prodbnb_type: "request_answered", prodbnb_booking_id: id, prodbnb_reason: "snoozed" });
    const events = (await adminClient.from("booking_events").select("kind, data").eq("booking_id", id)).data ?? [];
    expect(events).toContainEqual({ kind: "snoozed", data: { minutes: 30 } });

    await adminClient.from("booking_scheduled_messages").update({ send_at: new Date(Date.now() - 1000).toISOString() }).eq("id", rows[1].id);
    mock.pushes.length = 0;
    await processRingAgains(Date.now() + 5_000);
    expect(hostPushes().filter((p) => p.ring)).toHaveLength(2);
  });

  it("stops ringing everywhere once the host accepts, and nothing rings again", async () => {
    const id = await paidRequest();
    await request(app).post(`/v1/bookings/${id}/snooze`).set(auth(host)).send({ minutes: 10 });
    mock.pushes.length = 0;
    expect((await request(app).post(`/v1/bookings/${id}/confirm`).set(auth(host))).status).toBe(200);
    expect(hostPushes().filter((p) => p.silent && p.data.prodbnb_reason === "answered")).toHaveLength(2);
    expect((await ringAgains(id)).every((r) => r.status !== "scheduled")).toBe(true);
    expect((await request(app).post(`/v1/bookings/${id}/snooze`).set(auth(host)).send({ minutes: 10 })).status).toBe(400);
  });

  it("doesn't ring during quiet hours or when switched off: a normal notification instead", async () => {
    await request(app).patch("/v1/me/ring-settings").set(auth(host)).send({ quiet_enabled: true, quiet_start: "00:00", quiet_end: "23:59", timezone: "UTC" });
    const nowUtc = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
    const id = await paidRequest();
    const pushes = hostPushes().filter((p) => p.data.prodbnb_booking_id === id);
    expect(pushes).toHaveLength(2);
    if (nowUtc < 23 * 60 + 59) {
      expect(pushes.every((p) => !p.ring && p.interruptionLevel === "active")).toBe(true);
      expect(await ringAgains(id)).toHaveLength(0);
    }
    await request(app).patch("/v1/me/ring-settings").set(auth(host)).send({ ring_enabled: false, quiet_enabled: false });
    mock.pushes.length = 0;
    const id2 = await paidRequest();
    expect(hostPushes().filter((p) => p.data.prodbnb_booking_id === id2).every((p) => !p.ring)).toBe(true);
    await request(app).patch("/v1/me/ring-settings").set(auth(host)).send({ ring_enabled: true });
  });

  it("tells the host about the booker, and only the host", async () => {
    const id = await paidRequest();
    const res = await request(app).get(`/v1/bookings/${id}/booker-summary`).set(auth(host));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ completed_bookings: 0 });
    expect(typeof res.body.data.member_since).toBe("string");
    expect((await request(app).get(`/v1/bookings/${id}/booker-summary`).set(auth(booker))).status).toBe(403);
  });
});
