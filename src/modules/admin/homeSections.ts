import { Request, Response } from "express";
import { z } from "zod";
import { NotFoundError, ValidationError } from "../../errors/AppError";
import { adminClient } from "../../lib/supabase";
import { created, ok } from "../../utils/respond";
import { HOME_KINDS, HOME_LAYOUTS, type HomeSectionRow } from "../home/home.build";
import { forgetHome, HOME_COLUMNS } from "../home/home.service";
import { discardCover, presignCoverUpload, verifyUploadedCover } from "../../lib/coverUploads";
import { publicUrlFor } from "../../lib/r2";
import { clearSiteConfigCache } from "../site/integrations.service";
import type { CoverCompleteInput, CoverUploadRequestInput } from "./admin.schema";
import { writeAuditLog } from "./audit.service";

/**
 * Home screen: the rows on the first screen of the website, Android and iOS, in the order the team wants. Audited as
 * catalog changes (kind "home_sections"). See src/modules/home for how a row becomes listings.
 */
const uuid = z.guid();

const fields = {
  title: z.string().trim().min(1).max(80),
  subtitle: z.string().trim().max(160),
  is_enabled: z.boolean(),
  collection_id: uuid.nullable(),
  auto_fill: z.boolean(),
  city: z.string().trim().min(1).max(120).nullable(),
  price_max_minor: z.number().int().min(100).max(1_000_000_000).nullable(),
  radius_km: z.number().min(1).max(200),
  nearby_only: z.boolean(),
  item_limit: z.number().int().min(1).max(20),
  layout: z.enum(HOME_LAYOUTS),
};

export const homeSectionIdParamSchema = z.object({ sectionId: uuid });
export const homeSectionCreateSchema = z
  .object({
    kind: z.enum(HOME_KINDS),
    title: fields.title,
    subtitle: fields.subtitle.default(""),
    is_enabled: fields.is_enabled.default(true),
    collection_id: fields.collection_id.optional(),
    auto_fill: fields.auto_fill.default(false),
    city: fields.city.optional(),
    price_max_minor: fields.price_max_minor.optional(),
    radius_km: fields.radius_km.default(25),
    nearby_only: fields.nearby_only.default(false),
    item_limit: fields.item_limit.default(10),
    layout: fields.layout.default("row"),
  })
  .strict();
export type HomeSectionCreateInput = z.infer<typeof homeSectionCreateSchema>;

export const homeSectionUpdateSchema = z
  .object(fields)
  .partial()
  .strict()
  .refine((d) => Object.keys(d).length > 0, { message: "Provide something to change." });
export type HomeSectionUpdateInput = z.infer<typeof homeSectionUpdateSchema>;

export const homeSectionOrderSchema = z.object({ ordered_ids: z.array(uuid).min(1).max(50) }).strict();

export const adminHomeSectionSchema = z.object({
  id: uuid,
  kind: z.enum(HOME_KINDS),
  title: z.string(),
  subtitle: z.string(),
  position: z.number().int(),
  is_enabled: z.boolean(),
  collection_id: uuid.nullable(),
  auto_fill: z.boolean(),
  city: z.string().nullable(),
  price_max_minor: z.number().int().nullable(),
  radius_km: z.number(),
  nearby_only: z.boolean(),
  item_limit: z.number().int(),
  layout: z.enum(HOME_LAYOUTS),
});

export const adminHomeHeroSchema = z.object({ image_url: z.string().nullable() });

/** What each kind can't do without. */
export function missingFor(row: Pick<HomeSectionRow, "kind" | "collection_id" | "city" | "price_max_minor">): string | null {
  if (row.kind === "collection" && !row.collection_id) return "Choose the collection this section shows.";
  if (row.kind === "city" && !row.city) return "Choose the city this section shows.";
  if (row.kind === "under_price" && !row.price_max_minor) return "Set the highest price for this section.";
  return null;
}

async function list(): Promise<HomeSectionRow[]> {
  const { data, error } = await adminClient.from("home_sections").select(HOME_COLUMNS).order("position").order("created_at");
  if (error) throw error;
  return (data ?? []) as HomeSectionRow[];
}

async function getRow(id: string): Promise<HomeSectionRow> {
  const { data, error } = await adminClient.from("home_sections").select(HOME_COLUMNS).eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data) throw new NotFoundError("Home section not found.");
  return data as HomeSectionRow;
}

export async function getHomeSectionsHandler(_req: Request, res: Response): Promise<void> {
  ok(res, await list());
}

