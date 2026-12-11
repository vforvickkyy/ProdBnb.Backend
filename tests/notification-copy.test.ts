import { describe, expect, it } from "vitest";
import { BookingFacts, bookingCopy, formatMoney, shortWhen } from "../src/modules/notifications/copy";

const NOW = new Date("2026-12-01T00:00:00Z");
const facts: BookingFacts = {
  place: "Sunlit Loft",
  when: shortWhen("2026-12-12T04:30:00Z", "2026-12-12T08:30:00Z", "Asia/Kolkata", NOW),
  ref: "HKB-1042",
  status: "requested",
  total: "₹12,980",
  hostAmount: "₹11,000",
  bookerFirstName: "Asha",
  crewSize: 8,
  cancelledBy: null,
  cancelledByRole: null,
};

describe("notification wording", () => {
  it("formats the slot in the place's time zone, year only when not this year", () => {
    expect(facts.when).toBe("Sat 12 Dec, 10:00 am – 2:00 pm");
    expect(shortWhen("2027-01-02T04:30:00Z", "2027-01-02T08:30:00Z", "Asia/Kolkata", NOW)).toBe("Sat 2 Jan 2027, 10:00 am – 2:00 pm");
    expect(shortWhen("2026-12-12T16:30:00Z", "2026-12-12T20:30:00Z", "Asia/Kolkata", NOW)).toBe("Sat 12 Dec, 10:00 pm – Sun 13 Dec, 2:00 am");
    expect(shortWhen("2026-12-12T04:30:00Z", "2026-12-12T08:30:00Z", "Not/AZone", NOW)).toBe("Sat 12 Dec, 10:00 am – 2:00 pm");
    expect(shortWhen("bad", "bad")).toBe("");
  });

  it("formats money like the emails", () => {
    expect(formatMoney(1298000)).toBe("₹12,980");
    expect(formatMoney(125050)).toBe("₹1,250.50");
    expect(formatMoney(0)).toBeNull();
    expect(formatMoney(null)).toBeNull();
  });

  it("booking confirmed names the place, slot and code", () => {
    expect(bookingCopy({ kind: "confirmed" }, { ...facts, status: "confirmed" })).toEqual({
      title: "Booking confirmed",
      body: "Your booking at Sunlit Loft on Sat 12 Dec, 10:00 am – 2:00 pm is confirmed. Your pass and booking code HKB-1042 are in the app.",
    });
  });

  it("payment received carries the amount and what happens next", () => {
    const req = bookingCopy({ kind: "payment_success", amount: "₹12,980" }, facts);
    expect(req.title).toBe("Payment of ₹12,980 received");
    expect(req.body).toContain("Sunlit Loft on Sat 12 Dec");
    expect(req.body).toContain("sent your request to the host");
    const instant = bookingCopy({ kind: "payment_success", amount: "₹12,980" }, { ...facts, status: "confirmed" });
    expect(instant.body).toContain("is confirmed");
  });

  it("the host sees who, how many and the amount, never a surname or address", () => {
    const c = bookingCopy({ kind: "request_received" }, facts);
    expect(c).toEqual({
      title: "New booking request",
      body: "Asha wants to shoot at Sunlit Loft on Sat 12 Dec, 10:00 am – 2:00 pm (8 people, ₹11,000). Accept or decline.",
    });
    const instant = bookingCopy({ kind: "request_received" }, { ...facts, status: "confirmed" });
    expect(instant.title).toBe("New booking at Sunlit Loft");
    expect(instant.body).toContain("It's confirmed");
  });

  it("cancellation wording depends on who cancelled", () => {
    expect(bookingCopy({ kind: "cancelled", recipientId: "b1", role: "booker" }, { ...facts, cancelledBy: "b1" }).body).toMatch(/^You cancelled your booking at Sunlit Loft/);
    expect(bookingCopy({ kind: "cancelled", recipientId: "b1", role: "booker" }, { ...facts, cancelledBy: "h1" }).body).toMatch(/was cancelled/);
    expect(bookingCopy({ kind: "cancelled", recipientId: "h1", role: "host" }, { ...facts, cancelledBy: "b1" }).body).toMatch(/^Asha's booking at Sunlit Loft/);
  });

  it("price request and quote", () => {
    expect(bookingCopy({ kind: "quote_requested" }, { ...facts, total: null, hostAmount: null }).body).toBe(
      "Asha wants a price for a shoot at Sunlit Loft on Sat 12 Dec, 10:00 am – 2:00 pm (8 people). Send a price or decline."
    );
    expect(bookingCopy({ kind: "quote_ready" }, facts).body).toBe("The host priced your shoot at Sunlit Loft on Sat 12 Dec, 10:00 am – 2:00 pm at ₹12,980. Pay to confirm it.");
  });

  it("refunds name the amount", () => {
    expect(bookingCopy({ kind: "refund_processed", amount: "₹5,000" }, facts).title).toBe("Refund of ₹5,000 sent");
    expect(bookingCopy({ kind: "refund_request", event: "approved", amount: "₹5,000" }, facts).title).toBe("Refund of ₹5,000 approved");
  });

  it("falls back to plain wording when the booking can't be read", () => {
    expect(bookingCopy({ kind: "confirmed" }, null)).toEqual({ title: "Booking confirmed", body: "Your booking has been confirmed." });
    expect(bookingCopy({ kind: "refund_request", event: "opened", amount: null }, null).title).toBe("Refund request received");
    expect(bookingCopy({ kind: "request_received" }, { ...facts, bookerFirstName: null }).body).toMatch(/^A booker wants/);
  });
});
