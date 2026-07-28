export type MessageDirection = "incoming" | "outgoing";

export interface MediaMetadata {
  mimeType: string | null;
  fileName: string | null;
  size: number | null;
  downloadUrl: string;
}

export interface ApiMessage {
  id: string;
  whatsappId: string;
  chatId: string;
  senderId: string | null;
  participantId: string | null;
  direction: MessageDirection;
  type: string;
  text: string | null;
  caption: string | null;
  replyToWhatsappId: string | null;
  sentAt: string;
  receivedAt: string;
  editedAt: string | null;
  deletedAt: string | null;
  deliveryStatus: string | null;
  hasMedia: boolean;
  media: MediaMetadata | null;
}

export interface ApiEvent {
  sequence: number;
  id: string;
  type: "message.created" | "message.updated" | "message.deleted";
  occurredAt: string;
  data: ApiMessage | { id: string; deletedAt: string };
}

export interface ApiEventStreamStatus {
  kind: "stream.status";
  requestedAfterSequence: number;
  earliestSequence: number | null;
  latestSequence: number;
  replayTruncated: boolean;
}

export interface NormalizedMessage {
  id: string;
  whatsappId: string;
  chatId: string;
  senderId: string | null;
  participantId: string | null;
  direction: MessageDirection;
  type: string;
  text: string | null;
  caption: string | null;
  replyToWhatsappId: string | null;
  sentAt: Date;
  receivedAt: Date;
  deliveryStatus: string | null;
  hasMedia: boolean;
  mediaMimeType: string | null;
  mediaFileName: string | null;
  mediaSize: number | null;
  rawMessage: unknown;
}
