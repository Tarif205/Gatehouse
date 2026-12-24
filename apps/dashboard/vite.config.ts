import tailwind from "@tailwindcss/vite";
import { defineConfig } from "vite";
export default defineConfig({
  plugins: [tailwind()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    cors: false,
    proxy: {
      "/projects/": {
        target: "http://127.0.0.1:8421",
        bypass(req) {
          if (
            req.method !== "GET" &&
            (req.headers.origin !== "http://" + req.headers.host ||
              req.headers["content-type"] !== "application/json")
          ) {
            return false;
          }
        },
      },
    },
  },
});
