/**
 * The worker's own database client. Containers share the database, never code: the tool
 * runtime has its own client, and so does the request handler.
 */
import postgres from "postgres";

export function connect(url = process.env.DATABASE_URL) {
  if (!url) throw new Error("DATABASE_URL is not set");
  return postgres(url, { max: 4, onnotice: () => {} });
}

export type Sql = ReturnType<typeof connect>;
