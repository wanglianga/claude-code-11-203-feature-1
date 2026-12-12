import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 本地复核入口：开发与预览均绑定 127.0.0.1；构建使用相对 base，dist 可直接静态托管。
export default defineConfig({
  plugins: [react()],
  base: './',
  server: {
    host: '127.0.0.1',
    port: 5173,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
  },
});
