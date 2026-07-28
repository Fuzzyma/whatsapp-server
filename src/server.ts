import { timingSafeEqual } from "node:crypto";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import websocket from "@fastify/websocket";
import Fastify, {
  type FastifyReply,
  type FastifyRequest
} from "fastify";
import type pino from "pino";
import WebSocket from "ws";
import { extractBearerToken, verifyAccessToken } from "./auth/jwt.js";
import type { AppConfig } from "./config.js";
import { Repository } from "./db/repository.js";
import type { ApiEvent, ApiEventStreamStatus } from "./domain/types.js";
import { EventHub } from "./events/hub.js";
import { AppError } from "./lib/errors.js";
import { sha256 } from "./lib/crypto.js";
import type { WhatsAppService } from "./whatsapp/types.js";

interface Dependencies {
  config: AppConfig;
  repository: Repository;
  whatsapp: WhatsAppService;
  eventHub: EventHub;
  logger: pino.Logger;
}

const errorSchema = {
  type: "object",
  required: ["error"],
  properties: {
    error: {
      type: "object",
      required: ["code", "message", "request_id"],
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        request_id: { type: "string" },
        details: {}
      }
    }
  }
} as const;

const messageSchema = {
  $id: "ApiMessage",
  type: "object",
  required: [
    "id",
    "whatsappId",
    "chatId",
    "direction",
    "type",
    "sentAt",
    "receivedAt",
    "hasMedia"
  ],
  properties: {
    id: { type: "string", format: "uuid" },
    whatsappId: { type: "string" },
    chatId: { type: "string" },
    senderId: { type: ["string", "null"] },
    participantId: { type: ["string", "null"] },
    direction: { type: "string", enum: ["incoming", "outgoing"] },
    type: { type: "string" },
    text: { type: ["string", "null"] },
    caption: { type: ["string", "null"] },
    replyToWhatsappId: { type: ["string", "null"] },
    sentAt: { type: "string", format: "date-time" },
    receivedAt: { type: "string", format: "date-time" },
    editedAt: { type: ["string", "null"], format: "date-time" },
    deletedAt: { type: ["string", "null"], format: "date-time" },
    deliveryStatus: { type: ["string", "null"] },
    hasMedia: { type: "boolean" },
    media: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          properties: {
            mimeType: { type: ["string", "null"] },
            fileName: { type: ["string", "null"] },
            size: { type: ["integer", "null"] },
            downloadUrl: { type: "string" }
          }
        }
      ]
    }
  }
} as const;

const chatSchema = {
  $id: "ApiChat",
  type: "object",
  required: [
    "id",
    "displayName",
    "isGroup",
    "unreadCount",
    "conversationTimestamp",
    "contactName"
  ],
  properties: {
    id: { type: "string" },
    displayName: { type: ["string", "null"] },
    isGroup: { type: "boolean" },
    unreadCount: { type: "integer" },
    conversationTimestamp: {
      type: ["string", "null"],
      format: "date-time"
    },
    contactName: { type: ["string", "null"] }
  }
} as const;

const recipientSchema = {
  $id: "ApiRecipient",
  type: "object",
  required: [
    "id",
    "displayName",
    "notifyName",
    "username",
    "verifiedName",
    "phoneNumber",
    "lid",
    "isGroup"
  ],
  properties: {
    id: { type: "string" },
    displayName: { type: ["string", "null"] },
    notifyName: { type: ["string", "null"] },
    username: { type: ["string", "null"] },
    verifiedName: { type: ["string", "null"] },
    phoneNumber: { type: ["string", "null"] },
    lid: { type: ["string", "null"] },
    isGroup: { type: "boolean" }
  }
} as const;

const eventSchema = {
  $id: "ApiEvent",
  type: "object",
  required: ["sequence", "id", "type", "occurredAt", "data"],
  properties: {
    sequence: { type: "integer", minimum: 1 },
    id: { type: "string", format: "uuid" },
    type: {
      type: "string",
      enum: ["message.created", "message.updated", "message.deleted"]
    },
    occurredAt: { type: "string", format: "date-time" },
    data: {
      anyOf: [
        { $ref: "ApiMessage#" },
        {
          type: "object",
          required: ["id", "deletedAt"],
          properties: {
            id: { type: "string", format: "uuid" },
            deletedAt: { type: "string", format: "date-time" }
          }
        }
      ]
    }
  }
} as const;

