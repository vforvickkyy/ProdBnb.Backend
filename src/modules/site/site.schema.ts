import { z } from "zod";

/**
 * Website (Console 3) -- request schemas for the public site's settings, integrations and domains.
 */

/** Lower-case DNS hostname with at least one dot, e.g. "example.com" or "www.example.in". */
export const hostnameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, "Enter a domain like example.com or www.example.com.");

export const siteProviderSchema = z.enum(["google_maps", "vercel", "posthog"]);
export type SiteProvider = z.infer<typeof siteProviderSchema>;
export const siteProviderParamSchema = z.object({ provider: siteProviderSchema });
export type SiteProviderParam = z.infer<typeof siteProviderParamSchema>;

/**
 * Google Maps. The browser key is public by design (every visitor's browser receives it), so it is
 * stored as configuration and returned by GET /v1/site-config; it must be restricted to the site's
 * domains in Google Cloud. The optional server key is a secret (Vault) for backend geocoding.
 */
export const googleMapsKey = z
  .string()
  .trim()
  .regex(/^AIza[0-9A-Za-z_-]{35}$/, "That doesn't look like a Google Maps API key (they start with AIza and are 39 characters).");

export const saveGoogleMapsSchema = z
  .object({
    browser_key: googleMapsKey,
    map_id: z.string().trim().min(1).max(100).nullable().optional(),
    /** Omit to keep the stored server key; send a new one to replace it. */
    server_key: googleMapsKey.optional(),
  })
  .strict();
export type SaveGoogleMapsInput = z.infer<typeof saveGoogleMapsSchema>;

/** Vercel -- the website's project; the token is only ever used by the backend to manage domains. */
export const saveVercelSchema = z
  .object({
    project_id: z.string().trim().min(1).max(100),
    team_id: z.string().trim().min(1).max(100).nullable().optional(),
    /** Required the first time; omit afterwards to keep the stored token. */
    token: z.string().trim().min(20).max(200).optional(),
  })
  .strict();
export type SaveVercelInput = z.infer<typeof saveVercelSchema>;

/**
 * PostHog product analytics. The project key (phc_...) is public by design -- browsers and app
 * installs receive it -- so it is configuration, returned by GET /v1/site-config. The personal API
 * key (phx_...) is a secret (Vault), only used by the backend to prove the setup in "Test".
 */
export const POSTHOG_HOSTS = ["https://us.i.posthog.com", "https://eu.i.posthog.com"] as const;

export const savePosthogSchema = z
  .object({
    /** Required the first time; omit afterwards to keep the stored key. */
    project_key: z
      .string()
      .trim()
      .regex(/^phc_[0-9A-Za-z]{20,80}$/, "That doesn't look like a PostHog project API key (it starts with phc_).")
      .optional(),
    /** Where events go. US cloud unless the project was made in the EU. */
    host: z.enum(POSTHOG_HOSTS).default("https://us.i.posthog.com"),
    /** Numeric project id from PostHog's project settings; needed only for the Test button's API check. */
    project_id: z.string().trim().regex(/^\d{1,12}$/, "The project ID is a number.").nullable().optional(),
    /** Off = keys stay stored but the website and apps send nothing. */
    capture_enabled: z.boolean().default(true),
    /** Share of website visits that are screen-recorded (0 = none, 1 = all). */
    web_replay_sample_rate: z.number().min(0).max(1).default(0.1),
    /** Screen recordings in the iPhone and Android apps. */
    app_replay_enabled: z.boolean().default(false),
    /** Omit to keep the stored personal key; send a new one to replace it. */
    personal_api_key: z
      .string()
      .trim()
      .regex(/^phx_[0-9A-Za-z]{20,80}$/, "That doesn't look like a PostHog personal API key (it starts with phx_).")
      .optional(),
  })
  .strict();
export type SavePosthogInput = z.infer<typeof savePosthogSchema>;

/** Sign-in buttons (admin: Settings -> Sign-in methods). Send only the switches that change. */
export const updateSignInMethodsSchema = z
  .object({
    email_password: z.boolean().optional(),
    email_code: z.boolean().optional(),
    phone: z.boolean().optional(),
    google: z.boolean().optional(),
    apple: z.boolean().optional(),
    reason: z.string().trim().max(500).nullable().optional(),
  })
  .strict();
export type UpdateSignInMethodsInput = z.infer<typeof updateSignInMethodsSchema>;

export const addDomainSchema = z
  .object({
    name: hostnameSchema,
    /** Send visitors of this domain to another domain of the site (e.g. www → apex). */
    redirect_to: hostnameSchema.nullable().optional(),
  })
  .strict();
export type AddDomainInput = z.infer<typeof addDomainSchema>;

export const domainParamSchema = z.object({ domain: hostnameSchema });
export type DomainParam = z.infer<typeof domainParamSchema>;

export const updateDomainSchema = z.object({ redirect_to: hostnameSchema.nullable() }).strict();
export type UpdateDomainInput = z.infer<typeof updateDomainSchema>;

export const primaryDomainSchema = z.object({ domain: hostnameSchema.nullable() }).strict();
export type PrimaryDomainInput = z.infer<typeof primaryDomainSchema>;
