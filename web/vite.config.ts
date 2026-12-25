import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

const target = `http://127.0.0.1:${process.env.KMALU_WEB_PORT ?? 3860}`;

export default defineConfig({
  plugins: [vue()],
  build: { assetsInlineLimit: 0 },
  server: {
    proxy: {
      "/api": target,
      "/login": target,
      "/ws": { target, ws: true },
    },
  },
});
