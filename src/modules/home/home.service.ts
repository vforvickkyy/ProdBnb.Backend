import { env } from "../../config/env";
import { adminClient } from "../../lib/supabase";
import { haversineKm } from "../discover/distance";
import { bookedIds, entries, type Entry } from "../discover/discover.service";
import { listCategories, listUseCases, type CatalogItem } from "../catalog/catalog.service";
import { NO_TASTE, type Taste } from "../discover/score";
import { publicUrlFor } from "../../lib/r2";
import { getVocab } from "../search/smartSearch";
import { getPreferences } from "../users/preferences.service";
import { buildHome, type HomeCity, type HomeCollection, type HomePlace, type HomeSection, type HomeSectionRow, type HomeType } from "./home.build";

/**
 * `GET /v1/home`: the home screen of the website, Android and iOS. The team arranges the rows in the admin; this
 * reads them (kept in memory for 30 s, so a change shows within about half a minute) and fills them with listings.
 */
export const HOME_COLUMNS = "id, kind, title, subtitle, position, is_enabled, collection_id, auto_fill, city, price_max_minor, radius_km, nearby_only, item_limit, layout";
const TTL_MS = 30_000;

interface Layout {
  rows: HomeSectionRow[];
  collections: Map<string, HomeCollection>;
  shootTypes: HomeType[];
  spaceTypes: HomeType[];
  heroImageUrl: string | null;
}
let cached: { at: number; layout: Promise<Layout> } | null = null;

/** After the team changes a row or a collection: the next home screen reads it again (on this server). */
export function forgetHome(): void {
  cached = null;
}

async function loadLayout(): Promise<Layout> {
  const [rows, collections, members, useCases, categories, site] = await Promise.all([
    adminClient.from("home_sections").select(HOME_COLUMNS).order("position"),
    adminClient.from("collections").select("id, slug, is_published"),
    adminClient.from("collection_locations").select("collection_id, location_id").order("position").order("created_at"),
    listUseCases(adminClient),
    listCategories(adminClient),
    adminClient.from("site_settings").select("hero_storage_key").eq("singleton", true).maybeSingle(),
  ]);
  const error = rows.error ?? collections.error ?? members.error ?? site.error;
  if (error) throw error;
  const map = new Map<string, HomeCollection>();
  for (const c of (collections.data ?? []) as { id: string; slug: string; is_published: boolean }[]) map.set(c.id, { slug: c.slug, is_published: c.is_published, location_ids: [] });
  for (const m of (members.data ?? []) as { collection_id: string; location_id: string }[]) map.get(m.collection_id)?.location_ids.push(m.location_id);
  const types = (list: CatalogItem[]): HomeType[] => list.map((t) => ({ id: t.id, name: t.name, image_url: t.cover_url }));
  const hero = (site.data as { hero_storage_key: string | null } | null)?.hero_storage_key;
  return {
    rows: (rows.data ?? []) as HomeSectionRow[],
    collections: map,
    shootTypes: types(useCases),
    spaceTypes: types(categories),
    heroImageUrl: hero ? publicUrlFor(hero) : null,
  };
}

async function layout(): Promise<Layout> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.layout;
  const pending = loadLayout();
  cached = { at: Date.now(), layout: pending };
  pending.catch(() => (cached = null));
  return pending;
}

/** Cities people can pick, most listings first, each with a photo of a place there. */
export function citiesWithPhotos(places: Omit<HomeCity, "image_url">[], list: Entry[]): HomeCity[] {
  const used = new Set<string>();
  return places
    .filter((p) => p.listing_count > 0)
    .map((p) => {
      const there = list.filter((e) => e.city.split(",")[0]!.trim().toLowerCase() === p.name.toLowerCase() && e.card.primary_media_url);
      // A place listings are near but not "in" (New Chandigarh) borrows a photo from around it.
      const around = there.length > 0 ? there : list.filter((e) => e.card.primary_media_url && e.card.latitude !== null && e.card.longitude !== null && haversineKm(p.latitude, p.longitude, e.card.latitude, e.card.longitude) <= p.radius_km);
      const photo = around.find((e) => !used.has(e.id)) ?? around[0];
      if (photo) used.add(photo.id);
      return { name: p.name, latitude: p.latitude, longitude: p.longitude, radius_km: p.radius_km, listing_count: p.listing_count, image_url: photo?.card.primary_media_url ?? null };
    });
}

export interface HomeQuery {
  userId: string | null;
  place?: string;
  lat?: number;
  lng?: number;
  label?: string;
  viewed: string[];
  saved: string[];
}

export function resolvePlace(q: Pick<HomeQuery, "place" | "lat" | "lng" | "label">, cities: HomeCity[]): HomePlace | null {
  if (q.place) {
    const c = cities.find((x) => x.name.toLowerCase() === q.place!.trim().toLowerCase());
    if (c) return { label: c.name, is_city: true, latitude: c.latitude, longitude: c.longitude, radius_km: c.radius_km };
  }
  if (q.lat !== undefined && q.lng !== undefined) return { label: q.label ?? q.place ?? null, is_city: false, latitude: q.lat, longitude: q.lng, radius_km: null };
  return null;
}

export async function home(q: HomeQuery): Promise<{ hero_image_url: string | null; place: HomePlace | null; cities: HomeCity[]; sections: HomeSection[] }> {
  const [{ rows, collections, shootTypes, spaceTypes, heroImageUrl }, list, vocab, prefs, booked] = await Promise.all([
    layout(),
    entries(),
    getVocab(),
    q.userId ? getPreferences(q.userId) : null,
    q.userId ? bookedIds(q.userId) : [],
  ]);
  const cities = citiesWithPhotos(vocab.places, list);
  const place = resolvePlace(q, cities);
  const byId = new Map(list.map((e) => [e.id, e]));
  const liked = [...new Set([...booked, ...q.saved, ...q.viewed])].map((id) => byId.get(id)).filter((e): e is Entry => e !== undefined);
  const taste: Taste = prefs ? { use_case_ids: prefs.use_case_ids, category_ids: prefs.category_ids, cities: prefs.cities.map((c) => c.trim().toLowerCase()), liked } : { ...NO_TASTE, liked };
  const sections = buildHome({ rows, collections, entries: list, cities, shootTypes, spaceTypes, place, taste, viewed: q.viewed, userId: q.userId, brand: env.BRAND_NAME, now: Date.now() });
  return { hero_image_url: heroImageUrl, place, cities, sections };
}
