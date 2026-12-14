import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { buildIndex, compact, editDistance, normalise, parseQuery, singular } from "../src/modules/search/queryParser";
import { forgetVocab } from "../src/modules/search/smartSearch";
import { adminClient, createTestUser, deleteTestUser, TestUser } from "./setup";

const app = createApp();

// ---------------------------------------------------------------------------------------------------
// The sentence reader, on its own (no database)
// ---------------------------------------------------------------------------------------------------

const index = buildIndex({
  spaceTypes: [
    { id: "court", name: "Court room", synonyms: ["courtroom", "court", "adalat"] },
    { id: "rail", name: "Railway station", synonyms: ["railway", "train station", "platform"] },
    { id: "ware", name: "Warehouse", synonyms: ["godown", "storage"] },
    { id: "villa", name: "Villa", synonyms: ["luxury villa"] },
    { id: "film", name: "Film city", synonyms: [] },
    { id: "school", name: "School / classroom", synonyms: ["college"] },
    { id: "bar", name: "Bar / pub", synonyms: ["bar", "pub"] },
    { id: "cafe", name: "Café", synonyms: ["cafe", "coffee shop"] },
  ],
  places: [
    { name: "Chandigarh", aliases: ["chd", "tricity"], latitude: 30.7333, longitude: 76.7794, radius_km: 25 },
    { name: "Shimla", aliases: ["simla"], latitude: 31.1048, longitude: 77.1734, radius_km: 25 },
    { name: "Manali", aliases: [], latitude: 32.2432, longitude: 77.1892, radius_km: 25 },
    { name: "Mohali", aliases: [], latitude: 30.7046, longitude: 76.7179, radius_km: 12 },
  ],
});

