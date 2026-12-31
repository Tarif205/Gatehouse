import type { FastifyInstance } from "fastify";
import { orders } from "../store.js";

export async function customerRoutes(app: FastifyInstance) {
  app.route<{ Params: { customerId: string } }>({
    method: "GET",
    url: "/:customerId/orders",
    preHandler: app.requireCustomer,
    handler: async (request, reply) => {
      const { customerId } = request.params;
      if (customerId !== request.customer) return reply.code(403).send({ error: "not your account" });
      return orders.filter((o) => o.customer === customerId);
    },
  });
}
