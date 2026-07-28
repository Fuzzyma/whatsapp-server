import { randomUUID } from "node:crypto";
import type pg from "pg";
import type {
  ApiEvent,
  ApiMessage,
  NormalizedMessage
} from "../domain/types.js";
import { AppError } from "../lib/errors.js";

type Queryable = Pick<pg.Pool | pg.PoolClient, "query">;

interface MessageRow {
  id: string;
  wa_message_id: string;
  chat_jid: string;
  sender_jid: string | null;
  participant_jid: string | null;
  direction: "incoming" | "outgoing";
  message_type: string;
  text_content: string | null;
  caption: string | null;
  reply_to_wa_id: string | null;
  sent_at: Date | string;
  received_at: Date | string;
  edited_at: Date | string | null;
  deleted_at: Date | string | null;
  delivery_status: string | null;
  has_media: boolean;
  media_mime_type: string | null;
  media_file_name: string | null;
  media_size: string | number | null;
  raw_message?: unknown;
  inserted?: boolean;
}

interface EventRow {
  sequence: string | number;
  event_id: string;
  event_type: ApiEvent["type"];
  payload: ApiEvent["data"];
  created_at: Date | string;
}

export interface MessageFilters {
  chatId?: string;
  senderId?: string;
  direction?: "incoming" | "outgoing";
  type?: string;
  from?: Date;
  to?: Date;
  includeDeleted?: boolean;
  limit: number;
  cursor?: string;
}

export interface SearchFilters extends MessageFilters {
  query: string;
  sort: "relevance" | "newest";
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

export function toApiMessage(row: MessageRow): ApiMessage {
  return {
    id: row.id,
    whatsappId: row.wa_message_id,
    chatId: row.chat_jid,
    senderId: row.sender_jid,
    participantId: row.participant_jid,
    direction: row.direction,
    type: row.message_type,
    text: row.text_content,
    caption: row.caption,
    replyToWhatsappId: row.reply_to_wa_id,
    sentAt: iso(row.sent_at),
    receivedAt: iso(row.received_at),
    editedAt: row.edited_at ? iso(row.edited_at) : null,
    deletedAt: row.deleted_at ? iso(row.deleted_at) : null,
    deliveryStatus: row.delivery_status,
    hasMedia: row.has_media,
    media: row.has_media
      ? {
          mimeType: row.media_mime_type,
          fileName: row.media_file_name,
          size: row.media_size == null ? null : Number(row.media_size),
          downloadUrl: `/v1/messages/${row.id}/media`
        }
      : null
  };
}

export function encodeCursor(row: Pick<MessageRow, "sent_at" | "id">): string {
  return Buffer.from(
    JSON.stringify({ sentAt: iso(row.sent_at), id: row.id }),
    "utf8"
  ).toString("base64url");
}

export function decodeCursor(cursor: string): { sentAt: Date; id: string } {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      sentAt: string;
      id: string;
    };
    const sentAt = new Date(value.sentAt);
    if (!value.id || Number.isNaN(sentAt.getTime())) throw new Error("invalid");
    return { sentAt, id: value.id };
  } catch {
    throw new AppError(400, "INVALID_CURSOR", "Cursor is invalid");
  }
}

function decodeOffsetCursor(cursor: string): number {
  if (!cursor.startsWith("r:")) {
    throw new AppError(400, "INVALID_CURSOR", "Search cursor is invalid");
  }
  const offset = Number(
    Buffer.from(cursor.slice(2), "base64url").toString("utf8")
  );
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new AppError(400, "INVALID_CURSOR", "Search cursor is invalid");
  }
  return offset;
}

function eventFromRow(row: EventRow): ApiEvent {
  return {
    sequence: Number(row.sequence),
    id: row.event_id,
    type: row.event_type,
    occurredAt: iso(row.created_at),
    data: row.payload
  };
}

export class Repository {
  constructor(private readonly pool: pg.Pool) {}

