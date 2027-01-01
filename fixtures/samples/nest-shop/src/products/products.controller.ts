import { Controller, Get, NotFoundException, Query } from "@nestjs/common";
import { products } from "../store.js";

@Controller("products")
export class ProductsController {
  @Get()
  list(@Query("category") category?: string) {
    return products.filter((p) => !category || p.category === category);
  }

  @Get("pictures/*path")
  picture() {
    throw new NotFoundException();
  }
}
