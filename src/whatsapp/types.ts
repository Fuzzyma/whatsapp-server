import type { Readable } from "node:stream";
import type { ApiMessage } from "../domain/types.js";

export interface WhatsAppStatus {
  state: "unpaired" | "connecting" | "connected" | "disconnected" | "logged_out";
  paired: boolean;
  syncProgress: number | null;
  syncComplete: boolean;
  lastError: string | null;
}

export interface SendMediaInput {
  recipient: string;
  bytes: Buffer;
  mimetype: string;
  fileName: string;
  caption?: string;
}

export interface WhatsAppService {
  getStatus(): WhatsAppStatus;
  sendText(recipient: string, text: string): Promise<ApiMessage>;
  sendMedia(input: SendMediaInput): Promise<ApiMessage>;
  downloadMedia(messageId: string): Promise<{
    stream: Readable;
    mimetype: string;
    fileName: string | null;
    size: number | null;
  }>;
}
