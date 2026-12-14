import { Request, Response } from "express";
import { z } from "zod";
import { ConflictError, NotFoundError } from "../../errors/AppError";
import { adminClient } from "../../lib/supabase";
import { created, ok } from "../../utils/respond";
import { forgetVocab } from "../search/smartSearch";
import { writeAuditLog } from "./audit.service";

/**
 * The places smart search knows and how wide each one is: "Chandigarh" means the whole tricity (25 km
 * around its centre), "Shimla" the town and what's around it. Places not listed here still work: any
 * city with listings is known automatically (15 km), and anything else is looked up with Google.
 * Audited as catalog changes (kind "places").
 */

const uuid = z.string().uuid();
const aliases = z.array(z.string().trim().min(1).max(60)).max(20);

export const searchPlaceIdParamSchema = z.object({ placeId: uuid });

export const searchPlaceCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    /** Other names people type for it ("chd", "tricity", "simla"). */
    aliases: aliases.default([]),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    /** How far around the centre counts as this place. */
    radius_km: z.number().min(1).max(200),
    is_active: z.boolean().default(true),
  })
  .strict();
export type SearchPlaceCreateInput = z.infer<typeof searchPlaceCreateSchema>;

export const searchPlaceUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    aliases: aliases.optional(),
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
    radius_km: z.number().min(1).max(200).optional(),
    is_active: z.boolean().optional(),
  })
  .strict()
  .refine((d) => Object.keys(d).length > 0, { message: "Provide something to change." });
export type SearchPlaceUpdateInput = z.infer<typeof searchPlaceUpdateSchema>;

export const adminSearchPlaceSchema = z.object({
  id: uuid,
  name: z.string(),
  aliases: z.array(z.string()),
  latitude: z.number(),
  longitude: z.number(),
  radius_km: z.number(),
  is_active: z.boolean(),
  /** Published listings inside the area now. */
  listing_count: z.number().int(),
  created_at: z.string(),
});
export type AdminSearchPlace = z.infer<typeof adminSearchPlaceSchema>;

const COLUMNS = "id, name, aliases, latitude, longitude, radius_km, is_active, created_at";
const UNIQUE_VIOLATION = "23505";

type Row = Omit<AdminSearchPlace, "listing_count">;

async function countsByName(): Promise<Map<string, number>> {
  const { data, error } = await adminClient.rpc("search_known_places");
  if (error) throw error;
  return new Map(((data ?? []) as { name: string; listing_count: number }[]).map((p) => [p.name.toLowerCase(), Number(p.listing_count)]));
}

function normalise(input: { aliases?: string[] }): { aliases?: string[] } {
  return input.aliases ? { aliases: [...new Set(input.aliases.map((a) => a.trim().toLowerCase()).filter(Boolean))] } : {};
}

export async function listSearchPlaces(): Promise<AdminSearchPlace[]> {
  const [{ data, error }, counts] = await Promise.all([adminClient.from("search_places").select(COLUMNS).order("name"), countsByName()]);
  if (error) throw error;
  return ((data ?? []) as Row[]).map((r) => ({ ...r, listing_count: counts.get(r.name.toLowerCase()) ?? 0 }));
}

async function getRow(id: string): Promise<Row> {
  const { data, error } = await adminClient.from("search_places").select(COLUMNS).eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data) throw new NotFoundError("Place not found.");
  return data as Row;
}

async function withCount(row: Row): Promise<AdminSearchPlace> {
  return { ...row, listing_count: (await countsByName()).get(row.name.toLowerCase()) ?? 0 };
}

export async function createSearchPlace(actorId: string, input: SearchPlaceCreateInput): Promise<AdminSearchPlace> {
  const { data, error } = await adminClient
    .from("search_places")
    .insert({ ...input, ...normalise(input) })
    .select(COLUMNS)
    .single();
  if (error) {
    if (error.code === UNIQUE_VIOLATION) throw new ConflictError(`“${input.name}” is already a place.`);
    throw error;
  }
  const row = data as Row;
  await writeAuditLog(actorId, "ADMIN_CREATED_CATALOG_ITEM", "catalog_item", row.id, null, { kind: "places", name: row.name, radius_km: row.radius_km });
  forgetVocab();
  return withCount(row);
}

export async function updateSearchPlace(actorId: string, id: string, input: SearchPlaceUpdateInput): Promise<AdminSearchPlace> {
  const before = await getRow(id);
  const { data, error } = await adminClient
    .from("search_places")
    .update({ ...input, ...normalise(input) })
    .eq("id", id)
    .select(COLUMNS)
    .single();
  if (error) {
    if (error.code === UNIQUE_VIOLATION) throw new ConflictError(`“${input.name ?? before.name}” is already a place.`);
    throw error;
  }
  const row = data as Row;
  await writeAuditLog(actorId, "ADMIN_UPDATED_CATALOG_ITEM", "catalog_item", id, null, {
    kind: "places",
    previous_name: before.name,
    new_name: row.name,
    previous_radius_km: before.radius_km,
    new_radius_km: row.radius_km,
  });
  forgetVocab();
  return withCount(row);
}

export async function deleteSearchPlace(actorId: string, id: string): Promise<void> {
  const before = await getRow(id);
  const { error } = await adminClient.from("search_places").delete().eq("id", id);
  if (error) throw error;
  await writeAuditLog(actorId, "ADMIN_DELETED_CATALOG_ITEM", "catalog_item", id, null, { kind: "places", name: before.name });
  forgetVocab();
}

// -- Handlers -------------------------------------------------------------------------------------

export async function getSearchPlacesHandler(_req: Request, res: Response): Promise<void> {
  ok(res, await listSearchPlaces());
}

export async function postSearchPlaceHandler(req: Request, res: Response): Promise<void> {
  created(res, await createSearchPlace(req.user!.id, req.valid!.body as SearchPlaceCreateInput));
}

export async function patchSearchPlaceHandler(req: Request, res: Response): Promise<void> {
  const { placeId } = req.valid!.params as { placeId: string };
  ok(res, await updateSearchPlace(req.user!.id, placeId, req.valid!.body as SearchPlaceUpdateInput));
}

export async function deleteSearchPlaceHandler(req: Request, res: Response): Promise<void> {
  const { placeId } = req.valid!.params as { placeId: string };
  await deleteSearchPlace(req.user!.id, placeId);
  ok(res, { deleted: true });
}
