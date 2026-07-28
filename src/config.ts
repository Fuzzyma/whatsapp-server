import { z } from "zod";

const configSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().url().or(z.string().startsWith("postgres://")),
  API_SHARED_SECRET_B64: z.string().min(1),
  WA_AUTH_ENCRYPTION_KEY_B64: z.string().min(1),
  SERVER_HOST: z.string().default("127.0.0.1"),
  SERVER_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  MESSAGE_RETENTION_DAYS: z.coerce.number().int().min(0).default(90),
  EVENT_RETENTION_DAYS: z.coerce.number().int().min(1).default(7),
  IDEMPOTENCY_RETENTION_DAYS: z.coerce.number().int().min(0).default(0),
  MAX_MEDIA_BYTES: z.coerce.number().int().positive().default(25 * 1024 * 1024),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_WINDOW: z.string().default("1 minute")
});

export type AppConfig = {
  nodeEnv: "development" | "test" | "production";
  databaseUrl: string;
  apiSharedSecret: Uint8Array;
  waAuthEncryptionKey: Buffer;
  host: string;
  port: number;
  logLevel: string;
  messageRetentionDays: number;
  eventRetentionDays: number;
  idempotencyRetentionDays: number;
  maxMediaBytes: number;
  rateLimitMax: number;
  rateLimitWindow: string;
};

function decodeKey(name: string, value: string): Buffer {
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) {
    throw new Error(`${name} must decode to exactly 32 bytes`);
  }
  return key;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = configSchema.parse(env);
  const apiSecret = decodeKey("API_SHARED_SECRET_B64", parsed.API_SHARED_SECRET_B64);
  return {
    nodeEnv: parsed.NODE_ENV,
    databaseUrl: parsed.DATABASE_URL,
    apiSharedSecret: new Uint8Array(apiSecret),
    waAuthEncryptionKey: decodeKey(
      "WA_AUTH_ENCRYPTION_KEY_B64",
      parsed.WA_AUTH_ENCRYPTION_KEY_B64
    ),
    host: parsed.SERVER_HOST,
    port: parsed.SERVER_PORT,
    logLevel: parsed.LOG_LEVEL,
    messageRetentionDays: parsed.MESSAGE_RETENTION_DAYS,
    eventRetentionDays: parsed.EVENT_RETENTION_DAYS,
    idempotencyRetentionDays: parsed.IDEMPOTENCY_RETENTION_DAYS,
    maxMediaBytes: parsed.MAX_MEDIA_BYTES,
    rateLimitMax: parsed.RATE_LIMIT_MAX,
    rateLimitWindow: parsed.RATE_LIMIT_WINDOW
  };
}