const eventStreamStatusSchema = {
  $id: "ApiEventStreamStatus",
  type: "object",
  required: [
    "kind",
    "requestedAfterSequence",
    "earliestSequence",
    "latestSequence",
    "replayTruncated"
  ],
  properties: {
    kind: { type: "string", const: "stream.status" },
    requestedAfterSequence: { type: "integer", minimum: 0 },
    earliestSequence: { type: ["integer", "null"], minimum: 1 },
    latestSequence: { type: "integer", minimum: 0 },
    replayTruncated: { type: "boolean" }
  }
} as const;

function errorBody(
  requestId: string,
  code: string,
  message: string,
  details?: unknown
): {
  error: {
    code: string;
    message: string;
    request_id: string;
    details?: unknown;
  };
} {
  return {
    error: {
      code,
      message,
      request_id: requestId,
      ...(details === undefined ? {} : { details })
    }
  };
}

function parseLimit(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new AppError(400, "INVALID_LIMIT", `limit must be between 1 and ${max}`);
  }
  return parsed;
}

function parseOptionalDate(value: unknown, name: string): Date | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new AppError(400, "INVALID_DATE", `${name} must be an ISO-8601 date`);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError(400, "INVALID_DATE", `${name} must be an ISO-8601 date`);
  }
  return parsed;
}

function parseAfterSequence(value: unknown): number {
  if (value === undefined) return 0;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new AppError(
      400,
      "INVALID_SEQUENCE",
      "after_sequence must be a non-negative integer"
    );
  }
  return parsed;
}

