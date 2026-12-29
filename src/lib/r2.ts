import type { CORSRule, S3Client } from "@aws-sdk/client-s3";
import { env } from "../config/env";
import { loadS3, loadS3Presigner } from "./lazy";

/**
 * R2 is S3-compatible, so the standard AWS SDK v3 client works against it
 * directly — just point `endpoint` at the account's R2 endpoint and use
 * region "auto" (Cloudflare's documented approach for presigned URLs).
 * Made on first use: the SDK is large and most requests never touch storage.
 */
let sharedClient: S3Client | null = null;

async function storage() {
  const sdk = await loadS3();
  sharedClient ??= new sdk.S3Client({
    region: "auto",
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    },
  });
  return { sdk, client: sharedClient };
}

/** Deterministic, collision-free, extension-less object key for one media item. */
export function objectKeyFor(locationId: string, mediaId: string): string {
  return `locations/${locationId}/${mediaId}/original`;
}

/** The bucket is public (see docs/DATABASE.md) — this is a plain, unsigned link. */
export function publicUrlFor(storageKey: string): string {
  return `${env.R2_PUBLIC_BASE_URL}/${storageKey}`;
}

export interface PresignedUpload {
  url: string;
  expiresAt: Date;
}

/**
 * Signs a PUT with Content-Type/Content-Length pinned, so R2 will only
 * accept a request that matches exactly what was authorized — a client
 * can't upload a different content-type or a larger file than declared.
 */
export async function presignUpload(key: string, contentType: string, contentLength: number): Promise<PresignedUpload> {
  const [{ sdk, client }, { getSignedUrl }] = await Promise.all([storage(), loadS3Presigner()]);
  const command = new sdk.PutObjectCommand({
    Bucket: env.R2_BUCKET_NAME,
    Key: key,
    ContentType: contentType,
    ContentLength: contentLength,
  });

  const expiresIn = env.R2_UPLOAD_URL_EXPIRY_SECONDS;
  const url = await getSignedUrl(client, command, { expiresIn });

  return { url, expiresAt: new Date(Date.now() + expiresIn * 1000) };
}

/** Server-side upload of a small object the backend already holds (profile photos). */
/**
 * A short-lived signed link to read one private object (support photos), so it can't be passed
 * around for long or guessed. One hour by default.
 */
export async function presignDownload(key: string, expiresIn = 3600): Promise<string> {
  const [{ sdk, client }, { getSignedUrl }] = await Promise.all([storage(), loadS3Presigner()]);
  return getSignedUrl(client, new sdk.GetObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key }), { expiresIn });
}

export async function putObject(key: string, body: Buffer, contentType: string): Promise<void> {
  const { sdk, client } = await storage();
  await client.send(
    new sdk.PutObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key, Body: body, ContentType: contentType, CacheControl: "public, max-age=31536000, immutable" })
  );
}

export interface R2ObjectInfo {
  contentType: string | undefined;
  contentLength: number | undefined;
}

/** Returns null if nothing exists at that key yet — never throws for "not found". */
export async function headObject(key: string): Promise<R2ObjectInfo | null> {
  const { sdk, client } = await storage();
  try {
    const result = await client.send(new sdk.HeadObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key }));
    return { contentType: result.ContentType, contentLength: result.ContentLength };
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    const name = (error as { name?: string }).name;
    if (status === 404 || name === "NotFound") {
      return null;
    }
    throw error;
  }
}

export async function deleteObject(key: string): Promise<void> {
  const { sdk, client } = await storage();
  await client.send(new sdk.DeleteObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key }));
}

/**
 * Admin Console integrations check: can these credentials reach this bucket at all? A HeadBucket
 * reads no object and writes nothing. Throws with the SDK's error name only -- never credentials.
 */
export async function checkBucketAccess(): Promise<void> {
  const { sdk, client } = await storage();
  try {
    await client.send(new sdk.HeadBucketCommand({ Bucket: env.R2_BUCKET_NAME }));
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    const name = (error as { name?: string }).name ?? "Error";
    throw new Error(status ? `${name} (HTTP ${status})` : name);
  }
}

/**
 * Admin Console 2: browser uploads (the Admin Console's photo and cover uploads) PUT straight to a
 * presigned R2 URL, which the browser only allows if the bucket's CORS rules admit the page's
 * origin. The iOS app is not a browser and never needed this.
 */
export async function getBucketCorsRules(): Promise<CORSRule[]> {
  const { sdk, client } = await storage();
  try {
    const result = await client.send(new sdk.GetBucketCorsCommand({ Bucket: env.R2_BUCKET_NAME }));
    return result.CORSRules ?? [];
  } catch (error) {
    const name = (error as { name?: string; Code?: string }).name ?? (error as { Code?: string }).Code;
    if (name === "NoSuchCORSConfiguration") {
      return [];
    }
    throw error;
  }
}

/** Origins in `origins` that no rule lets PUT. */
export function originsMissingUpload(rules: CORSRule[], origins: string[]): string[] {
  return origins.filter(
    (origin) =>
      !rules.some(
        (rule) =>
          (rule.AllowedMethods ?? []).map((m) => m.toUpperCase()).includes("PUT") &&
          (rule.AllowedOrigins ?? []).some((allowed) => allowed === "*" || allowed === origin)
      )
  );
}

/** Adds one rule for `origins`, keeping every existing rule. Needs an R2 token with admin scope. */
export async function allowBrowserUploads(origins: string[]): Promise<CORSRule[]> {
  const existing = await getBucketCorsRules();
  const missing = originsMissingUpload(existing, origins);
  if (missing.length === 0) {
    return existing;
  }
  const rules: CORSRule[] = [
    ...existing,
    { AllowedOrigins: missing, AllowedMethods: ["PUT", "GET", "HEAD"], AllowedHeaders: ["content-type"], MaxAgeSeconds: 3600 },
  ];
  const { sdk, client } = await storage();
  await client.send(new sdk.PutBucketCorsCommand({ Bucket: env.R2_BUCKET_NAME, CORSConfiguration: { CORSRules: rules } }));
  return rules;
}
