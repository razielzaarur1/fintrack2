/**
 * The only way out of the link reader: an HTTPS-only proxy (CONNECT, port 443) to public internet addresses.
 * A name is resolved here, every address it has must be public, and the connection goes to one of the addresses
 * that were checked, so the name cannot point somewhere else between the check and the connection.
 * Only IPv4 is used: it leaves no IPv6 forms of a private address to get wrong.
 */
import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';

const NOT_PUBLIC = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) NOT_PUBLIC.addSubnet(address, prefix, 'ipv4');

export function isPublicAddress(ip: string): boolean {
  return net.isIPv4(ip) && !NOT_PUBLIC.check(ip, 'ipv4');
}

const MAX_TUNNELS = 60;
const MAX_BYTES = 30 * 1024 * 1024;
const IDLE_MS = 30_000;

export interface FilterOptions {
  resolve?: (host: string) => Promise<string[]>;
  connect?: (address: string, port: number) => net.Socket;
  log?: (line: string) => void;
}

export function createFilter(opts: FilterOptions = {}): http.Server {
  const resolve = opts.resolve ?? (async (host: string) => (await dns.lookup(host, { all: true, family: 4 })).map((a) => a.address));
  const connect = opts.connect ?? ((address: string, port: number) => net.connect({ host: address, port }));
  const log = opts.log ?? (() => {});
  let open = 0;

  // Plain HTTP requests are never forwarded.
  const server = http.createServer((_req, res) => { res.writeHead(403).end(); });

  server.on('connect', (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    const refuse = (status: string, why: string) => {
      log(`refused: ${why}`);
      client.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
    };
    client.on('error', () => client.destroy());
    void (async () => {
      const m = /^([a-z0-9._-]{1,253}):(\d{1,5})$/i.exec(req.url ?? '');
      if (!m) return refuse('403 Forbidden', 'bad target');
      if (Number(m[2]) !== 443) return refuse('403 Forbidden', `port ${m[2]}`);
      if (open >= MAX_TUNNELS) return refuse('503 Service Unavailable', 'too many connections');
      const addresses = await resolve(m[1]!).catch(() => [] as string[]);
      if (!addresses.length) return refuse('502 Bad Gateway', 'name not found');
      if (!addresses.every(isPublicAddress)) return refuse('403 Forbidden', 'not a public address');

      open++;
      let bytes = 0;
      const upstream = connect(addresses[0]!, 443);
      const close = () => { upstream.destroy(); client.destroy(); };
      upstream.once('close', () => { open--; client.destroy(); });
      client.once('close', () => upstream.destroy());
      upstream.on('error', close);
      upstream.setTimeout(IDLE_MS, close);
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > MAX_BYTES) close(); });
        upstream.pipe(client);
        client.pipe(upstream);
      });
    })().catch(() => client.destroy());
  });
  return server;
}
