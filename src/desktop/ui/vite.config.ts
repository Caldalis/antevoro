import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

// 界面的构建：产物是 dist/desktop 里的静态页面，壳用 file:// 打开，所以资源路径要相对
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  plugins: [react(), tailwindcss()],
  css: { postcss: { plugins: [] } },
  build: { outDir: fileURLToPath(new URL('../../../dist/desktop', import.meta.url)), emptyOutDir: true, chunkSizeWarningLimit: 1200 },
});
