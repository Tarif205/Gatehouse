import Fastify from "fastify";
import { customerPlugin } from "./plugins/customer.js";
import { customerRoutes } from "./routes/customers.js";
import { orderRoutes } from "./routes/orders.js";
import { productRoutes } from "./routes/products.js";

const app = Fastify();

app.register(customerPlugin);
app.register(
  async (api) => {
    api.register(productRoutes, { prefix: "/products" });
    api.register(orderRoutes, { prefix: "/orders" });
    api.register(customerRoutes, { prefix: "/customers" });
  },
  { prefix: "/api" },
);

app.get("/pictures/*", async (_request, reply) => reply.code(404).send());

app.listen({ port: 3000 });
