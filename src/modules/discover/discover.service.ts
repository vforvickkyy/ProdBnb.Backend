import { adminClient } from "../../lib/supabase";
import { env } from "../../config/env";
import { haversineKm } from "./distance";
import { getPreferences } from "../users/preferences.service";
import { searchLocations, type SearchLocationCard } from "../search/search.service";
import { alike, demand, NO_TASTE, rank, type Candidate, type Taste } from "./score";

/**
 * `GET /v1/discover`: the rows on the apps' first screen, in order, already ranked (see score.ts). The apps
 * draw whatever rows come back, so the ranking can improve without an app update.
 *
 * Nothing new is stored about anyone: the taste comes from their own onboarding answers and bookings, and from
 * the places their phone says it opened or saved.
 */
export interface DiscoverSection {
  key: "for_you" | "similar" | "near" | "popular" | "city" | "instant" | "new";
  title: string;
  subtitle: string;
  /** Set on "city": the city to open for "Show all". */
  city?: string;
  items: SearchLocationCard[];
}

export interface Entry extends Candidate {
  card: SearchLocationCard;
}

interface SignalRow {
  location_id: string;
  host_id: string;
  instant: boolean;
  photos: number;
  bookings_90d: number;
  chats_90d: number;
}

const PAGE = 100;
/** Enough for launch; past this the newest listings are considered first. */
const MAX_LISTINGS = 500;
const TTL_MS = 60_000;
let cached: { at: number; entries: Promise<Entry[]> } | null = null;

async function loadEntries(): Promise<Entry[]> {
  const [first, signals] = await Promise.all([
    searchLocations({ sort: "newest", page: 1, pageSize: PAGE } as Parameters<typeof searchLocations>[0]),
    adminClient.rpc("discover_signals").then(({ data, error }) => {
      if (error) throw error;
      return new Map(((data ?? []) as SignalRow[]).map((r) => [r.location_id, r]));
    }),
  ]);
  const pages = Math.ceil(Math.min(first.total, MAX_LISTINGS) / PAGE);
  const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => searchLocations({ sort: "newest", page: i + 2, pageSize: PAGE } as Parameters<typeof searchLocations>[0])));
  const cards = [first, ...rest].flatMap((r) => r.data);
  return cards
    .filter((card) => card.primary_media_url !== null)
    .map((card) => {
      const s = signals.get(card.id);
      return {
        card,
        id: card.id,
        host_id: s?.host_id ?? card.id,
        city: card.city ?? "",
        use_case_ids: card.use_cases.map((x) => x.id),
        category_ids: card.categories.map((x) => x.id),
        space_type_ids: card.space_types.map((x) => x.id),
        price_minor: card.starting_price?.amount_minor_units ?? null,
        photos: s?.photos ?? 0,
        facts: [card.capacity, card.area_sqft, card.parking_spaces, card.restroom_count, card.electricity].filter((x) => x !== null).length,
        instant: s?.instant ?? false,
        bookings_90d: s?.bookings_90d ?? 0,
        chats_90d: s?.chats_90d ?? 0,
        created_at: card.created_at,
        distance_km: null,
      };
    });
}

export async function entries(): Promise<Entry[]> {
  if (env.NODE_ENV === "test") return loadEntries();
  if (cached && Date.now() - cached.at < TTL_MS) return cached.entries;
  const pending = loadEntries();
  cached = { at: Date.now(), entries: pending };
  pending.catch(() => (cached = null));
  return pending;
}

export async function bookedIds(userId: string): Promise<string[]> {
  const { data, error } = await adminClient
    .from("bookings")
    .select("location_id")
    .eq("booker_id", userId)
    .in("status", ["requested", "confirmed", "completed"])
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) throw error;
  return (data ?? []).map((r: { location_id: string }) => r.location_id);
}

export interface DiscoverInput {
  userId: string | null;
  lat?: number;
  lng?: number;
  viewed: string[];
  saved: string[];
}

export async function discover(input: DiscoverInput): Promise<{ sections: DiscoverSection[]; personal: boolean }> {
  const [base, prefs, booked] = await Promise.all([entries(), input.userId ? getPreferences(input.userId) : null, input.userId ? bookedIds(input.userId) : []]);
  return buildSections(base, prefs, booked, input, Date.now());
}

