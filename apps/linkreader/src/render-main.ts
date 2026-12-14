/** `POST /render {url}`, one link at a time. Only the API can reach it (they share a network of their own). */
import http from 'node:http';
import { renderLink, RenderError } from './render.ts';

const opts = { chromiumPath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', proxy: process.env.FILTER_PROXY ?? 'http://linkfilter:3129' };
const MAX_WAITING = 3;
let queue: Promise<unknown> = Promise.resolve();
let waiting = 0;

function reply(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') return reply(res, 200, { ok: true });
  if (req.method !== 'POST' || req.url !== '/render') return reply(res, 404, { error: 'not_found' });
  let raw = '';
  req.on('data', (chunk: Buffer) => { raw += chunk; if (raw.length > 8_000) req.destroy(); });
  req.on('end', () => {
    let url = '';
    try { url = String((JSON.parse(raw) as { url?: unknown }).url ?? ''); } catch { /* checked below */ }
    if (!/^https:\/\/\S+$/i.test(url)) return reply(res, 400, { error: 'failed' });
    if (waiting >= MAX_WAITING) return reply(res, 429, { error: 'busy' });
    waiting++;
    queue = queue.then(async () => {
      try {
        const r = await renderLink(url, opts);
        reply(res, 200, r.kind === 'file' ? { fileBase64: r.file.toString('base64') } : { text: r.text, pdfBase64: r.pdf.toString('base64') });
      } catch (e) {
        // Only the code: browser errors quote the address, and a receipt link is private.
        const code = e instanceof RenderError ? e.code : 'failed';
        process.stderr.write(`linkreader: ${code}\n`);
        reply(res, 422, { error: code });
      } finally {
        waiting--;
      }
    });
  });
});
server.listen(Number(process.env.PORT ?? 4300), '0.0.0.0', () => process.stdout.write('linkreader: listening\n'));
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit(0));
