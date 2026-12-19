/**
 * This app's own connection to Storage.
 *
 * The containers share the DATABASE, not code (blueprint section 5): the request handler
 * writes access settings, the tool runtime reads them. The table definitions live in one
 * place - the tool runtime's `db/push.ts` - and are never redefined here.
 */
import postgres from "postgres";

export function makeSql(url = process.env.DATABASE_URL) {
  if (!url) throw new Error("DATABASE_URL is not set");
  return postgres(url, { max: 5, onnotice: () => {} });
}
export type Sql = ReturnType<typeof makeSql>;
