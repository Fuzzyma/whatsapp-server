import makeWASocket, {
  Browsers,
  DisconnectReason,
  makeCacheableSignalKeyStore,
  type WASocket
} from "baileys";
import { setTimeout as delay } from "node:timers/promises";
import pino from "pino";
import QRCode from "qrcode";
import qrcode from "qrcode-terminal";
import { loadConfig } from "../config.js";
import { runMigrations } from "../db/migrate.js";
import { createPool } from "../db/pool.js";
import { createPostgresAuthState } from "../whatsapp/auth-store.js";

const SESSION_LOCK_ID = 721_449_002;

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function statusCode(error: unknown): number | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "output" in error &&
    typeof error.output === "object" &&
    error.output !== null &&
    "statusCode" in error.output
  ) {
    return Number(error.output.statusCode);
  }
  return undefined;
}

const phone = argument("--phone");
const qrFile = argument("--qr-file");
if (phone && !/^\d{6,15}$/.test(phone)) {
  throw new Error("--phone must be an E.164 number containing digits only");
}

const config = loadConfig();
const logger = pino({ level: config.logLevel === "silent" ? "silent" : "warn" });
const pool = createPool(config.databaseUrl);
await runMigrations(pool);
const lockClient = await pool.connect();
const lock = await lockClient.query<{ locked: boolean }>(
  "SELECT pg_try_advisory_lock($1) AS locked",
  [SESSION_LOCK_ID]
);
if (!lock.rows[0]?.locked) {
  lockClient.release();
  await pool.end();
  throw new Error("Stop the API server before running the pairing command");
}

const auth = await createPostgresAuthState(pool, config.waAuthEncryptionKey);
if (auth.state.creds.registered) {
  process.stdout.write(
    "A WhatsApp account is already paired. No changes were made.\n"
  );
  await lockClient.query("SELECT pg_advisory_unlock($1)", [SESSION_LOCK_ID]);
  lockClient.release();
  await pool.end();
  process.exit(0);
}

let socket: WASocket | null = null;
let pairingCodeRequested = false;
let qrPrinted = "";
let finished = false;
let pendingCredsSave = Promise.resolve();

const paired = new Promise<void>((resolve, reject) => {
  const queueCredsSave = () => {
    pendingCredsSave = pendingCredsSave.then(() => auth.saveCreds());
    void pendingCredsSave.catch(reject);
  };

  const openSocket = () => {
    socket = makeWASocket({
      auth: {
        creds: auth.state.creds,
        keys: makeCacheableSignalKeyStore(auth.state.keys, logger)
      },
      logger,
      browser: Browsers.ubuntu("Chrome"),
      syncFullHistory: true,
      markOnlineOnConnect: false,
      getMessage: async () => undefined
    });
    const current = socket;
    current.ev.on("creds.update", () => {
      queueCredsSave();
    });
    current.ev.on("connection.update", (update) => {
      if (update.qr && !phone && update.qr !== qrPrinted) {
        qrPrinted = update.qr;
        if (qrFile) {
          void QRCode.toFile(qrFile, update.qr, {
            type: "png",
            width: 640,
            margin: 4,
            errorCorrectionLevel: "L"
          })
            .then(() =>
              process.stdout.write(`WhatsApp pairing QR written to ${qrFile}\n`)
            )
            .catch(reject);
        } else {
          qrcode.generate(update.qr, { small: true }, (code) => {
            process.stdout.write(
              `Scan this QR code from WhatsApp → Linked devices:\n${code}\n`
            );
          });
        }
      }
      if (
        phone &&
        !pairingCodeRequested &&
        (update.connection === "connecting" || Boolean(update.qr))
      ) {
        pairingCodeRequested = true;
        void current
          .requestPairingCode(phone)
          .then((code) =>
            process.stdout.write(`Enter this pairing code in WhatsApp: ${code}\n`)
          )
          .catch(reject);
      }
      if (update.connection === "open") {
        finished = true;
        resolve();
      } else if (update.connection === "close" && !finished) {
        const code = statusCode(update.lastDisconnect?.error);
        if (code === DisconnectReason.restartRequired) {
          current.end(new Error("Restart after pairing"));
          openSocket();
        } else if (code === DisconnectReason.loggedOut) {
          reject(new Error("WhatsApp rejected or logged out the pairing session"));
        } else {
          reject(update.lastDisconnect?.error ?? new Error("Pairing connection closed"));
        }
      }
    });
  };
  openSocket();
});

const timeout = setTimeout(() => {
  if (!finished) {
    socket?.end(new Error("Pairing timed out"));
    process.stderr.write("Pairing timed out after five minutes.\n");
    process.exitCode = 1;
  }
}, 5 * 60 * 1000);
timeout.unref();

try {
  await paired;
  // Baileys' QR pairing path can open successfully without setting this flag.
  // An open connection is the authoritative proof that registration completed.
  auth.state.creds.registered = true;
  pendingCredsSave = pendingCredsSave.then(() => auth.saveCreds());
  await pendingCredsSave;

  // Let Baileys finish its immediate post-login Signal/LID key transactions
  // before the command closes the database pool.
  await delay(3_000);
  await auth.saveCreds();
  process.stdout.write("WhatsApp pairing completed successfully.\n");
} finally {
  clearTimeout(timeout);
  (socket as WASocket | null)?.end(new Error("Pairing command complete"));
  await lockClient
    .query("SELECT pg_advisory_unlock($1)", [SESSION_LOCK_ID])
    .catch(() => {});
  lockClient.release();
  await pool.end();
}
