import { env } from "../../config/env";
import { ValidationError } from "../../errors/AppError";
import { adminClient } from "../../lib/supabase";
import { publicUrlFor } from "../../lib/r2";
import { writeAuditLog } from "../admin/audit.service";
import { getPlatformSettings } from "../platform/settings.service";
import { SaveGoogleMapsInput, SavePosthogInput, SaveVercelInput, SiteProvider } from "./site.schema";
import { getProject, VercelTarget } from "./vercel";
import { getSignInSettings, SignInMethods } from "./signin.service";

/**
 * Website integrations (Console 3): Google Maps for the public site's maps and place search, and
 * Vercel for managing the site's domains from the admin console.
 *
 * Same rules as the messaging channels: secrets (the Maps server key, the Vercel token) are written
 * to Supabase Vault through `site_integration_save` and read back only by this backend through
 * `site_integration_secret`; nothing here ever returns a secret to an API caller. The Maps
 * *browser* key is different by nature -- every visitor's browser receives it -- so it is plain
 * configuration, protected by the HTTP-referrer restriction set on it in Google Cloud.
 */

const PROVIDERS: readonly SiteProvider[] = ["google_maps", "vercel", "posthog"];

interface IntegrationRow {
  id: string;
  provider: SiteProvider;
  config: Record<string, unknown>;
  secret_id: string | null;
  enabled: boolean;
  last_tested_at: string | null;
  last_test_ok: boolean | null;
  last_test_error: string | null;
  updated_at: string;
}

export interface SiteIntegrationStatus {
  provider: SiteProvider;
  connected: boolean;
  /** Safe-to-show configuration only: masked keys, ids, names. */
  config: Record<string, unknown>;
  has_secret: boolean;
  last_tested_at: string | null;
  last_test_ok: boolean | null;
  last_test_error: string | null;
  updated_at: string | null;
}

const COLUMNS = "id, provider, config, secret_id, enabled, last_tested_at, last_test_ok, last_test_error, updated_at";

async function loadRow(provider: SiteProvider): Promise<IntegrationRow | null> {
  const { data, error } = await adminClient.from("site_integrations").select(COLUMNS).eq("provider", provider).maybeSingle();
  if (error) throw error;
  return (data as IntegrationRow | null) ?? null;
}

async function loadSecret(provider: SiteProvider): Promise<string | null> {
  const { data, error } = await adminClient.rpc("site_integration_secret", { _provider: provider });
  if (error) throw error;
  return (data as string | null) ?? null;
}

