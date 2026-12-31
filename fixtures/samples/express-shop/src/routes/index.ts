import { Router } from "express";
import { requireCustomer } from "../middleware/customer.js";
import { customersRouter } from "./customers.js";
import { ordersRouter } from "./orders.js";
import { productsRouter } from "./products.js";

const api = Router();
api.use("/products", productsRouter);
api.use("/orders", ordersRouter);
api.use("/customers", requireCustomer, customersRouter);

export default api;
