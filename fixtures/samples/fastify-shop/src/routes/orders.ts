import type { FastifyInstance } from "fastify";
import { orders, products } from "../store.js";

type OrderId = { Params: { orderId: string } };

const createSchema = {
  body: {
    type: "object",
    required: ["productId", "quantity"],
    properties: { productId: { type: "integer" }, quantity: { type: "integer", minimum: 1 } },
  },
};
const cancelSchema = {
  body: { type: "object", required: ["orderId"], properties: { orderId: { type: "integer" } } },
};

export async function orderRoutes(app: FastifyInstance) {
  app.addHook("onRequest", app.requireCustomer);

  app.get("/", async (request) => orders.filter((o) => o.customer === request.customer));

  app.post<{ Body: { productId: number; quantity: number } }>(
    "/",
    { schema: createSchema },
    async (request, reply) => {
      const { productId, quantity } = request.body;
      if (!products.some((p) => p.id === productId))
        return reply.code(404).send({ error: "no such product" });
      const order = {
        id: orders.length + 1,
        customer: request.customer,
        productId,
        quantity,
        status: "placed",
      };
      orders.push(order);
      return reply.code(201).send(order);
    },
  );

  app.post<{ Body: { orderId: number } }>("/cancel", { schema: cancelSchema }, async (request, reply) => {
    const order = orders.find((o) => o.id === request.body.orderId);
    if (!order || order.customer !== request.customer) {
      return reply.code(404).send({ error: "no such order" });
    }
    if (order.status === "sent") return reply.code(409).send({ error: "this order was already sent" });
    order.status = "cancelled";
    return order;
  });

  app.get<OrderId>("/:orderId", async (request, reply) => {
    const order = orders.find((o) => o.id === Number(request.params.orderId));
    if (!order || order.customer !== request.customer) {
      return reply.code(404).send({ error: "no such order" });
    }
    return order;
  });

  app.get<OrderId>("/:orderId/delivery", async (request, reply) => {
    const order = orders.find((o) => o.id === Number(request.params.orderId));
    if (!order) return reply.code(404).send({ error: "no such order" });
    return { orderId: order.id, status: order.status };
  });
}
