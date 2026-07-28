import { once } from "node:events";
import { SignJWT } from "jose";
import pino from "pino";
import WebSocket from "ws";
import type { AppConfig } from "../src/config.js";
import type { Repository } from "../src/db/repository.js";
import type { ApiEvent } from "../src/domain/types.js";
import { EventHub } from "../src/events/hub.js";
import { AppError } from "../src/lib/errors.js";
import { buildServer } from "../src/server.js";
import type { WhatsAppService } from "../src/whatsapp/types.js";

const secret = new Uint8Array(Buffer.alloc(32, 9));
const config: AppConfig = {
  nodeEnv: "test",
  databaseUrl: "postgres://unused",
  apiSharedSecret: secret,
  waAuthEncryptionKey: Buffer.alloc(32, 8),
  host: "127.0.0.1",
  port: 3000,
  logLevel: "silent",
  messageRetentionDays: 90,
  eventRetentionDays: 7,
  idempotencyRetentionDays: 0,
  maxMediaBytes: 25 * 1024 * 1024,
  rateLimitMax: 1_000,
  rateLimitWindow: "1 minute"
};

async function accessToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("whatsapp-api-client")
    .setAudience("whatsapp-api")
    .setSubject("trusted-client")
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + 30)
    .sign(secret);
}

function dependencies() {
  const repository = {
    ping: vi.fn().mockResolvedValue(true),
    listChats: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    searchRecipients: vi.fn().mockResolvedValue({ items: [] }),
    listMessages: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    searchMessages: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    getMessage: vi.fn().mockResolvedValue(null),
    listEvents: vi.fn().mockResolvedValue([]),
    getEventReplayState: vi.fn().mockResolvedValue({
      earliestSequence: null,
      latestSequence: 0,
      replayTruncated: false
    }),
    getIdempotency: vi.fn().mockResolvedValue(null),
    beginIdempotency: vi.fn().mockResolvedValue(true),
    completeIdempotency: vi.fn().mockResolvedValue(undefined),
    deleteIdempotency: vi.fn().mockResolvedValue(undefined)
  } as unknown as Repository;
  const whatsapp: WhatsAppService = {
    getStatus: () => ({
      state: "connected",
      paired: true,
      syncProgress: 100,
      syncComplete: true,
      lastError: null
    }),
    sendText: vi.fn().mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000010",
      whatsappId: "wa-sent-1",
      chatId: "15551234567@s.whatsapp.net",
      senderId: null,
      participantId: null,
      direction: "outgoing",
      type: "conversation",
      text: "hello",
      caption: null,
      replyToWhatsappId: null,
      sentAt: "2026-01-01T00:00:00.000Z",
      receivedAt: "2026-01-01T00:00:00.000Z",
      editedAt: null,
      deletedAt: null,
      deliveryStatus: null,
      hasMedia: false,
      media: null
    }),
    sendMedia: vi.fn().mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000011"
    }),
    downloadMedia: vi.fn()
  } as unknown as WhatsAppService;
  return {
    config,
    repository,
    whatsapp,
    eventHub: new EventHub(),
    logger: pino({ level: "silent" })
  };
}