/** The rows, from listings already loaded. Exported for the tests. */
export function buildSections(
  base: Entry[],
  prefs: { use_case_ids: string[]; category_ids: string[]; cities: string[] } | null,
  booked: string[],
  input: Pick<DiscoverInput, "lat" | "lng" | "viewed" | "saved" | "userId">,
  now: number
): { sections: DiscoverSection[]; personal: boolean } {
  const { lat, lng } = input;
  const all: Entry[] =
    lat === undefined || lng === undefined
      ? base
      : base.map((e) => (e.card.latitude === null || e.card.longitude === null ? e : { ...e, distance_km: haversineKm(lat, lng, e.card.latitude, e.card.longitude) }));
  const byId = new Map(all.map((e) => [e.id, e]));
  const own = input.userId;
  // Never recommend someone their own listings.
  const pool = own ? all.filter((e) => e.host_id !== own) : all;
  const pick = (ids: string[]): Entry[] => ids.map((id) => byId.get(id)).filter((e): e is Entry => e !== undefined);
  const viewed = pick(input.viewed);
  const liked = [...new Map([...pick(booked), ...pick(input.saved), ...viewed].map((e) => [e.id, e])).values()];
  const taste: Taste = prefs ? { use_case_ids: prefs.use_case_ids, category_ids: prefs.category_ids, cities: prefs.cities.map((c) => c.trim().toLowerCase()), liked } : { ...NO_TASTE, liked };
  const personal = liked.length > 0 || taste.use_case_ids.length + taste.category_ids.length + taste.cities.length > 0;

  const sections: DiscoverSection[] = [];
  const used = new Set<string>();
  const add = (s: Omit<DiscoverSection, "items">, items: Entry[], min = 3): void => {
    if (items.length < min) return;
    items.forEach((e) => used.add(e.id));
    sections.push({ ...s, items: items.map((e) => (e.distance_km === null ? e.card : { ...e.card, distance_km: Math.round(e.distance_km * 10) / 10 })) });
  };
  const fresh = (list: Entry[]): Entry[] => list.filter((e) => !used.has(e.id));

  add(
    personal
      ? { key: "for_you", title: "Picked for you", subtitle: "Based on what you shoot and the places you like." }
      : { key: "for_you", title: "Top picks", subtitle: "Well-loved spaces, ready for your next shoot." },
    rank(pool, taste, now, 10)
  );

  const last = viewed[0];
  if (last) {
    const similar = fresh(pool).map((e) => ({ e, s: alike(e, last) })).filter((x) => x.s >= 0.45).sort((a, b) => b.s - a.s || a.e.id.localeCompare(b.e.id)).slice(0, 8).map((x) => x.e);
    add({ key: "similar", title: "More like what you viewed", subtitle: `Similar to ${last.card.title}.` }, similar);
  }

  if (lat !== undefined && lng !== undefined) {
    const near = fresh(pool).filter((e) => e.distance_km !== null && e.distance_km <= 25).sort((a, b) => a.distance_km! - b.distance_km!).slice(0, 10);
    add({ key: "near", title: "Near you", subtitle: "Within 25 km of where you are." }, near, 1);
  }

  const popular = fresh(pool).filter((e) => demand(e) > 0).sort((a, b) => demand(b) - demand(a) || a.id.localeCompare(b.id)).slice(0, 10);
  add({ key: "popular", title: "Popular right now", subtitle: "Getting the most bookings and messages lately." }, popular);

  // Their own city if they told us one with enough places; otherwise wherever has the most.
  const cities = new Map<string, Entry[]>();
  for (const e of pool) {
    const name = e.city.split(",")[0]!.trim();
    if (name) cities.set(name, [...(cities.get(name) ?? []), e]);
  }
  const ranked = [...cities.entries()].filter(([, l]) => fresh(l).length >= 3).sort((a, b) => Number(taste.cities.includes(b[0].toLowerCase())) - Number(taste.cities.includes(a[0].toLowerCase())) || b[1].length - a[1].length || a[0].localeCompare(b[0]));
  if (ranked[0]) {
    const [name, list] = ranked[0];
    add({ key: "city", title: `Best in ${name}`, subtitle: `${list.length} places to shoot in ${name}.`, city: name }, rank(fresh(list), taste, now, 10));
  }

  add({ key: "instant", title: "Book instantly", subtitle: "Pay and you're confirmed. No waiting for a reply." }, rank(fresh(pool).filter((e) => e.instant && e.price_minor !== null), taste, now, 10));
  add({ key: "new", title: "Just added", subtitle: "The latest spaces opened up for shoots." }, fresh(pool).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 10));
  return { sections, personal };
}
