import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Demo build: the real web app (apps/web/src, unchanged) with its API client swapped for an in-browser mock.
 * Output is plain static files with relative paths (works on GitHub Pages under any sub-path).
 */
const here = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(here, '../apps/web/src');
const SWAP: Record<string, string> = {
  [resolve(WEB, 'lib/api.ts')]: resolve(here, 'src/mock/api.ts'),
};

function demoSwap(): Plugin {
  return {
    name: 'fintrack-demo-swap',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer || !source.startsWith('.')) return null;
      const target = SWAP[resolve(dirname(importer), source)];
      return target ?? null;
    },
    // Absolute asset paths of the app become relative, so the site works from a sub-folder.
    transform(code, id) {
      if (!id.startsWith(WEB)) return null;
      if (!code.includes('/logos/') && !code.includes("'/sw.js'")) return null;
      return code.replaceAll('`/logos/', '`./logos/').replaceAll("'/sw.js'", "'./sw-none.js'");
    },
  };
}

export default defineConfig({
  root: here,
  base: './',
  plugins: [demoSwap(), react(), tailwind()],
  define: { __MEMBER__: 'false' },
  server: { fs: { allow: [resolve(here, '..')] } },
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, chunkSizeWarningLimit: 4000 },
});
