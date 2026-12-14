import { anonClient } from "../../lib/supabase";
import { publicUrlFor } from "../../lib/r2";
import { autocompletePlaces, getPlaceDetails } from "../places/places.service";
import { buildIndex, compact, ParsedQuery, parseQuery, VocabIndex, VocabPlace, VocabSpaceType } from "./queryParser";
import { SearchLocationsQuery } from "./search.schema";
import { searchLocations, SearchResult } from "./search.service";

/**
 * Smart search: `GET /v1/locations?q=court room in chandigarh under 5000`.
 *
 * 1. The sentence is read by `queryParser.ts` (space type, place, budget, crew size, order, other words).
 * 2. A place becomes an area: the point plus how wide the place is ("Chandigarh" = the tricity, 25 km).
 *    A place we don't know is looked up once with Google, then remembered.
 * 3. `search_locations()` runs with those filters. If nothing is found, the search loosens one step at a
 *    time -- spelling, then the extra words, then a wider area, then the budget -- and says which, so the
 *    apps can tell the person ("No court rooms under ₹5,000 -- showing others").
 *
 * The vocabulary (space types, places) is cached in memory for 5 minutes, so reading a sentence costs well
 * under a millisecond and no database call.
 */

const VOCAB_TTL_MS = 5 * 60 * 1000;
const GOOGLE_TTL_MS = 24 * 60 * 60 * 1000;
const GOOGLE_CACHE_MAX = 500;
const WIDEN_FACTOR = 3;
const MAX_RADIUS_KM = 150;

export interface SpaceTypeItem {
  id: string;
  name: string;
  group_name: string | null;
  position: number;
  synonyms: string[];
  description: string | null;
  cover_url: string | null;
}

export interface KnownPlace {
  name: string;
  aliases: string[];
  latitude: number;
  longitude: number;
  radius_km: number;
  listing_count: number;
}

interface Vocab {
  spaceTypes: SpaceTypeItem[];
  places: KnownPlace[];
  index: VocabIndex;
  loadedAt: number;
}

let vocab: Vocab | null = null;
let loading: Promise<Vocab> | null = null;

async function loadVocab(): Promise<Vocab> {
  const [types, places] = await Promise.all([
    anonClient
      .from("space_types")
      .select("id, name, group_name, position, synonyms, description, cover_storage_key")
      .order("group_name")
      .order("position")
      .order("name"),
    anonClient.rpc("search_known_places"),
  ]);
  if (types.error) throw types.error;
  if (places.error) throw places.error;
  const spaceTypes: SpaceTypeItem[] = (
    (types.data ?? []) as {
      id: string;
      name: string;
      group_name: string | null;
      position: number;
      synonyms: string[] | null;
      description: string | null;
      cover_storage_key: string | null;
    }[]
  ).map((t) => ({
    id: t.id,
    name: t.name,
    group_name: t.group_name,
    position: t.position,
    synonyms: t.synonyms ?? [],
    description: t.description,
    cover_url: t.cover_storage_key ? publicUrlFor(t.cover_storage_key) : null,
  }));
  const knownPlaces: KnownPlace[] = ((places.data ?? []) as KnownPlace[]).map((p) => ({
    name: p.name,
    aliases: p.aliases ?? [],
    latitude: Number(p.latitude),
    longitude: Number(p.longitude),
    radius_km: Number(p.radius_km),
    listing_count: Number(p.listing_count),
  }));
  return {
    spaceTypes,
    places: knownPlaces,
    index: buildIndex({
      spaceTypes: spaceTypes.map((t): VocabSpaceType => ({ id: t.id, name: t.name, synonyms: t.synonyms })),
      places: knownPlaces.map((p): VocabPlace => ({ ...p })),
    }),
    loadedAt: Date.now(),
  };
}

/** The cached vocabulary; reloads in the background-free simple way (one load at a time). */
export async function getVocab(): Promise<Vocab> {
  if (vocab && Date.now() - vocab.loadedAt < VOCAB_TTL_MS) return vocab;
  loading ??= loadVocab()
    .then((v) => {
      vocab = v;
      return v;
    })
    .finally(() => {
      loading = null;
    });
  try {
    return await loading;
  } catch (err) {
    // Keep answering with the last good vocabulary if a reload fails.
    if (vocab) return vocab;
    throw err;
  }
}

