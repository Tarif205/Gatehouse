import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { orders, products } from "../store.js";
import type { NewOrder } from "./orders.dto.js";

@Injectable()
export class OrdersService {
  listOf(customer: string) {
    return orders.filter((o) => o.customer === customer);
  }

  create({ productId, quantity }: NewOrder, customer: string) {
    if (!products.some((p) => p.id === productId)) throw new NotFoundException("no such product");
    const order = { id: orders.length + 1, customer, productId, quantity, status: "placed" };
    orders.push(order);
    return order;
  }

  cancel(orderId: number) {
    const order = this.find(orderId);
    if (order.status === "sent") throw new ConflictException("this order was already sent");
    order.status = "cancelled";
    return order;
  }

  /** The order with this number, when it is one of this customer. */
  findFor(orderId: number, customer: string) {
    const order = this.find(orderId);
    if (order.customer !== customer) throw new NotFoundException("no such order");
    return order;
  }

  private find(orderId: number) {
    const order = orders.find((o) => o.id === orderId);
    if (!order) throw new NotFoundException("no such order");
    return order;
  }
}
