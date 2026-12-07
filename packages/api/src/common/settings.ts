import 'dotenv/config';
import { z } from 'zod';
import type { Maybe } from './types';

// The SINGLE place environment variables are read. Everything else imports `settings`;
// nothing else touches process.env (enforced by ESLint). Field names are SCREAMING_SNAKE_CASE
// so they visibly mirror the environment variables they come from. Validated once at startup
// so a misconfigured deploy fails fast with a clear message.

function parseJsonObject(text: string, ctx: z.RefinementCtx): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // reported below
  }
  ctx.addIssue({ code: 'custom', message: 'must be a JSON object, e.g. {"provider": "x"}' });
  return z.NEVER;
}

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
    PORT: z.coerce.number().int().positive().default(4000),
    WEB_DIR: z.string().optional(),
    DATABASE_URL: z.string().default('file:./data/mealdeal.db'),
    MIGRATIONS_DIR: z.string().default('drizzle'),
    // Receipt photos, kept beside the database so a better OCR engine can re-read them later.
    RECEIPTS_DIR: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z.string().default('./data/receipts'),
    ),
    // The OCR service receipt import reads photos with (deploy/ocr/). Unset turns receipt import
    // off, and Query.appConfig says so.
    OCR_BASE_URL: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z
        .string()
        .url()
        .refine(
          (value) => ['http:', 'https:'].includes(new URL(value).protocol),
          'OCR_BASE_URL must use HTTP or HTTPS',
        )
        .optional(),
    ),
    // Per photo. OCR is CPU-bound on whatever host runs it: 45 s for a 12 MP photo on the spike's
    // laptop, and an older home server can take several times that.
    OCR_TIMEOUT_SECONDS: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z.coerce.number().positive().default(300),
    ),

    // Coupon newsletter ingestion is PAUSED by default (docs/PLAN.md v2): no newsletter worth
    // ingesting has been found, so the pipeline stays built and tested but does not run. Strict
    // rather than truthy-ish, so a typo fails at startup instead of silently leaving ingest off.
    COUPON_INGEST_ENABLED: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z.enum(['true', 'false']).default('false'),
    ),
    INGEST_INLINE: z.string().default('1'),
    INGEST_CRON: z.string().default('*/30 * * * *'),
    INGEST_BATCH: z.coerce.number().int().positive().default(25),
    INGEST_TOKEN: z.string().optional(),
    INGEST_SOURCE: z.enum(['imap', 'folder']).default('imap'),
    INGEST_LOCAL_DIR: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z.string().optional(),
    ),
    INGEST_ARCHIVE_DIR: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z.string().optional(),
    ),
    // Minimum canonical-body length (characters) an email must have before it is worth an LLM
    // call. 0 disables the guard, which is the default so no deployment silently starts dropping
    // mail; tune it from a real archive (see README) once you know your senders.
    INGEST_MIN_BODY_LENGTH: z.coerce.number().int().nonnegative().default(0),

    IMAP_HOST: z.string().optional(),
    IMAP_PORT: z.coerce.number().int().positive().default(993),
    IMAP_SECURE: z.string().default('true'),
    IMAP_USER: z.string().optional(),
    IMAP_PASSWORD: z.string().optional(),
    IMAP_MAILBOX: z.string().default('INBOX'),

    OPENAI_BASE_URL: z.string().default('http://localhost:1234/v1'),
    OPENAI_API_KEY: z.string().default('not-needed'),
    OPENAI_MODEL: z.string().default('qwen3.6-35b-a3b'),
    // A JSON object merged into every completion request, for fields a server needs beyond the
    // OpenAI ones. Hermes' API, for example, takes the provider and the reasoning effort as
    // {"provider": "openai-codex", "model_options": {"reasoning_effort": "low"}}.
    OPENAI_EXTRA_BODY: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z.string().transform(parseJsonObject).optional(),
    ),

    GEOCODER_BASE_URL: z
      .string()
      .url()
      .refine(
        (value) => ['http:', 'https:'].includes(new URL(value).protocol),
        'GEOCODER_BASE_URL must use HTTP or HTTPS',
      )
      .default('https://nominatim.openstreetmap.org'),
    GEOCODER_USER_AGENT: z
      .string()
      .trim()
      .min(1, 'GEOCODER_USER_AGENT must identify this MealDeal installation')
      .default('MealDeal/0.1 (+https://github.com/marchah/mealdeal)'),

    // A five-digit US ZIP code. It is optional until a near-me feature needs it.
    USER_LOCATION: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z
        .string()
        .regex(/^\d{5}$/, 'USER_LOCATION must be a five-digit US ZIP code')
        .optional(),
    ),
  })
  .superRefine((env, ctx) => {
    if (env.INGEST_SOURCE === 'folder' && !env.INGEST_LOCAL_DIR) {
      ctx.addIssue({
        code: 'custom',
        path: ['INGEST_LOCAL_DIR'],
        message: 'INGEST_LOCAL_DIR is required when INGEST_SOURCE=folder',
      });
    }
    if (env.INGEST_SOURCE === 'folder' && env.INGEST_ARCHIVE_DIR) {
      ctx.addIssue({
        code: 'custom',
        path: ['INGEST_ARCHIVE_DIR'],
        message: 'INGEST_ARCHIVE_DIR is only supported when INGEST_SOURCE=imap',
      });
    }
  });