describe("queryParser", () => {
  it("normalises words, plurals and spacing", () => {
    expect(normalise("Café  ₹5,000!")).toBe("cafe rs 5000");
    expect(singular("villas")).toBe("villa");
    expect(singular("factories")).toBe("factory");
    expect(singular("glass")).toBe("glass");
    expect(compact("Court Rooms")).toBe(compact("courtroom"));
    expect(editDistance("warehose", "warehouse")).toBe(1);
    expect(editDistance("wraehouse", "warehouse")).toBe(1);
  });

  it.each([
    ["Court room in Chandigarh", ["court"], "Chandigarh"],
    ["Courtroom in Manali", ["court"], "Manali"],
    ["Railway Station in Shimla", ["rail"], "Shimla"],
    ["court rooms near simla", ["court"], "Shimla"],
    ["chandigrah villa", ["villa"], "Chandigarh"],
    ["film city in mohali", ["film"], "Mohali"],
    ["school", ["school"], null],
    ["coffee shop", ["cafe"], null],
  ])("%s", (text, types, place) => {
    const p = parseQuery(text, index);
    expect(p.spaceTypes.map((t) => t.id)).toEqual(types);
    expect(p.place?.name ?? null).toBe(place);
    expect(p.keywords).toBeNull();
  });

  it("reads budgets as the most (or least) the starting price may be, whatever its unit", () => {
    expect(parseQuery("Warehouses under 5000", index)).toMatchObject({ budgetMax: 5000, budgetMin: null });
    expect(parseQuery("godown below ₹3,500 per day", index)).toMatchObject({ budgetMax: 3500, keywords: null });
    expect(parseQuery("villa max 1.5 lakh", index).budgetMax).toBe(150_000);
    expect(parseQuery("villa upto 10k", index).budgetMax).toBe(10_000);
    expect(parseQuery("villa rs 2000", index).budgetMax).toBe(2000);
    expect(parseQuery("villa above 20000", index)).toMatchObject({ budgetMin: 20_000, budgetMax: null });
    expect(parseQuery("villa between 5000 and 2000", index)).toMatchObject({ budgetMin: 2000, budgetMax: 5000 });
  });

  it("reads order words, crew size and near me", () => {
    expect(parseQuery("Best Villas", index)).toMatchObject({ sort: "relevant", keywords: null });
    expect(parseQuery("cheapest godown", index).sort).toBe("price_asc");
    expect(parseQuery("villa for 40 people", index).capacityMin).toBe(40);
    expect(parseQuery("bar near me", index)).toMatchObject({ nearMe: true, place: null });
  });

  it("keeps an unknown place after 'in' for Google, and other words for the text search", () => {
    const p = parseQuery("villa with pool in dharampur", index);
    expect(p.spaceTypes.map((t) => t.id)).toEqual(["villa"]);
    expect(p.placeText).toBe("dharampur");
    expect(p.keywords).toBe("pool");
  });

  it("doesn't guess types from short words with typos", () => {
    expect(parseQuery("bat", index).spaceTypes).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------
// Through the API, on the local database
// ---------------------------------------------------------------------------------------------------

function authHeader(user: TestUser): { Authorization: string } {
  return { Authorization: `Bearer ${user.accessToken}` };
}

async function typeId(name: string): Promise<string> {
  const { data, error } = await adminClient.from("space_types").select("id").eq("name", name).single();
  if (error || !data) throw error ?? new Error(`space type ${name} not found`);
  return data.id as string;
}

interface Seed {
  title: string;
  city: string;
  latitude: number;
  longitude: number;
  price?: number; // rupees per day
  priceOnRequest?: boolean;
  spaceTypes?: string[];
  description?: string;
}

describe("smart search API", () => {
  let host: TestUser;
  const created: string[] = [];
  const ids: Record<string, string> = {};

  async function seed(key: string, s: Seed): Promise<void> {
    const res = await request(app)
      .post("/v1/locations")
      .set(authHeader(host))
      .send({
        title: s.title,
        description: s.description ?? "",
        city: s.city,
        country: "India",
        latitude: s.latitude,
        longitude: s.longitude,
        space_type_ids: await Promise.all((s.spaceTypes ?? []).map(typeId)),
        ...(s.priceOnRequest ? { price_on_request: true } : {}),
      });
    expect(res.status).toBe(201);
    const id = res.body.data.id as string;
    created.push(id);
    ids[key] = id;
    if (s.price !== undefined) {
      const { error } = await adminClient
        .from("location_pricing")
        .insert({ location_id: id, booking_type: "day", amount_minor_units: s.price * 100, currency: "INR", is_active: true });
      if (error) throw error;
    }
    const { error } = await adminClient.from("locations").update({ status: "published" }).eq("id", id);
    if (error) throw error;
  }

  const search = (q: string, extra: Record<string, string> = {}) =>
    request(app).get("/v1/locations").query({ q, pageSize: "60", ...extra });
  const found = (res: request.Response): string[] => res.body.data.map((l: { id: string }) => l.id);

  beforeAll(async () => {
    host = await createTestUser();
    expect((await request(app).post("/v1/me/roles").set(authHeader(host)).send({ role: "host" })).status).toBe(201);

    // Tricity: one tagged court room in Mohali (inside "Chandigarh"'s 25 km), one untagged whose title says so.
    await seed("mohaliCourt", { title: "Sector 70 courtroom set", city: "Mohali", latitude: 30.69, longitude: 76.73, price: 8000, spaceTypes: ["Court room"] });
    await seed("chdCourt", { title: "Old court room hall", city: "Chandigarh", latitude: 30.74, longitude: 76.78, price: 4000 });
    await seed("chdWarehouse", { title: "Industrial Area Phase 2 shed", city: "Chandigarh", latitude: 30.70, longitude: 76.80, price: 4500, spaceTypes: ["Warehouse"] });
    await seed("pricyWarehouse", { title: "Big grain godown", city: "Zirakpur", latitude: 30.64, longitude: 76.82, price: 12000, spaceTypes: ["Warehouse"] });
    await seed("porWarehouse", { title: "Riverside warehouse", city: "Panchkula", latitude: 30.69, longitude: 76.86, priceOnRequest: true, spaceTypes: ["Warehouse"] });
    // A villa whose description mentions a court: not a court room.
    await seed("villa", { title: "Hillside villa with pool", city: "Kasauli", latitude: 30.90, longitude: 76.96, price: 15000, spaceTypes: ["Villa"], description: "Tennis court and lawn." });
    // Shimla and Manali.
    await seed("shimlaRail", { title: "Heritage railway station", city: "Shimla", latitude: 31.10, longitude: 77.15, price: 6000, spaceTypes: ["Railway station"] });
    await seed("manaliCafe", { title: "Pine wood cafe", city: "Manali", latitude: 32.24, longitude: 77.19, price: 3000, spaceTypes: ["Café"] });
    forgetVocab();
  });

  afterAll(async () => {
    if (created.length > 0) await adminClient.from("locations").delete().in("id", created);
    await deleteTestUser(host.id);
  });

  it("court room in Chandigarh: the whole tricity, tagged or titled, never a villa with a tennis court", async () => {
    const res = await search("Court room in Chandigarh");
    expect(res.status).toBe(200);
    const list = found(res);
    expect(list).toEqual(expect.arrayContaining([ids.mohaliCourt, ids.chdCourt]));
    expect(list).not.toContain(ids.villa);
    expect(list).not.toContain(ids.chdWarehouse);
    // The tagged one first.
    expect(list.indexOf(ids.mohaliCourt!)).toBeLessThan(list.indexOf(ids.chdCourt!));
    expect(res.body.meta.understood).toMatchObject({
      space_types: [{ name: "Court room" }],
      place: { name: "Chandigarh", radius_km: 25, source: "known" },
      relaxed: [],
    });
    const card = res.body.data.find((l: { id: string }) => l.id === ids.mohaliCourt);
    expect(card.space_types).toEqual([{ id: expect.any(String), name: "Court room" }]);
  });

  it("Courtroom in Manali: none there even 3x wider, so court rooms from anywhere, and it says so", async () => {
    const res = await search("Courtroom in Manali");
    expect(res.status).toBe(200);
    expect(found(res)).toEqual(expect.arrayContaining([ids.mohaliCourt, ids.chdCourt]));
    expect(found(res)).not.toContain(ids.manaliCafe);
    expect(res.body.meta.understood.relaxed).toEqual(["wider_area", "anywhere"]);
    expect(res.body.meta.understood.place).toMatchObject({ name: "Manali" });
  });

  it("page 2 of a loosened search is loosened the same way", async () => {
    const res = await search("Courtroom in Manali", { pageSize: "1", page: "2" });
    expect(res.body.meta.total).toBeGreaterThanOrEqual(2);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.meta.understood.relaxed).toEqual(["wider_area", "anywhere"]);
  });

  it("Railway station in Shimla", async () => {
    const res = await search("Railway Station in Shimla");
    expect(found(res)).toEqual([ids.shimlaRail]);
  });

  it("Warehouses under 5000: starting price at most ₹5,000, price-on-request never", async () => {
    const res = await search("Warehouses under 5000");
    const list = found(res);
    expect(list).toContain(ids.chdWarehouse);
    expect(list).not.toContain(ids.pricyWarehouse);
    expect(list).not.toContain(ids.porWarehouse);
    expect(res.body.meta.understood.budget).toEqual({ min_minor_units: null, max_minor_units: 500_000 });
  });

  it("Best villas", async () => {
    const res = await search("Best Villas");
    expect(found(res)).toContain(ids.villa);
    expect(res.body.meta.understood.sort).toBe("relevant");
  });

  it("loosens the budget, and says so, when nothing is that cheap", async () => {
    const res = await search("railway station in shimla under 1000");
    expect(found(res)).toEqual([ids.shimlaRail]);
    expect(res.body.meta.understood.relaxed).toContain("budget");
  });

  it("tolerates spelling mistakes in free words", async () => {
    const res = await search("hilside vila");
    expect(found(res)).toContain(ids.villa);
  });

  it("asks for a position for 'near me', and uses it when sent", async () => {
    const without = await search("cafe near me");
    expect(without.body.meta.understood.needs_location).toBe(true);
    const near = await search("cafe near me", { lat: "32.25", lng: "77.18" });
    expect(found(near)).toEqual([ids.manaliCafe]);
    expect(near.body.meta.understood.place.source).toBe("near_me");
  });

  it("still answers the old `search` parameter as before", async () => {
    const res = await request(app).get("/v1/locations").query({ search: "courtroom" });
    expect(res.status).toBe(200);
    expect(res.body.meta.understood).toBeUndefined();
  });

  it("filters by space_type_ids directly", async () => {
    const res = await request(app).get("/v1/locations").query({ space_type_ids: await typeId("Warehouse"), pageSize: "60" });
    expect(found(res)).toEqual(expect.arrayContaining([ids.chdWarehouse, ids.pricyWarehouse, ids.porWarehouse]));
    expect(found(res)).not.toContain(ids.villa);
    expect(res.body.meta.understood.space_types).toEqual([{ id: expect.any(String), name: "Warehouse" }]);
  });

  it("a picked type with a place the app sent (no sentence) loosens the same way, and reports what it used", async () => {
    const res = await request(app)
      .get("/v1/locations")
      .query({ space_type_ids: await typeId("Court room"), lat: "32.24", lng: "77.19", radius_km: "15", price_max: "1000000", pageSize: "60" });
    expect(res.status).toBe(200);
    expect(found(res)).toEqual(expect.arrayContaining([ids.mohaliCourt, ids.chdCourt]));
    expect(res.body.meta.understood).toMatchObject({
      space_types: [{ name: "Court room" }],
      place: null,
      budget: { min_minor_units: null, max_minor_units: 1_000_000 },
      relaxed: ["wider_area", "anywhere"],
      area_radius_km: null,
    });
  });

  it("reports how wide the circle grew", async () => {
    const res = await search("Railway station in Shimla");
    const u = res.body.meta.understood;
    expect(u.area_radius_km).toBe(u.place.radius_km);
  });

  it("suggests types, places and listings while typing", async () => {
    const types = await request(app).get("/v1/search/suggest").query({ q: "ware" });
    expect(types.status).toBe(200);
    expect(types.body.data.space_types.map((t: { name: string }) => t.name)).toContain("Warehouse");

    const places = await request(app).get("/v1/search/suggest").query({ q: "court room in cha" });
    expect(places.body.data.places.map((p: { name: string }) => p.name)).toContain("Chandigarh");

    const listings = await request(app).get("/v1/search/suggest").query({ q: "heritage railway" });
    expect(listings.body.data.listings.map((l: { id: string }) => l.id)).toContain(ids.shimlaRail);
  });

  it("lists space types and known places", async () => {
    const types = await request(app).get("/v1/space-types");
    expect(types.status).toBe(200);
    expect(types.body.data.find((t: { name: string }) => t.name === "Court room")).toMatchObject({
      group_name: "Sets",
      synonyms: expect.arrayContaining(["courtroom"]),
    });
    const places = await request(app).get("/v1/search/places");
    expect(places.body.data.find((p: { name: string }) => p.name === "Chandigarh")).toMatchObject({ radius_km: 25 });
  });

  it("shows a listing's space types on its page, and the host can change them", async () => {
    const detail = await request(app).get(`/v1/locations/${ids.chdCourt}`);
    expect(detail.body.data.space_types).toEqual([]);
    const patch = await request(app)
      .patch(`/v1/locations/${ids.chdCourt}`)
      .set(authHeader(host))
      .send({ space_type_ids: [await typeId("Court room")] });
    expect(patch.status).toBe(200);
    expect(patch.body.data.space_types.map((t: { name: string }) => t.name)).toEqual(["Court room"]);
  });
});

// ---------------------------------------------------------------------------------------------------
// Admin: space types in the catalog, and how wide each place is
// ---------------------------------------------------------------------------------------------------

describe("smart search admin", () => {
  let admin: TestUser;
  let support: TestUser;
  const placeName = `Testpur ${Date.now()}`;

  beforeAll(async () => {
    admin = await createTestUser();
    support = await createTestUser();
    for (const u of [admin, support]) {
      const { error } = await adminClient.from("user_roles").insert({ user_id: u.id, role: "admin" });
      if (error) throw error;
    }
    const { error } = await adminClient.from("admin_team_members").update({ team_role: "support" }).eq("user_id", support.id);
    if (error) throw error;
  });

  afterAll(async () => {
    await adminClient.from("search_places").delete().ilike("name", "Testpur%");
    await adminClient.from("space_types").delete().ilike("name", "Test hangar%");
    await deleteTestUser(admin.id);
    await deleteTestUser(support.id);
  });

  it("adds a space type with its group, order and other words, and search understands it at once", async () => {
    const res = await request(app)
      .post("/v1/admin/catalog/space-types")
      .set(authHeader(admin))
      .send({ name: "Test hangar", group_name: "Industrial", position: 99, synonyms: ["Plane Shed", "plane shed", " hangar bay "] });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ name: "Test hangar", group_name: "Industrial", position: 99, synonyms: ["plane shed", "hangar bay"] });

    const list = await request(app).get("/v1/admin/catalog/space-types").set(authHeader(admin));
    expect(list.body.data.find((t: { name: string }) => t.name === "Test hangar")).toMatchObject({ usage_count: 0 });

    const search = await request(app).get("/v1/locations").query({ q: "plane shed" });
    expect(search.body.meta.understood.space_types).toEqual([{ id: res.body.data.id, name: "Test hangar" }]);

    const patch = await request(app)
      .patch(`/v1/admin/catalog/space-types/${res.body.data.id}`)
      .set(authHeader(admin))
      .send({ synonyms: ["aircraft shed"] });
    expect(patch.status).toBe(200);
    expect(patch.body.data.synonyms).toEqual(["aircraft shed"]);
  });

  it("lets the team set how wide a place is; support can look but not change", async () => {
    const created = await request(app)
      .post("/v1/admin/search-places")
      .set(authHeader(admin))
      .send({ name: placeName, aliases: ["TPR"], latitude: 30.9, longitude: 76.9, radius_km: 18 });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ name: placeName, aliases: ["tpr"], radius_km: 18, is_active: true, listing_count: expect.any(Number) });

    const asSupport = await request(app).patch(`/v1/admin/search-places/${created.body.data.id}`).set(authHeader(support)).send({ radius_km: 50 });
    expect(asSupport.status).toBe(403);
    expect((await request(app).get("/v1/admin/search-places").set(authHeader(support))).status).toBe(200);

    const widened = await request(app).patch(`/v1/admin/search-places/${created.body.data.id}`).set(authHeader(admin)).send({ radius_km: 40 });
    expect(widened.body.data.radius_km).toBe(40);
    const search = await request(app).get("/v1/locations").query({ q: "villa in tpr" });
    expect(search.body.meta.understood.place).toMatchObject({ name: placeName, radius_km: 40 });

    const dup = await request(app)
      .post("/v1/admin/search-places")
      .set(authHeader(admin))
      .send({ name: placeName.toUpperCase(), latitude: 30, longitude: 76, radius_km: 10 });
    expect(dup.status).toBe(409);

    expect((await request(app).delete(`/v1/admin/search-places/${created.body.data.id}`).set(authHeader(admin))).status).toBe(200);
  });
});
