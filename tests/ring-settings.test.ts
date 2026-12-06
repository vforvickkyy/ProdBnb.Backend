import { describe, expect, it } from "vitest";
import { DEFAULT_RING_SETTINGS, inQuietHours, ringsNow } from "../src/modules/notifications/ringSettings.service";
import { buildApnsPayload } from "../src/modules/notifications/providers/APNsProvider";

// 2026-12-08 at the given India time (UTC+5:30).
const ist = (hh: number, mm = 0) => new Date(Date.UTC(2026, 11, 8, hh, mm) - 330 * 60_000);

describe("quiet hours", () => {
  it("are 22:00-08:00 India time by default, across midnight", () => {
    expect(inQuietHours(DEFAULT_RING_SETTINGS, ist(23))).toBe(true);
    expect(inQuietHours(DEFAULT_RING_SETTINGS, ist(2))).toBe(true);
    expect(inQuietHours(DEFAULT_RING_SETTINGS, ist(7, 59))).toBe(true);
    expect(inQuietHours(DEFAULT_RING_SETTINGS, ist(8))).toBe(false);
    expect(inQuietHours(DEFAULT_RING_SETTINGS, ist(14))).toBe(false);
    expect(inQuietHours(DEFAULT_RING_SETTINGS, ist(21, 59))).toBe(false);
    expect(inQuietHours(DEFAULT_RING_SETTINGS, ist(22))).toBe(true);
  });

  it("can be a daytime window, switched off, or empty", () => {
    const day = { ...DEFAULT_RING_SETTINGS, quiet_start: "13:00", quiet_end: "15:00" };
    expect(inQuietHours(day, ist(14))).toBe(true);
    expect(inQuietHours(day, ist(16))).toBe(false);
    expect(inQuietHours({ ...DEFAULT_RING_SETTINGS, quiet_enabled: false }, ist(23))).toBe(false);
    expect(inQuietHours({ ...DEFAULT_RING_SETTINGS, quiet_start: "09:00", quiet_end: "09:00" }, ist(9))).toBe(false);
  });

  it("follow the host's time zone", () => {
    const london = { ...DEFAULT_RING_SETTINGS, timezone: "Europe/London" };
    // 14:00 in India is 08:30 in London (December): not quiet. 05:00 India = 23:30 London: quiet.
    expect(inQuietHours(london, ist(14))).toBe(false);
    expect(inQuietHours(london, ist(5))).toBe(true);
  });

  it("ring only when ringing is on and it isn't quiet", () => {
    expect(ringsNow(DEFAULT_RING_SETTINGS, ist(14))).toBe(true);
    expect(ringsNow(DEFAULT_RING_SETTINGS, ist(23))).toBe(false);
    expect(ringsNow({ ...DEFAULT_RING_SETTINGS, ring_enabled: false }, ist(14))).toBe(false);
  });
});

describe("iPhone payloads", () => {
  const base = { deviceToken: "t", environment: null, title: "T", body: "B", data: { prodbnb_type: "booking_request_received" } };
  it("ring with the request ring, chime otherwise", () => {
    expect((buildApnsPayload({ ...base, ring: true }).aps as any).sound).toBe("heken_ring.caf");
    expect((buildApnsPayload(base).aps as any).sound).toBe("heken_chime.caf");
  });
  it("send a silent stop as a background update with no alert", () => {
    expect(buildApnsPayload({ ...base, data: { prodbnb_type: "request_answered" }, silent: true })).toEqual({
      aps: { "content-available": 1 },
      prodbnb_type: "request_answered",
    });
  });
});
