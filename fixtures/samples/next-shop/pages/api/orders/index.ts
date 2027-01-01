import type { NextApiRequest, NextApiResponse } from "next";
import { z } from "zod";
import { orders, products } from "@/lib/store";

const newOrder = z.object({ productId: z.number().int(), quantity: z.number().int().min(1) });

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method === "GET") return list(req, res);
  if (req.method === "POST") return create(req, res);
  res.setHeader("Allow", "GET, POST").status(405).end();
}

function list(req: NextApiRequest, res: NextApiResponse) {
  const { status } = req.query;
  res.json(orders.filter((o) => !status || o.status === status));
}

function create(req: NextApiRequest, res: NextApiResponse) {
  const asked = newOrder.safeParse(req.body);
  if (!asked.success) return res.status(400).json({ error: "productId and quantity are needed" });
  const { productId, quantity } = asked.data;
  if (!products.some((p) => p.id === productId)) return res.status(404).json({ error: "no such product" });
  const customer = String(req.headers["x-customer"]);
  const order = { id: orders.length + 1, customer, productId, quantity, status: "placed" };
  orders.push(order);
  res.status(201).json(order);
}
