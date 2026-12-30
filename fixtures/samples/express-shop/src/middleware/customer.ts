import type { NextFunction, Request, Response } from "express";
import { customerFromPass } from "../passes.js";

/** Refuses a request without a valid customer pass, and says who the customer is. */
export async function requireCustomer(req: Request, res: Response, next: NextFunction) {
  const customer = await customerFromPass(req.header("X-Platform-Identity"));
  if (!customer) return res.status(401).json({ error: "sign in first" });
  res.locals.customer = customer;
  next();
}
