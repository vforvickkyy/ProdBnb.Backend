import { describe, expect, it } from "vitest";
import { androidChannelFor, buildFcmMessage } from "../src/modules/notifications/providers/FCMProvider";

const base = { deviceToken: "tok", environment: null, title: "New booking request", body: "Someone wants to shoot", data: { prodbnb_type: "booking_request_received" } };

describe("androidChannelFor", () => {
  it("maps push categories to the Android app's heken channels (which play the chime)", () => {
    expect(androidChannelFor("PRODBNB_MESSAGE")).toBe("heken_messages");
    expect(androidChannelFor("PRODBNB_BOOKING")).toBe("heken_bookings");
    expect(androidChannelFor(null)).toBe("heken_general");
    expect(androidChannelFor("ANYTHING")).toBe("heken_general");
  });
});

describe("buildFcmMessage", () => {
  it("sends an ordinary push with a notification block, the chime and its channel", () => {
    const m = buildFcmMessage({ ...base, category: "PRODBNB_BOOKING", threadId: "booking-1" }) as any;
    expect(m.notification).toEqual({ title: base.title, body: base.body });
    expect(m.android.notification).toEqual({ sound: "heken_chime", channel_id: "heken_bookings", tag: "booking-1" });
  });

  it("sends a ringing request as data only, so the app itself rings and opens the full-screen request", () => {
    const m = buildFcmMessage({ ...base, ring: true }) as any;
    expect(m.notification).toBeUndefined();
    expect(m.data).toEqual({ ...base.data, prodbnb_title: base.title, prodbnb_body: base.body, prodbnb_ring: "1" });
    expect(m.android).toEqual({ priority: "HIGH", ttl: "60s" });
  });

  it("sends a silent stop as data only, without title or body", () => {
    const m = buildFcmMessage({ ...base, title: "", body: "", data: { prodbnb_type: "request_answered" }, silent: true }) as any;
    expect(m.notification).toBeUndefined();
    expect(m.data).toEqual({ prodbnb_type: "request_answered", prodbnb_silent: "1" });
  });
});
