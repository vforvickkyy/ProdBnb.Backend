/**
 * The words of every booking and payment notification (push + in-app list), pure and tested.
 *
 * Each one says WHAT happened, WHERE and WHEN, and HOW MUCH when money moved:
 *   "Your booking at Sunlit Loft on Fri 12 Dec, 10:00 am – 2:00 pm is confirmed."
 *   "Payment of ₹12,000 received" ...
 *
 * What a notification never carries: the street address (approximate listings keep it private
 * until the right moment, and a lock screen is not that moment), contact details, the booker's
 * full name for a host (first name only), and message text (see notifyNewMessage).
 *
 * When the booking can't be read, `facts` is null and every event falls back to a plain sentence,
 * so a notification is never lost over a missing detail.
 */

export interface BookingFacts {
  /** The listing's name, e.g. "Sunlit Loft". */
  place: string;
  /** "Fri 12 Dec, 10:00 am – 2:00 pm" in the place's time zone. */
  when: string;
  /** The booking code shown everywhere else, e.g. "HKB-1042". */
  ref: string;
  status: string;
  /** What the booker pays in total, formatted ("₹12,000"); null when nothing is priced yet. */
  total: string | null;
  /** The host's side of the price (the base amount), formatted; null when nothing is priced yet. */
  hostAmount: string | null;
  /** The booker's first name, for the host's notifications. */
  bookerFirstName: string | null;
  crewSize: number | null;
  /** Who cancelled, when it was cancelled. */
  cancelledBy: string | null;
  cancelledByRole: string | null;
}

export interface Copy {
  title: string;
  body: string;
}

export type BookingEvent =
  | { kind: "request_received" }
  | { kind: "quote_requested" }
  | { kind: "quote_ready" }
  | { kind: "confirmed"; paid?: string | null }
  | { kind: "declined" }
  | { kind: "cancelled"; recipientId: string; role: "booker" | "host" }
  | { kind: "payment_success"; amount: string | null }
  | { kind: "payment_failed"; amount: string | null }
  | { kind: "refund_processed"; amount: string | null }
  | { kind: "refund_request"; event: "opened" | "approved" | "declined"; amount: string | null }
  | { kind: "host_waiting"; priceRequest: boolean };

