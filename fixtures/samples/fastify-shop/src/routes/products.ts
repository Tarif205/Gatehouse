import type { FastifyInstance } from "fastify";
import { products } from "../store.js";

export async function productRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { category?: string } }>(
    "/",
    { schema: { querystring: { type: "object", properties: { category: { type: "string" } } } } },
    async (request) => {
      const { category } = request.query;
      return products.filter((p) => !category || p.category === category);
    },
  );
}
