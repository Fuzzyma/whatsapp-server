import { randomUUID } from "node:crypto";
import {
  BufferJSON,
  getContentType,
  normalizeMessageContent,
  toNumber,
  type WAMessage
} from "baileys";
import type { NormalizedMessage } from "./types.js";
import { AppError } from "../lib/errors.js";

const MEDIA_TYPES = new Set([
  "imageMessage",
  "videoMessage",
  "audioMessage",
  "documentMessage",
  "stickerMessage"
]);

type MessagePart = Record<string, unknown> & {
  text?: string | null;
  caption?: string | null;
  mimetype?: string | null;
  fileName?: string | null;
  fileLength?: number | bigint | { toNumber?: () => number } | null;
  contextInfo?: { stanzaId?: string | null } | null;
};

function serialized(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer)) as unknown;
}

export function deserializeMessage(value: unknown): WAMessage {
  return JSON.parse(JSON.stringify(value), BufferJSON.reviver) as WAMessage;
}

function fileLength(value: MessagePart["fileLength"]): number | null {
  if (value == null) return null;
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value.toNumber === "function") return value.toNumber();
  return null;
}

export function normalizeWAMessage(
  message: WAMessage,
  receivedAt = new Date()
): NormalizedMessage {
  const chatId = message.key.remoteJid;
  const whatsappId = message.key.id;
  if (!chatId || !whatsappId) {
    throw new AppError(422, "INVALID_WHATSAPP_MESSAGE", "Message has no chat or message ID");
  }

  const content = normalizeMessageContent(message.message);
  const contentType = getContentType(content);
  const type = contentType ?? "unknown";
  const part =
    content &&
    contentType &&
    typeof content[contentType] === "object" &&
    content[contentType] !== null
      ? (content[contentType] as MessagePart)
      : {};
  const sentTimestamp = message.messageTimestamp
    ? toNumber(message.messageTimestamp)
    : Math.floor(receivedAt.getTime() / 1000);
  const sentAt = new Date(sentTimestamp * 1000);
  const isOutgoing = Boolean(message.key.fromMe);
  const directSender = isOutgoing ? message.key.remoteJid : message.key.remoteJid;
  const participant =
    message.key.participant ?? message.key.participantAlt ?? message.participant ?? null;

  let text: string | null = null;
  if (type === "conversation" && typeof content?.conversation === "string") {
    text = content.conversation;
  } else if (typeof part.text === "string") {
    text = part.text;
  }

  return {
    id: randomUUID(),
    whatsappId,
    chatId,
    senderId: isOutgoing ? null : participant ?? directSender ?? null,
    participantId: participant,
    direction: isOutgoing ? "outgoing" : "incoming",
    type,
    text,
    caption: typeof part.caption === "string" ? part.caption : null,
    replyToWhatsappId: part.contextInfo?.stanzaId ?? null,
    sentAt: Number.isNaN(sentAt.getTime()) ? receivedAt : sentAt,
    receivedAt,
    deliveryStatus: message.status == null ? null : String(message.status),
    hasMedia: MEDIA_TYPES.has(type),
    mediaMimeType: typeof part.mimetype === "string" ? part.mimetype : null,
    mediaFileName: typeof part.fileName === "string" ? part.fileName : null,
    mediaSize: fileLength(part.fileLength),
    rawMessage: serialized(message)
  };
}

export function normalizeRecipient(recipient: string): string {
  const value = recipient.trim();
  if (/^\d{6,15}$/.test(value)) return `${value}@s.whatsapp.net`;
  if (
    /^\d{6,15}@s\.whatsapp\.net$/.test(value) ||
    /^\d+@lid$/.test(value) ||
    /^\d+-\d+@g\.us$/.test(value) ||
    /^status@broadcast$/.test(value)
  ) {
    return value;
  }
  throw new AppError(
    400,
    "INVALID_RECIPIENT",
    "Recipient must be an E.164 number without '+' or a supported WhatsApp JID"
  );
}

export function classifyMedia(mimetype: string): "image" | "video" | "audio" | "document" {
  const normalized = mimetype.toLowerCase();
  if (normalized.startsWith("image/")) return "image";
  if (normalized.startsWith("video/")) return "video";
  if (normalized.startsWith("audio/")) return "audio";
  return "document";
}
