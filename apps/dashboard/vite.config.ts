import tailwind from "@tailwindcss/vite";
import { defineConfig, type ProxyOptions } from "vite";

/** To a program on this computer. A write must come from this page itself, as JSON. */
const local = (port: number): ProxyOptions => ({
  target: "http://127.0.0.1:" + port,
  bypass(req) {
    if (
      req.method !== "GET" &&
      (req.headers.origin !== "http://" + req.headers.host ||
        req.headers["content-type"] !== "application/json")
    ) {
      return false;
    }
  },
});
export default defineConfig({
  plugins: [tailwind()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    cors: false,
    // The last is the demo assistants of the Customer demo page. It exists only locally.
    proxy: { "/projects/": local(8421), "/auth/": local(8421), "/demo/": local(4003) },
  },
});
