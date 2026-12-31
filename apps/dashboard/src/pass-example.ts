/**
 * The code a developer copies to check the pass. A test runs these very lines against a real pass
 * from the runtime (tests/check-the-pass.test.ts there), so do not change them without it.
 */
export type PassFacts = {
  /** As the app reads it. */
  header: string;
  audience: string;
  issuer: string;
  /** Where Gatehouse publishes its public key. */
  keys: string;
};
export const PASS_DEFAULTS = {
  header: "X-Platform-Identity",
  issuer: "https://platform.local",
  keys: "http://localhost:8420/.well-known/jwks.json",
};

export const checkThePass = (f: PassFacts) => `import { createRemoteJWKSet, jwtVerify } from "jose";

const keys = createRemoteJWKSet(new URL(${JSON.stringify(f.keys)}));

// Refuses a call without a valid pass, and remembers who the customer is.
export async function requireCustomer(req, res, next) {
  try {
    const pass = req.headers[${JSON.stringify(f.header.toLowerCase())}];
    const { payload } = await jwtVerify(pass, keys, {
      issuer: ${JSON.stringify(f.issuer)},
      audience: ${JSON.stringify(f.audience)},
      algorithms: ["EdDSA"],
      requiredClaims: ["sub", "exp"],
    });
    req.customerId = payload.sub;
  } catch {
    return res.status(401).json({ error: "sign in first" });
  }
  next();
}
`;

export const CHECK_THE_OWNER = `app.get("/orders/:orderId", requireCustomer, async (req, res) => {
  const order = await findOrder(req.params.orderId);
  if (!order || order.customerId !== req.customerId) {
    return res.status(404).json({ error: "no such order" });
  }
  res.json(order);
});

app.get("/users/:userId/orders", requireCustomer, async (req, res) => {
  if (req.params.userId !== req.customerId) {
    return res.status(403).json({ error: "not your account" });
  }
  res.json(await ordersOf(req.customerId));
});
`;
