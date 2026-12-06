import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import pkg from "./package.json";

// devUrl port in src-tauri/tauri.conf.json must equal this port (3000).
export default defineConfig({
  plugins: [react(), tailwindcss()],
  // 版本号构建时从 package.json 注入（发版三文件同步升版，前端零依赖运行时 API）
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  server: {
    port: 3000,
    strictPort: true,
  },
  build: {
    target: "es2022",
  },
});
