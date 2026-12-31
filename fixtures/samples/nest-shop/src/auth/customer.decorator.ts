import { createParamDecorator, type ExecutionContext } from "@nestjs/common";

/** The customer that `CustomerGuard` found in the pass. */
export const Customer = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string => context.switchToHttp().getRequest().customer,
);
