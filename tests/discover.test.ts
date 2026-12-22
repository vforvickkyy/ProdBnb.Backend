import { describe, expect, it } from "vitest";
import { buildSections } from "../src/modules/discover/discover.service";
import { discoverQuerySchema } from "../src/modules/discover/discover.routes";
import { haversineKm } from "../src/modules/discover/distance";
import { alike, NO_TASTE, rank, score, type Candidate } from "../src/modules/discover/score";

/** How Discover ranks listings. No database: the rules are plain functions. */
const NOW = new Date("2026-12-22T06:00:00Z").getTime();
type Entry = Parameters<typeof buildSections>[0][number];

function entry(id: string, over: Partial<Candidate> = {}): Entry {
  const c: Candidate = {
    id, host_id: `host-${id}`, city: "Mohali", use_case_ids: [], category_ids: [], space_type_ids: [], price_minor: 200_000, photos: 6, facts: 5,
    instant: false, bookings_90d: 0, chats_90d: 0, created_at: "2026-09-01T00:00:00Z", distance_km: null, ...over,
  };
  return { ...c, card: { id, title: `Place ${id}`, city: c.city, latitude: 30.7, longitude: 76.7, created_at: c.created_at } as Entry["card"] };
}
const none = { viewed: [], saved: [], userId: null };
const row = (r: ReturnType<typeof buildSections>, key: string) => r.sections.find((s) => s.key === key);

describe("discover ranking", () => {
  it("puts what someone shoots, and where, ahead of everything else", () => {
    const film = entry("film", { use_case_ids: ["u-film"], city: "Chandigarh" });
    const busy = entry("busy", { bookings_90d: 5 });
    const taste = { ...NO_TASTE, use_case_ids: ["u-film"], cities: ["chandigarh"] };
    expect(score(film, taste, NOW)).toBeGreaterThan(score(busy, taste, NOW));
    expect(score(film, NO_TASTE, NOW)).toBeLessThan(score(busy, NO_TASTE, NOW));
  });

  it("prefers a complete listing, a near one and one in demand, all else equal", () => {
    const plain = entry("x", { photos: 1, facts: 0 });
    expect(score(entry("x"), NO_TASTE, NOW)).toBeGreaterThan(score(plain, NO_TASTE, NOW));
    expect(score(entry("x", { distance_km: 3 }), NO_TASTE, NOW)).toBeGreaterThan(score(entry("x", { distance_km: 200 }), NO_TASTE, NOW));
    expect(score(entry("x", { chats_90d: 4 }), NO_TASTE, NOW)).toBeGreaterThan(score(entry("x"), NO_TASTE, NOW));
  });

  it("knows which places are alike", () => {
    const a = entry("a", { space_type_ids: ["s1"], category_ids: ["c1"] });
    expect(alike(a, entry("b", { space_type_ids: ["s1"], category_ids: ["c1"] }))).toBeGreaterThan(alike(a, entry("c", { city: "Delhi", price_minor: 9_000_000 })));
    expect(alike(a, a)).toBe(0);
  });

  it("doesn't let one host fill the row", () => {
    const many = Array.from({ length: 6 }, (_, i) => entry(`h${i}`, { host_id: "same", bookings_90d: 2, category_ids: ["c1"] }));
    const others = Array.from({ length: 4 }, (_, i) => entry(`o${i}`, { bookings_90d: 1, city: `City ${i}`, category_ids: [`k${i}`] }));
    const top = rank([...many, ...others], NO_TASTE, NOW, 5);
    expect(top.filter((e) => e.host_id === "same").length).toBeLessThan(5);
  });
});

describe("discover rows", () => {
  const base = Array.from({ length: 120 }, (_, i) => entry(`e${i}`, { city: i % 2 ? "Mohali" : "Chandigarh", instant: i % 3 === 0, chats_90d: i % 5, category_ids: [`c${i % 4}`], space_type_ids: [`s${i % 4}`] }));

  it("gives a guest top picks, with no listing twice", () => {
    const r = buildSections(base, null, [], none, NOW);
    expect(r.personal).toBe(false);
    expect(r.sections[0]).toMatchObject({ key: "for_you", title: "Top picks" });
    const ids = r.sections.flatMap((s) => s.items.map((i) => i.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(r.sections.every((s) => s.items.length > 0)).toBe(true);
  });

  it("uses answers, the last place opened and the phone's position", () => {
    const r = buildSections(base, { use_case_ids: [], category_ids: ["c1"], cities: ["chandigarh"] }, [], { ...none, viewed: ["e1"], lat: 30.7, lng: 76.7 }, NOW);
    expect(r.personal).toBe(true);
    expect(row(r, "for_you")!.title).toBe("Picked for you");
    expect(row(r, "similar")!.subtitle).toContain("Place e1");
    expect(row(r, "similar")!.items.map((i) => i.id)).not.toContain("e1");
    expect(row(r, "near")!.items[0]!.distance_km).toBe(0);
  });

  it("never recommends someone their own listings, and copes with nothing to show", () => {
    const r = buildSections(base, null, [], { ...none, userId: "host-e3" }, NOW);
    expect(r.sections.flatMap((s) => s.items.map((i) => i.id))).not.toContain("e3");
    expect(buildSections([], null, [], none, NOW).sections).toEqual([]);
  });

  it("measures distance and checks the query", () => {
    expect(haversineKm(28.6139, 77.209, 30.7333, 76.7794)).toBeGreaterThan(230);
    expect(haversineKm(28.6139, 77.209, 30.7333, 76.7794)).toBeLessThan(245);
    expect(discoverQuerySchema.safeParse({ lat: "30" }).success).toBe(false);
    expect(discoverQuerySchema.parse({})).toMatchObject({ viewed: [], saved: [] });
    expect(discoverQuerySchema.safeParse({ viewed: "nope" }).success).toBe(false);
  });
});
