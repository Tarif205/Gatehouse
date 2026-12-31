import type { Request, Response } from "express";
import { orders, products } from "../store.js";

export function list(_req: Request, res: Response) {
  res.json(orders.filter((o) => o.customer === res.locals.customer));
}

export function create(req: Request, res: Response) {
  const { productId, quantity } = req.body;
  if (!productId || !quantity) return res.status(400).json({ error: "productId and quantity are needed" });
  if (!products.some((p) => p.id === productId)) return res.status(404).json({ error: "no such product" });
  const order = {
    id: orders.length + 1,
    customer: res.locals.customer,
    productId,
    quantity,
    status: "placed",
  };
  orders.push(order);
  res.status(201).json(order);
}

export function cancel(req: Request, res: Response) {
  const order = orders.find((o) => o.id === Number(req.body.orderId));
  if (!order || order.customer !== res.locals.customer) {
    return res.status(404).json({ error: "no such order" });
  }
  if (order.status === "sent") return res.status(409).json({ error: "this order was already sent" });
  order.status = "cancelled";
  res.json(order);
}

export function show(req: Request, res: Response) {
  const order = orders.find((o) => o.id === Number(req.params.orderId));
  if (!order) return res.status(404).json({ error: "no such order" });
  res.json(order);
}

export function delivery(req: Request, res: Response) {
  const order = orders.find((o) => o.id === Number(req.params.orderId));
  if (!order || order.customer !== res.locals.customer) {
    return res.status(404).json({ error: "no such order" });
  }
  res.json({ orderId: order.id, status: order.status });
}

export function ofCustomer(req: Request, res: Response) {
  if (req.params.customerId !== res.locals.customer)
    return res.status(403).json({ error: "not your account" });
  res.json(orders.filter((o) => o.customer === req.params.customerId));
}