function contentDisposition(fileName: string): string {
  const safe = fileName.replace(/[\r\n"\\]/g, "_");
  return `attachment; filename="${safe}"`;
}

async function authenticate(
  request: FastifyRequest,
  secret: Uint8Array
): Promise<void> {
  const token = extractBearerToken(request.headers.authorization);
  await verifyAccessToken(token, secret);
}

async function idempotent<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  repository: Repository,
  requestHash: string,
  operation: () => Promise<T>
): Promise<void> {
  const header = request.headers["idempotency-key"];
  if (typeof header !== "string" || header.length < 8 || header.length > 128) {
    throw new AppError(
      400,
      "IDEMPOTENCY_KEY_REQUIRED",
      "Idempotency-Key must contain 8 to 128 characters"
    );
  }
  const existing = await repository.getIdempotency(header);
  if (existing) {
    const storedHash = Buffer.from(existing.requestHash);
    const currentHash = Buffer.from(requestHash);
    const sameHash =
      storedHash.length === currentHash.length &&
      timingSafeEqual(storedHash, currentHash);
    if (!sameHash) {
      throw new AppError(
        409,
        "IDEMPOTENCY_CONFLICT",
        "This Idempotency-Key was used for a different request"
      );
    }
    if (existing.state === "pending") {
      const age = Date.now() - new Date(existing.updatedAt).getTime();
      if (age < 2 * 60 * 1000) {
        throw new AppError(
          409,
          "REQUEST_IN_PROGRESS",
          "A request with this Idempotency-Key is still in progress"
        );
      }
      const body = errorBody(
        request.id,
        "SEND_OUTCOME_UNKNOWN",
        "The previous send was interrupted and may have reached WhatsApp"
      );
      await repository.completeIdempotency(header, 409, body, "unknown");
      reply.code(409).send(body);
      return;
    }
    reply.code(existing.statusCode ?? 200).send(existing.response);
    return;
  }
  const acquired = await repository.beginIdempotency(header, requestHash);
  if (!acquired) {
    throw new AppError(
      409,
      "REQUEST_IN_PROGRESS",
      "A request with this Idempotency-Key is still in progress"
    );
  }
  try {
    const result = await operation();
    await repository.completeIdempotency(header, 201, result, "completed");
    reply.code(201).send(result);
  } catch (error) {
    if (
      error instanceof AppError &&
      (error.statusCode < 500 || error.code === "WHATSAPP_UNAVAILABLE")
    ) {
      await repository.deleteIdempotency(header);
      throw new AppError(error.statusCode, error.code, error.message, {
        idempotencyKeyState: "released",
        ...(error.details &&
        typeof error.details === "object" &&
        !Array.isArray(error.details)
          ? error.details
          : {})
      });
    }
    const appError = new AppError(
      502,
      "SEND_OUTCOME_UNKNOWN",
      "The send outcome is unknown; inspect this Idempotency-Key before retrying",
      error instanceof AppError ? { cause: error.code } : undefined
    );
    const body = errorBody(
      request.id,
      appError.code,
      appError.message,
      appError.details
    );
    await repository.completeIdempotency(
      header,
      appError.statusCode,
      body,
      "unknown"
    );
    reply.code(appError.statusCode).send(body);
  }
}

export async function buildServer(deps: Dependencies) {
  const app = Fastify({
    loggerInstance: deps.logger,
    trustProxy: false,
    bodyLimit: deps.config.maxMediaBytes + 1024 * 1024,
    requestIdHeader: "x-request-id"
  });

  await app.register(websocket);
  await app.register(multipart, {
    limits: {
      files: 1,
      fields: 4,
      fileSize: deps.config.maxMediaBytes
    }
  });
  await app.register(rateLimit, {
    global: true,
    max: deps.config.rateLimitMax,
    timeWindow: deps.config.rateLimitWindow
  });
  app.addHook("onRequest", async (request) => {
    if (request.url.startsWith("/v1/")) {
      await authenticate(request, deps.config.apiSharedSecret);
    }
  });
  app.addSchema(chatSchema);
  app.addSchema(recipientSchema);
  app.addSchema(messageSchema);
  app.addSchema(eventSchema);
  app.addSchema(eventStreamStatusSchema);
  await app.register(swagger, {
    openapi: {
      info: {
        title: "Authenticated WhatsApp API",
        version: "1.0.0",
        description:
          "Personal, single-account WhatsApp API backed by Baileys. History completeness depends on WhatsApp synchronization."
      },
      components: {
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" }
        }
      },
      security: [{ bearerAuth: [] }]
    }
  });
  await app.register(swaggerUi, {
    routePrefix: "/v1/docs",
    uiConfig: { persistAuthorization: true }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      void reply
        .code(error.statusCode)
        .send(errorBody(request.id, error.code, error.message, error.details));
      return;
    }
    const candidate = error as {
      statusCode?: number;
      validation?: unknown;
      code?: string;
      message?: string;
    };
    if (candidate.validation) {
      void reply
        .code(400)
        .send(
          errorBody(
            request.id,
            "VALIDATION_ERROR",
            "Request validation failed",
            candidate.validation
          )
        );
      return;
    }
    request.log.error({ err: error }, "request failed");
    void reply
      .code(candidate.statusCode && candidate.statusCode < 500 ? candidate.statusCode : 500)
      .send(
        errorBody(
          request.id,
          candidate.statusCode === 413 ? "PAYLOAD_TOO_LARGE" : "INTERNAL_ERROR",
          candidate.statusCode === 413
            ? "Payload exceeds the configured limit"
            : "An internal error occurred"
        )
      );
  });

  app.get(
    "/health/live",
    {
      schema: {
        security: [],
        response: { 200: { type: "object", properties: { status: { type: "string" } } } }
      }
    },
    async () => ({ status: "ok" })
  );

  app.get(
    "/health/ready",
    {
      schema: {
        security: [],
        response: {
          200: { type: "object", properties: { status: { type: "string" } } },
          503: errorSchema
        }
      }
    },
    async (request, reply) => {
      if (await deps.repository.ping()) return { status: "ready" };
      return reply
        .code(503)
        .send(errorBody(request.id, "DATABASE_UNAVAILABLE", "Database is unavailable"));
    }
  );

  app.get(
    "/v1/status",
    {
      schema: {
        response: {
          200: {
            type: "object",
            required: [
              "state",
              "paired",
              "syncProgress",
              "syncComplete",
              "lastError"
            ],
            properties: {
              state: {
                type: "string",
                enum: [
                  "unpaired",
                  "connecting",
                  "connected",
                  "disconnected",
                  "logged_out"
                ]
              },
              paired: { type: "boolean" },
              syncProgress: { type: ["number", "null"] },
              syncComplete: { type: "boolean" },
              lastError: { type: ["string", "null"] }
            }
          }
        }
      }
    },
    async () => deps.whatsapp.getStatus()
  );

  app.get(
    "/v1/idempotency/:key",
    {
      schema: {
        params: {
          type: "object",
          required: ["key"],
          properties: {
            key: { type: "string", minLength: 8, maxLength: 128 }
          }
        },
        response: {
          200: {
            type: "object",
            required: ["key", "state", "statusCode", "response", "updatedAt"],
            properties: {
              key: { type: "string" },
              state: {
                type: "string",
                enum: ["pending", "completed", "unknown"]
              },
              statusCode: { type: ["integer", "null"] },
              response: {},
              updatedAt: { type: "string", format: "date-time" }
            }
          },
          404: errorSchema
        }
      }
    },
    async (request) => {
      const { key } = request.params as { key: string };
      const record = await deps.repository.getIdempotency(key);
      if (!record) {
        throw new AppError(
          404,
          "IDEMPOTENCY_KEY_NOT_FOUND",
          "No retained send exists for this Idempotency-Key"
        );
      }
      const stalePending =
        record.state === "pending" &&
        Date.now() - new Date(record.updatedAt).getTime() >= 2 * 60 * 1000;
      return {
        key,
        state: stalePending ? "unknown" : record.state,
        statusCode: record.statusCode,
        response: record.response,
        updatedAt: new Date(record.updatedAt).toISOString()
      };
    }
  );

  app.get(
    "/v1/chats",
    {
      schema: {
        querystring: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
            cursor: { type: "string" }
          }
        },
        response: {
          200: {
            type: "object",
            required: ["items", "nextCursor"],
            properties: {
              items: { type: "array", items: { $ref: "ApiChat#" } },
              nextCursor: { type: ["string", "null"] }
            }
          }
        }
      }
    },
    async (request) => {
      const query = request.query as { limit?: string; cursor?: string };
      return deps.repository.listChats(
        parseLimit(query.limit, 50, 100),
        query.cursor
      );
    }
  );

  app.get(
    "/v1/recipients",
    {
      schema: {
        description:
          "Search contacts and groups by saved, notify, username, or verified name",
        querystring: {
          type: "object",
          required: ["q"],
          properties: {
            q: { type: "string", minLength: 1, maxLength: 128 },
            limit: { type: "integer", minimum: 1, maximum: 100, default: 20 }
          }
        },
        response: {
          200: {
            type: "object",
            required: ["items"],
            properties: {
              items: { type: "array", items: { $ref: "ApiRecipient#" } }
            }
          }
        }
      }
    },
    async (request) => {
      const query = request.query as { q: string; limit?: string };
      const recipientQuery = query.q.trim();
      if (!recipientQuery) {
        throw new AppError(
          400,
          "INVALID_RECIPIENT_QUERY",
          "q must contain at least one non-whitespace character"
        );
      }
      return deps.repository.searchRecipients(
        recipientQuery,
        parseLimit(query.limit, 20, 100)
      );
    }
  );

  app.get("/v1/messages", {
    schema: {
      description: "List latest messages globally or within one chat",
      response: {
        200: {
          type: "object",
          required: ["items", "nextCursor"],
          properties: {
            items: { type: "array", items: { $ref: "ApiMessage#" } },
            nextCursor: { type: ["string", "null"] }
          }
        }
      }
    }
  }, async (request) => {
    const query = request.query as Record<string, string | undefined>;
    const from = parseOptionalDate(query.from, "from");
    const to = parseOptionalDate(query.to, "to");
    const direction =
      query.direction === "incoming" || query.direction === "outgoing"
        ? query.direction
        : undefined;
    if (query.direction && !direction) {
      throw new AppError(
        400,
        "INVALID_DIRECTION",
        "direction must be incoming or outgoing"
      );
    }
    return deps.repository.listMessages({
      limit: parseLimit(query.limit, 50, 100),
      ...(query.chat_id ? { chatId: query.chat_id } : {}),
      ...(query.sender_id ? { senderId: query.sender_id } : {}),
      ...(direction ? { direction } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      includeDeleted: query.include_deleted === "true"
    });
  });

  app.get("/v1/messages/search", {
    schema: {
      description: "Search synchronized text and captions",
      response: {
        200: {
          type: "object",
          required: ["items", "nextCursor"],
          properties: {
            items: { type: "array", items: { $ref: "ApiMessage#" } },
            nextCursor: { type: ["string", "null"] }
          }
        }
      }
    }
  }, async (request) => {
    const query = request.query as Record<string, string | undefined>;
    const from = parseOptionalDate(query.from, "from");
    const to = parseOptionalDate(query.to, "to");
    if (!query.q?.trim()) {
      throw new AppError(400, "SEARCH_QUERY_REQUIRED", "q must not be empty");
    }
    const sort = query.sort ?? "relevance";
    if (sort !== "relevance" && sort !== "newest") {
      throw new AppError(400, "INVALID_SORT", "sort must be relevance or newest");
    }
    const direction =
      query.direction === "incoming" || query.direction === "outgoing"
        ? query.direction
        : undefined;
    if (query.direction && !direction) {
      throw new AppError(
        400,
        "INVALID_DIRECTION",
        "direction must be incoming or outgoing"
      );
    }
    return deps.repository.searchMessages({
      query: query.q,
      sort,
      limit: parseLimit(query.limit, 50, 100),
      ...(query.chat_id ? { chatId: query.chat_id } : {}),
      ...(query.sender_id ? { senderId: query.sender_id } : {}),
      ...(direction ? { direction } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      includeDeleted: query.include_deleted === "true"
    });
  });

  app.get("/v1/messages/:id", {
    schema: {
      params: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string", format: "uuid" } }
      },
      response: { 200: { $ref: "ApiMessage#" }, 404: errorSchema }
    }
  }, async (request) => {
    const { id } = request.params as { id: string };
    const message = await deps.repository.getMessage(id);
    if (!message) throw new AppError(404, "MESSAGE_NOT_FOUND", "Message was not found");
    return message;
  });

  app.get("/v1/messages/:id/media", async (request, reply) => {
    const { id } = request.params as { id: string };
    const media = await deps.whatsapp.downloadMedia(id);
    reply.type(media.mimetype);
    if (media.fileName) {
      reply.header("content-disposition", contentDisposition(media.fileName));
    }
    if (media.size != null) reply.header("content-length", String(media.size));
    return reply.send(media.stream);
  });

  app.post(
    "/v1/messages/text",
    {
      config: {
        rateLimit: { max: 10, timeWindow: deps.config.rateLimitWindow }
      },
      schema: {
        headers: {
          type: "object",
          required: ["idempotency-key"],
          properties: { "idempotency-key": { type: "string", minLength: 8, maxLength: 128 } }
        },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["recipient", "text"],
          properties: {
            recipient: { type: "string", minLength: 1, maxLength: 128 },
            text: { type: "string", minLength: 1, maxLength: 65536 }
          }
        },
        response: { 201: { $ref: "ApiMessage#" } }
      }
    },
    async (request, reply) => {
      const body = request.body as { recipient: string; text: string };
      await idempotent(
        request,
        reply,
        deps.repository,
        sha256(JSON.stringify(body)),
        () => deps.whatsapp.sendText(body.recipient, body.text)
      );
    }
  );

  app.post(
    "/v1/messages/media",
    {
      config: {
        rateLimit: { max: 10, timeWindow: deps.config.rateLimitWindow }
      },
      schema: {
        description:
          "Send one multipart image, video, audio, or document with recipient and optional caption",
        consumes: ["multipart/form-data"],
        response: { 201: { $ref: "ApiMessage#" } }
      }
    },
    async (request, reply) => {
      let file:
        | { bytes: Buffer; mimetype: string; fileName: string }
        | undefined;
      const fields: Record<string, string> = {};
      for await (const part of request.parts()) {
        if (part.type === "file") {
          if (file) {
            part.file.resume();
            throw new AppError(400, "TOO_MANY_FILES", "Exactly one file is supported");
          }
          file = {
            bytes: await part.toBuffer(),
            mimetype: part.mimetype || "application/octet-stream",
            fileName: part.filename || "attachment"
          };
        } else {
          fields[part.fieldname] = String(part.value);
        }
      }
      if (!file) throw new AppError(400, "FILE_REQUIRED", "A media file is required");
      if (!fields.recipient) {
        throw new AppError(400, "RECIPIENT_REQUIRED", "recipient is required");
      }
      const requestHash = sha256(
        [
          fields.recipient,
          fields.caption ?? "",
          file.mimetype,
          file.fileName,
          sha256(file.bytes)
        ].join("\0")
      );
      await idempotent(request, reply, deps.repository, requestHash, () =>
        deps.whatsapp.sendMedia({
          recipient: fields.recipient!,
          bytes: file!.bytes,
          mimetype: file!.mimetype,
          fileName: file!.fileName,
          ...(fields.caption ? { caption: fields.caption } : {})
        })
      );
    }
  );

  app.get("/v1/events", {
    schema: {
      response: {
        200: {
          type: "object",
          required: [
            "items",
            "nextSequence",
            "earliestSequence",
            "latestSequence",
            "replayTruncated"
          ],
          properties: {
            items: { type: "array", items: { $ref: "ApiEvent#" } },
            nextSequence: { type: "integer", minimum: 0 },
            earliestSequence: { type: ["integer", "null"], minimum: 1 },
            latestSequence: { type: "integer", minimum: 0 },
            replayTruncated: { type: "boolean" }
          }
        }
      }
    }
  }, async (request) => {
    const query = request.query as {
      after_sequence?: string;
      limit?: string;
    };
    const afterSequence = parseAfterSequence(query.after_sequence);
    const events = await deps.repository.listEvents(
      afterSequence,
      parseLimit(query.limit, 100, 500)
    );
    const replay = await deps.repository.getEventReplayState(afterSequence);
    return {
      items: events,
      nextSequence: events.at(-1)?.sequence ?? afterSequence,
      ...replay
    };
  });

  app.get(
    "/v1/events/ws",
    {
      websocket: true,
      schema: {
        description:
          "Authenticated WebSocket. Replays events after after_sequence, then streams live ApiEvent envelopes.",
        querystring: {
          type: "object",
          properties: {
            after_sequence: { type: "integer", minimum: 0, default: 0 }
          }
        }
      }
    },
    (socket, request) => {
      const query = request.query as { after_sequence?: string };
      let after: number;
      try {
        after = parseAfterSequence(query.after_sequence);
      } catch {
        socket.close(1008, "Invalid after_sequence");
        return;
      }
      const requestedAfter = after;

      let alive = true;
      let replaying = true;
      const buffered: ApiEvent[] = [];
      let liveQueue = Promise.resolve();
      let queuedLive = 0;
      const sendFrame = (value: ApiEvent | ApiEventStreamStatus) =>
        new Promise<void>((resolve, reject) => {
          if (socket.readyState !== WebSocket.OPEN) {
            reject(new Error("WebSocket is not open"));
            return;
          }
          socket.send(JSON.stringify(value), (error) => {
            if (error) reject(error);
            else resolve();
          });
        });
      const enqueueLive = (event: ApiEvent) => {
        if (queuedLive >= 1_000) {
          socket.close(1013, "Event consumer is too slow");
          return;
        }
        queuedLive += 1;
        liveQueue = liveQueue
          .then(() => sendFrame(event))
          .catch((error) => {
            request.log.warn({ err: error }, "WebSocket live send failed");
            socket.close(1011, "Event delivery failed");
          })
          .finally(() => {
            queuedLive -= 1;
          });
      };
      const unsubscribe = deps.eventHub.subscribe((event) => {
        if (event.sequence <= after) return;
        if (replaying) {
          if (buffered.length >= 1_000) {
            socket.close(1013, "Event replay buffer exceeded");
            return;
          }
          buffered.push(event);
        } else {
          enqueueLive(event);
          after = event.sequence;
        }
      });
      socket.on("pong", () => {
        alive = true;
      });
      const heartbeat = setInterval(() => {
        if (!alive) {
          socket.terminate();
          return;
        }
        alive = false;
        socket.ping();
      }, 30_000);
      heartbeat.unref();

      socket.once("close", () => {
        clearInterval(heartbeat);
        unsubscribe();
      });

      void (async () => {
        const replay = await deps.repository.getEventReplayState(requestedAfter);
        await sendFrame({
          kind: "stream.status",
          requestedAfterSequence: requestedAfter,
          ...replay
        });
        for (;;) {
          const events = await deps.repository.listEvents(after, 500);
          for (const event of events) {
            await sendFrame(event);
            after = event.sequence;
          }
          if (events.length < 500) break;
        }
        const finalReplay =
          await deps.repository.getEventReplayState(requestedAfter);
        if (finalReplay.replayTruncated && !replay.replayTruncated) {
          await sendFrame({
            kind: "stream.status",
            requestedAfterSequence: requestedAfter,
            ...finalReplay
          });
        }
        for (;;) {
          const pending = buffered
            .splice(0)
            .filter((event) => event.sequence > after)
            .sort((a, b) => a.sequence - b.sequence);
          if (pending.length === 0) {
            replaying = false;
            break;
          }
          for (const event of pending) {
            await sendFrame(event);
            after = event.sequence;
          }
        }
      })().catch((error) => {
        request.log.error({ err: error }, "WebSocket replay failed");
        socket.close(1011, "Event replay failed");
      });
    }
  );

  return app;
}
