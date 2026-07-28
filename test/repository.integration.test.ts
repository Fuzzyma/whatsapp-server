import { randomUUID } from "node:crypto";
import type pg from "pg";
import { runMigrations } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";
import { Repository } from "../src/db/repository.js";
import type { NormalizedMessage } from "../src/domain/types.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDatabase = databaseUrl ? describe : describe.skip;

describeDatabase("PostgreSQL repository", () => {
  let pool: pg.Pool;
  let repository: Repository;
  const chatId = `integration-${randomUUID()}@s.whatsapp.net`;
  const recipientToken = randomUUID();
  const recipientName = `Resolver ${recipientToken}`;
  const recipientNumber = BigInt(
    `0x${recipientToken.replaceAll("-", "")}`
  )
    .toString()
    .slice(0, 15);
  const recipientJid = `${recipientNumber}@s.whatsapp.net`;
  const recipientLid = `${recipientNumber}@lid`;
  const groupJid = `${recipientNumber}-${Date.now()}@g.us`;
  const groupName = `Resolver Group ${recipientToken}`;

  beforeAll(async () => {
    pool = createPool(databaseUrl!);
    await runMigrations(pool);
    repository = new Repository(pool);
  });

  afterAll(async () => {
    await pool.query("DELETE FROM event_outbox WHERE payload->>'chatId'=$1", [
      chatId
    ]);
    await pool.query("DELETE FROM messages WHERE chat_jid=$1", [chatId]);
    await pool.query("DELETE FROM chats WHERE jid=$1", [recipientLid]);
    await pool.query("DELETE FROM chats WHERE jid=$1", [groupJid]);
    await pool.query("DELETE FROM contacts WHERE jid=$1", [recipientJid]);
    await pool.query("DELETE FROM jid_mappings WHERE lid=$1", [recipientLid]);
    await pool.end();
  });

  function message(id: string, text: string, timestamp: Date): NormalizedMessage {
    return {
      id: randomUUID(),
      whatsappId: id,
      chatId,
      senderId: chatId,
      participantId: null,
      direction: "incoming",
      type: "conversation",
      text,
      caption: null,
      replyToWhatsappId: null,
      sentAt: timestamp,
      receivedAt: timestamp,
      deliveryStatus: null,
      hasMedia: false,
      mediaMimeType: null,
      mediaFileName: null,
      mediaSize: null,
      rawMessage: { key: { id, remoteJid: chatId } }
    };
  }

  it("stores, searches, paginates, emits, and tombstones messages", async () => {
    const first = await repository.storeMessage(
      message("integration-1", "alpha project update", new Date("2026-01-01T00:00:00Z")),
      "message.created"
    );
    await repository.storeMessage(
      message("integration-2", "unrelated text", new Date("2026-01-02T00:00:00Z"))
    );

    expect(first.event).toMatchObject({
      type: "message.created",
      data: { chatId }
    });

    const latestPage = await repository.listMessages({
      chatId,
      limit: 1
    });
    expect(latestPage.items).toHaveLength(1);
    expect(latestPage.nextCursor).toBeTruthy();
    const secondPage = await repository.listMessages({
      chatId,
      limit: 1,
      cursor: latestPage.nextCursor!
    });
    expect(secondPage.items[0]?.whatsappId).toBe("integration-1");

    const search = await repository.searchMessages({
      query: "project update",
      sort: "relevance",
      chatId,
      limit: 10
    });
    expect(search.items.map((item) => item.whatsappId)).toEqual([
      "integration-1"
    ]);

    const events = await repository.listEvents(first.event!.sequence - 1, 10);
    expect(events.some((event) => event.id === first.event!.id)).toBe(true);

    const deleted = await repository.tombstoneMessage(chatId, "integration-1");
    expect(deleted?.type).toBe("message.deleted");
    const hidden = await repository.listMessages({ chatId, limit: 10 });
    expect(hidden.items.map((item) => item.whatsappId)).not.toContain(
      "integration-1"
    );

    await pool.query(
      "UPDATE event_outbox SET created_at=now() - interval '8 days' WHERE event_id=$1",
      [first.event!.id]
    );
    await repository.cleanup(0, 7, 0);
    expect(
      await repository.getEventReplayState(first.event!.sequence - 1)
    ).toMatchObject({ replayTruncated: true });
  });

  it("resolves contacts without chats and joins LID chats to phone contacts", async () => {
    await repository.upsertContact({
      id: recipientJid,
      name: recipientName,
      notify: "Initial notify name",
      phoneNumber: recipientJid,
      lid: recipientLid
    });
    await repository.upsertContact({
      id: recipientJid,
      notify: "Updated notify name"
    });

    const recipients = await repository.searchRecipients(recipientName, 20);
    expect(recipients.items).toContainEqual(
      expect.objectContaining({
        id: recipientJid,
        displayName: recipientName,
        lid: recipientLid,
        isGroup: false
      })
    );

    await repository.upsertChat({ id: recipientLid, unreadCount: 7 });
    await repository.upsertChat({ id: recipientLid, name: "Chat label" });
    const chats = await repository.listChats(2_000);
    expect(chats.items).toContainEqual(
      expect.objectContaining({
        id: recipientLid,
        contactName: recipientName,
        unreadCount: 7
      })
    );

    await repository.upsertChat({ id: groupJid, subject: groupName });
    expect((await repository.searchRecipients(groupName, 20)).items).toContainEqual(
      expect.objectContaining({ id: groupJid, isGroup: true })
    );
    await repository.deactivateChats([groupJid]);
    expect((await repository.listChats(2_000)).items).not.toContainEqual(
      expect.objectContaining({ id: groupJid })
    );
    expect((await repository.searchRecipients(groupName, 20)).items).toContainEqual(
      expect.objectContaining({ id: groupJid, isGroup: true })
    );
    await repository.setChatsSendable([groupJid], false);
    expect(
      (await repository.searchRecipients(groupName, 20)).items
    ).not.toContainEqual(expect.objectContaining({ id: groupJid }));

    await repository.upsertContact({ id: recipientJid, name: null });
    expect(
      (await repository.searchRecipients(recipientName, 20)).items
    ).not.toContainEqual(expect.objectContaining({ id: recipientJid }));
  });
});
