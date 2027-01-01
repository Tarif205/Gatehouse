/**
 * DEV-ONLY. Adds the apps in fixtures/samples to the local database as projects, so that an analysis
 * of an Express, a Fastify, a NestJS or a Next.js app can be tried on the website. It adds what is missing and changes
 * nothing else. What it adds has no owner yet: `pnpm projects:give sara` gives it to one.
 */
import postgres from "postgres";

if (process.env.NODE_ENV === "production") {
  throw new Error("the sample apps are for development only");
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");

const SAMPLES = [
  { slug: "sample-express", name: "Sample: Express shop", folder: "express-shop" },
  { slug: "sample-fastify", name: "Sample: Fastify shop", folder: "fastify-shop" },
  { slug: "sample-nest", name: "Sample: NestJS shop", folder: "nest-shop" },
  { slug: "sample-next", name: "Sample: Next.js shop", folder: "next-shop" },
  { slug: "sample-koa", name: "Sample: Koa shop", folder: "koa-shop" },
];
const sql = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
for (const s of SAMPLES) {
  const added = await sql`
    insert into project ${sql({
      slug: s.slug,
      name: s.name,
      api_base_url: "http://localhost:3000",
      app_key_secret_name: `APP_KEY_${s.slug.toUpperCase().replaceAll("-", "_")}`,
      owner_contact: "support@example.com",
      source_ref: "HEAD",
      source_subpath: `fixtures/samples/${s.folder}`,
      source_policy: "Customers may look at products, and place, see and cancel only their own orders.",
    })} on conflict (slug) do nothing returning slug`;
  console.log(`${s.name}: ${added.length > 0 ? "added" : "already there, left as it is"}`);
}
console.log("\nTo see the added ones on the website, give them to a developer: pnpm projects:give sara");
await sql.end();
