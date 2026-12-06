import { ValidationError } from "../../errors/AppError";
import { adminClient } from "../../lib/supabase";
import { DEFAULT_LOGO_PNG_BASE64 } from "./defaultLogo";

/**
 * The logo at the top of every paper (booking pass and sheet, receipt, invoice, credit note).
 * "brand" is the built-in wordmark, "custom" an image the team uploaded, "none" prints the company
 * name as text instead. pdf-lib can only embed PNG and JPEG, so only those are accepted.
 */
export type LogoMode = "brand" | "custom" | "none";

export interface PdfLogo {
  bytes: Uint8Array;
  mime: "image/png" | "image/jpeg";
}

export const LOGO_MAX_BYTES = 1024 * 1024;

const DEFAULT_LOGO: PdfLogo = { bytes: Buffer.from(DEFAULT_LOGO_PNG_BASE64, "base64"), mime: "image/png" };

interface LogoRow {
  logo_mode: LogoMode;
  logo_image: string | null;
  logo_mime: string | null;
  logo_updated_at: string | null;
}

// A warm serverless instance renders many PDFs: keep the decoded image for a minute.
let cache: { at: number; logo: PdfLogo | null } | null = null;
const CACHE_MS = 60_000;

/** The built-in brand logo. */
export function brandLogo(): PdfLogo {
  return DEFAULT_LOGO;
}

export function clearLogoCache(): void {
  cache = null;
}

/** The logo from a settings row (or the brand one when the row says so). */
export function logoFromRow(row: Pick<LogoRow, "logo_mode" | "logo_image" | "logo_mime"> | null | undefined): PdfLogo | null {
  const mode = row?.logo_mode ?? "brand";
  if (mode === "none") return null;
  if (mode === "custom" && row?.logo_image && (row.logo_mime === "image/png" || row.logo_mime === "image/jpeg")) {
    return { bytes: Buffer.from(row.logo_image, "base64"), mime: row.logo_mime };
  }
  return DEFAULT_LOGO;
}

/** The logo every paper prints now. Never throws: a failed read falls back to the brand logo. */
export async function paperLogo(): Promise<PdfLogo | null> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.logo;
  try {
    const { data, error } = await adminClient.from("invoice_settings").select("logo_mode, logo_image, logo_mime").eq("singleton", true).maybeSingle();
    if (error) throw error;
    const logo = logoFromRow(data as LogoRow | null);
    cache = { at: Date.now(), logo };
    return logo;
  } catch (error) {
    console.error("Paper logo not read, using the brand logo:", error);
    return DEFAULT_LOGO;
  }
}

/** Checks an upload really is a PNG or JPEG (by its first bytes, not its name) of a sensible size. */
export function checkLogoUpload(bytes: Buffer): "image/png" | "image/jpeg" {
  if (!bytes.length) throw new ValidationError("Choose an image to upload.");
  if (bytes.length > LOGO_MAX_BYTES) throw new ValidationError("The logo must be 1 MB or smaller.");
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  throw new ValidationError("Upload a PNG or JPEG image. (SVG and other formats can't be printed on the PDFs.)");
}

/** The uploaded image, whether or not it's in use (null when none was uploaded). */
export async function uploadedLogo(): Promise<PdfLogo | null> {
  const { data, error } = await adminClient.from("invoice_settings").select("logo_image, logo_mime").eq("singleton", true).maybeSingle();
  if (error) throw error;
  const row = data as { logo_image: string | null; logo_mime: string | null } | null;
  return row?.logo_image ? logoFromRow({ logo_mode: "custom", ...row }) : null;
}

/** The image currently in use, for the admin's preview. */
export async function currentLogoImage(): Promise<PdfLogo | null> {
  clearLogoCache();
  return paperLogo();
}

export async function saveCustomLogo(bytes: Buffer, adminId: string): Promise<void> {
  const mime = checkLogoUpload(bytes);
  // Make sure pdf-lib can actually read it before it goes on every paper.
  const { PDFDocument } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  try {
    if (mime === "image/png") await doc.embedPng(bytes);
    else await doc.embedJpg(bytes);
  } catch {
    throw new ValidationError("That image couldn't be read. Export it again as a PNG and try once more.");
  }
  const { error } = await adminClient
    .from("invoice_settings")
    .update({ logo_mode: "custom", logo_image: bytes.toString("base64"), logo_mime: mime, logo_updated_at: new Date().toISOString(), updated_by: adminId })
    .eq("singleton", true);
  if (error) throw error;
  clearLogoCache();
}

/** Drops an uploaded logo and goes back to the brand one (or stays on "none"). */
export async function removeCustomLogo(adminId: string): Promise<void> {
  const { data } = await adminClient.from("invoice_settings").select("logo_mode").eq("singleton", true).maybeSingle();
  const mode = (data as { logo_mode?: LogoMode } | null)?.logo_mode;
  const { error } = await adminClient
    .from("invoice_settings")
    .update({ logo_mode: mode === "none" ? "none" : "brand", logo_image: null, logo_mime: null, logo_updated_at: new Date().toISOString(), updated_by: adminId })
    .eq("singleton", true);
  if (error) throw error;
  clearLogoCache();
}
