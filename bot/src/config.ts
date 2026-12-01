import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { createHash } from 'crypto';

// Automatically load .env if available in process or parent directory
if (typeof process.loadEnvFile === 'function') {
  const envCandidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), 'bot/.env'),
    path.resolve(__dirname, '../.env'),
    path.resolve(__dirname, '../../.env'),
  ];
  for (const envPath of envCandidates) {
    if (fs.existsSync(envPath)) {
      try {
        process.loadEnvFile(envPath);
      } catch {
        // ignore
      }
    }
  }
}

// Ensure TZ is set before anything else
if (!process.env.TZ) {
  process.env.TZ = 'Africa/Nairobi';
}

const booleanFromString = (def = false) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((val) => {
      if (val === undefined || val === '') return def;
      if (typeof val === 'boolean') return val;
      return val === '1' || val.toLowerCase() === 'true';
    });

const numberFromString = (def: number) =>
  z
    .union([z.number(), z.string()])
    .optional()
    .transform((val) => {
      if (val === undefined || val === '') return def;
      const num = Number(val);
      return Number.isNaN(num) ? def : num;
    });

const rawConfigSchema = z
  .object({
    PORT: numberFromString(3000),
    HOST: z.string().default('127.0.0.1'),
    OPENWA_FLAVOR: z.enum(['openwa-gateway', 'wa-automate'], {
      required_error: 'OPENWA_FLAVOR is required',
    }),
    WEBHOOK_PATH_TOKEN: z
      .string({ required_error: 'WEBHOOK_PATH_TOKEN is required' })
      .min(24, 'WEBHOOK_PATH_TOKEN must be at least 24 characters'),
    WEBHOOK_HMAC_SECRET: z.string().optional(),
    WEBHOOK_PUBLIC_URL: z.string().optional(),
    OPENWA_SESSION_ID: z.string().optional(),
    TYPING_INDICATOR: booleanFromString(false),
    OPENWA_BASE_URL: z
      .string({ required_error: 'OPENWA_BASE_URL is required' })
      .min(1, 'OPENWA_BASE_URL is required')
      .transform((val) => val.replace(/\/+$/, '')),
    OPENWA_API_KEY: z
      .string({ required_error: 'OPENWA_API_KEY is required' })
      .min(1, 'OPENWA_API_KEY is required'),
    OPENWA_API_KEY_HEADER: z.string().optional(),
    OPENWA_SEND_TEXT_PATH: z.string().optional(),
    ALLOWED_SENDERS: z
      .string({ required_error: 'ALLOWED_SENDERS is required' })
      .min(1, 'ALLOWED_SENDERS is required'),
    DB_HOST: z.string({ required_error: 'DB_HOST is required' }).min(1),
    DB_PORT: numberFromString(3306),
    DB_USER: z.string({ required_error: 'DB_USER is required' }).min(1),
    DB_PASSWORD: z.string({ required_error: 'DB_PASSWORD is required' }),
    DB_NAME: z.string({ required_error: 'DB_NAME is required' }).min(1),
    DB_SSL: booleanFromString(false),
    DB_SSL_CA: z.string().optional(),
    GEMINI_API_KEY: z
      .string({ required_error: 'GEMINI_API_KEY is required' })
      .min(1),
    GEMINI_MODEL: z
      .string({ required_error: 'GEMINI_MODEL is required' })
      .min(1),
    ENRICHMENT_PATH: z.string().default('./.nlsql/enrichment.json'),

    // Export options (Phase 2)
    EXPORT_BASE_URL: z.string().optional(),
    EXPORT_DOWNLOAD_DIR: z.string().default('/var/www/downloads'),
    EXPORT_RETENTION_HOURS: numberFromString(24),
    EXPORT_MAX_ROWS: numberFromString(100000),
    EXPORT_SIGNING_KEY: z.string().optional(),

    TZ: z.string().default('Africa/Nairobi'),
    LOCALE: z.string().default('en-US'),
    MAX_MESSAGE_AGE_SEC: numberFromString(120),
    RATE_LIMIT_PER_MIN: numberFromString(10),
    DAILY_QUERY_LIMIT: numberFromString(200),
    CAPTURE_MODE: booleanFromString(false),
    LOG_LEVEL: z.string().default('info'),
    INTENT_ROUTING_ENABLED: booleanFromString(true),
    MEMORY_ENABLED: booleanFromString(false),
    MEMORY_DATABASE_URL: z.string().optional(),
    /** Days to keep conversation episodes. 0 disables the startup purge. */
    MEMORY_RETENTION_DAYS: numberFromString(90),

    // Catalog / hybrid retrieval (Phase 6)
    CATALOG_ENABLED: booleanFromString(false),
    CATALOG_DATABASE_URL: z.string().optional(),
    DATABASE_ID: z.string().optional(),
    EMBEDDING_MODEL: z.string().default('gemini-embedding-001'),
    EMBEDDING_DIM: numberFromString(768),
    RETRIEVAL_LEG_DEPTH: numberFromString(30),
    RETRIEVAL_RRF_K: numberFromString(60),
    RETRIEVAL_MIN_SIM: numberFromString(0.5),
    CATALOG_SYNC_INTERVAL_MINUTES: numberFromString(0),

    // Control plane DB (nlsqlcontrol) — used by kb search tool
    CONTROL_DATABASE_URL: z.string().optional(),
    ASSISTANT_MAX_STEPS: numberFromString(12),
    SQL_MAX_RETRIES: numberFromString(12),
  })
  .superRefine((data, ctx) => {
    if (data.MEMORY_ENABLED && !data.MEMORY_DATABASE_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MEMORY_DATABASE_URL'],
        message: 'MEMORY_DATABASE_URL is required when MEMORY_ENABLED is true',
      });
    }
    if (data.CATALOG_ENABLED && !(data.CATALOG_DATABASE_URL || data.MEMORY_DATABASE_URL)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['CATALOG_DATABASE_URL'],
        message:
          'CATALOG_DATABASE_URL (or MEMORY_DATABASE_URL) is required when CATALOG_ENABLED is true',
      });
    }
    if (data.OPENWA_FLAVOR === 'openwa-gateway') {
      if (!data.WEBHOOK_HMAC_SECRET || data.WEBHOOK_HMAC_SECRET.length < 16) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['WEBHOOK_HMAC_SECRET'],
          message:
            'WEBHOOK_HMAC_SECRET must be at least 16 characters for openwa-gateway',
        });
      }
      if (!data.OPENWA_SESSION_ID || data.OPENWA_SESSION_ID.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['OPENWA_SESSION_ID'],
          message: 'OPENWA_SESSION_ID is required for openwa-gateway',
        });
      }
    }
  });