/** For the admin: drop the cache after a space type or place changes, so the next search sees it. */
export function forgetVocab(): void {
  vocab = null;
}

// ---------------------------------------------------------------------------------------------------
// Unknown places: Google, once per place name
// ---------------------------------------------------------------------------------------------------

interface ResolvedPlace {
  name: string;
  latitude: number;
  longitude: number;
  radius_km: number;
}

const googleCache = new Map<string, { at: number; place: ResolvedPlace | null }>();

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const r = (d: number) => (d * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lng2 - lng1) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

async function resolveWithGoogle(text: string): Promise<ResolvedPlace | null> {
  const key = compact(text);
  const hit = googleCache.get(key);
  if (hit && Date.now() - hit.at < GOOGLE_TTL_MS) return hit.place;
  let place: ResolvedPlace | null = null;
  try {
    const suggestions = await autocompletePlaces(text);
    const first = suggestions[0];
    if (first) {
      const details = await getPlaceDetails(first.id);
      // How wide the place is: half its diagonal, at least 15 km (a village still means "around there"),
      // at most 150 km (a state like "Himachal").
      const half = details.viewport
        ? haversineKm(details.viewport.south, details.viewport.west, details.viewport.north, details.viewport.east) / 2
        : 0;
      place = {
        name: first.main || details.name,
        latitude: details.lat,
        longitude: details.lng,
        radius_km: Math.round(Math.min(MAX_RADIUS_KM, Math.max(15, half))),
      };
    }
  } catch (err) {
    // Google not set up, or not answering: the words are searched as text instead.
    console.warn("smart search: couldn't look up place", text, (err as Error).message);
    return null; // not cached, so it's tried again later
  }
  if (googleCache.size >= GOOGLE_CACHE_MAX) googleCache.delete(googleCache.keys().next().value!);
  googleCache.set(key, { at: Date.now(), place });
  return place;
}

// ---------------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------------

/**
 * What was loosened, in this order: spelling, then the extra words, then a 3x wider area, then the budget,
 * then the place altogether ("No court rooms near Manali -- showing court rooms elsewhere").
 */
export type Relaxation = "spelling" | "words" | "wider_area" | "budget" | "anywhere";

/** What the search understood, for the chips under the search bar. Amounts in paise, like the rest of the API. */
export interface Understood {
  query: string;
  space_types: { id: string; name: string }[];
  place: { name: string; latitude: number; longitude: number; radius_km: number; source: "known" | "google" | "near_me" } | null;
  /** "near me" was asked but the app didn't send a position. */
  needs_location: boolean;
  /** How wide the searched circle ended up, in km (after "wider_area"); null for a map box or "anywhere". */
  area_radius_km: number | null;
  budget: { min_minor_units: number | null; max_minor_units: number | null } | null;
  capacity_min: number | null;
  sort: string;
  keywords: string | null;
  /** What was loosened because the exact search found nothing, in order. Empty when it matched as asked. */
  relaxed: Relaxation[];
}

export interface SmartSearchResult extends SearchResult {
  understood: Understood;
}

