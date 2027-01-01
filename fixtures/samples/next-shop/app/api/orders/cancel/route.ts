import { z } from "zod";
import { findOrder } from "@/lib/orders";

const cancelOrder = z.object({ orderId: z.number().int() });

export async function POST(request: Request) {
  const asked = cancelOrder.safeParse(await request.json());
  if (!asked.success) return Response.json({ error: "orderId is needed" }, { status: 400 });
  const order = findOrder(asked.data.orderId, request.headers.get("x-customer"));
  if (!order) return Response.json({ error: "no such order" }, { status: 404 });
  if (order.status === "sent") {
    return Response.json({ error: "this order was already sent" }, { status: 409 });
  }
  order.status = "cancelled";
  return Response.json(order);
}