  async ping(): Promise<boolean> {
    try {
      await this.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  async upsertChat<T extends object & { id?: string | null }>(
    chat: T,
    activate = true
  ): Promise<void> {
    if (!chat.id) return;
    const data = chat as Record<string, unknown>;
    const hasDisplayName =
      Object.hasOwn(data, "name") || Object.hasOwn(data, "subject");
    const hasUnreadCount = Object.hasOwn(data, "unreadCount");
    const hasConversationTimestamp = Object.hasOwn(
      data,
      "conversationTimestamp"
    );
    const displayName =
      (typeof data.name === "string" && data.name) ||
      (typeof data.subject === "string" && data.subject) ||
      null;
    await this.pool.query(
      `INSERT INTO chats
        (jid, display_name, is_group, unread_count, conversation_timestamp, raw, active)
       VALUES ($1, $2, $3, $4, to_timestamp($5), $6, $10)
       ON CONFLICT (jid) DO UPDATE SET
         display_name = CASE WHEN $7 THEN EXCLUDED.display_name ELSE chats.display_name END,
         is_group = EXCLUDED.is_group,
         unread_count = CASE WHEN $8 THEN EXCLUDED.unread_count ELSE chats.unread_count END,
         conversation_timestamp = CASE
           WHEN $9 THEN EXCLUDED.conversation_timestamp
           ELSE chats.conversation_timestamp
         END,
         active = CASE WHEN $10 THEN true ELSE chats.active END,
         raw = chats.raw || EXCLUDED.raw,
         updated_at = now()`,
      [
        chat.id,
        displayName,
        chat.id.endsWith("@g.us"),
        typeof data.unreadCount === "number" ? data.unreadCount : 0,
        typeof data.conversationTimestamp === "number"
          ? data.conversationTimestamp
          : null,
        chat,
        hasDisplayName,
        hasUnreadCount,
        hasConversationTimestamp,
        activate
      ]
    );
  }

  async deactivateChats(chatIds: string[]): Promise<void> {
    if (chatIds.length === 0) return;
    await this.pool.query(
      `UPDATE chats
       SET active=false, updated_at=now()
       WHERE jid=ANY($1::text[])`,
      [chatIds]
    );
  }

  async setChatsSendable(chatIds: string[], sendable: boolean): Promise<void> {
    if (chatIds.length === 0) return;
    await this.pool.query(
      `INSERT INTO chats (jid, is_group, active, sendable)
       SELECT jid, true, false, $2
       FROM unnest($1::text[]) AS value(jid)
       ON CONFLICT (jid) DO UPDATE SET
         sendable=EXCLUDED.sendable,
         updated_at=now()`,
      [chatIds, sendable]
    );
  }

  async upsertContact<T extends object & { id?: string | null }>(
    contact: T
  ): Promise<void> {
    if (!contact.id) return;
    const data = contact as Record<string, unknown>;
    const phoneNumber =
      typeof data.phoneNumber === "string" ? data.phoneNumber : null;
    const lid = typeof data.lid === "string" ? data.lid : null;
    const hasName = Object.hasOwn(data, "name");
    const hasNotify = Object.hasOwn(data, "notify");
    const hasPhoneNumber = Object.hasOwn(data, "phoneNumber");
    const hasUsername = Object.hasOwn(data, "username");
    const hasVerifiedName = Object.hasOwn(data, "verifiedName");
    const hasLid = Object.hasOwn(data, "lid");
    await this.pool.query(
      `INSERT INTO contacts (
         jid, display_name, notify_name, phone_number, username, verified_name,
         lid, raw
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (jid) DO UPDATE SET
         display_name = CASE WHEN $9 THEN EXCLUDED.display_name ELSE contacts.display_name END,
         notify_name = CASE WHEN $10 THEN EXCLUDED.notify_name ELSE contacts.notify_name END,
         phone_number = CASE WHEN $11 THEN EXCLUDED.phone_number ELSE contacts.phone_number END,
         username = CASE WHEN $12 THEN EXCLUDED.username ELSE contacts.username END,
         verified_name = CASE WHEN $13 THEN EXCLUDED.verified_name ELSE contacts.verified_name END,
         lid = CASE WHEN $14 THEN EXCLUDED.lid ELSE contacts.lid END,
         raw = contacts.raw || EXCLUDED.raw,
         updated_at = now()`,
      [
        contact.id,
        typeof data.name === "string" ? data.name : null,
        typeof data.notify === "string" ? data.notify : null,
        phoneNumber,
        typeof data.username === "string" ? data.username : null,
        typeof data.verifiedName === "string" ? data.verifiedName : null,
        lid,
        contact,
        hasName,
        hasNotify,
        hasPhoneNumber,
        hasUsername,
        hasVerifiedName,
        hasLid
      ]
    );
    if (lid && phoneNumber) {
      await this.upsertLidMapping({ lid, pn: phoneNumber });
    }
  }

  async upsertLidMapping(mapping: {
    lid: string;
    pn: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO jid_mappings (lid, phone_number)
       VALUES ($1, $2)
       ON CONFLICT (lid) DO UPDATE SET
         phone_number = EXCLUDED.phone_number,
         updated_at = now()`,
      [mapping.lid, mapping.pn]
    );
  }

  async storeMessage(
    message: NormalizedMessage,
    eventType?: "message.created" | "message.updated"
  ): Promise<{ message: ApiMessage; event: ApiEvent | null }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<MessageRow>(
        `INSERT INTO messages (
          id, wa_message_id, chat_jid, sender_jid, participant_jid, direction,
          message_type, text_content, caption, reply_to_wa_id, sent_at, received_at,
          delivery_status, has_media, media_mime_type, media_file_name, media_size,
          raw_message
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18
        )
        ON CONFLICT (chat_jid, wa_message_id) DO UPDATE SET
          sender_jid = EXCLUDED.sender_jid,
          participant_jid = EXCLUDED.participant_jid,
          message_type = EXCLUDED.message_type,
          text_content = EXCLUDED.text_content,
          caption = EXCLUDED.caption,
          reply_to_wa_id = EXCLUDED.reply_to_wa_id,
          delivery_status = COALESCE(EXCLUDED.delivery_status, messages.delivery_status),
          has_media = EXCLUDED.has_media,
          media_mime_type = EXCLUDED.media_mime_type,
          media_file_name = EXCLUDED.media_file_name,
          media_size = EXCLUDED.media_size,
          raw_message = EXCLUDED.raw_message
        RETURNING *, (xmax = 0) AS inserted`,
        [
          message.id,
          message.whatsappId,
          message.chatId,
          message.senderId,
          message.participantId,
          message.direction,
          message.type,
          message.text,
          message.caption,
          message.replyToWhatsappId,
          message.sentAt,
          message.receivedAt,
          message.deliveryStatus,
          message.hasMedia,
          message.mediaMimeType,
          message.mediaFileName,
          message.mediaSize,
          message.rawMessage
        ]
      );
      const row = result.rows[0];
      if (!row) throw new Error("Message upsert returned no row");
      const apiMessage = toApiMessage(row);
      const actualEventType =
        eventType === "message.created" && row.inserted === false
          ? "message.updated"
          : eventType;
      const event = actualEventType
        ? await this.insertEvent(client, actualEventType, row.id, apiMessage)
        : null;
      await client.query("COMMIT");
      return { message: apiMessage, event };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async updateMessage(
    chatId: string,
    whatsappId: string,
    update: { status?: string | null; editedMessage?: NormalizedMessage }
  ): Promise<ApiEvent | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      let result: pg.QueryResult<MessageRow>;
      if (update.editedMessage) {
        const edited = update.editedMessage;
        result = await client.query<MessageRow>(
          `UPDATE messages SET
             text_content=$3, caption=$4, message_type=$5, raw_message=$6,
             delivery_status=COALESCE($7, delivery_status), edited_at=now()
           WHERE chat_jid=$1 AND wa_message_id=$2
           RETURNING *`,
          [
            chatId,
            whatsappId,
            edited.text,
            edited.caption,
            edited.type,
            edited.rawMessage,
            update.status ?? null
          ]
        );
      } else {
        result = await client.query<MessageRow>(
          `UPDATE messages SET delivery_status=COALESCE($3, delivery_status)
           WHERE chat_jid=$1 AND wa_message_id=$2 RETURNING *`,
          [chatId, whatsappId, update.status ?? null]
        );
      }
      const row = result.rows[0];
      if (!row) {
        await client.query("COMMIT");
        return null;
      }
      const event = await this.insertEvent(
        client,
        "message.updated",
        row.id,
        toApiMessage(row)
      );
      await client.query("COMMIT");
      return event;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async tombstoneMessage(chatId: string, whatsappId: string): Promise<ApiEvent | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<MessageRow>(
        `UPDATE messages SET
           deleted_at=COALESCE(deleted_at, now()),
           text_content=NULL,
           caption=NULL
         WHERE chat_jid=$1 AND wa_message_id=$2
         RETURNING *`,
        [chatId, whatsappId]
      );
      const row = result.rows[0];
      if (!row) {
        await client.query("COMMIT");
        return null;
      }
      const deletedAt = row.deleted_at ? iso(row.deleted_at) : new Date().toISOString();
      const event = await this.insertEvent(client, "message.deleted", row.id, {
        id: row.id,
        deletedAt
      });
      await client.query("COMMIT");
      return event;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async tombstoneChat(chatId: string): Promise<ApiEvent[]> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<MessageRow>(
        `UPDATE messages SET
           deleted_at=COALESCE(deleted_at, now()),
           text_content=NULL,
           caption=NULL
         WHERE chat_jid=$1 AND deleted_at IS NULL
         RETURNING *`,
        [chatId]
      );
      const events: ApiEvent[] = [];
      for (const row of result.rows) {
        events.push(
          await this.insertEvent(client, "message.deleted", row.id, {
            id: row.id,
            deletedAt: row.deleted_at ? iso(row.deleted_at) : new Date().toISOString()
          })
        );
      }
      await client.query("COMMIT");
      return events;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getMessage(id: string, includeRaw = false): Promise<(ApiMessage & { raw?: unknown }) | null> {
    const result = await this.pool.query<MessageRow>(
      `SELECT ${includeRaw ? "*" : "id, wa_message_id, chat_jid, sender_jid, participant_jid, direction, message_type, text_content, caption, reply_to_wa_id, sent_at, received_at, edited_at, deleted_at, delivery_status, has_media, media_mime_type, media_file_name, media_size"}
       FROM messages WHERE id=$1`,
      [id]
    );
    const row = result.rows[0];
    if (!row) return null;
    const message = toApiMessage(row);
    return includeRaw ? { ...message, raw: row.raw_message } : message;
  }

  async getRawByWhatsAppKey(
    chatId: string,
    whatsappId: string
  ): Promise<unknown | null> {
    const result = await this.pool.query<{ raw_message: unknown }>(
      "SELECT raw_message FROM messages WHERE chat_jid=$1 AND wa_message_id=$2",
      [chatId, whatsappId]
    );
    return result.rows[0]?.raw_message ?? null;
  }

  async listMessages(filters: MessageFilters): Promise<{
    items: ApiMessage[];
    nextCursor: string | null;
  }> {
    const params: unknown[] = [];
    const conditions: string[] = [];
    const add = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    if (!filters.includeDeleted) conditions.push("deleted_at IS NULL");
    if (filters.chatId) conditions.push(`chat_jid=${add(filters.chatId)}`);
    if (filters.senderId) conditions.push(`sender_jid=${add(filters.senderId)}`);
    if (filters.direction) conditions.push(`direction=${add(filters.direction)}`);
    if (filters.type) conditions.push(`message_type=${add(filters.type)}`);
    if (filters.from) conditions.push(`sent_at>=${add(filters.from)}`);
    if (filters.to) conditions.push(`sent_at<=${add(filters.to)}`);
    if (filters.cursor) {
      const cursor = decodeCursor(filters.cursor);
      const timeParam = add(cursor.sentAt);
      const idParam = add(cursor.id);
      conditions.push(`(sent_at, id) < (${timeParam}, ${idParam})`);
    }
    const limitParam = add(filters.limit + 1);
    const result = await this.pool.query<MessageRow>(
      `SELECT * FROM messages
       ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
       ORDER BY sent_at DESC, id DESC
       LIMIT ${limitParam}`,
      params
    );
    const hasMore = result.rows.length > filters.limit;
    const rows = hasMore ? result.rows.slice(0, filters.limit) : result.rows;
    const last = rows.at(-1);
    return {
      items: rows.map(toApiMessage),
      nextCursor: hasMore && last ? encodeCursor(last) : null
    };
  }

  async searchMessages(filters: SearchFilters): Promise<{
    items: ApiMessage[];
    nextCursor: string | null;
  }> {
    const params: unknown[] = [filters.query];
    const conditions = [
      filters.includeDeleted ? "TRUE" : "deleted_at IS NULL",
      `(search_document @@ websearch_to_tsquery('simple', $1)
        OR position(lower($1) in lower(coalesce(text_content, '') || ' ' || coalesce(caption, ''))) > 0)`
    ];
    const add = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    if (filters.chatId) conditions.push(`chat_jid=${add(filters.chatId)}`);
    if (filters.senderId) conditions.push(`sender_jid=${add(filters.senderId)}`);
    if (filters.direction) conditions.push(`direction=${add(filters.direction)}`);
    if (filters.type) conditions.push(`message_type=${add(filters.type)}`);
    if (filters.from) conditions.push(`sent_at>=${add(filters.from)}`);
    if (filters.to) conditions.push(`sent_at<=${add(filters.to)}`);
    let relevanceOffset = 0;
    if (filters.cursor && filters.sort === "newest") {
      const cursor = decodeCursor(filters.cursor);
      conditions.push(`(sent_at, id) < (${add(cursor.sentAt)}, ${add(cursor.id)})`);
    } else if (filters.cursor) {
      relevanceOffset = decodeOffsetCursor(filters.cursor);
    }
    const limitParam = add(filters.limit + 1);
    const offsetClause =
      filters.sort === "relevance" ? `OFFSET ${add(relevanceOffset)}` : "";
    const rank = `ts_rank_cd(search_document, websearch_to_tsquery('simple', $1))`;
    const order =
      filters.sort === "relevance"
        ? `${rank} DESC, sent_at DESC, id DESC`
        : "sent_at DESC, id DESC";
    const result = await this.pool.query<MessageRow>(
      `SELECT * FROM messages
       WHERE ${conditions.join(" AND ")}
       ORDER BY ${order}
       LIMIT ${limitParam}
       ${offsetClause}`,
      params
    );
    const hasMore = result.rows.length > filters.limit;
    const rows = hasMore ? result.rows.slice(0, filters.limit) : result.rows;
    const last = rows.at(-1);
    return {
      items: rows.map(toApiMessage),
      nextCursor:
        hasMore && last
          ? filters.sort === "relevance"
            ? `r:${Buffer.from(String(relevanceOffset + filters.limit), "utf8").toString("base64url")}`
            : encodeCursor(last)
          : null
    };
  }

  async listChats(limit: number, cursor?: string): Promise<{
    items: unknown[];
    nextCursor: string | null;
  }> {
    const offset = cursor ? Number(Buffer.from(cursor, "base64url").toString("utf8")) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new AppError(400, "INVALID_CURSOR", "Cursor is invalid");
    }
    const result = await this.pool.query(
      `SELECT c.jid AS id, c.display_name AS "displayName", c.is_group AS "isGroup",
              c.unread_count AS "unreadCount",
              c.conversation_timestamp AS "conversationTimestamp",
              coalesce(
                ct.display_name,
                ct.notify_name,
                ct.username,
                ct.verified_name
              ) AS "contactName"
       FROM chats c
       LEFT JOIN LATERAL (
         SELECT candidate.*
         FROM contacts candidate
         LEFT JOIN jid_mappings mapping
           ON mapping.lid = c.jid OR mapping.phone_number = c.jid
         WHERE candidate.jid = c.jid
            OR candidate.phone_number = c.jid
            OR candidate.lid = c.jid
            OR candidate.jid = mapping.lid
            OR candidate.jid = mapping.phone_number
            OR candidate.phone_number = mapping.phone_number
            OR candidate.lid = mapping.lid
         ORDER BY
           CASE WHEN candidate.jid = c.jid THEN 0 ELSE 1 END,
           candidate.updated_at DESC
         LIMIT 1
       ) ct ON true
       WHERE c.active
       ORDER BY c.conversation_timestamp DESC NULLS LAST, c.jid
       LIMIT $1 OFFSET $2`,
      [limit + 1, offset]
    );
    const hasMore = result.rows.length > limit;
    return {
      items: hasMore ? result.rows.slice(0, limit) : result.rows,
      nextCursor: hasMore
        ? Buffer.from(String(offset + limit), "utf8").toString("base64url")
        : null
    };
  }

  async searchRecipients(query: string, limit: number): Promise<{
    items: unknown[];
  }> {
    const result = await this.pool.query(
      `WITH contact_candidates AS (
         SELECT
           coalesce(
             nullif(ct.phone_number, ''),
             nullif(mapping.phone_number, ''),
             ct.jid
           ) AS id,
           coalesce(
             ct.display_name,
             ct.notify_name,
             ct.username,
             ct.verified_name
           ) AS "displayName",
           ct.notify_name AS "notifyName",
           ct.username,
           ct.verified_name AS "verifiedName",
           coalesce(ct.phone_number, mapping.phone_number) AS "phoneNumber",
           coalesce(ct.lid, mapping.lid) AS lid,
           false AS "isGroup",
           CASE
             WHEN lower(coalesce(ct.display_name, '')) = lower($1) THEN 0
             WHEN lower(coalesce(ct.notify_name, '')) = lower($1) THEN 1
             WHEN lower(coalesce(ct.username, '')) = lower($1) THEN 2
             WHEN lower(coalesce(ct.verified_name, '')) = lower($1) THEN 3
             ELSE 10
           END AS match_rank,
           ct.updated_at
         FROM contacts ct
         LEFT JOIN jid_mappings mapping
           ON mapping.lid = ct.jid
           OR mapping.phone_number = ct.jid
           OR mapping.lid = ct.lid
           OR mapping.phone_number = ct.phone_number
         WHERE position(
           lower($1) IN lower(
             coalesce(ct.display_name, '') || ' ' ||
             coalesce(ct.notify_name, '') || ' ' ||
             coalesce(ct.username, '') || ' ' ||
             coalesce(ct.verified_name, '')
           )
         ) > 0
           AND coalesce(
             nullif(ct.phone_number, ''),
             nullif(mapping.phone_number, ''),
             ct.jid
           ) ~ '^([0-9]{6,15}@s[.]whatsapp[.]net|[0-9]+@lid)$'
       ),
       group_candidates AS (
         SELECT
           c.jid AS id,
           c.display_name AS "displayName",
           NULL::text AS "notifyName",
           NULL::text AS username,
           NULL::text AS "verifiedName",
           NULL::text AS "phoneNumber",
           NULL::text AS lid,
           true AS "isGroup",
           CASE WHEN lower(coalesce(c.display_name, '')) = lower($1)
             THEN 0 ELSE 10
           END AS match_rank,
           c.updated_at
         FROM chats c
         WHERE c.is_group
           AND c.sendable
           AND c.jid ~ '^[0-9]+-[0-9]+@g[.]us$'
           AND position(lower($1) IN lower(coalesce(c.display_name, ''))) > 0
       ),
       candidates AS (
         SELECT * FROM contact_candidates
         UNION ALL
         SELECT * FROM group_candidates
       ),
       deduplicated AS (
         SELECT DISTINCT ON (id)
           id, "displayName", "notifyName", username, "verifiedName",
           "phoneNumber", lid, "isGroup", match_rank, updated_at
         FROM candidates
         ORDER BY id, match_rank, updated_at DESC
       )
       SELECT
         id, "displayName", "notifyName", username, "verifiedName",
         "phoneNumber", lid, "isGroup"
       FROM deduplicated
       ORDER BY match_rank, lower("displayName") NULLS LAST, id
       LIMIT $2`,
      [query, limit]
    );
    return { items: result.rows };
  }

  async listEvents(afterSequence: number, limit = 500): Promise<ApiEvent[]> {
    const result = await this.pool.query<EventRow>(
      `SELECT sequence, event_id, event_type, payload, created_at
       FROM event_outbox
       WHERE sequence > $1
       ORDER BY sequence ASC
       LIMIT $2`,
      [afterSequence, limit]
    );
    return result.rows.map(eventFromRow);
  }

  async getEventReplayState(afterSequence: number): Promise<{
    earliestSequence: number | null;
    latestSequence: number;
    replayTruncated: boolean;
  }> {
    const result = await this.pool.query<{
      earliest_sequence: string | number | null;
      latest_sequence: string | number | null;
      last_deleted_sequence: string | number;
    }>(
      `SELECT
         min(e.sequence) AS earliest_sequence,
         max(e.sequence) AS latest_sequence,
         coalesce(s.last_deleted_sequence, 0) AS last_deleted_sequence
       FROM event_outbox e
       RIGHT JOIN event_retention_state s ON s.singleton
       GROUP BY s.last_deleted_sequence`
    );
    const row = result.rows[0];
    const earliest =
      row?.earliest_sequence == null ? null : Number(row.earliest_sequence);
    const latest = row?.latest_sequence == null ? 0 : Number(row.latest_sequence);
    const lastDeleted = Number(row?.last_deleted_sequence ?? 0);
    return {
      earliestSequence: earliest,
      latestSequence: Math.max(latest, lastDeleted),
      replayTruncated: afterSequence < lastDeleted
    };
  }

  async getIdempotency(key: string): Promise<{
    requestHash: string;
    state: "pending" | "completed" | "unknown";
    statusCode: number | null;
    response: unknown;
    updatedAt: Date | string;
  } | null> {
    const result = await this.pool.query(
      `SELECT request_hash AS "requestHash", state, status_code AS "statusCode",
              response, updated_at AS "updatedAt"
       FROM send_idempotency WHERE idempotency_key=$1`,
      [key]
    );
    return result.rows[0] ?? null;
  }

  async beginIdempotency(key: string, requestHash: string): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO send_idempotency (idempotency_key, request_hash, state)
       VALUES ($1,$2,'pending') ON CONFLICT DO NOTHING`,
      [key, requestHash]
    );
    return result.rowCount === 1;
  }

  async completeIdempotency(
    key: string,
    statusCode: number,
    response: unknown,
    state: "completed" | "unknown"
  ): Promise<void> {
    await this.pool.query(
      `UPDATE send_idempotency
       SET state=$2, status_code=$3, response=$4, updated_at=now()
       WHERE idempotency_key=$1`,
      [key, state, statusCode, response]
    );
  }

  async deleteIdempotency(key: string): Promise<void> {
    await this.pool.query(
      "DELETE FROM send_idempotency WHERE idempotency_key=$1 AND state='pending'",
      [key]
    );
  }

  async cleanup(
    messageDays: number,
    eventDays: number,
    idempotencyDays: number
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (idempotencyDays > 0) {
        await client.query(
          `DELETE FROM send_idempotency
           WHERE state <> 'pending'
             AND updated_at < now() - ($1 * interval '1 day')`,
          [idempotencyDays]
        );
      }
      const deletedEvent = await client.query<{
        last_deleted_sequence: string | number | null;
      }>(
        `WITH deleted AS (
           DELETE FROM event_outbox
           WHERE created_at < now() - ($1 * interval '1 day')
           RETURNING sequence
         )
         SELECT max(sequence) AS last_deleted_sequence FROM deleted`,
        [eventDays]
      );
      const lastDeleted = deletedEvent.rows[0]?.last_deleted_sequence;
      if (lastDeleted != null) {
        await client.query(
          `UPDATE event_retention_state
           SET last_deleted_sequence=greatest(last_deleted_sequence, $1),
               updated_at=now()
           WHERE singleton`,
          [lastDeleted]
        );
      }
      if (messageDays > 0) {
        await client.query(
          `DELETE FROM messages WHERE sent_at < now() - ($1 * interval '1 day')`,
          [messageDays]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async insertEvent(
    client: Queryable,
    type: ApiEvent["type"],
    aggregateId: string,
    data: ApiEvent["data"]
  ): Promise<ApiEvent> {
    const result = await client.query<EventRow>(
      `INSERT INTO event_outbox (event_id, event_type, aggregate_id, payload)
       VALUES ($1,$2,$3,$4)
       RETURNING sequence, event_id, event_type, payload, created_at`,
      [randomUUID(), type, aggregateId, data]
    );
    const row = result.rows[0];
    if (!row) throw new Error("Event insert returned no row");
    return eventFromRow(row);
  }
}
