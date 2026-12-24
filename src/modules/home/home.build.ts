import { haversineKm } from "../discover/distance";
import { demand, NO_TASTE, rank, type Taste } from "../discover/score";
import type { Entry } from "../discover/discover.service";
import type { SearchLocationCard } from "../search/search.service";

/**
 * Turns the home screen's rows (managed in the admin) into listings. Pure functions, no database: what to show for
 * each kind of row is decided here and nowhere else, so the website, Android and iOS always agree.
 */
export const HOME_KINDS = ["collection", "near", "under_price", "popular", "instant", "city", "new", "recently_viewed", "cities", "for_you", "shoot_types", "space_types"] as const;
export type HomeKind = (typeof HOME_KINDS)[number];

/** How a row of listings is drawn: one line that slides sideways, or two across going down the page. */
export const HOME_LAYOUTS = ["row", "grid"] as const;
export type HomeLayout = (typeof HOME_LAYOUTS)[number];

export interface HomeSectionRow {
  id: string;
  kind: HomeKind;
  title: string;
  subtitle: string;
  position: number;
  is_enabled: boolean;
  collection_id: string | null;
  auto_fill: boolean;
  city: string | null;
  price_max_minor: number | null;
  radius_km: number;
  nearby_only: boolean;
  item_limit: number;
  layout: HomeLayout;
}

export interface HomeCollection {
  slug: string;
  is_published: boolean;
  location_ids: string[];
}

/** A shoot type or a type of space, with its cover from the catalogue. */
export interface HomeType {
  id: string;
  name: string;
  image_url: string | null;
}

/** A place someone can pick: a city chip. */
export interface HomeCity {
  name: string;
  latitude: number;
  longitude: number;
  radius_km: number;
  listing_count: number;
  image_url: string | null;
}

export interface HomePlace {
  /** What the app shows at the top: "Manali", or null for "Near me". */
  label: string | null;
  /** True when it is one of the known cities ("in Manali"); otherwise "near you" / "near Sector 17". */
  is_city: boolean;
  latitude: number;
  longitude: number;
  /** Null: each row uses its own distance. */
  radius_km: number | null;
}

/** Where "Show all" leads: a collection, or a search with these filters (the names `GET /v1/locations` uses). */
export interface HomeShowAll {
  collection?: string;
  city?: string;
  lat?: number;
  lng?: number;
  radius_km?: number;
  price_max?: number;
  sort?: "newest";
}

export interface HomeSection {
  id: string;
  kind: HomeKind;
  layout: HomeLayout;
  title: string;
  subtitle: string;
  items: SearchLocationCard[];
  cities: HomeCity[];
  /** Kinds shoot_types and space_types. */
  types: HomeType[];
  show_all: HomeShowAll | null;
}

export interface HomeInput {
  rows: HomeSectionRow[];
  collections: Map<string, HomeCollection>;
  entries: Entry[];
  cities: HomeCity[];
  shootTypes: HomeType[];
  spaceTypes: HomeType[];
  place: HomePlace | null;
  taste: Taste | null;
  viewed: string[];
  userId: string | null;
  brand: string;
  now: number;
}