export async function smartSearch(query: SearchLocationsQuery & { q: string }): Promise<SmartSearchResult> {
  const { index, spaceTypes } = await getVocab();
  const parsed: ParsedQuery = parseQuery(query.q, index);

  // The place, if any, as an area.
  let place: Understood["place"] = null;
  let keywords = parsed.keywords;
  let needsLocation = false;
  if (parsed.place) {
    place = { ...pickPlace(parsed.place), source: "known" };
  } else if (parsed.placeText) {
    const found = await resolveWithGoogle(parsed.placeText);
    if (found) place = { ...found, source: "google" };
    else keywords = [keywords, parsed.placeText].filter(Boolean).join(" ");
  } else if (parsed.nearMe) {
    if (query.lat !== undefined && query.lng !== undefined) {
      place = { name: "Near you", latitude: query.lat, longitude: query.lng, radius_km: query.radius_km ?? 25, source: "near_me" };
    } else {
      needsLocation = true;
    }
  }

  const typeIds = [...new Set([...(query.space_type_ids ?? []), ...parsed.spaceTypes.map((t) => t.id)])];
  let sort = query.sort ?? parsed.sort ?? "relevant";

  const base: SearchLocationsQuery = { ...query };
  if (typeIds.length > 0) base.space_type_ids = typeIds;
  if (parsed.budgetMax !== null && query.price_max === undefined) base.price_max = parsed.budgetMax * 100;
  if (parsed.budgetMin !== null && query.price_min === undefined) base.price_min = parsed.budgetMin * 100;
  if (parsed.capacityMin !== null && query.capacity_min === undefined) base.capacity_min = parsed.capacityMin;
  if (place) {
    // A place in the sentence wins over a map box or point the app sent with it.
    base.lat = place.latitude;
    base.lng = place.longitude;
    base.radius_km = place.radius_km;
    delete base.north;
    delete base.south;
    delete base.east;
    delete base.west;
    delete base.city;
  }
  if (sort === "nearest" && base.lat === undefined) sort = "relevant";
  base.sort = sort;
  const extra = [query.search, keywords].filter(Boolean).join(" ").trim();
  base.search = extra.length > 0 ? extra : undefined;

  // Exact first; then loosen one step at a time while nothing is found (first page only).
  const relaxed: Relaxation[] = [];
  let attempt: SearchLocationsQuery & { fuzzy?: boolean } = { ...base };
  // Which steps are needed is decided on page 1 of the search, so page 2 of a loosened search is loosened
  // the same way (a later page alone would be empty and look like "nothing found").
  const probe = (a: typeof attempt) => (query.page === 1 ? searchLocations(a) : searchLocations({ ...a, page: 1, pageSize: 1 }));
  let result = await probe(attempt);
  const steps: { name: Relaxation; applies: () => boolean; apply: () => void }[] = [
    { name: "spelling", applies: () => Boolean(attempt.search), apply: () => (attempt.fuzzy = true) },
    {
      name: "words",
      applies: () => Boolean(attempt.search) && (typeIds.length > 0 || place !== null),
      apply: () => {
        attempt.search = undefined;
        attempt.fuzzy = false;
      },
    },
    {
      name: "wider_area",
      applies: () => attempt.radius_km !== undefined && attempt.radius_km < MAX_RADIUS_KM,
      apply: () => (attempt.radius_km = Math.min(MAX_RADIUS_KM, (attempt.radius_km ?? 25) * WIDEN_FACTOR)),
    },
    {
      name: "budget",
      applies: () => attempt.price_max !== undefined || attempt.price_min !== undefined,
      apply: () => {
        attempt.price_max = undefined;
        attempt.price_min = undefined;
      },
    },
    {
      name: "anywhere",
      // A place from the sentence or one the app sent (lat/lng); a map box is left alone.
      applies: () => attempt.lat !== undefined && attempt.radius_km !== undefined && (typeIds.length > 0 || Boolean(attempt.search)),
      apply: () => {
        attempt.lat = undefined;
        attempt.lng = undefined;
        attempt.radius_km = undefined;
        if (attempt.sort === "nearest") attempt.sort = "relevant";
      },
    },
  ];
  if (result.total === 0) {
    // Nothing found as asked. Work out every loosened version in order (each step builds on the one before),
    // ask for all of them at once, and keep the first that finds something: one round trip instead of up to
    // five one after another.
    const chain: { attempt: typeof attempt; relaxed: Relaxation[] }[] = [];
    const sofar: Relaxation[] = [];
    for (const step of steps) {
      if (!step.applies()) continue;
      attempt = { ...attempt };
      step.apply();
      sofar.push(step.name);
      chain.push({ attempt, relaxed: [...sofar] });
    }
    const results = await Promise.all(chain.map((c) => probe(c.attempt)));
    const first = results.findIndex((r) => r.total > 0);
    const pick = first >= 0 ? first : chain.length - 1;
    if (pick >= 0) {
      attempt = chain[pick]!.attempt;
      result = results[pick]!;
      relaxed.push(...chain[pick]!.relaxed);
    }
  }
  // Found only "anywhere": the budget may not have needed dropping. Keep it when that still finds some.
  if (result.total > 0 && relaxed.includes("budget") && relaxed.includes("anywhere")) {
    const withBudget = { ...attempt, price_min: base.price_min, price_max: base.price_max };
    const again = await probe(withBudget);
    if (again.total > 0) {
      attempt = withBudget;
      result = again;
      relaxed.splice(relaxed.indexOf("budget"), 1);
    }
  }
  if (query.page > 1 && result.total > 0) result = await searchLocations(attempt);
  // Nothing anywhere even after loosening: report the search as asked, not the loosened one.
  if (result.total === 0) relaxed.length = 0;

  return {
    ...result,
    understood: {
      query: parsed.text,
      // Every kind of space searched for: read from the sentence or sent as space_type_ids.
      space_types: typeIds.flatMap((id) => {
        const t = spaceTypes.find((x) => x.id === id);
        return t ? [{ id: t.id, name: t.name }] : [];
      }),
      place:
        place && relaxed.includes("wider_area") && !relaxed.includes("anywhere") && attempt.radius_km
          ? { ...place, radius_km: attempt.radius_km }
          : place,
      needs_location: needsLocation,
      // The budget and crew size searched with, read from the sentence or sent as filters.
      budget:
        base.price_max !== undefined || base.price_min !== undefined
          ? { min_minor_units: base.price_min ?? null, max_minor_units: base.price_max ?? null }
          : null,
      capacity_min: base.capacity_min ?? null,
      area_radius_km: relaxed.includes("anywhere") ? null : (attempt.radius_km ?? null),
      sort,
      keywords,
      relaxed,
    },
  };
}