/** "₹12,000", "₹1,250.50", "USD 40". Same rules as the emails. */
export function formatMoney(minor: number | null | undefined, currency = "INR"): string | null {
  if (minor === null || minor === undefined || !Number.isFinite(minor) || minor <= 0) return null;
  const value = minor / 100;
  const symbol = currency === "INR" ? "₹" : `${currency} `;
  return `${symbol}${value.toLocaleString("en-IN", { minimumFractionDigits: value % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
}

/**
 * "Fri 12 Dec, 10:00 am – 2:00 pm" (the year only when it isn't this year; both days when the
 * shoot runs past midnight). Never throws: a bad time zone falls back to India time.
 */
export function shortWhen(startIso: string, endIso: string, timeZone = "Asia/Kolkata", now = new Date()): string {
  const start = new Date(startIso);
  const end = new Date(endIso);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return "";
  let zone = timeZone;
  try {
    new Intl.DateTimeFormat("en-IN", { timeZone: zone });
  } catch {
    zone = "Asia/Kolkata";
  }
  const year = (d: Date) => new Intl.DateTimeFormat("en-CA", { year: "numeric", timeZone: zone }).format(d);
  const showYear = year(start) !== year(now);
  // Built from parts so it reads "Sat 12 Dec" whichever ICU version the server has.
  const dayOf = (d: Date, withYear: boolean) => {
    const parts = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: zone }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    return [get("weekday"), get("day"), get("month"), withYear ? get("year") : ""].filter(Boolean).join(" ");
  };
  const time = (d: Date) => new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: zone }).format(d).toLowerCase();
  const sameDay = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(start) === new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(end);
  if (sameDay) return `${dayOf(start, showYear)}, ${time(start)} – ${time(end)}`;
  return `${dayOf(start, showYear)}, ${time(start)} – ${dayOf(end, false)}, ${time(end)}`;
}

/** "at Sunlit Loft on Fri 12 Dec, 10:00 am – 2:00 pm" (either part left out when unknown). */
function atOn(f: BookingFacts): string {
  const parts = [`at ${f.place}`];
  if (f.when) parts.push(`on ${f.when}`);
  return parts.join(" ");
}

function people(n: number | null): string | null {
  if (!n || n < 1) return null;
  return n === 1 ? "1 person" : `${n} people`;
}

function who(f: BookingFacts): string {
  return f.bookerFirstName && f.bookerFirstName !== "there" ? f.bookerFirstName : "A booker";
}

const FALLBACK: Record<BookingEvent["kind"], Copy> = {
  request_received: { title: "New booking request", body: "You have a new booking request." },
  quote_requested: { title: "New price request", body: "Someone wants a price for a shoot at your place. Send a price or decline." },
  quote_ready: { title: "Your price is ready", body: "The host sent a price for your booking request. Pay to confirm it." },
  confirmed: { title: "Booking confirmed", body: "Your booking has been confirmed." },
  declined: { title: "Booking declined", body: "Your booking request was declined." },
  cancelled: { title: "Booking cancelled", body: "A booking has been cancelled." },
  payment_success: { title: "Payment successful", body: "Your payment was successful." },
  payment_failed: { title: "Payment failed", body: "Your payment could not be completed." },
  refund_processed: { title: "Refund processed", body: "Your refund has been processed." },
  refund_request: { title: "Refund request update", body: "There's news about your refund request." },
  host_waiting: { title: "A booking request is waiting", body: "A booker is waiting for your answer." },
};

const REFUND_REQUEST_FALLBACK = {
  opened: { title: "Refund request received", body: "We'll review your refund request and let you know." },
  approved: { title: "Refund approved", body: "Your refund is on its way to your original payment method." },
  declined: { title: "Refund request reviewed", body: "Your refund request was not approved. See the booking for details." },
} as const;

export function bookingCopy(event: BookingEvent, f: BookingFacts | null): Copy {
  if (!f || !f.place) {
    if (event.kind === "refund_request") return { ...REFUND_REQUEST_FALLBACK[event.event] };
    if (event.kind === "host_waiting" && event.priceRequest) return { title: "A price request is waiting", body: "A booker is waiting for your price." };
    if (event.kind === "payment_success" && event.amount) return { title: `Payment of ${event.amount} received`, body: "Your payment was successful." };
    if (event.kind === "refund_processed" && event.amount) return { title: `Refund of ${event.amount} sent`, body: "Your refund has been processed." };
    return { ...FALLBACK[event.kind] };
  }

  switch (event.kind) {
    case "request_received": {
      const extras = [people(f.crewSize), f.hostAmount].filter(Boolean).join(", ");
      if (f.status === "confirmed") {
        // An instant booking: nothing to accept, it's already in the calendar.
        return {
          title: `New booking at ${f.place}`,
          body: `${who(f)} booked ${f.when || "a slot"}${extras ? ` (${extras})` : ""}. It's confirmed and in your calendar.`,
        };
      }
      return {
        title: "New booking request",
        body: `${who(f)} wants to shoot ${atOn(f)}${extras ? ` (${extras})` : ""}. Accept or decline.`,
      };
    }
    case "quote_requested": {
      const crew = people(f.crewSize);
      return {
        title: "New price request",
        body: `${who(f)} wants a price for a shoot ${atOn(f)}${crew ? ` (${crew})` : ""}. Send a price or decline.`,
      };
    }
    case "quote_ready":
      return {
        title: "Your price is ready",
        body: f.total
          ? `The host priced your shoot ${atOn(f)} at ${f.total}. Pay to confirm it.`
          : `The host sent a price for your shoot ${atOn(f)}. Pay to confirm it.`,
      };
    case "confirmed":
      return {
        title: "Booking confirmed",
        body: event.paid
          ? `Your booking ${atOn(f)} is confirmed and ${event.paid} is paid. Your pass and booking code ${f.ref} are in the app.`
          : `Your booking ${atOn(f)} is confirmed. Your pass and booking code ${f.ref} are in the app.`,
      };
    case "declined":
      return {
        title: "Booking request declined",
        body: `The host can't take your shoot ${atOn(f)}. Anything you paid will be refunded.`,
      };
    case "cancelled": {
      const byRecipient = f.cancelledBy !== null && f.cancelledBy === event.recipientId;
      if (event.role === "host") {
        return {
          title: "Booking cancelled",
          body: byRecipient
            ? `You cancelled ${who(f)}'s booking ${atOn(f)}.`
            : `${who(f)}'s booking ${atOn(f)} was cancelled. The time is free again.`,
        };
      }
      return {
        title: "Booking cancelled",
        body: byRecipient
          ? `You cancelled your booking ${atOn(f)}.`
          : `Your booking ${atOn(f)} was cancelled. Any refund due will show in the booking.`,
      };
    }
    case "payment_success": {
      const amount = event.amount ?? f.total;
      const title = amount ? `Payment of ${amount} received` : "Payment received";
      const next =
        f.status === "confirmed"
          ? "Your booking is confirmed and your receipt is in the app."
          : "We've sent your request to the host and will let you know when they answer.";
      return { title, body: `For your shoot ${atOn(f)}. ${next}` };
    }
    case "payment_failed": {
      const amount = event.amount ?? f.total;
      return {
        title: amount ? `Payment of ${amount} didn't go through` : "Payment didn't go through",
        body: `Your booking ${atOn(f)} isn't paid yet. No money was taken; you can try again from the booking.`,
      };
    }
    case "refund_processed":
      return {
        title: event.amount ? `Refund of ${event.amount} sent` : "Refund sent",
        body: `For your booking ${atOn(f)}. It goes back to how you paid; banks usually take 5–7 working days to show it.`,
      };
    case "refund_request":
      if (event.event === "opened") {
        return { title: "Refund request received", body: `For your booking ${atOn(f)}. We'll review it and let you know.` };
      }
      if (event.event === "approved") {
        return {
          title: event.amount ? `Refund of ${event.amount} approved` : "Refund approved",
          body: `For your booking ${atOn(f)}. It's on its way to how you paid.`,
        };
      }
      return { title: "Refund request reviewed", body: `Your refund request for ${f.place} was not approved. See the booking for details.` };
    case "host_waiting":
      return event.priceRequest
        ? { title: "A price request is waiting", body: `${who(f)} is waiting for your price for a shoot ${atOn(f)}.` }
        : { title: "A booking request is waiting", body: `${who(f)} is waiting for your answer about a shoot ${atOn(f)}.` };
  }
}
