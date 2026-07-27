import type pg from "pg";
import {
  BufferJSON,
  initAuthCreds,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
  type SignalKeyStore
} from "baileys";
import { decryptJson, encryptJson } from "../lib/crypto.js";

function encodeForStorage(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer)) as unknown;
}

function decodeFromStorage<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value), BufferJSON.reviver) as T;
}

export async function createPostgresAuthState(
  pool: pg.Pool,
  encryptionKey: Buffer
): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  clear: () => Promise<void>;
}> {
  async function read<T>(category: string, id: string): Promise<T | null> {
    const result = await pool.query<{
      ciphertext: Buffer;
      iv: Buffer;
      auth_tag: Buffer;
    }>(
      `SELECT ciphertext, iv, auth_tag
       FROM wa_auth WHERE category=$1 AND key_id=$2`,
      [category, id]
    );
    const row = result.rows[0];
    if (!row) return null;
    const value = decryptJson<unknown>(
      { ciphertext: row.ciphertext, iv: row.iv, authTag: row.auth_tag },
      encryptionKey
    );
    return decodeFromStorage<T>(value);
  }

  async function write(
    queryable: Pick<pg.Pool | pg.PoolClient, "query">,
    category: string,
    id: string,
    value: unknown
  ): Promise<void> {
    const encrypted = encryptJson(encodeForStorage(value), encryptionKey);
    await queryable.query(
      `INSERT INTO wa_auth (category, key_id, ciphertext, iv, auth_tag)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (category, key_id) DO UPDATE SET
         ciphertext=EXCLUDED.ciphertext,
         iv=EXCLUDED.iv,
         auth_tag=EXCLUDED.auth_tag,
         updated_at=now()`,
      [category, id, encrypted.ciphertext, encrypted.iv, encrypted.authTag]
    );
  }

  const creds = (await read<AuthenticationCreds>("creds", "main")) ?? initAuthCreds();

  const keys: SignalKeyStore = {
    async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
      if (ids.length === 0) return {};
      const result = await pool.query<{
        key_id: string;
        ciphertext: Buffer;
        iv: Buffer;
        auth_tag: Buffer;
      }>(
        `SELECT key_id, ciphertext, iv, auth_tag
         FROM wa_auth WHERE category=$1 AND key_id=ANY($2::text[])`,
        [type, ids]
      );
      const values: Partial<Record<string, SignalDataTypeMap[T]>> = {};
      for (const row of result.rows) {
        const decoded = decryptJson<unknown>(
          { ciphertext: row.ciphertext, iv: row.iv, authTag: row.auth_tag },
          encryptionKey
        );
        values[row.key_id] = decodeFromStorage<SignalDataTypeMap[T]>(decoded);
      }
      return values as { [id: string]: SignalDataTypeMap[T] };
    },

    async set(data: SignalDataSet) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const [category, entries] of Object.entries(data)) {
          if (!entries) continue;
          for (const [id, value] of Object.entries(entries)) {
            if (value == null) {
              await client.query(
                "DELETE FROM wa_auth WHERE category=$1 AND key_id=$2",
                [category, id]
              );
            } else {
              await write(client, category, id, value);
            }
          }
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async clear() {
      await pool.query("DELETE FROM wa_auth WHERE category <> 'creds'");
    }
  };

  return {
    state: { creds, keys },
    saveCreds: () => write(pool, "creds", "main", creds),
    clear: () => pool.query("DELETE FROM wa_auth").then(() => undefined)
  };
}
