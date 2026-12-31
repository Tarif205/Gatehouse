import { Controller, Get } from "@nestjs/common";

@Controller("products")
export class ProductsController {
  @Get()
  list() {
    return [{ id: 1, name: "Rice" }];
  }
}
