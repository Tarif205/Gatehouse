import { Router } from "express";
import * as orders from "../controllers/orders.js";

export const ordersRouter = Router();

ordersRouter.route("/").get(orders.list).post(orders.create);
ordersRouter.post("/cancel", orders.cancel);
ordersRouter.get("/:orderId", orders.show);
ordersRouter.get("/:orderId/delivery", orders.delivery);
