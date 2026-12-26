import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'vellum-font-subsets',
      enforce: 'pre',
      transform(css, id) {
        // Fontsource's single-subset files omit unicode-range. Restore the package's
        // own coverage so Latin pages don't download every extended face as well.
        const subset = id.match(/\/@fontsource\/[^/]+\/(latin(?:-ext)?)-\d+(?:-italic)?\.css$/)?.[1];
        if (!subset) return;
        const ranges = JSON.parse(readFileSync(join(dirname(id), 'unicode.json'), 'utf8'));
        // All browsers targeted by this Vite build support WOFF2.
        return css.replace(/,\s*url\([^)]+\.woff\) format\('woff'\)/g, '')
          .replace('@font-face {', `@font-face { unicode-range: ${ranges[subset]};`);
      },
    },
  ],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
      '/health': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
      '/auth': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
  preview: {
    port: 4173,
    host: '127.0.0.1',
    proxy: {},
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
