import { IsInt, Min } from "class-validator";

export class NewOrder {
  @IsInt()
  productId!: number;

  @IsInt()
  @Min(1)
  quantity!: number;
}

export class CancelOrder {
  @IsInt()
  orderId!: number;
}
