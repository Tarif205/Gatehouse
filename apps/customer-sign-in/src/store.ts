/**
 * Where the sign-in service keeps what it has to remember, in PostgreSQL.
 *
 * What an assistant or a browser holds is never in the table, only its hash. So whoever reads the
 * table cannot use anybody's connection.
 */
import { createHash } from "node:crypto";
import type { Adapter, AdapterPayload } from "oidc-provider";
import type postgres from "postgres";

export type Sql = postgres.Sql;

/** An assistant may ask twice at once, as two windows do. Later than this, a used pass is a stolen one. */
const SECOND_USE_SECONDS = 10;
const hashOf = (id: string) => createHash("sha256").update(id).digest("base64url");

export const makeStore = (sql: Sql) =>
  class Store implements Adapter {
    model: string;
    constructor(model: string) {
      this.model = model;
    }

    async upsert(id: string, payload: AdapterPayload, expiresIn?: number) {
      const { jti: _itself, ...rest } = payload;
      const until = expiresIn ? new Date(Date.now() + expiresIn * 1000) : null;
      await sql`
        insert into sign_in_store (model, id_hash, payload, grant_id, expires_at)
        values (${this.model}, ${hashOf(id)}, ${sql.json(rest as never)}, ${payload.grantId ?? null}, ${until})
        on conflict (model, id_hash) do update set payload = excluded.payload,
          grant_id = excluded.grant_id, expires_at = excluded.expires_at`;
    }

    async find(id: string): Promise<AdapterPayload | undefined> {
      const [row] = await sql`
        select payload, consumed_at < now() - make_interval(secs => ${SECOND_USE_SECONDS}) as used
        from sign_in_store where model = ${this.model} and id_hash = ${hashOf(id)}
          and (expires_at is null or expires_at > now())`;
      // A code for a pass is different: that one works once, and never again.
      const used = row && (this.model === "AuthorizationCode" ? row.used !== null : row.used);
      return row && { ...row.payload, jti: id, ...(used && { consumed: true }) };
    }

    async consume(id: string) {
      await sql`
        update sign_in_store set consumed_at = coalesce(consumed_at, now())
        where model = ${this.model} and id_hash = ${hashOf(id)}`;
    }

    async destroy(id: string) {
      await sql`delete from sign_in_store where model = ${this.model} and id_hash = ${hashOf(id)}`;
    }

    async revokeByGrantId(grantId: string) {
      await sql`delete from sign_in_store where grant_id = ${grantId}`;
    }

    // Only for a browser that stays signed in, and for devices. This service has neither.
    async findByUid() {
      return undefined;
    }
    async findByUserCode() {
      return undefined;
    }
  };

/** Takes out what has run out, and assistants that introduced themselves and never came back. */
export async function cleanUp(sql: Sql) {
  await sql`delete from sign_in_store where expires_at < now()`;
  await sql`
    delete from sign_in_store where model = 'Client' and created_at < now() - interval '1 day'
      and not exists (
        select 1 from assistant_connection c
        where c.client_id = payload->>'client_id' and c.ended_at is null and c.expires_at > now())`;
}
