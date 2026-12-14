/**
 * Who is at the other end: the country of an address and a short name for the device. The country comes from a
 * table inside the image (who each range of addresses was given to), so no address is ever sent to an outside service.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';

interface Ranges<A extends Uint32Array | BigUint64Array> { from: A; to: A; cc: string[] }
let v4: Ranges<Uint32Array> | null = null;
let v6: Ranges<BigUint64Array> | null = null;

const rows = (file: string): string[][] => fs.readFileSync(createRequire(import.meta.url).resolve(`@ip-location-db/geo-whois-asn-country/${file}`), 'utf8').split('\n').filter(Boolean).map((l) => l.trim().split(','));

/** The first 64 bits of an IPv6 address: what an internet provider gives out. */
function high64(ip: string): bigint {
  const [head = '', tail] = ip.split('%')[0]!.split('::');
  const a = head ? head.split(':') : [];
  const b = tail ? tail.split(':') : [];
  const groups = tail === undefined ? a : [...a, ...Array<string>(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  return groups.slice(0, 4).reduce((n, g) => (n << 16n) | BigInt(parseInt(g || '0', 16)), 0n);
}

/** Read once, when the service starts. */
export function loadCountries(): void {
  const four = rows('geo-whois-asn-country-ipv4-num.csv');
  v4 = { from: Uint32Array.from(four, (r) => Number(r[0])), to: Uint32Array.from(four, (r) => Number(r[1])), cc: four.map((r) => r[2]!) };
  const six = rows('geo-whois-asn-country-ipv6.csv');
  v6 = { from: BigUint64Array.from(six, (r) => high64(r[0]!)), to: BigUint64Array.from(six, (r) => high64(r[1]!)), cc: six.map((r) => r[2]!) };
}

function find<T extends number | bigint>(from: ArrayLike<T>, to: ArrayLike<T>, cc: string[], x: T): string | null {
  let lo = 0, hi = from.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (from[mid]! > x) hi = mid - 1;
    else if (to[mid]! < x) lo = mid + 1;
    else return cc[mid]!;
  }
  return null;
}

const home = new net.BlockList();
for (const [a, p] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['169.254.0.0', 16], ['100.64.0.0', 10]] as const) home.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['fc00::', 7], ['fe80::', 10]] as const) home.addSubnet(a, p, 'ipv6');
home.addAddress('::1', 'ipv6');

const countryName = new Intl.DisplayNames(['he'], { type: 'region' });

export function countryOf(address: string): string {
  const ip = address.replace(/^::ffff:/i, '');
  const kind = net.isIP(ip);
  if (!kind) return 'לא ידועה';
  if (home.check(ip, kind === 4 ? 'ipv4' : 'ipv6')) return 'הרשת הפרטית';
  if (!v4 || !v6) loadCountries();
  const cc = kind === 4 ? find(v4!.from, v4!.to, v4!.cc, ip.split('.').reduce((n, x) => n * 256 + Number(x), 0)) : find(v6!.from, v6!.to, v6!.cc, high64(ip));
  return cc && /^[A-Z]{2}$/.test(cc) ? countryName.of(cc) ?? cc : 'לא ידועה';
}

/** "iPhone · Safari", "Android (SM-S918B) · Chrome". Only fixed words and a model name get through. */
export function deviceOf(userAgent: string | undefined): string {
  const ua = (userAgent ?? '').slice(0, 400);
  const model = /Android [\d.]+; ([\w .+-]{2,40}?)(?: Build|\))/.exec(ua)?.[1];
  const system = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? `Android${model && model !== 'K' ? ` (${model})` : ''}`
    : /Windows/.test(ua) ? 'Windows' : /Macintosh/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : 'מכשיר לא מזוהה';
  const browser = /Telegram/i.test(ua) ? 'טלגרם' : /Edg/.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox|FxiOS/.test(ua) ? 'Firefox'
    : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'דפדפן לא מזוהה';
  return `${system} · ${browser}`;
}
