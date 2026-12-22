/**
 * How the Discover screen decides what to show first. Pure functions, no database: everything a listing
 * is judged on comes in as numbers, so the rules can be tested and read in one place.
 *
 * A listing earns points for matching what someone told us they shoot and where (onboarding), for looking
 * like places they opened, saved or booked, for being near them, for being in demand, for being a good
 * listing (photos, price, facts) and for being new. Then `diversify` makes sure one host, one city or one kind
 * of place can't fill the whole row.
 */
export interface Candidate {
  id: string;
  host_id: string;
  city: string;
  use_case_ids: string[];
  category_ids: string[];
  space_type_ids: string[];
  price_minor: number | null;
  photos: number;
  facts: number;
  instant: boolean;
  bookings_90d: number;
  chats_90d: number;
  created_at: string;
  distance_km: number | null;
}

export interface Taste {
  use_case_ids: string[];
  category_ids: string[];
  /** Lower-case city names. */
  cities: string[];
  /** Listings they opened, saved or booked, most telling first. */
  liked: Candidate[];
}

export const NO_TASTE: Taste = { use_case_ids: [], category_ids: [], cities: [], liked: [] };

const cityKey = (c: string): string => c.split(",")[0]!.trim().toLowerCase();
const share = (mine: string[], theirs: Set<string>): number => (mine.length === 0 || theirs.size === 0 ? 0 : Math.min(1, mine.filter((x) => theirs.has(x)).length / Math.min(2, theirs.size)));

export function demand(c: Candidate): number {
  // Bookings say more than chats; the log stops one busy place from running away with it.
  return Math.min(1, Math.log1p(c.bookings_90d * 3 + c.chats_90d) / Math.log(25));
}

export function quality(c: Candidate): number {
  return 0.45 * Math.min(1, c.photos / 6) + 0.25 * (c.price_minor !== null ? 1 : 0) + 0.2 * Math.min(1, c.facts / 5) + 0.1 * (c.instant ? 1 : 0);
}

export function freshness(c: Candidate, now: number): number {
  const days = Math.max(0, (now - new Date(c.created_at).getTime()) / 86_400_000);
  return Math.exp(-days / 30);
}

/** How alike two places are, 0 to 1. */
export function alike(a: Candidate, b: Candidate): number {
  if (a.id === b.id) return 0;
  const price = a.price_minor && b.price_minor ? Math.max(0, 1 - Math.abs(Math.log(a.price_minor / b.price_minor)) / Math.log(4)) : 0;
  return (
    0.3 * share(a.space_type_ids, new Set(b.space_type_ids)) +
    0.25 * share(a.category_ids, new Set(b.category_ids)) +
    0.2 * share(a.use_case_ids, new Set(b.use_case_ids)) +
    0.15 * (cityKey(a.city) === cityKey(b.city) ? 1 : 0) +
    0.1 * price
  );
}

/** A small nudge that changes each day, so equal listings take turns at the front. 0 to 1. */
export function turn(id: string, day: string): number {
  let h = 2166136261;
  for (const ch of `${day}:${id}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return ((h >>> 0) % 1000) / 1000;
}

export function score(c: Candidate, taste: Taste, now: number): number {
  const day = new Date(now).toISOString().slice(0, 10);
  const liked = taste.liked.slice(0, 12);
  const affinity = liked.reduce((best, l, i) => Math.max(best, alike(c, l) * (1 - i * 0.04)), 0);
  const near = c.distance_km === null ? 0 : Math.exp(-c.distance_km / 40);
  return (
    0.24 * share(c.use_case_ids, new Set(taste.use_case_ids)) +
    0.16 * share(c.category_ids, new Set(taste.category_ids)) +
    0.14 * (taste.cities.includes(cityKey(c.city)) ? 1 : 0) +
    0.26 * affinity +
    0.18 * near +
    0.22 * demand(c) +
    0.24 * quality(c) +
    0.1 * freshness(c, now) +
    0.04 * turn(c.id, day)
  );
}

/** Best first, but each repeat of a host, city or kind of place costs a little. */
export function diversify<T extends Candidate>(ranked: { item: T; score: number }[], limit: number): T[] {
  const left = [...ranked];
  const out: T[] = [];
  const seen = new Map<string, number>();
  const count = (k: string): number => seen.get(k) ?? 0;
  const bump = (k: string): void => void seen.set(k, count(k) + 1);
  while (out.length < limit && left.length > 0) {
    let best = 0;
    let bestScore = -Infinity;
    left.forEach((r, i) => {
      const s = r.score - 0.05 * Math.min(3, count(`h:${r.item.host_id}`)) - 0.03 * Math.min(4, count(`c:${cityKey(r.item.city)}`)) - 0.03 * Math.min(4, count(`k:${r.item.category_ids[0] ?? ""}`));
      if (s > bestScore) [best, bestScore] = [i, s];
    });
    const [picked] = left.splice(best, 1);
    out.push(picked!.item);
    bump(`h:${picked!.item.host_id}`);
    bump(`c:${cityKey(picked!.item.city)}`);
    bump(`k:${picked!.item.category_ids[0] ?? ""}`);
  }
  return out;
}

export function rank<T extends Candidate>(items: T[], taste: Taste, now: number, limit: number): T[] {
  const known = new Set(taste.liked.map((l) => l.id));
  const scored = items
    // Places they already know move back a little: Discover is for finding new ones.
    .map((item) => ({ item, score: score(item, taste, now) - (known.has(item.id) ? 0.15 : 0) }))
    .sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));
  return diversify(scored, limit);
}
