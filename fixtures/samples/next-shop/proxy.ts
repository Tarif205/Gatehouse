import { type NextRequest, NextResponse } from "next/server";
import { customerFromPass } from "./lib/passes";

/** Refuses a request without a valid customer pass, and says who the customer is. */
export async function proxy(request: NextRequest) {
  const customer = await customerFromPass(request.headers.get("x-platform-identity") ?? undefined);
  if (!customer) return NextResponse.json({ error: "sign in first" }, { status: 401 });
  const headers = new Headers(request.headers);
  headers.set("x-customer", customer); // instead of one that a caller may have sent
  return NextResponse.next({ request: { headers } });
}

export const config = { matcher: ["/api/orders/:path*", "/api/customers/:path*"] };
