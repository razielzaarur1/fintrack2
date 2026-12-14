/**
 * Draws the app logos people can choose from into apps/web/public/logos/<id>/ (icon, phone icons, status bar icon, manifest).
 * Run after changing a drawing: node scripts/make-logos.mjs <path to a Chromium binary>
 * The ids are also listed in apps/web/src/lib/logo.ts and in the two nginx configurations.
 */
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const OUT = path.join(import.meta.dirname, '../apps/web/public/logos');
const line = (d, color, width) => `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
const COLOR = '<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8b5cf6"/><stop offset=".5" stop-color="#5b74f5"/><stop offset="1" stop-color="#16c8e6"/></linearGradient>';
const DARK = '<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#161c3a"/><stop offset="1" stop-color="#070b16"/></linearGradient>';
const INK = '<linearGradient id="ink" gradientUnits="userSpaceOnUse" x1="130" y1="400" x2="400" y2="110"><stop offset="0" stop-color="#8b5cf6"/><stop offset="1" stop-color="#22d3ee"/></linearGradient>';

/** Drawings that reach further to the right than to the left. */
const middle = (body) => `<g transform="translate(-20 5)">${body}</g>`;
const f = (c) => line('M184 392V232q0-38 36-50L330 146', c, 54) + line('M190 304l106-35', c, 54);
const arrow = (a, b) => middle(line('M138 384V214a50 50 0 0 1 50-50h44a62 62 0 0 1 62 62v78', a, 40) + line('M216 244v140h94a62 62 0 0 0 62-62V120M330 160l42-44 42 44', b, 40));
const ring = (c) => line('M256 118A138 138 0 1 0 381 314', c, 46) + line('M196 300l48-52 38 30 106-122M318 138h78v78', c, 36);
const LOGOS = {
  a: { bg: COLOR, draw: f('#fff'), mono: f('#fff') },
  b: { bg: DARK + INK, draw: middle(line('M184 392V232q0-38 36-50L330 146', 'url(#ink)', 54) + line('M190 304l94-31', 'url(#ink)', 54) + '<circle cx="366" cy="246" r="29" fill="#22d3ee"/>'), mono: f('#fff') },
  c: { bg: COLOR, draw: line('M146 372V196a50 50 0 0 1 50-50h58a62 62 0 0 1 62 62v84', '#fff', 40) + `<g opacity=".62">${line('M231 226v146h73a62 62 0 0 0 62-62V150', '#fff', 40)}</g>`,
    mono: line('M146 372V196a50 50 0 0 1 50-50h58a62 62 0 0 1 62 62v84', '#fff', 40) + line('M231 226v146h73a62 62 0 0 0 62-62V150', '#fff', 40) },
  d: { bg: COLOR, draw: arrow('#fff', '#fff'), mono: arrow('#fff', '#fff') },
  e: { bg: DARK, draw: arrow('#8b6cf8', '#22d3ee'), mono: arrow('#fff', '#fff') },
  // The one used until something else is chosen. Also drawn in apps/web/src/components/icons.tsx.
  f: { bg: COLOR, draw: ring('#fff'), mono: ring('#fff') },
  h: { bg: DARK, draw: line('M132 384V212a58 58 0 0 1 58-58h50a58 58 0 0 1 58 58v76', '#8f74ff', 46) + line('M215 226v100a58 58 0 0 0 58 58h50a58 58 0 0 0 58-58V128', '#22d3ee', 46),
    mono: line('M132 384V212a58 58 0 0 1 58-58h50a58 58 0 0 1 58 58v76', '#fff', 44) + line('M215 226v100a58 58 0 0 0 58 58h50a58 58 0 0 0 58-58V128', '#fff', 44) },
};
const svg = (body, box = '0 0 512 512') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}">${body}</svg>`;

const browser = await puppeteer.launch({ executablePath: process.argv[2], args: ['--no-sandbox'] });
const page = await browser.newPage();
for (const [id, l] of Object.entries(LOGOS)) {
  const dir = path.join(OUT, id);
  fs.mkdirSync(dir, { recursive: true });
  const on = (radius, body) => svg(`<defs>${l.bg}</defs><rect width="512" height="512" rx="${radius}" fill="url(#bg)"/>${body}`);
  const icon = on(118, l.draw);
  fs.writeFileSync(path.join(dir, 'icon.svg'), `${icon}\n`);
  const png = async (name, size, source) => {
    await page.setViewport({ width: size, height: size });
    await page.setContent(`<style>*{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${source}`);
    await page.screenshot({ path: path.join(dir, `${name}.png`), omitBackground: true });
  };
  await png('icon-192', 192, icon);
  await png('icon-512', 512, icon);
  // Android cuts this one to its own shape, so the drawing stays inside the middle circle.
  await png('maskable-512', 512, on(0, `<g transform="translate(30.7 30.7) scale(.88)">${l.draw}</g>`));
  await png('apple-touch-icon', 180, on(0, l.draw));
  await png('badge-96', 96, svg(l.mono, '84 84 344 344'));
  const at = `/logos/${id}`;
  fs.writeFileSync(path.join(dir, 'manifest.webmanifest'), `${JSON.stringify({
    id: '/', name: 'FinTrack', short_name: 'FinTrack', lang: 'he', dir: 'rtl', start_url: '/', scope: '/', display: 'standalone', background_color: '#070b16', theme_color: '#070b16',
    icons: [{ src: `${at}/icon-192.png`, sizes: '192x192', type: 'image/png' }, { src: `${at}/icon-512.png`, sizes: '512x512', type: 'image/png' }, { src: `${at}/maskable-512.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' }],
  }, null, 2)}\n`);
}
await browser.close();
