import type { Readable } from "node:stream";
import makeWASocket, {
  areJidsSameUser,
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  type AnyMessageContent,
  type Chat,
  type Contact,
  type LIDMapping,
  type WASocket,
  type WAMessage
} from "baileys";
import type pg from "pg";
import type pino from "pino";
import type { AppConfig } from "../config.js";
import {
  classifyMedia,
  deserializeMessage,
  normalizeRecipient,
  normalizeWAMessage
} from "../domain/messages.js";
import type { ApiMessage } from "../domain/types.js";
import { Repository } from "../db/repository.js";
import { EventHub } from "../events/hub.js";
import { AppError } from "../lib/errors.js";
import { SerialTaskQueue } from "../lib/serial-queue.js";
import { createPostgresAuthState } from "./auth-store.js";
import type {
  SendMediaInput,
  WhatsAppService,
  WhatsAppStatus
} from "./types.js";

const SESSION_LOCK_ID = 721_449_002;

function disconnectStatusCode(error: unknown): number | undefined {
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

export class WhatsAppManager implements WhatsAppService {
  private socket: WASocket | null = null;
  private readonly baileysLogger: pino.Logger;
  private lockClient: pg.PoolClient | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private stopped = false;
  private readonly credentialSaveQueue = new SerialTaskQueue();
  private readonly eventQueue = new SerialTaskQueue();
  private ownAddresses: string[] = [];
  private status: WhatsAppStatus = {
    state: "disconnected",
    paired: false,
    syncProgress: null,
    syncComplete: false,
    lastError: null
  };

  constructor(
    private readonly pool: pg.Pool,
    private readonly config: AppConfig,
    private readonly repository: Repository,
    private readonly eventHub: EventHub,
    private readonly logger: pino.Logger
  ) {
    // Baileys logs raw protocol nodes and history descriptors at info level.
    // Keep those out of application logs; this manager emits sanitized state
    // and failure logs around the integration instead.
    this.baileysLogger = logger.child(
      { component: "baileys" },
      { level: "silent" }
    );
  }

  getStatus(): WhatsAppStatus {
    return { ...this.status };
  }

  async start(): Promise<void> {
    const client = await this.pool.connect();
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS locked",
      [SESSION_LOCK_ID]
    );
    if (!lock.rows[0]?.locked) {
      client.release();
      throw new Error("Another process owns the WhatsApp session lock");
    }
    this.lockClient = client;
    this.stopped = false;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.socket) {
      this.socket.end(new Error("Server shutting down"));
      this.socket = null;
    }
    await this.eventQueue.idle();
    await this.credentialSaveQueue.idle();
    if (this.lockClient) {
      await this.lockClient
        .query("SELECT pg_advisory_unlock($1)", [SESSION_LOCK_ID])
        .catch(() => {});
      this.lockClient.release();
      this.lockClient = null;
    }
  }

  async sendText(recipient: string, text: string): Promise<ApiMessage> {
    if (!text.trim()) {
      throw new AppError(400, "INVALID_MESSAGE", "Text must not be empty");
    }
    const message = await this.send(normalizeRecipient(recipient), { text });
    return this.persistSent(message);
  }

  async sendMedia(input: SendMediaInput): Promise<ApiMessage> {
    const recipient = normalizeRecipient(input.recipient);
    const kind = classifyMedia(input.mimetype);
    let content: AnyMessageContent;
    if (kind === "image") {
      content = {
        image: input.bytes,
        mimetype: input.mimetype,
        ...(input.caption ? { caption: input.caption } : {})
      };
    } else if (kind === "video") {
      content = {
        video: input.bytes,
        mimetype: input.mimetype,
        ...(input.caption ? { caption: input.caption } : {})
      };
    } else if (kind === "audio") {
      content = {
        audio: input.bytes,
        mimetype: input.mimetype
      };
    } else {
      content = {
        document: input.bytes,
        mimetype: input.mimetype,
        fileName: input.fileName,
        ...(input.caption ? { caption: input.caption } : {})
      };
    }
    const message = await this.send(recipient, content);
    return this.persistSent(message);
  }

  async downloadMedia(messageId: string): Promise<{
    stream: Readable;
    mimetype: string;
    fileName: string | null;
    size: number | null;
  }> {
    const record = await this.repository.getMessage(messageId, true);
    if (!record) throw new AppError(404, "MESSAGE_NOT_FOUND", "Message was not found");
    if (!record.hasMedia || !record.raw) {
      throw new AppError(404, "MESSAGE_HAS_NO_MEDIA", "Message has no downloadable media");
    }
    const socket = this.requireConnected();
    const raw = deserializeMessage(record.raw);
    try {
      const stream = await downloadMediaMessage(
        raw,
        "stream",
        {},
        {
          logger: this.baileysLogger,
          reuploadRequest: socket.updateMediaMessage
        }
      );
      return {
        stream,
        mimetype: record.media?.mimeType ?? "application/octet-stream",
        fileName: record.media?.fileName ?? null,
        size: record.media?.size ?? null
      };
    } catch (error) {
      this.logger.warn({ err: error, messageId }, "media download unavailable");
      throw new AppError(
        410,
        "MEDIA_UNAVAILABLE",
        "WhatsApp could not provide this media anymore"
      );
    }
  }

  private async connect(): Promise<void> {
    const auth = await createPostgresAuthState(
      this.pool,
      this.config.waAuthEncryptionKey
    );
    this.ownAddresses = [
      auth.state.creds.me?.id,
      auth.state.creds.me?.lid,
      auth.state.creds.me?.phoneNumber
    ].filter((value): value is string => typeof value === "string");
    this.status.paired = auth.state.creds.registered;
    if (!auth.state.creds.registered) {
      this.status.state = "unpaired";
      this.status.lastError = null;
      return;
    }

    this.status.state = "connecting";
    this.status.lastError = null;
    const keys = makeCacheableSignalKeyStore(
      auth.state.keys,
      this.baileysLogger
    );
    const socket = makeWASocket({
      auth: { creds: auth.state.creds, keys },
      logger: this.baileysLogger,
      browser: Browsers.ubuntu("Chrome"),
      syncFullHistory: true,
      markOnlineOnConnect: false,
      shouldSyncHistoryMessage: () => true,
      getMessage: async (key) => {
        if (!key.remoteJid || !key.id) return undefined;
        const raw = await this.repository.getRawByWhatsAppKey(key.remoteJid, key.id);
        return raw ? deserializeMessage(raw).message ?? undefined : undefined;
      }
    });
    this.socket = socket;
    this.bindSocket(socket, auth.saveCreds);
  }

  private bindSocket(socket: WASocket, saveCreds: () => Promise<void>): void {
    socket.ev.on("creds.update", () => {
      const me = socket.authState.creds.me;
      this.ownAddresses = [me?.id, me?.lid, me?.phoneNumber].filter(
        (value): value is string => typeof value === "string"
      );
      void this.credentialSaveQueue.enqueue(saveCreds).catch((error) => {
        this.logger.error(
          { err: error },
          "failed to persist WhatsApp credentials"
        );
      });
    });

    socket.ev.on("connection.update", (update) => {
      if (update.connection === "open") {
        this.reconnectAttempts = 0;
        this.status.state = "connected";
        this.status.paired = true;
        this.status.lastError = null;
      } else if (update.connection === "connecting") {
        this.status.state = "connecting";
      } else if (update.connection === "close") {
        const code = disconnectStatusCode(update.lastDisconnect?.error);
        this.socket = null;
        if (code === DisconnectReason.loggedOut) {
          this.status.state = "logged_out";
          this.status.paired = false;
          this.status.lastError = "WhatsApp logged this device out; pairing is required";
          return;
        }
        this.status.state = "disconnected";
        this.status.lastError = update.lastDisconnect?.error?.message ?? "Disconnected";
        this.scheduleReconnect(code === DisconnectReason.restartRequired ? 0 : undefined);
      }
    });

    socket.ev.on("messaging-history.set", (history) => {
      this.status.syncProgress = history.progress ?? this.status.syncProgress;
      this.enqueueEvent("failed to ingest WhatsApp history", () =>
        this.ingestHistory(history)
      );
    });

    socket.ev.on("messaging-history.status", (history) => {
      if (history.status === "complete") {
        this.status.syncComplete = true;
        this.status.syncProgress = 100;
      }
    });

    socket.ev.on("chats.upsert", (chats) => {
      this.enqueueEvent("failed to store chats", async () => {
        for (const chat of chats) await this.repository.upsertChat(chat);
      });
    });

    socket.ev.on("chats.update", (chats) => {
      this.enqueueEvent("failed to update chats", async () => {
        for (const chat of chats) await this.repository.upsertChat(chat);
      });
    });

    socket.ev.on("chats.delete", (chatIds) => {
      this.enqueueEvent("failed to deactivate chats", () =>
        this.repository.deactivateChats(chatIds)
      );
    });

    socket.ev.on("contacts.upsert", (contacts) => {
      this.enqueueEvent("failed to store contacts", async () => {
        for (const contact of contacts) {
          await this.repository.upsertContact(contact);
        }
      });
    });

    socket.ev.on("contacts.update", (contacts) => {
      this.enqueueEvent("failed to update contacts", async () => {
        for (const contact of contacts) {
          await this.repository.upsertContact(contact);
        }
      });
    });

    socket.ev.on("lid-mapping.update", (mapping) => {
      this.enqueueEvent("failed to store LID mapping", () =>
        this.repository.upsertLidMapping(mapping)
      );
    });

    socket.ev.on("groups.upsert", (groups) => {
      this.enqueueEvent("failed to store groups", async () => {
        for (const group of groups) {
          await this.repository.upsertChat(group, false);
          if (group.participants.length > 0) {
            await this.repository.setChatsSendable(
              [group.id],
              group.participants.some((participant) =>
                this.isOwnContact(participant)
              )
            );
          }
        }
      });
    });

    socket.ev.on("groups.update", (groups) => {
      this.enqueueEvent("failed to update groups", async () => {
        for (const group of groups) {
          await this.repository.upsertChat(group, false);
          if (group.id && group.participants && group.participants.length > 0) {
            await this.repository.setChatsSendable(
              [group.id],
              group.participants.some((participant) =>
                this.isOwnContact(participant)
              )
            );
          }
        }
      });
    });

    socket.ev.on("group-participants.update", (update) => {
      if (update.action !== "add" && update.action !== "remove") return;
      if (!update.participants.some((participant) => this.isOwnContact(participant))) {
        return;
      }
      this.enqueueEvent("failed to update group sendability", () =>
        this.repository.setChatsSendable(
          [update.id],
          update.action === "add"
        )
      );
    });

    socket.ev.on("messages.upsert", ({ messages, type }) => {
      this.enqueueEvent("failed to store message batch", () =>
        this.ingestMessages(messages, type === "notify")
      );
    });

    socket.ev.on("messages.update", (updates) => {
      this.enqueueEvent("failed to apply message updates", async () => {
        for (const item of updates) {
          if (!item.key.remoteJid || !item.key.id) continue;
          let editedMessage;
          if (item.update.message) {
            editedMessage = normalizeWAMessage({
              ...item.update,
              key: item.key,
              message: normalizeMessageContent(item.update.message)
            } as WAMessage);
          }
          const event = await this.repository.updateMessage(
            item.key.remoteJid,
            item.key.id,
            {
              ...(item.update.status != null
                ? { status: String(item.update.status) }
                : {}),
              ...(editedMessage ? { editedMessage } : {})
            }
          );
          if (event) this.eventHub.publish(event);
        }
      });
    });

    socket.ev.on("messages.delete", (deletion) => {
      this.enqueueEvent("failed to apply message deletions", async () => {
        if ("all" in deletion) {
          const events = await this.repository.tombstoneChat(deletion.jid);
          for (const event of events) this.eventHub.publish(event);
          return;
        }
        for (const key of deletion.keys) {
          if (!key.remoteJid || !key.id) continue;
          const event = await this.repository.tombstoneMessage(
            key.remoteJid,
            key.id
          );
          if (event) this.eventHub.publish(event);
        }
      });
    });
  }

  private enqueueEvent(message: string, operation: () => Promise<void>): void {
    void this.eventQueue.enqueue(operation).catch((error) => {
      this.logger.error({ err: error }, message);
    });
  }

  private isOwnContact(contact: Partial<Contact>): boolean {
    const addresses = [contact.id, contact.lid, contact.phoneNumber].filter(
      (value): value is string => typeof value === "string"
    );
    return addresses.some((address) =>
      this.ownAddresses.some((ownAddress) =>
        areJidsSameUser(address, ownAddress)
      )
    );
  }

  private async ingestHistory(history: {
    chats: Chat[];
    contacts: Contact[];
    messages: WAMessage[];
    lidPnMappings?: LIDMapping[];
    progress?: number | null | undefined;
    isLatest?: boolean | undefined;
  }): Promise<void> {
    for (const chat of history.chats) await this.repository.upsertChat(chat);
    for (const contact of history.contacts) await this.repository.upsertContact(contact);
    for (const mapping of history.lidPnMappings ?? []) {
      await this.repository.upsertLidMapping(mapping);
    }
    await this.ingestMessages(history.messages, false);
    if (history.isLatest || history.progress === 100) {
      this.status.syncComplete = true;
      this.status.syncProgress = 100;
    }
  }

  private async ingestMessages(messages: WAMessage[], live: boolean): Promise<void> {
    for (const raw of messages) {
      if (!raw.message) continue;
      try {
        const normalized = normalizeWAMessage(raw);
        const result = await this.repository.storeMessage(
          normalized,
          live ? "message.created" : undefined
        );
        if (result.event) this.eventHub.publish(result.event);
      } catch (error) {
        this.logger.warn({ err: error }, "ignored malformed WhatsApp message");
      }
    }
  }

  private scheduleReconnect(delayOverride?: number): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay =
      delayOverride ??
      Math.min(60_000, 1_000 * 2 ** Math.min(this.reconnectAttempts++, 6));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect().catch((error) => {
        this.status.lastError =
          error instanceof Error ? error.message : "Reconnect failed";
        this.logger.error({ err: error }, "WhatsApp reconnect failed");
        this.scheduleReconnect();
      });
    }, delay);
    this.reconnectTimer.unref();
  }

  private requireConnected(): WASocket {
    if (!this.socket || this.status.state !== "connected") {
      throw new AppError(
        503,
        "WHATSAPP_UNAVAILABLE",
        "WhatsApp is not connected"
      );
    }
    return this.socket;
  }

  private async send(recipient: string, content: AnyMessageContent): Promise<WAMessage> {
    const message = await this.requireConnected().sendMessage(recipient, content);
    if (!message) {
      throw new AppError(
        502,
        "WHATSAPP_SEND_FAILED",
        "WhatsApp did not acknowledge the send request"
      );
    }
    return message;
  }

  private async persistSent(message: WAMessage): Promise<ApiMessage> {
    const result = await this.repository.storeMessage(
      normalizeWAMessage(message),
      "message.created"
    );
    if (result.event) this.eventHub.publish(result.event);
    return result.message;
  }
}
