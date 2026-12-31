import { Router } from "express";
import * as orders from "../controllers/orders.js";

export const customersRouter = Router();

customersRouter.get("/:customerId/orders", orders.ofCustomer);