function pickPlace(p: VocabPlace): { name: string; latitude: number; longitude: number; radius_km: number } {
  return { name: p.name, latitude: p.latitude, longitude: p.longitude, radius_km: p.radius_km };
}

// ---------------------------------------------------------------------------------------------------
// Suggestions while typing
// ---------------------------------------------------------------------------------------------------

export interface Suggestions {
  space_types: { id: string; name: string; group_name: string | null }[];
  places: { name: string; latitude: number; longitude: number; radius_km: number; listing_count: number }[];
  listings: { id: string; title: string; city: string; area: string | null; primary_media_url: string | null }[];
}

function startsWithWord(haystack: string, needle: string): boolean {
  if (!needle) return false;
  const h = haystack.toLowerCase();
  return h.startsWith(needle) || h.includes(" " + needle) || compact(haystack).startsWith(compact(needle));
}

/**
 * What to show under the search bar while someone types: matching space types and places (from the cached
 * vocabulary, no database call) and listings whose name is close to the words typed.
 */
export async function suggest(q: string): Promise<Suggestions> {
  const { spaceTypes, places } = await getVocab();
  const text = q.trim().toLowerCase();
  // The words after the last "in / at / near" are the place part ("court room in cha" -> "cha").
  const placePart = text.match(/\b(?:in|at|near|around)\s+([a-z .-]*)$/)?.[1]?.trim() ?? text;
  const typePart = text.replace(/\b(?:in|at|near|around)\s+[a-z .-]*$/, "").trim() || text;

  const types = spaceTypes
    .filter((t) => [t.name, ...t.synonyms].some((s) => startsWithWord(s, typePart)))
    .slice(0, 6)
    .map((t) => ({ id: t.id, name: t.name, group_name: t.group_name }));

  const matchingPlaces = places
    .filter((p) => [p.name, ...p.aliases].some((s) => startsWithWord(s, placePart)))
    .slice(0, 5)
    .map(({ name, latitude, longitude, radius_km, listing_count }) => ({ name, latitude, longitude, radius_km, listing_count }));

  const { data, error } = await anonClient.rpc("search_suggest_listings", { _q: text, _limit: 5 });
  if (error) throw error;
  const listings = (
    (data ?? []) as { id: string; title: string; city: string; area: string | null; primary_media_key: string | null }[]
  ).map((l) => ({
    id: l.id,
    title: l.title,
    city: l.city,
    area: l.area,
    primary_media_url: l.primary_media_key ? publicUrlFor(l.primary_media_key) : null,
  }));

  return { space_types: types, places: matchingPlaces, listings };
}
