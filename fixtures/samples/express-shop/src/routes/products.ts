import { Router } from "express";
import { products } from "../store.js";

export const productsRouter = Router();

productsRouter.get("/", (req, res) => {
  const { category } = req.query;
  res.json(products.filter((p) => !category || p.category === category));
});
