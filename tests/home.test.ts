import { describe, expect, it } from "vitest";
import { missingFor } from "../src/modules/admin/homeSections";
import type { Entry } from "../src/modules/discover/discover.service";
import { buildHome, fillWords, type HomeCity, type HomeInput, type HomeSectionRow } from "../src/modules/home/home.build";
import { homeQuerySchema } from "../src/modules/home/home.routes";
import { citiesWithPhotos, resolvePlace } from "../src/modules/home/home.service";
import { afterResponse } from "../src/lib/afterResponse";

const NOW = new Date("2026-12-22T06:00:00Z").getTime();
const CHD: HomeCity = { name: "Chandigarh", latitude: 30.7333, longitude: 76.7794, radius_km: 25, listing_count: 6, image_url: null };
const MANALI: HomeCity = { name: "Manali", latitude: 32.2432, longitude: 77.1892, radius_km: 25, listing_count: 2, image_url: null };

function entry(id: string, over: Partial<Entry> = {}, at: HomeCity = CHD): Entry {
  return {
    id, host_id: `h-${id}`, city: at.name, use_case_ids: [], category_ids: [], space_type_ids: [], price_minor: 800_000, photos: 6, facts: 5, instant: false,
    bookings_90d: 0, chats_90d: 0, created_at: "2026-09-01T00:00:00Z", distance_km: null, ...over,
    card: { id, title: id, city: at.name, latitude: at.latitude, longitude: at.longitude, primary_media_url: `https://x/${id}.jpg` } as Entry["card"],
  };
}
let n = 0;
const row = (over: Partial<HomeSectionRow>): HomeSectionRow => ({
  id: `r${n++}`, kind: "near", title: "T", subtitle: "", position: n, is_enabled: true, collection_id: null, auto_fill: false, city: null, price_max_minor: null, radius_km: 25, nearby_only: false, item_limit: 10, layout: "row", ...over,
});
const entries = [entry("a", { price_minor: 400_000 }), entry("b", { instant: true }), entry("c", { bookings_90d: 4 }), entry("m1", { price_minor: 300_000, created_at: "2026-12-01T00:00:00Z" }, MANALI), entry("m2", {}, MANALI)];
const build = (rows: HomeSectionRow[], over: Partial<HomeInput> = {}) =>
  buildHome({ rows, collections: new Map(), entries, cities: [CHD, MANALI], shootTypes: [{ id: "f", name: "Film", image_url: "https://x/f.jpg" }, { id: "o", name: "Other", image_url: null }], spaceTypes: [{ id: "s", name: "Studio", image_url: null }], place: null, taste: null, viewed: [], userId: null, brand: "Brand", now: NOW, ...over });
const ids = (s: { items: { id: string }[] } | undefined) => s?.items.map((i) => i.id);
const manali = resolvePlace({ place: "manali" }, [CHD, MANALI]);

