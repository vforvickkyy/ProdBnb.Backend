import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { adminClient, createTestUser, deleteTestUser, TestUser } from "./setup";

/**
 * The booking pass (QR link), what a scan shows, and check-in by QR, typed code or by hand.
 */
const app = createApp();
const auth = (u: TestUser) => ({ Authorization: `Bearer ${u.accessToken}` });

function binary(req: request.Test) {
  return req.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => cb(null, Buffer.concat(chunks)));
  });
}

describe("booking pass and check-in", () => {
  let host: TestUser;
  let booker: TestUser;
  let stranger: TestUser;
  let locationId: string;
  const bookings: string[] = [];

  async function book(day: string, hour: number, paid = true): Promise<{ id: string; code: string }> {
    const res = await request(app)
      .post("/v1/bookings")
      .set(auth(booker))
      .send({ location_id: locationId, booking_type: "hourly", start_at: `${day}T${String(hour).padStart(2, "0")}:00:00+05:30`, end_at: `${day}T${String(hour + 1).padStart(2, "0")}:00:00+05:30` });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    bookings.push(res.body.data.id);
    if (paid) {
      const { error } = await adminClient.from("payments").insert({
        booking_id: res.body.data.id, provider: "cashfree", provider_order_id: `pb_test_${res.body.data.id.replace(/-/g, "")}`,
        status: "success", amount_minor_units: 80_000, currency: "INR",
      });
      expect(error).toBeNull();
    }
    return { id: res.body.data.id, code: res.body.data.booking_code };
  }
  /** Moves a booking to start in an hour, so it can be checked in today. */
  async function startSoon(id: string, hours: number) {
    const start = new Date(Date.now() + hours * 3_600_000);
    const end = new Date(start.getTime() + 3_600_000);
    const { error } = await adminClient.from("bookings").update({ start_at: start.toISOString(), end_at: end.toISOString() }).eq("id", id);
    expect(error).toBeNull();
  }

  beforeAll(async () => {
    [host, booker, stranger] = await Promise.all([createTestUser(), createTestUser(), createTestUser()]);
    expect((await request(app).post("/v1/me/roles").set(auth(host)).send({ role: "host" })).status).toBe(201);
    expect((await request(app).post("/v1/me/roles").set(auth(booker)).send({ role: "booker" })).status).toBe(201);
    expect((await request(app).post("/v1/me/roles").set(auth(stranger)).send({ role: "host" })).status).toBe(201);
    await adminClient.from("profiles").update({ first_name: "Kavya", last_name: "Rao" }).eq("id", booker.id);
    const created = await request(app)
      .post("/v1/locations")
      .set(auth(host))
      .send({ title: "Pass test loft", city: "Mumbai", country: "India", address_line1: "7 Hill Road", postal_code: "400050", timezone: "Asia/Kolkata" });
    locationId = created.body.data.id;
    for (const d of ["monday", "tuesday", "wednesday"]) {
      await request(app).post(`/v1/locations/${locationId}/availability/rules`).set(auth(host)).send({ day_of_week: d, start_time: "06:00", end_time: "22:00" });
    }
    await request(app).post(`/v1/locations/${locationId}/pricing`).set(auth(host)).send({ booking_type: "hourly", amount_minor_units: 80_000 });
    await adminClient.from("locations").update({ status: "published", instant_booking_enabled: true }).eq("id", locationId);
  });

  afterAll(async () => {
    await adminClient.from("bookings").delete().in("id", bookings);
    await adminClient.from("locations").delete().eq("id", locationId);
    for (const u of [host, booker, stranger]) await deleteTestUser(u.id);
  });

  it("gives the booker a pass with a QR link, and the host only the code", async () => {
    const b = await book("2027-03-01", 9);
    expect(b.code).toMatch(/^HKB-[0-9A-Z]{7}$/);
    const mine = await request(app).get(`/v1/bookings/${b.id}/pass`).set(auth(booker));
    expect(mine.status).toBe(200);
    expect(mine.body.data).toMatchObject({ audience: "booker", booking_code: b.code, valid: true });
    expect(mine.body.data.link).toMatch(new RegExp(`/v/${b.code}\\?k=[A-Za-z0-9_-]{20}$`));
    expect(mine.body.data.qr_svg).toContain("<svg");

    const hosts = await request(app).get(`/v1/bookings/${b.id}/pass`).set(auth(host));
    expect(hosts.body.data).toMatchObject({ audience: "host", link: null, qr_svg: null });
    expect((await request(app).get(`/v1/bookings/${b.id}/pass`).set(auth(stranger))).status).toBe(404);

    const pdf = await binary(request(app).get(`/v1/bookings/${b.id}/pass.pdf`).set(auth(booker)));
    expect(pdf.status).toBe(200);
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.headers["content-disposition"]).toContain(`${b.code}-pass.pdf`);
    const sheet = await binary(request(app).get(`/v1/bookings/${b.id}/pass.pdf`).set(auth(host)));
    expect(sheet.headers["content-disposition"]).toContain(`${b.code}-booking-sheet.pdf`);
  });

  it("gives no pass, and lets nobody in, until the booking is paid", async () => {
    // Instant booking: confirmed straight away, but the booker left the payment page.
    const b = await book("2027-03-01", 15, false);
    const mine = await request(app).get(`/v1/bookings/${b.id}/pass`).set(auth(booker));
    expect(mine.body.data).toMatchObject({ valid: false, link: null, qr_svg: null });
    const scan = await request(app).get(`/v1/passes/${b.code}`).set(auth(host));
    expect(scan.body.data).toMatchObject({ valid: false, reason: "This booking hasn't been paid for yet." });
    await startSoon(b.id, 7);
    expect((await request(app).post(`/v1/bookings/${b.id}/check-in`).set(auth(host)).send({})).status).toBe(409);
  });

  it("shows a stranger little without the token, and the host the details", async () => {
    const b = await book("2027-03-01", 11);
    const link = (await request(app).get(`/v1/bookings/${b.id}/pass`).set(auth(booker))).body.data.link as string;
    const k = new URL(link).searchParams.get("k")!;

    const anon = await request(app).get(`/v1/passes/${b.code}`).query({ k });
    expect(anon.status).toBe(200);
    expect(anon.body.data).toMatchObject({ valid: true, booking_code: b.code, listing_area: "Mumbai", details: null });
    expect(JSON.stringify(anon.body)).not.toContain("Kavya");

    expect((await request(app).get(`/v1/passes/${b.code}`).query({ k: "wrong" })).status).toBe(404);
    expect((await request(app).get(`/v1/passes/${b.code}`).set(auth(stranger))).status).toBe(404);

    const asHost = await request(app).get(`/v1/passes/${b.code}`).set(auth(host));
    expect(asHost.body.data.details).toMatchObject({ booking_id: b.id, booker_name: "Kavya Rao", can_check_in: true });

    // The booker can look their own code up; nobody else can.
    expect((await request(app).get(`/v1/bookings/lookup/${b.code.toLowerCase()}`).set(auth(booker))).body.data).toMatchObject({ id: b.id, role: "booker" });
    expect((await request(app).get(`/v1/bookings/lookup/${b.code}`).set(auth(stranger))).status).toBe(404);
  });

  it("checks in by QR, by typed code and by hand, once, and only for the listing's host", async () => {
    const qr = await book("2027-03-02", 9);
    const typed = await book("2027-03-02", 11);
    const manual = await book("2027-03-02", 13);
    await startSoon(qr.id, 1);
    await startSoon(typed.id, 3);
    await startSoon(manual.id, 5);
    const link = (await request(app).get(`/v1/bookings/${qr.id}/pass`).set(auth(booker))).body.data.link as string;

    expect((await request(app).post("/v1/bookings/check-in").set(auth(stranger)).send({ method: "qr", code: link })).status).toBe(403);
    expect((await request(app).post("/v1/bookings/check-in").set(auth(host)).send({ method: "qr", code: qr.code, token: "nope" })).status).toBe(400);

    const scanned = await request(app).post("/v1/bookings/check-in").set(auth(host)).send({ method: "qr", code: link });
    expect(scanned.status, JSON.stringify(scanned.body)).toBe(200);
    expect(scanned.body.data).toMatchObject({ booking_id: qr.id, method: "qr", already: false });
    const again = await request(app).post("/v1/bookings/check-in").set(auth(host)).send({ method: "qr", code: link });
    expect(again.body.data).toMatchObject({ already: true, checked_in_at: scanned.body.data.checked_in_at });

    // Typed by hand, in lower case with a space instead of the dash.
    const t = await request(app).post("/v1/bookings/check-in").set(auth(host)).send({ method: "code", code: typed.code.toLowerCase().replace("-", " ") });
    expect(t.body.data, JSON.stringify(t.body)).toMatchObject({ booking_id: typed.id, method: "code" });

    const m = await request(app).post(`/v1/bookings/${manual.id}/check-in`).set(auth(host)).send({ note: "Booker's phone was dead" });
    expect(m.body.data).toMatchObject({ method: "manual" });

    const detail = await request(app).get(`/v1/bookings/${manual.id}`).set(auth(booker));
    expect(detail.body.data.check_in).toMatchObject({ method: "manual" });
    const { data: events } = await adminClient.from("booking_events").select("kind, actor_id, actor_role, note").eq("booking_id", manual.id);
    expect(events).toContainEqual({ kind: "checked_in", actor_id: host.id, actor_role: "host", note: "Booker's phone was dead" });

    // Then the host marks it completed.
    const done = await request(app).post(`/v1/bookings/${manual.id}/complete`).set(auth(host));
    expect(done.status).toBe(200);
    expect(done.body.data.completed_at).not.toBeNull();
  });

  it("refuses passes of cancelled bookings and check-ins days early", async () => {
    const early = await book("2027-03-03", 9);
    const r = await request(app).post("/v1/bookings/check-in").set(auth(host)).send({ method: "code", code: early.code });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/Check in on the day/);

    const link = (await request(app).get(`/v1/bookings/${early.id}/pass`).set(auth(booker))).body.data.link as string;
    expect((await request(app).post(`/v1/bookings/${early.id}/cancel`).set(auth(booker)).send({ reason: "Plans changed" })).status).toBe(200);
    const k = new URL(link).searchParams.get("k")!;
    const scan = await request(app).get(`/v1/passes/${early.code}`).query({ k });
    expect(scan.body.data).toMatchObject({ valid: false, reason: "This booking was cancelled." });
    const detail = await request(app).get(`/v1/bookings/${early.id}`).set(auth(host));
    expect(detail.body.data.cancelled_by_role).toBe("booker");
  });
});
