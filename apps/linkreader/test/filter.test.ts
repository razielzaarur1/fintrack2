import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { createFilter, isPublicAddress } from '../src/filter.ts';
import { chromiumArgs } from '../src/render.ts';

const NAMES: Record<string, string[]> = {
  'shop.example': ['93.184.216.34'], 'router.example': ['192.168.1.1'], 'mixed.example': ['93.184.216.34', '127.0.0.1'], postgres: ['192.168.176.2'],
};
const connected: string[] = [];
let upstream: net.Server;
let filter: ReturnType<typeof createFilter>;
let port: number;

before(async () => {
  upstream = net.createServer((s) => s.on('data', (d) => s.write(`echo:${d}`)));
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  filter = createFilter({
    resolve: async (host) => NAMES[host] ?? (net.isIPv4(host) ? [host] : []),
    // The test stands in for the internet: it records where the filter wanted to go and answers locally.
    connect: (address, p) => { connected.push(`${address}:${p}`); return net.connect({ host: '127.0.0.1', port: (upstream.address() as AddressInfo).port }); },
  });
  await new Promise<void>((r) => filter.listen(0, '127.0.0.1', r));
  port = (filter.address() as AddressInfo).port;
});
after(() => { filter.close(); upstream.close(); filter.closeAllConnections(); });

function ask(request: string, then?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: '127.0.0.1', port });
    let got = '';
    s.setTimeout(3000, () => { s.destroy(); reject(new Error(`timeout: ${got}`)); });
    s.on('connect', () => s.write(request));
    s.on('data', (d) => {
      got += d;
      if (then && got.includes('echo:')) { s.destroy(); resolve(got); } else if (then && got.endsWith('\r\n\r\n') && got.includes(' 200 ')) s.write(then);
    });
    s.on('end', () => resolve(got));
    s.on('error', reject);
  });
}
const connectTo = (target: string) => ask(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);

test('only public addresses count as public', () => {
  for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '100.128.0.1']) assert.ok(isPublicAddress(ip), ip);
  for (const ip of ['192.168.1.10', '127.0.0.1', '0.0.0.0', '169.254.169.254', '172.17.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', '224.0.0.1', '255.255.255.255', '::1', '::ffff:10.0.0.1', 'fe80::1', 'nonsense']) {
    assert.ok(!isPublicAddress(ip), ip);
  }
});

test('anything but HTTPS to a public address is refused, and nothing is connected to', async () => {
  for (const target of ['router.example:443', 'mixed.example:443', 'postgres:443', '192.168.1.10:443', '127.0.0.1:443', '[::1]:443', 'shop.example:80', 'shop.example:22']) {
    assert.match(await connectTo(target), /^HTTP\/1\.1 403/, target);
  }
  assert.match(await connectTo('unknown.example:443'), /^HTTP\/1\.1 502/);
  assert.match(await ask('GET http://shop.example/ HTTP/1.1\r\nHost: shop.example\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 403/);
  assert.deepEqual(connected, []);
});

test('a public name is connected to by the address that was checked', async () => {
  const got = await ask('CONNECT shop.example:443 HTTP/1.1\r\n\r\n', 'hello');
  assert.match(got, /200 Connection Established[\s\S]*echo:hello/);
  assert.deepEqual(connected, ['93.184.216.34:443']);
});

test('the browser sends everything through the filter, including localhost', () => {
  const args = chromiumArgs('http://linkfilter:3129');
  assert.ok(args.includes('--proxy-server=http://linkfilter:3129') && args.includes('--proxy-bypass-list=<-loopback>'));
});
