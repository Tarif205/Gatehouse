import { orders } from "@/lib/store";

type Context = { params: Promise<{ customerId: string }> };

export async function GET(request: Request, { params }: Context) {
  const { customerId } = await params;
  if (customerId !== request.headers.get("x-customer")) {
    return Response.json({ error: "not your account" }, { status: 403 });
  }
  return Response.json(orders.filter((o) => o.customer === customerId));
}
