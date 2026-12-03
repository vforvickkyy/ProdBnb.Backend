import { getPublicSiteConfig } from "../site/integrations.service";

/**
 * Server-side product events for PostHog: the moments only the backend knows for sure (a booking
 * was created, a payment settled, a booking was cancelled). The website and apps send what people
 * do on screen; these complete the funnel with facts no browser can fake.
 *
 * Privacy: `distinct_id` is the account id (the same id the website and apps identify with), and
 * properties are ids, statuses and amounts only -- never a name, email, phone number or message.
 *
 * Never allowed to slow down or fail the request that triggered it: fire-and-forget, short timeout,
 * every error swallowed. Sends nothing until PostHog is connected and switched on in the admin.
 */

export type ServerEvent =
  | "booking created"
  | "quote requested"
  | "quote sent"
  | "booking confirmed"
  | "booking declined"
  | "booking cancelled"
  | "payment succeeded"
  | "payment failed"
  | "refund processed";

type Props = Record<string, string | number | boolean | null | undefined>;

export async function sendServerEvent(distinctId: string, event: ServerEvent, properties: Props = {}): Promise<boolean> {
  try {
    const analytics = (await getPublicSiteConfig()).analytics;
    if (!analytics) return false;
    const res = await fetch(`${analytics.host}/i/v0/e/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: analytics.project_key,
        event,
        distinct_id: distinctId,
        timestamp: new Date().toISOString(),
        properties: { ...properties, source: "server", $lib: "heken-backend" },
      }),
      signal: AbortSignal.timeout(3_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Fire and forget: call without awaiting from the code path where the fact became true. */
export function trackServerEvent(distinctId: string | null | undefined, event: ServerEvent, properties: Props = {}): void {
  if (!distinctId) return;
  void sendServerEvent(distinctId, event, properties);
}