export type BotConfig = z.infer<typeof rawConfigSchema> & {
  apiKeyHeader: string;
  sendTextPath: string;
  /** Effective catalog database id (explicit or derived from DB_HOST:DB_PORT/DB_NAME). */
  catalogDatabaseId: string;
  /** Effective catalog Postgres URL (CATALOG_DATABASE_URL or MEMORY_DATABASE_URL). */
  catalogDatabaseUrl: string | undefined;
};

/** First 16 hex chars of sha256(`host:port/name`). */
export function deriveDatabaseId(host: string, port: number, name: string): string {
  return createHash('sha256').update(`${host}:${port}/${name}`).digest('hex').slice(0, 16);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BotConfig {
  const result = rawConfigSchema.safeParse(env);
  if (!result.success) {
    const errorDetails = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    console.error(`[nlsql-bot] Configuration validation failed:\n${errorDetails}`);
    process.exit(1);
  }

  const data = result.data;

  // Determine defaults based on flavor
  const apiKeyHeader =
    data.OPENWA_API_KEY_HEADER ??
    (data.OPENWA_FLAVOR === 'openwa-gateway' ? 'X-API-Key' : 'api_key');

  const sendTextPath =
    data.OPENWA_SEND_TEXT_PATH ??
    (data.OPENWA_FLAVOR === 'openwa-gateway'
      ? '/api/sessions/{sessionId}/messages/send-text'
      : '/sendText');

  return {
    ...data,
    apiKeyHeader,
    sendTextPath,
    catalogDatabaseId:
      data.DATABASE_ID || deriveDatabaseId(data.DB_HOST, data.DB_PORT, data.DB_NAME),
    catalogDatabaseUrl: data.CATALOG_DATABASE_URL || data.MEMORY_DATABASE_URL,
  };
}
