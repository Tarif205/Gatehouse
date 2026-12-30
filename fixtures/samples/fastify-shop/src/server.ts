import Fastify from "fastify";

const app = Fastify();
const products = [{ id: 1, name: "Rice" }];

app.get("/products", async () => products);

app.listen({ port: 3000 });