export async function postHomeSectionHandler(req: Request, res: Response): Promise<void> {
  const input = req.valid!.body as HomeSectionCreateInput;
  const missing = missingFor({ kind: input.kind, collection_id: input.collection_id ?? null, city: input.city ?? null, price_max_minor: input.price_max_minor ?? null });
  if (missing) throw new ValidationError(missing);
  const rows = await list();
  const position = Math.max(-1, ...rows.map((r) => r.position)) + 1;
  const { data, error } = await adminClient.from("home_sections").insert({ ...input, position }).select(HOME_COLUMNS).single();
  if (error) throw error;
  const row = data as HomeSectionRow;
  forgetHome();
  await writeAuditLog(req.user!.id, "ADMIN_CREATED_CATALOG_ITEM", "catalog_item", row.id, null, { kind: "home_sections", name: row.title });
  created(res, row);
}

export async function patchHomeSectionHandler(req: Request, res: Response): Promise<void> {
  const { sectionId } = req.valid!.params as { sectionId: string };
  const input = req.valid!.body as HomeSectionUpdateInput;
  const before = await getRow(sectionId);
  const missing = missingFor({ ...before, ...input } as HomeSectionRow);
  // Switching a section off is always allowed, even one whose collection has since been deleted.
  if (missing && !(Object.keys(input).length === 1 && input.is_enabled === false)) throw new ValidationError(missing);
  const { data, error } = await adminClient.from("home_sections").update(input).eq("id", sectionId).select(HOME_COLUMNS).single();
  if (error) throw error;
  const row = data as HomeSectionRow;
  forgetHome();
  await writeAuditLog(req.user!.id, "ADMIN_UPDATED_CATALOG_ITEM", "catalog_item", sectionId, null, { kind: "home_sections", previous_name: before.title, new_name: row.title, fields: Object.keys(input) });
  ok(res, row);
}

export async function putHomeOrderHandler(req: Request, res: Response): Promise<void> {
  const { ordered_ids } = req.valid!.body as { ordered_ids: string[] };
  const rows = await list();
  if (rows.length !== ordered_ids.length || new Set(ordered_ids).size !== rows.length || rows.some((r) => !ordered_ids.includes(r.id))) {
    throw new ValidationError("The sections changed since you opened this page. Refresh and try again.");
  }
  const results = await Promise.all(ordered_ids.map((id, position) => adminClient.from("home_sections").update({ position }).eq("id", id)));
  const failed = results.find((r) => r.error);
  if (failed?.error) throw failed.error;
  forgetHome();
  await writeAuditLog(req.user!.id, "ADMIN_UPDATED_CATALOG_ITEM", "catalog_item", ordered_ids[0]!, null, { kind: "home_sections", fields: ["order"] });
  ok(res, await list());
}

export async function deleteHomeSectionHandler(req: Request, res: Response): Promise<void> {
  const { sectionId } = req.valid!.params as { sectionId: string };
  const before = await getRow(sectionId);
  const { error } = await adminClient.from("home_sections").delete().eq("id", sectionId);
  if (error) throw error;
  forgetHome();
  await writeAuditLog(req.user!.id, "ADMIN_DELETED_CATALOG_ITEM", "catalog_item", sectionId, null, { kind: "home_sections", name: before.title });
  ok(res, { deleted: true });
}

// -- The big photo behind the search box ---------------------------------------------------------------

const HERO_PREFIX = "site/hero";

async function heroRow(): Promise<{ id: string; hero_storage_key: string | null }> {
  const { data, error } = await adminClient.from("site_settings").select("id, hero_storage_key").eq("singleton", true).single();
  if (error) throw error;
  return data as { id: string; hero_storage_key: string | null };
}

const heroBody = (key: string | null) => ({ image_url: key ? publicUrlFor(key) : null });

async function setHero(actorId: string, key: string | null) {
  const before = await heroRow();
  if (key) await verifyUploadedCover(HERO_PREFIX, key);
  const { error } = await adminClient.from("site_settings").update({ hero_storage_key: key, updated_by: actorId }).eq("id", before.id);
  if (error) throw error;
  forgetHome();
  clearSiteConfigCache();
  if (before.hero_storage_key !== key) await discardCover(before.hero_storage_key);
  await writeAuditLog(actorId, "ADMIN_UPDATED_SETTINGS", "site", before.id, null, { area: "home_hero", change: key ? "set" : "removed" });
  return heroBody(key);
}

export async function getHomeHeroHandler(_req: Request, res: Response): Promise<void> {
  ok(res, heroBody((await heroRow()).hero_storage_key));
}

export async function postHomeHeroUploadHandler(req: Request, res: Response): Promise<void> {
  created(res, await presignCoverUpload(HERO_PREFIX, req.valid!.body as CoverUploadRequestInput));
}

export async function putHomeHeroHandler(req: Request, res: Response): Promise<void> {
  ok(res, await setHero(req.user!.id, (req.valid!.body as CoverCompleteInput).storage_key));
}

export async function deleteHomeHeroHandler(req: Request, res: Response): Promise<void> {
  ok(res, await setHero(req.user!.id, null));
}
