import pino from "pino";
import { loadConfig } from "./config.js";
import { runMigrations } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { Repository } from "./db/repository.js";
import { EventHub } from "./events/hub.js";
import { buildServer } from "./server.js";
import { WhatsAppManager } from "./whatsapp/manager.js";

const config = loadConfig();
const logger = pino({
  level: config.logLevel,
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      "*.key",
      "*.jid",
      "*.chatId",
      "*.senderId",
      "*.participantId",
      "*.text",
      "*.caption",
      "*.raw"
    ],
    censor: "[REDACTED]"
  }
});
const pool = createPool(config.databaseUrl);
await runMigrations(pool);

const repository = new Repository(pool);
const eventHub = new EventHub();
const whatsapp = new WhatsAppManager(pool, config, repository, eventHub, logger);
const app = await buildServer({ config, repository, whatsapp, eventHub, logger });

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "shutting down");
  clearInterval(cleanupTimer);
  await app.close().catch((error) =>
    logger.error({ err: error }, "failed to close HTTP server")
  );
  await whatsapp.stop().catch((error) =>
    logger.error({ err: error }, "failed to stop WhatsApp")
  );
  await pool.end();
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

const cleanup = () =>
  repository
    .cleanup(
      config.messageRetentionDays,
      config.eventRetentionDays,
      config.idempotencyRetentionDays
    )
    .catch((error) => logger.error({ err: error }, "retention cleanup failed"));
const cleanupTimer = setInterval(cleanup, 24 * 60 * 60 * 1000);
cleanupTimer.unref();
void cleanup();

await whatsapp.start();
await app.listen({ host: config.host, port: config.port });
logger.info({ host: config.host, port: config.port }, "server listening");
