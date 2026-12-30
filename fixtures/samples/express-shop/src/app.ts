import express from "express";
import { requireCustomer } from "./middleware/customer.js";
import { partners } from "./partners.js";
import api from "./routes/index.js";

const app = express();
app.use(express.json());
app.use("/api/orders", requireCustomer);
app.use("/api", api);

for (const partner of partners) app.use(partner.path, partner.router);

app.listen(3000);
