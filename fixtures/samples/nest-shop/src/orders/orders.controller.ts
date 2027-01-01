import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, UseGuards } from "@nestjs/common";
import { Customer } from "../auth/customer.decorator.js";
import { CustomerGuard } from "../auth/customer.guard.js";
import type { CancelOrder, NewOrder } from "./orders.dto.js";
import type { OrdersService } from "./orders.service.js";

@Controller("orders")
@UseGuards(CustomerGuard)
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get()
  list(@Customer() customer: string) {
    return this.orders.listOf(customer);
  }

  @Post()
  create(@Body() order: NewOrder, @Customer() customer: string) {
    return this.orders.create(order, customer);
  }

  @Post("cancel")
  @HttpCode(200)
  cancel(@Body() { orderId }: CancelOrder) {
    return this.orders.cancel(orderId);
  }

  @Get(":orderId")
  show(@Param("orderId", ParseIntPipe) orderId: number, @Customer() customer: string) {
    return this.orders.findFor(orderId, customer);
  }

  @Get(":orderId/delivery")
  delivery(@Param("orderId", ParseIntPipe) orderId: number, @Customer() customer: string) {
    const { id, status } = this.orders.findFor(orderId, customer);
    return { orderId: id, status };
  }
}