/** IMAP connection settings (grouped so it can be null when unconfigured). */
export interface ImapSettings {
  IMAP_HOST: string;
  IMAP_PORT: number;
  IMAP_SECURE: boolean;
  IMAP_USER: string;
  IMAP_PASSWORD: string;
  IMAP_MAILBOX: string;
}

/** The deployment facts the SPA needs in order to render honest state (see features/appConfig). */
export interface AppConfigSettings {
  COUPON_INGEST_ENABLED: boolean;
  OCR_BASE_URL: Maybe<string>;
}

/** The OCR service, once it is configured. */
export interface OcrSettings {
  OCR_BASE_URL: string;
  OCR_TIMEOUT_SECONDS: number;
}

/** OpenAI-compatible LLM settings. */
export interface LlmSettings {
  OPENAI_BASE_URL: string;
  OPENAI_API_KEY: string;
  OPENAI_MODEL: string;
  /** Merged into each completion request after the defaults. */
  OPENAI_EXTRA_BODY: Maybe<Record<string, unknown>>;
}

/** Address-geocoding settings. Kept separate so adapters do not need all application settings. */
export interface GeocoderSettings {
  GEOCODER_BASE_URL: string;
  GEOCODER_USER_AGENT: string;
}

/** Parse environment variables for startup and unit tests without another process.env reader. */
export function parseSettings(env: NodeJS.ProcessEnv) {
  const ENV = EnvSchema.parse(env);
  // null when IMAP is not configured (host/user/password absent) — ingest is then disabled.
  const IMAP: Maybe<ImapSettings> =
    ENV.IMAP_HOST && ENV.IMAP_USER && ENV.IMAP_PASSWORD
      ? {
          IMAP_HOST: ENV.IMAP_HOST,
          IMAP_PORT: ENV.IMAP_PORT,
          IMAP_SECURE: ENV.IMAP_SECURE !== 'false',
          IMAP_USER: ENV.IMAP_USER,
          IMAP_PASSWORD: ENV.IMAP_PASSWORD,
          IMAP_MAILBOX: ENV.IMAP_MAILBOX,
        }
      : null;

  return {
    NODE_ENV: ENV.NODE_ENV,
    LOG_LEVEL: ENV.LOG_LEVEL,
    PORT: ENV.PORT,
    WEB_DIR: ENV.WEB_DIR,
    DATABASE_URL: ENV.DATABASE_URL,
    MIGRATIONS_DIR: ENV.MIGRATIONS_DIR,
    RECEIPTS_DIR: ENV.RECEIPTS_DIR,
    OCR_BASE_URL: ENV.OCR_BASE_URL ?? null,
    OCR_TIMEOUT_SECONDS: ENV.OCR_TIMEOUT_SECONDS,

    COUPON_INGEST_ENABLED: ENV.COUPON_INGEST_ENABLED === 'true',
    INGEST_INLINE: ENV.INGEST_INLINE !== '0',
    INGEST_CRON: ENV.INGEST_CRON,
    INGEST_BATCH: ENV.INGEST_BATCH,
    INGEST_TOKEN: ENV.INGEST_TOKEN,
    INGEST_SOURCE: ENV.INGEST_SOURCE,
    INGEST_LOCAL_DIR: ENV.INGEST_LOCAL_DIR ?? null,
    INGEST_ARCHIVE_DIR: ENV.INGEST_ARCHIVE_DIR ?? null,
    INGEST_MIN_BODY_LENGTH: ENV.INGEST_MIN_BODY_LENGTH,

    IMAP,

    OPENAI_BASE_URL: ENV.OPENAI_BASE_URL,
    OPENAI_API_KEY: ENV.OPENAI_API_KEY,
    OPENAI_MODEL: ENV.OPENAI_MODEL,
    OPENAI_EXTRA_BODY: ENV.OPENAI_EXTRA_BODY ?? null,
    GEOCODER_BASE_URL: ENV.GEOCODER_BASE_URL,
    GEOCODER_USER_AGENT: ENV.GEOCODER_USER_AGENT,
    USER_LOCATION: ENV.USER_LOCATION ?? null,
  };
}

// eslint-disable-next-line no-restricted-properties -- the one allowed read of process.env
export const settings = parseSettings(process.env);

export type Settings = typeof settings;
