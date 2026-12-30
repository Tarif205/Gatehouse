import { Router } from "express";
import { ordersRouter } from "./orders.js";
import { productsRouter } from "./products.js";

const api = Router();
api.use("/products", productsRouter);
api.use("/orders", ordersRouter);

export default api;
