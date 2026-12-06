import { adminClient } from "../../lib/supabase";

/**
 * Whether a host's phone rings for a new booking request (December 2026). Ringing is on by default,
 * with quiet hours 22:00-08:00 India time: during quiet hours the request still arrives, as a normal
 * notification that doesn't ring. A missing row means these defaults.
 */
export interface RingSettings {
  ring_enabled: boolean;
  quiet_enabled: boolean;
  /** "HH:MM", 24-hour, in `timezone`. */
  quiet_start: string;
  quiet_end: string;
  timezone: string;
}

export const DEFAULT_RING_SETTINGS: RingSettings = {
  ring_enabled: true,
  quiet_enabled: true,
  quiet_start: "22:00",
  quiet_end: "08:00",
  timezone: "Asia/Kolkata",
};

/** Postgres returns `time` as "HH:MM:SS". */
function hhmm(value: unknown, fallback: string): string {
  return typeof value === "string" && /^\d{2}:\d{2}/.test(value) ? value.slice(0, 5) : fallback;
}

export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export async function getRingSettings(userId: string): Promise<RingSettings> {
  const { data, error } = await adminClient
    .from("host_ring_settings")
    .select("ring_enabled, quiet_enabled, quiet_start, quiet_end, timezone")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return { ...DEFAULT_RING_SETTINGS };
  const row = data as Record<string, unknown>;
  return {
    ring_enabled: row.ring_enabled !== false,
    quiet_enabled: row.quiet_enabled !== false,
    quiet_start: hhmm(row.quiet_start, DEFAULT_RING_SETTINGS.quiet_start),
    quiet_end: hhmm(row.quiet_end, DEFAULT_RING_SETTINGS.quiet_end),
    timezone: typeof row.timezone === "string" ? row.timezone : DEFAULT_RING_SETTINGS.timezone,
  };
}

export async function updateRingSettings(userId: string, patch: Partial<RingSettings>): Promise<RingSettings> {
  const next = { ...(await getRingSettings(userId)), ...patch };
  const { error } = await adminClient.from("host_ring_settings").upsert({ user_id: userId, ...next }, { onConflict: "user_id" });
  if (error) throw error;
  return next;
}

/** The wall-clock minute of the day (0-1439) at `now` in `zone`. */
function minuteOfDay(now: Date, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return (hour % 24) * 60 + minute;
}

function toMinutes(value: string): number {
  const [h, m] = value.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** True inside quiet hours. Handles a window that crosses midnight (22:00-08:00). Equal ends = never quiet. */
export function inQuietHours(settings: RingSettings, now: Date = new Date()): boolean {
  if (!settings.quiet_enabled) return false;
  const start = toMinutes(settings.quiet_start);
  const end = toMinutes(settings.quiet_end);
  if (start === end) return false;
  const zone = isValidTimeZone(settings.timezone) ? settings.timezone : DEFAULT_RING_SETTINGS.timezone;
  const t = minuteOfDay(now, zone);
  return start < end ? t >= start && t < end : t >= start || t < end;
}

export function ringsNow(settings: RingSettings, now: Date = new Date()): boolean {
  return settings.ring_enabled && !inQuietHours(settings, now);
}

/** Never throws: if the settings can't be read, the request rings (the default). */
export async function shouldRing(userId: string, now: Date = new Date()): Promise<boolean> {
  try {
    return ringsNow(await getRingSettings(userId), now);
  } catch (error) {
    console.error(`Ring settings for ${userId} not read, ringing by default:`, error);
    return true;
  }
}