export function rupees(minor: number): string {
  return `₹${(minor / 100).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
}

export function placePhrase(place: HomePlace | null): string {
  if (!place) return "";
  if (place.label === null) return "near you";
  return place.is_city ? `in ${place.label}` : `near ${place.label}`;
}

/** Fills {place}, {price}, {city} and {brand}; tidies up when one has nothing to say. */
export function fillWords(text: string, words: { place: string; price: string; city: string; brand: string }): string {
  const filled = text
    .replace(/\{(place|price|city|brand)\}/g, (_, key: keyof typeof words) => words[key])
    .replace(/\s+/g, " ")
    .trim();
  return filled ? filled[0]!.toUpperCase() + filled.slice(1) : "";
}

/** "Other" is an answer on a form, not something people browse for. */
const CATCH_ALL = new Set(["other", "others", "misc", "miscellaneous"]);
const browsable = (list: HomeType[]): HomeType[] => list.filter((t) => !CATCH_ALL.has(t.name.trim().toLowerCase()));

const cityOf = (e: Entry): string => e.city.split(",")[0]!.trim().toLowerCase();
const by = (now: number, taste: Taste, limit: number) => (list: Entry[]): Entry[] => rank(list, taste, now, limit);

export function buildHome(input: HomeInput): HomeSection[] {
  const { place, now } = input;
  const taste = input.taste ?? NO_TASTE;
  const all: Entry[] = place
    ? input.entries.map((e) =>
        e.card.latitude === null || e.card.longitude === null ? e : { ...e, distance_km: haversineKm(place.latitude, place.longitude, e.card.latitude, e.card.longitude) }
      )
    : input.entries;
  const byId = new Map(all.map((e) => [e.id, e]));
  const others = input.userId ? all.filter((e) => e.host_id !== input.userId) : all;
  const pick = (ids: string[]): Entry[] => ids.map((id) => byId.get(id)).filter((e): e is Entry => e !== undefined);
  const shown = new Set<string>();

  /** Best first, places not on the screen yet before ones that are. */
  const freshFirst = (list: Entry[], limit: number): Entry[] => {
    const ranked = by(now, taste, list.length)(list);
    return [...ranked.filter((e) => !shown.has(e.id)), ...ranked.filter((e) => shown.has(e.id))].slice(0, limit);
  };

  const out: HomeSection[] = [];
  for (const row of [...input.rows].filter((r) => r.is_enabled).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))) {
    const radius = place?.radius_km ?? row.radius_km;
    const nearby = (list: Entry[]): Entry[] => (place ? list.filter((e) => e.distance_km !== null && e.distance_km <= radius) : list);
    const pool = row.nearby_only ? nearby(others) : others;
    const limit = row.item_limit;
    const around: HomeShowAll = place && row.nearby_only ? { lat: place.latitude, lng: place.longitude, radius_km: radius } : {};
    let items: Entry[] = [];
    let cities: HomeCity[] = [];
    let types: HomeType[] = [];
    let showAll: HomeShowAll | null = null;
    let subtitle = row.subtitle;

    switch (row.kind) {
      case "collection": {
        const collection = row.collection_id ? input.collections.get(row.collection_id) : undefined;
        const chosen = pick(collection?.location_ids ?? []);
        // The team's order is kept, and nothing they picked is hidden for being somewhere else unless the row says so.
        items = (row.nearby_only ? nearby(chosen) : chosen).slice(0, limit);
        if (items.length > 0 && collection?.is_published) showAll = { collection: collection.slug };
        if (chosen.length === 0 && row.auto_fill) {
          const wanted = pool.filter((e) => demand(e) > 0);
          items = collection?.slug === "popular" && wanted.length >= 3 ? wanted.sort((a, b) => demand(b) - demand(a) || a.id.localeCompare(b.id)).slice(0, limit) : freshFirst(pool, limit);
        }
        break;
      }
      case "near":
        if (!place) break;
        items = nearby(others).sort((a, b) => (place.is_city ? 0 : a.distance_km! - b.distance_km!));
        items = place.is_city ? by(now, taste, limit)(items) : items.slice(0, limit);
        showAll = { lat: place.latitude, lng: place.longitude, radius_km: radius };
        if (!subtitle && !place.is_city) subtitle = `Within ${radius} km.`;
        break;
      case "under_price": {
        const max = row.price_max_minor;
        if (max === null) break;
        items = by(now, taste, limit)(pool.filter((e) => e.price_minor !== null && e.price_minor <= max));
        showAll = { ...around, price_max: max };
        break;
      }
      case "popular":
        items = pool.filter((e) => demand(e) > 0).sort((a, b) => demand(b) - demand(a) || a.id.localeCompare(b.id)).slice(0, limit);
        break;
      case "instant":
        items = freshFirst(pool.filter((e) => e.instant && e.price_minor !== null), limit);
        break;
      case "city": {
        const name = row.city?.trim();
        if (!name) break;
        const known = input.cities.find((c) => c.name.toLowerCase() === name.toLowerCase());
        const inside = others.filter((e) =>
          known && e.card.latitude !== null && e.card.longitude !== null
            ? haversineKm(known.latitude, known.longitude, e.card.latitude, e.card.longitude) <= known.radius_km
            : cityOf(e) === name.toLowerCase()
        );
        items = freshFirst(inside, limit);
        showAll = known ? { lat: known.latitude, lng: known.longitude, radius_km: known.radius_km, city: known.name } : { city: name };
        break;
      }
      case "new":
        items = [...pool].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, limit);
        showAll = { ...around, sort: "newest" };
        break;
      case "recently_viewed":
        items = pick(input.viewed).slice(0, limit);
        break;
      case "for_you":
        items = by(now, taste, limit)(pool);
        break;
      case "cities":
        cities = input.cities.filter((c) => c.listing_count > 0).slice(0, limit);
        break;
      case "shoot_types":
        types = browsable(input.shootTypes).slice(0, limit);
        break;
      case "space_types":
        types = browsable(input.spaceTypes).slice(0, limit);
        break;
    }
    // Two across never ends on a half-empty line.
    if (row.layout === "grid" && items.length > 2 && items.length % 2 === 1) items = items.slice(0, -1);

    if (items.length === 0 && cities.length === 0 && types.length === 0) continue;
    if (row.kind !== "recently_viewed") items.forEach((e) => shown.add(e.id));
    const words = { place: placePhrase(place && (row.nearby_only || row.kind === "near") ? place : null), price: row.price_max_minor ? rupees(row.price_max_minor) : "", city: row.city ?? "", brand: input.brand };
    out.push({
      id: row.id,
      kind: row.kind,
      layout: row.layout,
      title: fillWords(row.title, words),
      subtitle: fillWords(subtitle, words),
      items: items.map((e) => (e.distance_km === null ? e.card : { ...e.card, distance_km: Math.round(e.distance_km * 10) / 10 })),
      cities,
      types,
      show_all: showAll,
    });
  }
  return out;
}
