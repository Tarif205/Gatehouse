import { orders } from "./store";

/** The order with this number, when it is one of this customer. */
export function findOrder(orderId: number, customer: string | null) {
  return orders.find((o) => o.id === orderId && o.customer === customer);
}
