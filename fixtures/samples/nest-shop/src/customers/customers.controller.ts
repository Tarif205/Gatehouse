import { Controller, ForbiddenException, Get, Param, UseGuards } from "@nestjs/common";
import { Customer } from "../auth/customer.decorator.js";
import { CustomerGuard } from "../auth/customer.guard.js";
import type { OrdersService } from "../orders/orders.service.js";

@Controller("customers/:customerId")
@UseGuards(CustomerGuard)
export class CustomersController {
  constructor(private readonly orders: OrdersService) {}

  @Get("orders")
  list(@Param("customerId") customerId: string, @Customer() customer: string) {
    if (customerId !== customer) throw new ForbiddenException("not your account");
    return this.orders.listOf(customerId);
  }
}
