import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

const target = `http://127.0.0.1:${process.env.KMALU_WEB_PORT ?? 3860}`;

export default defineConfig({
  plugins: [vue()],
  build: { assetsInlineLimit: 0 },
  server: {
    proxy: {
      "/api": { target, changeOrigin: true },
      "/login": { target, changeOrigin: true },
      "/ws": {
        target, changeOrigin: true, ws: true,
        configure(proxy) {
          // Only translate the dev page's own origin. Keep the daemon's origin check for other sites.
          proxy.on("proxyReqWs", (out, req) => {
            if (req.headers.origin === `http://${req.headers.host}`) out.setHeader("Origin", target);
            else out.removeHeader("Origin");
          });
        },
      },
    },
  },
});
