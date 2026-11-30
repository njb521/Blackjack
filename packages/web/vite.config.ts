import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // 相对路径：打包产物可以直接丢到任意子目录下运行
  base: './',
  build: { target: 'es2022' },
  server: {
    port: 5173,
    proxy: {
      // 开发时前端 5173、后端 3000，用代理把 /api 和 WebSocket 一起转过去
      '/api': { target: 'http://localhost:3000', changeOrigin: false },
      '/ws': { target: 'ws://localhost:3000', ws: true },
    },
  },
});
