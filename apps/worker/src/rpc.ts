/**
 * The line between the worker and the scraper sandbox: one JSON message per line over one TCP connection, both ways.
 * A request carries an id and is answered once ({ re, ok, value | error }); a message without an id is a notice.
 */
import type net from 'node:net';

type Handler = (msg: Record<string, unknown>) => Promise<unknown> | unknown;

export interface Peer {
  request<T = unknown>(t: string, body?: Record<string, unknown>): Promise<T>;
  notify(t: string, body?: Record<string, unknown>): void;
  closed: Promise<void>;
}

/** The longest message accepted (a scrape result with a picture of the page fits many times over). */
const MAX_LINE = 64 * 1024 * 1024;

export function peer(socket: net.Socket, handlers: Record<string, Handler>): Peer {
  let next = 1;
  let buf = '';
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const send = (m: Record<string, unknown>) => { if (!socket.destroyed) socket.write(JSON.stringify(m) + '\n'); };

  const closed = new Promise<void>((resolve) => {
    const end = () => {
      for (const w of waiting.values()) w.reject(new Error('the scraper connection closed'));
      waiting.clear();
      resolve();
    };
    socket.once('close', end);
  });
  socket.on('error', () => socket.destroy());

  const handle = async (m: Record<string, unknown>) => {
    if (typeof m.re === 'number') {
      const w = waiting.get(m.re);
      if (!w) return;
      waiting.delete(m.re);
      if (m.ok) w.resolve(m.value);
      else w.reject(new Error(String(m.error ?? 'failed')));
      return;
    }
    const fn = handlers[String(m.t)];
    if (typeof m.id !== 'number') { if (fn) await Promise.resolve(fn(m)).catch(() => {}); return; }
    if (!fn) return send({ re: m.id, ok: false, error: `unknown request ${String(m.t)}` });
    try {
      send({ re: m.id, ok: true, value: (await fn(m)) ?? null });
    } catch (e) {
      send({ re: m.id, ok: false, error: (e as Error).message ?? String(e) });
    }
  };

  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buf += chunk;
    if (buf.length > MAX_LINE) { socket.destroy(); return; }
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m: Record<string, unknown>;
      try { m = JSON.parse(line) as Record<string, unknown>; } catch { socket.destroy(); return; }
      void handle(m);
    }
  });

  return {
    request: <T>(t: string, body: Record<string, unknown> = {}) => new Promise<T>((resolve, reject) => {
      if (socket.destroyed) return reject(new Error('the scraper connection closed'));
      const id = next++;
      waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      send({ ...body, id, t });
    }),
    notify: (t, body = {}) => send({ ...body, t }),
    closed,
  };
}
