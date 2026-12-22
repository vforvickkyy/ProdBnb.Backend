import { describe, expect, it } from "vitest";
import { withHoldDeadline } from "../src/modules/bookings/holds";

const base = { status: "requested", pricing_status: "priced", created_at: "2026-12-22T10:00:00.000Z", quoted_at: null as string | null, payments: [] as { status: string }[] };

describe("the payment deadline on a booking", () => {
  it("counts from when an unpaid booking was made", () => {
    expect(withHoldDeadline(base, 60).hold_expires_at).toBe("2026-12-22T11:00:00.000Z");
    expect(withHoldDeadline({ ...base, status: "confirmed", payments: [{ status: "failed" }] }, 60).hold_expires_at).toBe("2026-12-22T11:00:00.000Z");
  });
  it("gives a quoted price at least a day", () => {
    expect(withHoldDeadline({ ...base, pricing_status: "quoted", quoted_at: "2026-12-22T12:00:00.000Z" }, 60).hold_expires_at).toBe("2026-12-23T12:00:00.000Z");
  });
  it("is empty when nothing is due or holds are off", () => {
    expect(withHoldDeadline({ ...base, payments: [{ status: "success" }] }, 60).hold_expires_at).toBeNull();
    expect(withHoldDeadline({ ...base, status: "cancelled" }, 60).hold_expires_at).toBeNull();
    expect(withHoldDeadline({ ...base, pricing_status: "awaiting_quote" }, 60).hold_expires_at).toBeNull();
    expect(withHoldDeadline(base, null).hold_expires_at).toBeNull();
  });
});
