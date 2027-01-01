import { findOrder } from "@/lib/orders";

type Context = { params: Promise<{ orderId: string }> };

export async function GET(request: Request, { params }: Context) {
  const { orderId } = await params;
  const order = findOrder(Number(orderId), request.headers.get("x-customer"));
  if (!order) return Response.json({ error: "no such order" }, { status: 404 });
  return Response.json({ orderId: order.id, status: order.status });
}
