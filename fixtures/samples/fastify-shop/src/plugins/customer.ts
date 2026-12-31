import type { FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { customerFromPass } from "../passes.js";

declare module "fastify" {
  interface FastifyInstance {
    requireCustomer(request: FastifyRequest, reply: FastifyReply): Promise<unknown>;
  }
  interface FastifyRequest {
    customer: string;
  }
}

export const customerPlugin = fp(async (app) => {
  app.decorateRequest("customer", "");
  /** Refuses a request without a valid customer pass, and says who the customer is. */
  app.decorate("requireCustomer", async (request: FastifyRequest, reply: FastifyReply) => {
    const pass = request.headers["x-platform-identity"];
    const customer = await customerFromPass(typeof pass === "string" ? pass : undefined);
    if (!customer) return reply.code(401).send({ error: "sign in first" });
    request.customer = customer;
  });
});
