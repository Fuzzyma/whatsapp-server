import { proto, type WAMessage } from "baileys";
import {
  classifyMedia,
  deserializeMessage,
  normalizeRecipient,
  normalizeWAMessage
} from "../src/domain/messages.js";

describe("message normalization", () => {
  it("normalizes incoming text and reply context", () => {
    const raw: WAMessage = {
      key: {
        id: "WA-1",
        remoteJid: "15551234567@s.whatsapp.net",
        fromMe: false
      },
      messageTimestamp: 1_700_000_000,
      message: {
        extendedTextMessage: {
          text: "hello",
          contextInfo: { stanzaId: "WA-0" }
        }
      }
    };
    const message = normalizeWAMessage(raw, new Date("2024-01-01T00:00:00Z"));
    expect(message).toMatchObject({
      whatsappId: "WA-1",
      chatId: "15551234567@s.whatsapp.net",
      direction: "incoming",
      type: "extendedTextMessage",
      text: "hello",
      replyToWhatsappId: "WA-0",
      hasMedia: false
    });
    expect(deserializeMessage(message.rawMessage)).toMatchObject({
      key: { id: "WA-1" }
    });
  });

  it("extracts media metadata", () => {
    const raw: WAMessage = {
      key: {
        id: "WA-2",
        remoteJid: "15551234567@s.whatsapp.net",
        fromMe: true
      },
      messageTimestamp: 1_700_000_000,
      status: proto.WebMessageInfo.Status.PENDING,
      message: {
        imageMessage: {
          caption: "photo",
          mimetype: "image/jpeg",
          fileLength: 123
        }
      }
    };
    expect(normalizeWAMessage(raw)).toMatchObject({
      direction: "outgoing",
      type: "imageMessage",
      caption: "photo",
      hasMedia: true,
      mediaMimeType: "image/jpeg",
      mediaSize: 123
    });
  });
});

describe("addressing and media classification", () => {
  it("turns a digits-only number into a direct-chat JID", () => {
    expect(normalizeRecipient("15551234567")).toBe(
      "15551234567@s.whatsapp.net"
    );
  });

  it("accepts group JIDs and rejects ambiguous phone formatting", () => {
    expect(normalizeRecipient("12345-67890@g.us")).toBe("12345-67890@g.us");
    expect(() => normalizeRecipient("+1 555 123 4567")).toThrow();
  });

  it("maps common MIME families", () => {
    expect(classifyMedia("image/png")).toBe("image");
    expect(classifyMedia("video/mp4")).toBe("video");
    expect(classifyMedia("audio/ogg")).toBe("audio");
    expect(classifyMedia("application/pdf")).toBe("document");
  });
});
