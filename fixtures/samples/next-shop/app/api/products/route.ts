import type { NextRequest } from "next/server";
import { products } from "@/lib/store";

export function GET(request: NextRequest) {
  const category = request.nextUrl.searchParams.get("category");
  return Response.json(products.filter((p) => !category || p.category === category));
}