describe("HTTP authentication", () => {
  it("leaves health checks public and protects API routes", async () => {
    const app = await buildServer(dependencies());
    expect((await app.inject({ url: "/health/live" })).statusCode).toBe(200);
    const unauthorized = await app.inject({ url: "/v1/status" });
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.json().error.code).toBe("AUTHENTICATION_REQUIRED");

    const authorized = await app.inject({
      url: "/v1/status",
      headers: { authorization: `Bearer ${await accessToken()}` }
    });
    expect(authorized.statusCode).toBe(200);
    expect(authorized.json().state).toBe("connected");
    await app.close();
  });

  it("also protects generated documentation", async () => {
    const app = await buildServer(dependencies());
    expect((await app.inject({ url: "/v1/docs" })).statusCode).toBe(401);
    const response = await app.inject({
      url: "/v1/docs",
      headers: { authorization: `Bearer ${await accessToken()}` }
    });
    expect([200, 302]).toContain(response.statusCode);
    const specification = await app.inject({
      url: "/v1/docs/json",
      headers: { authorization: `Bearer ${await accessToken()}` }
    });
    expect(specification.statusCode).toBe(200);
    expect(
      Object.values(
        specification.json().components.schemas as Record<
          string,
          { properties?: Record<string, unknown> }
        >
      ).some((schema) => Boolean(schema.properties?.whatsappId))
    ).toBe(true);
    expect(
      Object.values(
        specification.json().components.schemas as Record<
          string,
          { properties?: Record<string, unknown> }
        >
      ).some(
        (schema) =>
          Boolean(schema.properties?.sequence) && Boolean(schema.properties?.type)
      )
    ).toBe(true);
    expect(specification.json().paths["/v1/events"]).toBeDefined();
    await app.close();
  });

  it("preserves chat fields in serialized responses", async () => {
    const deps = dependencies();
    vi.mocked(deps.repository.listChats).mockResolvedValue({
      items: [
        {
          id: "15551234567@s.whatsapp.net",
          displayName: "Example",
          isGroup: false,
          unreadCount: 2,
          conversationTimestamp: "2026-01-01T00:00:00.000Z",
          contactName: "Example Contact"
        }
      ],
      nextCursor: null
    });
    const app = await buildServer(deps);
    const response = await app.inject({
      url: "/v1/chats?limit=1",
      headers: { authorization: `Bearer ${await accessToken()}` }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [
        {
          id: "15551234567@s.whatsapp.net",
          displayName: "Example",
          isGroup: false,
          unreadCount: 2,
          conversationTimestamp: "2026-01-01T00:00:00.000Z",
          contactName: "Example Contact"
        }
      ],
      nextCursor: null
    });
    await app.close();
  });

  it("searches recipients by contact or group name", async () => {
    const deps = dependencies();
    vi.mocked(deps.repository.searchRecipients).mockResolvedValue({
      items: [
        {
          id: "15551234567@s.whatsapp.net",
          displayName: "Example",
          notifyName: "Example",
          username: null,
          verifiedName: null,
          phoneNumber: "15551234567@s.whatsapp.net",
          lid: "123456789@lid",
          isGroup: false
        }
      ]
    });
    const app = await buildServer(deps);
    const response = await app.inject({
      url: "/v1/recipients?q=example",
      headers: { authorization: `Bearer ${await accessToken()}` }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().items[0]).toMatchObject({
      id: "15551234567@s.whatsapp.net",
      displayName: "Example",
      isGroup: false
    });
    expect(deps.repository.searchRecipients).toHaveBeenCalledWith("example", 20);
    await app.close();
  });

  it("rejects an empty recipient search after trimming", async () => {
    const deps = dependencies();
    const app = await buildServer(deps);
    const response = await app.inject({
      url: "/v1/recipients?q=%20%20",
      headers: { authorization: `Bearer ${await accessToken()}` }
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("INVALID_RECIPIENT_QUERY");
    expect(deps.repository.searchRecipients).not.toHaveBeenCalled();
    await app.close();
  });

  it("requires and replays send idempotency results", async () => {
    const deps = dependencies();
    const app = await buildServer(deps);
    const headers = {
      authorization: `Bearer ${await accessToken()}`,
      "content-type": "application/json"
    };
    const missing = await app.inject({
      method: "POST",
      url: "/v1/messages/text",
      headers,
      payload: { recipient: "15551234567", text: "hello" }
    });
    expect(missing.statusCode).toBe(400);

    const sent = await app.inject({
      method: "POST",
      url: "/v1/messages/text",
      headers: { ...headers, "idempotency-key": "request-123" },
      payload: { recipient: "15551234567", text: "hello" }
    });
    expect(sent.statusCode).toBe(201);
    expect(sent.json()).toMatchObject({
      id: "00000000-0000-4000-8000-000000000010",
      direction: "outgoing"
    });
    expect(deps.whatsapp.sendText).toHaveBeenCalledOnce();
    await app.close();
  });

  it("releases retry-safe send failures for the same idempotency key", async () => {
    const deps = dependencies();
    vi.mocked(deps.whatsapp.sendText).mockRejectedValueOnce(
      new AppError(503, "WHATSAPP_UNAVAILABLE", "WhatsApp is not connected")
    );
    const app = await buildServer(deps);
    const response = await app.inject({
      method: "POST",
      url: "/v1/messages/text",
      headers: {
        authorization: `Bearer ${await accessToken()}`,
        "content-type": "application/json",
        "idempotency-key": "retry-safe-123"
      },
      payload: { recipient: "15551234567", text: "hello" }
    });

    expect(response.statusCode).toBe(503);
    expect(response.json().error.details).toEqual({
      idempotencyKeyState: "released"
    });
    expect(deps.repository.deleteIdempotency).toHaveBeenCalledWith(
      "retry-safe-123"
    );
    expect(deps.repository.completeIdempotency).not.toHaveBeenCalled();
    await app.close();
  });

  it("retains uncertain send failures for later inspection", async () => {
    const deps = dependencies();
    vi.mocked(deps.whatsapp.sendText).mockRejectedValueOnce(
      new Error("connection reset after send")
    );
    const app = await buildServer(deps);
    const response = await app.inject({
      method: "POST",
      url: "/v1/messages/text",
      headers: {
        authorization: `Bearer ${await accessToken()}`,
        "content-type": "application/json",
        "idempotency-key": "uncertain-request-123"
      },
      payload: { recipient: "15551234567", text: "hello" }
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error.code).toBe("SEND_OUTCOME_UNKNOWN");
    expect(deps.repository.completeIdempotency).toHaveBeenCalledWith(
      "uncertain-request-123",
      502,
      expect.objectContaining({
        error: expect.objectContaining({ code: "SEND_OUTCOME_UNKNOWN" })
      }),
      "unknown"
    );
    await app.close();
  });

  it("reports retained idempotency outcomes", async () => {
    const deps = dependencies();
    vi.mocked(deps.repository.getIdempotency).mockResolvedValue({
      requestHash: "hash",
      state: "completed",
      statusCode: 201,
      response: { id: "message-1" },
      updatedAt: new Date("2026-01-01T00:00:00Z")
    });
    const app = await buildServer(deps);
    const response = await app.inject({
      url: "/v1/idempotency/request-123",
      headers: { authorization: `Bearer ${await accessToken()}` }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      key: "request-123",
      state: "completed",
      statusCode: 201,
      response: { id: "message-1" },
      updatedAt: "2026-01-01T00:00:00.000Z"
    });
    await app.close();
  });

  it("reports when retained event replay is truncated", async () => {
    const deps = dependencies();
    vi.mocked(deps.repository.getEventReplayState).mockResolvedValue({
      earliestSequence: 50,
      latestSequence: 75,
      replayTruncated: true
    });
    const app = await buildServer(deps);
    const response = await app.inject({
      url: "/v1/events?after_sequence=10",
      headers: { authorization: `Bearer ${await accessToken()}` }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      nextSequence: 10,
      earliestSequence: 50,
      latestSequence: 75,
      replayTruncated: true
    });
    await app.close();
  });
});

describe("WebSocket events", () => {
  it("authenticates the upgrade and streams live events", async () => {
    const deps = dependencies();
    const app = await buildServer(deps);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const token = await accessToken();
    const socket = new WebSocket(
      `${address.replace(/^http/, "ws")}/v1/events/ws?after_sequence=0`,
      { headers: { authorization: `Bearer ${token}` } }
    );
    const statusPromise = once(socket, "message");
    await once(socket, "open");
    const [statusBytes] = await statusPromise;
    expect(JSON.parse(statusBytes.toString())).toMatchObject({
      kind: "stream.status",
      replayTruncated: false
    });
    const event: ApiEvent = {
      sequence: 1,
      id: "event-1",
      type: "message.created",
      occurredAt: new Date().toISOString(),
      data: { id: "message-1" } as never
    };
    const messagePromise = once(socket, "message");
    deps.eventHub.publish(event);
    const [bytes] = await messagePromise;
    expect(JSON.parse(bytes.toString())).toMatchObject({
      sequence: 1,
      id: "event-1"
    });
    socket.close();
    await once(socket, "close");
    await app.close();
  });
});
