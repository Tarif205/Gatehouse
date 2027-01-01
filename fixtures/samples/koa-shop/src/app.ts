import Router from "@koa/router";
import Koa from "koa";

const router = new Router();

router.get("/api/products", (ctx) => {
  ctx.body = [{ id: 1, name: "Rice" }];
});

new Koa().use(router.routes()).listen(3000);