/** "AIzaSy…x9Qk" -- enough to recognise a key without printing it. */
export function maskKey(key: unknown): string | null {
  if (typeof key !== "string" || key.length < 12) return null;
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

function publicConfig(row: IntegrationRow): Record<string, unknown> {
  if (row.provider === "google_maps") {
    return { browser_key_preview: maskKey(row.config.browser_key), map_id: row.config.map_id ?? null };
  }
  if (row.provider === "posthog") {
    return {
      project_key_preview: maskKey(row.config.project_key),
      host: row.config.host ?? null,
      project_id: row.config.project_id ?? null,
      capture_enabled: row.config.capture_enabled !== false,
      web_replay_sample_rate: typeof row.config.web_replay_sample_rate === "number" ? row.config.web_replay_sample_rate : 0,
      app_replay_enabled: row.config.app_replay_enabled === true,
    };
  }
  return { project_id: row.config.project_id ?? null, project_name: row.config.project_name ?? null, team_id: row.config.team_id ?? null };
}

function toStatus(provider: SiteProvider, row: IntegrationRow | null): SiteIntegrationStatus {
  return {
    provider,
    connected: Boolean(row?.enabled),
    config: row ? publicConfig(row) : {},
    has_secret: Boolean(row?.secret_id),
    last_tested_at: row?.last_tested_at ?? null,
    last_test_ok: row?.last_test_ok ?? null,
    last_test_error: row?.last_test_error ?? null,
    updated_at: row?.updated_at ?? null,
  };
}

export async function listSiteIntegrations(): Promise<SiteIntegrationStatus[]> {
  const { data, error } = await adminClient.from("site_integrations").select(COLUMNS);
  if (error) throw error;
  const rows = (data ?? []) as IntegrationRow[];
  return PROVIDERS.map((provider) => toStatus(provider, rows.find((r) => r.provider === provider) ?? null));
}

async function save(provider: SiteProvider, actorId: string, config: Record<string, unknown>, secret: string | null, metadata: Record<string, unknown>) {
  const { data, error } = await adminClient.rpc("site_integration_save", {
    _provider: provider,
    _config: config,
    _secret: secret,
    _actor_id: actorId,
  });
  if (error) throw error;
  await writeAuditLog(actorId, "ADMIN_CONNECTED_SITE_INTEGRATION", "site_integration", data as string, null, { provider, ...metadata });
  clearSiteConfigCache();
  return toStatus(provider, await loadRow(provider));
}

export async function saveGoogleMaps(actorId: string, input: SaveGoogleMapsInput): Promise<SiteIntegrationStatus> {
  const existing = await loadRow("google_maps");
  const mapId = input.map_id === undefined ? ((existing?.config.map_id as string | null | undefined) ?? null) : input.map_id;
  return save(
    "google_maps",
    actorId,
    { browser_key: input.browser_key, map_id: mapId },
    input.server_key ?? null,
    { map_id_set: Boolean(mapId), server_key_replaced: Boolean(input.server_key) }
  );
}

export async function saveVercel(actorId: string, input: SaveVercelInput): Promise<SiteIntegrationStatus> {
  const existing = await loadRow("vercel");
  const token = input.token ?? (existing?.secret_id ? await loadSecret("vercel") : null);
  if (!token) {
    throw new ValidationError("Paste a Vercel access token to connect.");
  }
  // Prove the token can see this project before anything is stored.
  const project = await getProject({ token, projectId: input.project_id, teamId: input.team_id ?? null });
  return save(
    "vercel",
    actorId,
    { project_id: project.id, project_name: project.name, team_id: input.team_id ?? null },
    input.token ?? null,
    { project_id: project.id, token_replaced: Boolean(input.token) }
  );
}

export async function savePosthog(actorId: string, input: SavePosthogInput): Promise<SiteIntegrationStatus> {
  const existing = await loadRow("posthog");
  const projectId = input.project_id === undefined ? ((existing?.config.project_id as string | null | undefined) ?? null) : input.project_id;
  const projectKey = input.project_key ?? (existing?.config.project_key as string | undefined);
  if (!projectKey) throw new ValidationError("Paste the PostHog project API key to connect.");
  return save(
    "posthog",
    actorId,
    {
      project_key: projectKey,
      host: input.host,
      project_id: projectId,
      capture_enabled: input.capture_enabled,
      web_replay_sample_rate: input.web_replay_sample_rate,
      app_replay_enabled: input.app_replay_enabled,
    },
    input.personal_api_key ?? null,
    {
      host: input.host,
      capture_enabled: input.capture_enabled,
      web_replay_sample_rate: input.web_replay_sample_rate,
      app_replay_enabled: input.app_replay_enabled,
      project_key_replaced: Boolean(input.project_key),
      personal_key_replaced: Boolean(input.personal_api_key),
    }
  );
}

export async function removeSiteIntegration(actorId: string, provider: SiteProvider): Promise<boolean> {
  const row = await loadRow(provider);
  const { data, error } = await adminClient.rpc("site_integration_remove", { _provider: provider });
  if (error) throw error;
  if (row) {
    await writeAuditLog(actorId, "ADMIN_DISCONNECTED_SITE_INTEGRATION", "site_integration", row.id, null, { provider });
  }
  clearSiteConfigCache();
  return Boolean(data);
}

async function recordTest(provider: SiteProvider, ok: boolean, detail: string): Promise<void> {
  await adminClient
    .from("site_integrations")
    .update({ last_tested_at: new Date().toISOString(), last_test_ok: ok, last_test_error: ok ? null : detail.slice(0, 500) })
    .eq("provider", provider);
}

export async function testSiteIntegration(provider: SiteProvider): Promise<{ ok: boolean; detail: string }> {
  const row = await loadRow(provider);
  if (!row) throw new ValidationError("Connect it first.");
  let result: { ok: boolean; detail: string };

  if (provider === "vercel") {
    try {
      const target = await vercelTarget();
      const project = await getProject(target);
      result = { ok: true, detail: `Connected to the Vercel project “${project.name}”.` };
    } catch (e) {
      result = { ok: false, detail: e instanceof Error ? e.message : "Vercel did not answer." };
    }
  } else if (provider === "posthog") {
    result = await testPosthog(row);
  } else {
    const serverKey = row.secret_id ? await loadSecret("google_maps") : null;
    if (!serverKey) {
      // A browser key restricted to the site's domains (as it should be) is refused by Google when
      // called from a server, so it can only be proven in a browser -- the admin page does that.
      result = { ok: true, detail: "Browser key saved. The map preview on this page confirms it works for your domains." };
    } else {
      result = await testGeocoding(serverKey);
    }
  }
  await recordTest(provider, result.ok, result.detail);
  return result;
}

async function testGeocoding(key: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const url = new URL("https://maps.googleapis.com/maps/api/geocode/json");
    url.searchParams.set("address", "Gateway of India, Mumbai");
    url.searchParams.set("key", key);
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    const body = (await res.json()) as { status?: string; error_message?: string };
    if (body.status === "OK") return { ok: true, detail: "Server key works: Google geocoded a test address." };
    return { ok: false, detail: `Google answered ${body.status ?? res.status}${body.error_message ? `: ${body.error_message}` : ""}` };
  } catch {
    return { ok: false, detail: "Could not reach Google Maps from the backend." };
  }
}

