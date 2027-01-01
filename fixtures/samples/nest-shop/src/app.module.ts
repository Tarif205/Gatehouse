import { Module } from "@nestjs/common";
import { CustomersModule } from "./customers/customers.module.js";
import { OrdersModule } from "./orders/orders.module.js";
import { ProductsModule } from "./products/products.module.js";

@Module({ imports: [ProductsModule, OrdersModule, CustomersModule] })
export class AppModule {}
