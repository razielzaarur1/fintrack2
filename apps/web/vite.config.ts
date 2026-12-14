import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';

// `vite build`            → main site (dist/, served by the Tailscale nginx)
// `vite build --mode member` → the additional user's site (dist-member/, served by its own nginx)
// `vite build --mode tma` → Telegram Mini App (dist-tma/, served under /tma/ by the TMA server)
export default defineConfig(({ mode }) => mode === 'tma'
  ? {
      plugins: [react(), tailwind()],
      base: '/tma/',
      publicDir: false,
      build: { outDir: 'dist-tma', sourcemap: false, rollupOptions: { input: { index: 'tma.html' } } },
    }
  : mode === 'member'
  ? {
      plugins: [react(), tailwind()],
      define: { __MEMBER__: 'true' },
      build: { outDir: 'dist-member', sourcemap: false, rollupOptions: { input: { index: 'member.html' } } },
      preview: { proxy: { '/api': { target: 'http://127.0.0.1:4400', changeOrigin: false } } },
    }
  : {
      plugins: [react(), tailwind()],
      define: { __MEMBER__: 'false' },
      build: { outDir: 'dist', sourcemap: false, rollupOptions: { input: { main: 'index.html' } } },
      server: { proxy: { '/api': 'http://127.0.0.1:4000', '/tma/api': 'http://127.0.0.1:4100' } },
      preview: { proxy: { '/api': 'http://127.0.0.1:4000' } },
    });