describe("home rows", () => {
  it("keeps the team's order and leaves out what is off or empty", () => {
    const r = build([row({ kind: "new", title: "New on {brand}", position: 2 }), row({ kind: "instant", title: "Now", position: 1 }), row({ kind: "new", is_enabled: false, position: 0 }), row({ kind: "city", city: "Delhi", position: 3 })]);
    expect(r.map((s) => s.title)).toEqual(["Now", "New on Brand"]);
    expect(ids(r[1])![0]).toBe("m1");
  });

  it("shows a collection in the team's order, and fills it only while empty", () => {
    const collections = new Map([["k", { slug: "featured", is_published: true, location_ids: ["m2", "gone", "a"] }]]);
    const r = build([row({ kind: "collection", collection_id: "k", auto_fill: true })], { collections });
    expect(ids(r[0])).toEqual(["m2", "a"]);
    expect(r[0]!.show_all).toEqual({ collection: "featured" });
    collections.get("k")!.location_ids = [];
    expect(build([row({ kind: "collection", collection_id: "k", auto_fill: true })], { collections })[0]!.items).toHaveLength(5);
    expect(build([row({ kind: "collection", collection_id: "k" })], { collections })).toEqual([]);
  });

  it("follows the chosen place", () => {
    const rows = [row({ kind: "near", title: "Locations {place}" }), row({ kind: "under_price", title: "Under {price}", subtitle: "{place}", price_max_minor: 500_000, nearby_only: true })];
    const r = build(rows, { place: manali });
    expect(r[0]!.title).toBe("Locations in Manali");
    expect(ids(r[0])!.sort()).toEqual(["m1", "m2"]);
    expect(r[1]).toMatchObject({ title: "Under ₹5,000", subtitle: "In Manali", show_all: { price_max: 500_000, radius_km: 25 } });
    expect(ids(r[1])).toEqual(["m1"]);
    // Nowhere chosen: no "near" row, and the price row covers everywhere.
    const none = build(rows);
    expect(none).toHaveLength(1);
    expect(none[0]!.subtitle).toBe("");
    expect(ids(none[0])!.sort()).toEqual(["a", "m1"]);
    const me = resolvePlace({ lat: 30.74, lng: 76.78 }, [CHD, MANALI]);
    expect(build(rows, { place: me })[0]).toMatchObject({ title: "Locations near you", subtitle: "Within 25 km." });
  });

  it("shows places opened lately, newest first, and city tiles", () => {
    const r = build([row({ kind: "recently_viewed" }), row({ kind: "cities", item_limit: 1 })], { viewed: ["c", "x", "a"] });
    expect(ids(r[0])).toEqual(["c", "a"]);
    expect(r[1]!.cities.map((c) => c.name)).toEqual(["Chandigarh"]);
  });

  it("shows shoot types and types of space where the team put them, without the catch-all", () => {
    const r = build([row({ kind: "space_types", title: "Spaces" }), row({ kind: "new" }), row({ kind: "shoot_types", title: "Shoots" })]);
    expect(r.map((s) => s.kind)).toEqual(["space_types", "new", "shoot_types"]);
    expect(r[2]!.types).toEqual([{ id: "f", name: "Film", image_url: "https://x/f.jpg" }]);
    expect(r[1]!.types).toEqual([]);
  });

  it("keeps a two-across section even, and says how each is laid out", () => {
    const r = build([row({ kind: "new", layout: "grid" }), row({ kind: "new" })]);
    expect(r.map((s) => [s.layout, s.items.length])).toEqual([["grid", 4], ["row", 5]]);
  });

  it("never suggests someone their own place", () => {
    expect(ids(build([row({ kind: "for_you" })], { userId: "h-a" })[0])).not.toContain("a");
  });
});

describe("home words and places", () => {
  it("fills the words and tidies up", () => {
    const w = { place: "near you", price: "₹5,000", city: "", brand: "B" };
    expect(fillWords("{place}", w)).toBe("Near you");
    expect(fillWords("Locations {city} under {price}", w)).toBe("Locations under ₹5,000");
  });
  it("knows a city by name, otherwise uses the point", () => {
    expect(manali).toMatchObject({ label: "Manali", is_city: true, radius_km: 25 });
    expect(resolvePlace({ place: "Sector 17", lat: 1, lng: 2 }, [CHD])).toMatchObject({ label: "Sector 17", is_city: false, radius_km: null });
    expect(resolvePlace({}, [CHD])).toBeNull();
    expect(homeQuerySchema.safeParse({ lat: "30" }).success).toBe(false);
    expect(citiesWithPhotos([{ ...CHD }, { ...MANALI, listing_count: 0 }], entries)).toMatchObject([{ name: "Chandigarh", image_url: "https://x/a.jpg" }]);
  });
  it("asks for what a section can't do without", () => {
    expect(missingFor({ kind: "collection", collection_id: null, city: null, price_max_minor: null })).toContain("collection");
    expect(missingFor({ kind: "new", collection_id: null, city: null, price_max_minor: null })).toBeNull();
  });
});

describe("afterResponse", () => {
  const key = Symbol.for("@vercel/request-context");
  it("waits when there is no platform to finish the work, and hands it over when there is", async () => {
    let done = false;
    const slow = async () => { await new Promise((r) => setTimeout(r, 20)); done = true; };
    await afterResponse("t", slow);
    expect(done).toBe(true);
    done = false;
    const kept: Promise<unknown>[] = [];
    (globalThis as never as Record<symbol, unknown>)[key] = { get: () => ({ waitUntil: (p: Promise<unknown>) => kept.push(p) }) };
    await afterResponse("t", slow);
    expect(done).toBe(false);
    await kept[0];
    expect(done).toBe(true);
    delete (globalThis as never as Record<symbol, unknown>)[key];
    await expect(afterResponse("t", async () => { throw new Error("x"); })).resolves.toBeUndefined();
  });
});