/** "https://us.i.posthog.com" (where events go) -> "https://us.posthog.com" (PostHog's own API). */
function posthogApiHost(ingestHost: string): string {
  return ingestHost.replace("://us.i.", "://us.").replace("://eu.i.", "://eu.");
}

/**
 * Proves the project key is real by asking PostHog for its flags (no event is recorded), then --
 * when a personal key and project id are stored -- that the personal key can read that project.
 */
async function testPosthog(row: IntegrationRow): Promise<{ ok: boolean; detail: string }> {
  const host = String(row.config.host ?? "https://us.i.posthog.com");
  try {
    const res = await fetch(`${host}/flags/?v=2`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: row.config.project_key, distinct_id: "heken-admin-connection-test" }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, detail: "PostHog does not know this project key. Copy it again from PostHog → Project settings, and check the region (US or EU)." };
    }
    if (!res.ok) return { ok: false, detail: `PostHog answered ${res.status}. Try again in a minute.` };
  } catch {
    return { ok: false, detail: "Could not reach PostHog from the backend." };
  }

  const personalKey = row.secret_id ? await loadSecret("posthog") : null;
  const projectId = typeof row.config.project_id === "string" ? row.config.project_id : null;
  if (!personalKey || !projectId) {
    return { ok: true, detail: "Project key works. Events from the website and apps will arrive in PostHog." };
  }
  try {
    const res = await fetch(`${posthogApiHost(host)}/api/projects/${projectId}/`, {
      headers: { Authorization: `Bearer ${personalKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      return { ok: false, detail: `Project key works, but the personal API key was refused for project ${projectId} (PostHog answered ${res.status}). Check the key's scopes and the project ID.` };
    }
    const project = (await res.json()) as { name?: string };
    return { ok: true, detail: `Connected to the PostHog project “${project.name ?? projectId}”. Both keys work.` };
  } catch {
    return { ok: false, detail: "Project key works, but PostHog's API could not be reached to check the personal key." };
  }
}

/** The Vercel project the website deploys to, with its token -- for domain management only. */
export async function vercelTarget(): Promise<VercelTarget> {
  const row = await loadRow("vercel");
  const token = row?.secret_id ? await loadSecret("vercel") : null;
  if (!row || !token || typeof row.config.project_id !== "string") {
    throw new ValidationError("Connect the website's Vercel project first (Website → Domains → Connect Vercel).");
  }
  return { token, projectId: row.config.project_id, teamId: typeof row.config.team_id === "string" ? row.config.team_id : null };
}

export async function isVercelConnected(): Promise<boolean> {
  const row = await loadRow("vercel");
  return Boolean(row?.secret_id && row.config.project_id);
}

// -- Site settings + the public config the website reads --------------------------------------------

export interface SiteSettings {
  id: string;
  primary_domain: string | null;
  /** Contact address shown on the website (footer, pages). */
  support_email: string | null;
  hero_storage_key: string | null;
  updated_at: string;
}

const SITE_SETTINGS_COLUMNS = "id, primary_domain, support_email, hero_storage_key, updated_at";

export async function getSiteSettings(): Promise<SiteSettings> {
  const { data, error } = await adminClient.from("site_settings").select(SITE_SETTINGS_COLUMNS).eq("singleton", true).single();
  if (error) throw error;
  return data as SiteSettings;
}

export async function setPrimaryDomainRow(actorId: string, domain: string | null): Promise<SiteSettings> {
  const { data, error } = await adminClient
    .from("site_settings")
    .update({ primary_domain: domain, updated_by: actorId })
    .eq("singleton", true)
    .select(SITE_SETTINGS_COLUMNS)
    .single();
  if (error) throw error;
  clearSiteConfigCache();
  return data as SiteSettings;
}

/** The website's contact email. Audited as a settings change on the site. */
export async function setSupportEmail(actorId: string, email: string | null, reason?: string | null): Promise<SiteSettings> {
  const before = await getSiteSettings();
  const { data, error } = await adminClient
    .from("site_settings")
    .update({ support_email: email, updated_by: actorId })
    .eq("singleton", true)
    .select(SITE_SETTINGS_COLUMNS)
    .single();
  if (error) throw error;
  clearSiteConfigCache();
  const after = data as SiteSettings;
  if (before.support_email !== after.support_email) {
    await writeAuditLog(actorId, "ADMIN_UPDATED_SETTINGS", "site", after.id, reason ?? null, {
      changes: { support_email: { from: before.support_email, to: after.support_email } },
    });
  }
  return after;
}

/**
 * Browser origins that upload photos straight to storage: the admin console and staging sites
 * (CORS_ORIGINS) plus the website's primary domain, where hosts manage their listings.
 */
export async function browserUploadOrigins(): Promise<string[]> {
  const site = (await getPublicSiteConfig().catch(() => null))?.site.url ?? null;
  return [...new Set([...env.CORS_ORIGINS, ...(site ? [new URL(site).origin] : [])])];
}

export interface PublicSiteConfig {
  site: { primary_domain: string | null; url: string | null; support_email: string | null };
  /** The photo behind the search box on the home page (Listings -> Home screen); null for none. */
  home: { hero_image_url: string | null };
  maps: { provider: "google"; browser_key: string; map_id: string | null } | null;
  features: { availability_requires_login: boolean };
  /** Which sign-in buttons to show, and how many digits an email code has. */
  auth: { methods: SignInMethods; email_code_length: number };
  /** Which checkout the website loads. No keys: the order's session id is all a browser needs. */
  payments: { provider: "cashfree"; mode: "sandbox" | "production" };
  /**
   * PostHog product analytics, or null while it isn't connected or is switched off. The project key
   * is public by design (it only lets a client *send* events), like the Maps browser key.
   */
  analytics: {
    provider: "posthog";
    project_key: string;
    host: string;
    web_replay_sample_rate: number;
    app_replay_enabled: boolean;
  } | null;
}

const PUBLIC_TTL_MS = 60_000;
let publicCache: { value: PublicSiteConfig; at: number } | null = null;

export function clearSiteConfigCache(): void {
  publicCache = null;
  serverKeyCache = null;
}

// -- Maps server key (place search for the apps) ---------------------------------------------------

let serverKeyCache: { key: string | null; at: number } | null = null;
const SERVER_KEY_TTL_MS = 5 * 60 * 1000;

/**
 * The Google Maps *server* key from Vault, for calls this backend makes on the apps' behalf
 * (place search). Null when the team hasn't added one (Website → Google Maps) or Maps is
 * switched off. Cached for five minutes; saving or removing the integration clears it.
 */
export async function getMapsServerKey(): Promise<string | null> {
  if (serverKeyCache && Date.now() - serverKeyCache.at < SERVER_KEY_TTL_MS) return serverKeyCache.key;
  const row = await loadRow("google_maps");
  const key = row?.enabled && row.secret_id ? await loadSecret("google_maps") : null;
  serverKeyCache = { key, at: Date.now() };
  return key;
}

function publicAnalytics(row: IntegrationRow | null): PublicSiteConfig["analytics"] {
  if (!row?.enabled || row.config.capture_enabled === false || typeof row.config.project_key !== "string") return null;
  return {
    provider: "posthog",
    project_key: row.config.project_key,
    host: typeof row.config.host === "string" ? row.config.host : "https://us.i.posthog.com",
    web_replay_sample_rate: typeof row.config.web_replay_sample_rate === "number" ? row.config.web_replay_sample_rate : 0,
    app_replay_enabled: row.config.app_replay_enabled === true,
  };
}

/**
 * What the public website needs to know at runtime -- served by GET /v1/site-config. Contains no
 * secret: the Maps browser key is public by design (see the top of this file).
 */
export async function getPublicSiteConfig(): Promise<PublicSiteConfig> {
  if (publicCache && Date.now() - publicCache.at < PUBLIC_TTL_MS) return publicCache.value;
  const [settings, maps, platform, posthog, signIn] = await Promise.all([
    getSiteSettings(),
    loadRow("google_maps"),
    getPlatformSettings(),
    loadRow("posthog"),
    getSignInSettings(),
  ]);
  const browserKey = maps?.enabled && typeof maps.config.browser_key === "string" ? maps.config.browser_key : null;
  const value: PublicSiteConfig = {
    site: {
      primary_domain: settings.primary_domain,
      url: settings.primary_domain ? `https://${settings.primary_domain}` : null,
      support_email: settings.support_email,
    },
    home: { hero_image_url: settings.hero_storage_key ? publicUrlFor(settings.hero_storage_key) : null },
    maps: browserKey ? { provider: "google", browser_key: browserKey, map_id: (maps!.config.map_id as string | null) ?? null } : null,
    features: { availability_requires_login: platform.availability_requires_login },
    auth: signIn,
    payments: { provider: "cashfree", mode: env.CASHFREE_ENV === "test" ? "sandbox" : "production" },
    analytics: publicAnalytics(posthog),
  };
  publicCache = { value, at: Date.now() };
  return value;
}
