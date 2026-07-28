# Authenticated WhatsApp API

A single-account WhatsApp bridge built with TypeScript, Fastify, PostgreSQL, and
[Baileys](https://baileys.wiki/). It stores synchronized message metadata and
text for search, streams durable message events, sends text/media, and fetches
media from WhatsApp only when requested.

Baileys implements the unofficial WhatsApp Web protocol, not the WhatsApp
Business API. WhatsApp can change that protocol or restrict linked accounts.
Use a dedicated account and do not use this service for unsolicited or bulk
messaging.

## Quick start

1. Copy `.env.example` to `.env`.
2. Generate two independent keys:

   ```sh
   openssl rand -base64 32
   openssl rand -base64 32
   ```

3. Put the first value in `API_SHARED_SECRET_B64` and the second in
   `WA_AUTH_ENCRYPTION_KEY_B64`.
4. Build the service, start PostgreSQL, then pair from a one-off admin
   container:

   ```sh
   docker compose build api
   docker compose up -d postgres
   docker compose run --rm api node dist/cli/migrate.js
   docker compose run --rm api node dist/cli/pair.js
   ```

   Append `--phone 15551234567` for a phone pairing code, or
   `--qr-file /path/to/qr.png` to write a scannable QR image. When pairing
   inside Docker, mount the QR file's parent directory into the one-off
   container. The API service must be stopped while pairing.

5. Start the service:

   ```sh
   docker compose up --build -d
   ```

The API binds to `127.0.0.1:3000` by default. Put an HTTPS reverse proxy in
front of it before exposing it to another network.

## Authentication

There is no token endpoint. A trusted client creates a short-lived HS256 JWT
using the decoded bytes from `API_SHARED_SECRET_B64`. Required claims:

- `iss`: `whatsapp-api-client`
- `aud`: `whatsapp-api`
- `sub`: `trusted-client`
- `iat`, `nbf`, `exp`: NumericDate values; `exp - iat` must be at most 30 seconds

The server allows five seconds of clock skew. Send the token as
`Authorization: Bearer <token>`. These are bearer tokens and may be replayed
during their short validity window, so TLS is mandatory outside localhost.

Example token generation:

```js
import { SignJWT } from "jose";

const secret = new Uint8Array(
  Buffer.from(process.env.API_SHARED_SECRET_B64, "base64")
);
const now = Math.floor(Date.now() / 1000);
const token = await new SignJWT({})
  .setProtectedHeader({ alg: "HS256" })
  .setIssuer("whatsapp-api-client")
  .setAudience("whatsapp-api")
  .setSubject("trusted-client")
  .setIssuedAt(now)
  .setNotBefore(now)
  .setExpirationTime(now + 30)
  .sign(secret);
```

## API

All `/v1` endpoints, including `/v1/docs`, require the bearer token.

- `GET /health/live`, `GET /health/ready`
- `GET /v1/status`
- `GET /v1/idempotency/:key`
- `GET /v1/chats?limit=50&cursor=...`
- `GET /v1/recipients?q=contact-name&limit=20`
- `GET /v1/messages?chat_id=...&limit=50&cursor=...`
- `GET /v1/messages/search?q=terms&sort=relevance`
- `GET /v1/messages/:id`
- `GET /v1/messages/:id/media`
- `POST /v1/messages/text`
- `POST /v1/messages/media`
- `GET /v1/events?after_sequence=0`
- `GET /v1/events/ws?after_sequence=0`

Text sends require JSON and an `Idempotency-Key` header:

```json
{
  "recipient": "15551234567",
  "text": "hello"
}
```

Completed and uncertain send outcomes are retained by idempotency key. Safe
pre-send failures release the key so the same request can be retried. If the
API returns `SEND_OUTCOME_UNKNOWN`, inspect `GET /v1/idempotency/:key` and do
not send again with a new key. `IDEMPOTENCY_RETENTION_DAYS=0` retains outcomes
indefinitely; set a positive value only if the resulting duplicate-send risk
after expiration is acceptable.

Media sends use `multipart/form-data` with `recipient`, optional `caption`, and
one file. Images, videos, audio, and documents are supported. The default
upload limit is 25 MiB.

WebSocket authentication is checked during the HTTP upgrade using the same
Authorization header. Send the last processed event sequence on reconnect;
the service replays retained events before switching to live delivery.
Delivery is at least once, so clients must deduplicate by event `id` or
`sequence`. Event recovery is limited to `EVENT_RETENTION_DAYS` (seven by
default). The WebSocket sends a `stream.status` control frame before events,
and finite event responses include `replayTruncated`; clients must surface a
true value because the requested history is no longer complete.

## Client CLI

The independent
[`Fuzzyma/whatsapp-cli`](https://github.com/Fuzzyma/whatsapp-cli) project signs
requests locally and supports status, chats, latest messages, search,
individual media downloads, sending, one-shot event pulls, and a long-running
notification stream:

```sh
git clone https://github.com/Fuzzyma/whatsapp-cli.git
cd whatsapp-cli
npm ci
npm run build
export WHATSAPP_API_URL=https://whatsapp-api.example.com
export API_SHARED_SECRET_B64='...'
node dist/index.js messages --limit 20
node dist/index.js watch
```

`watch` reconnects automatically and persists its last event sequence so the
server can replay missed notifications. See the client repository for the
complete command reference.

## Storage and operations

- WhatsApp credentials and Signal keys are encrypted per database row with
  AES-256-GCM. Losing or changing `WA_AUTH_ENCRYPTION_KEY_B64` makes the linked
  session unreadable.
- Message text and metadata default to 90-day retention. Set
  `MESSAGE_RETENTION_DAYS=0` to retain indefinitely.
- Media bytes are not stored. Old media may return `410 MEDIA_UNAVAILABLE` if
  WhatsApp can no longer supply it.
- Initial history is limited to what WhatsApp sends to the linked device.
- Only one API or pairing process can own the session; a PostgreSQL advisory
  lock enforces this.
- Chat deletions hide stored chats, while removal of the linked account from a
  group marks that group as unsendable. Recipient IDs are restricted to
  supported direct, LID, and group send targets.
- Back up PostgreSQL and use volume encryption appropriate for your host.

## Development

Node.js 24 and PostgreSQL 17 are the supported development versions.

```sh
npm ci
npm run check
npm test
npm run build
npm audit --omit=dev
```

Set `TEST_DATABASE_URL` to a dedicated PostgreSQL database to enable the
repository integration test. The GitHub Actions workflow runs it automatically.

## License

MIT. See [`LICENSE`](LICENSE).
