import { type CanActivate, type ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";
import { customerFromPass } from "./passes.js";

/** Refuses a request without a valid customer pass, and says who the customer is. */
@Injectable()
export class CustomerGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const customer = await customerFromPass(request.headers["x-platform-identity"]);
    if (!customer) throw new UnauthorizedException("sign in first");
    request.customer = customer;
    return true;
  }
}
