import type { Color, ColorTypes } from "pdf-lib";

/**
 * Libraries most requests never touch, loaded the first time they are used instead of at start-up.
 * A sleeping server has to load everything imported at the top of a file before it can answer its
 * first request, and these were more than half of that wait. Import them through here only (types are
 * free: `import type`); tests/startup-imports.test.ts fails if one creeps back into start-up.
 */
export const loadPdfLib = () => import("pdf-lib");
export const loadQrCode = async () => (await import("qrcode")).default;
export const loadNodemailer = async () => (await import("nodemailer")).default;
export const loadWebPush = async () => (await import("web-push")).default;
export const loadS3 = () => import("@aws-sdk/client-s3");
export const loadS3Presigner = () => import("@aws-sdk/s3-request-presigner");

/** pdf-lib's rgb(), without loading pdf-lib: a colour is plain data. */
export function rgb(red: number, green: number, blue: number): Color {
  return { type: "RGB" as ColorTypes.RGB, red, green, blue };
}
